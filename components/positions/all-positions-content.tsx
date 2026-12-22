"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { createClient } from "@/lib/supabase/client";
import { SpreadChart } from "./spread-chart";
import { FundingRateMonitor } from "./funding-rate-monitor";
import type { Position } from "@/lib/types/database";
import { formatTime } from "@/lib/time";

// Extended position type with strategy info
interface PositionWithStrategy extends Position {
  strategy_name: string;
  strategy_id: string;
}

interface AllPositionsContentProps {
  initialPositions: PositionWithStrategy[];
  initialTotalNotionalValue: number;
  initialTotalUnrealizedPnl: number;
  initialPositionCount: number;
  runIds: string[];
  runToStrategyMap: Record<string, { name: string; id: string }>;
  /** Per run: ms without a write after which a position counts as closed. */
  staleMsByRun: Record<string, number>;
  /** Server clock when the page was read; initial ages are measured against it. */
  loadedAt: number;
}

// notional_value / unrealized_pnl / leverage / mark_price / liq_price are
// nullable in the table, and Kepler writes liq_price as null on every row —
// calling toLocaleString on it crashed the whole page.
function formatCurrency(value: number | null | undefined): string {
  if (value == null) return "—";
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatNumber(value: number | null | undefined, decimals: number = 4): string {
  if (value == null) return "—";
  return value.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function getExchangeColor(exchange: string): string {
  switch (exchange.toLowerCase()) {
    case "binance":
      return "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 border-yellow-500/20";
    case "bybit":
      return "bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20";
    case "zoomex":
      return "bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20";
    case "dexless":
      return "bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20";
    default:
      return "bg-gray-500/10 text-gray-600 dark:text-gray-400 border-gray-500/20";
  }
}

function getPnlColor(value: number): string {
  if (value > 0) return "text-emerald-600 dark:text-emerald-400";
  if (value < 0) return "text-red-600 dark:text-red-400";
  return "";
}

function getPositionSideColor(position: number): string {
  if (position > 0) return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20";
  if (position < 0) return "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20";
  return "bg-gray-500/10 text-gray-600 dark:text-gray-400 border-gray-500/20";
}

/** positions.exchange → /api/tickers exchange name; symbols are the native ones these venues share. */
const TICKER_EXCHANGES: Record<string, string> = { binance: "Binance", bybit: "Bybit", zoomex: "Zoomex" };
const LAST_PRICE_POLL_MS = 10_000;
/** Last vs mark beyond this is flagged. */
const MARK_GAP_WARN = 0.01;

/** Exchange last price, with its gap to the mark; red beyond 1 %. */
function LastPriceCell({ last, mark }: { last: number | undefined; mark: number | null | undefined }) {
  if (last == null) return <TableCell className="text-right font-mono text-sm py-2.5 text-muted-foreground">—</TableCell>;
  const gap = mark ? (last - mark) / mark : null;
  const far = gap != null && Math.abs(gap) > MARK_GAP_WARN;
  return (
    <TableCell className={cn("text-right font-mono text-sm py-2.5", far && "text-red-500")}>
      ${Number(last.toPrecision(6)).toString()}
      {gap != null && (
        <div className={cn("text-[11px]", far ? "text-red-500" : "text-muted-foreground")}>
          {gap > 0 ? "+" : ""}
          {(gap * 100).toFixed(2)}% vs mark
        </div>
      )}
    </TableCell>
  );
}

export function AllPositionsContent({
  initialPositions,
  initialTotalNotionalValue,
  initialTotalUnrealizedPnl,
  initialPositionCount,
  runIds,
  runToStrategyMap,
  staleMsByRun,
  loadedAt,
}: AllPositionsContentProps) {
  const [positions, setPositions] = useState<PositionWithStrategy[]>(initialPositions);
  const [lastUpdateTime, setLastUpdateTime] = useState<Date>(new Date());
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [entryTimes, setEntryTimes] = useState<number[]>([]);
  const [entrySpread, setEntrySpread] = useState<number | null>(null);
  const [currentTime, setCurrentTime] = useState(Date.now());
  const lastInsertTimesRef = useRef<Map<string, number>>(new Map());

  // Initialize lastInsertTimes for initial positions from their real age, so a
  // Kepler position last written 14 min ago doesn't get a fresh 20 min. Age is
  // taken against the server clock, which cancels any browser clock skew.
  useEffect(() => {
    const now = Date.now();
    for (const pos of initialPositions) {
      const key = `${pos.run_id}-${pos.symbol}-${pos.exchange}`;
      const age = Math.max(0, loadedAt - Date.parse(pos.ts));
      lastInsertTimesRef.current.set(key, now - age);
    }
  }, [initialPositions, loadedAt]);

  // Tick every second for staleness check
  useEffect(() => {
    const interval = setInterval(() => {
      setCurrentTime(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  // Handle symbol selection
  const handleSymbolClick = useCallback((symbol: string) => {
    setSelectedSymbol((prev) => (prev === symbol ? null : symbol));
  }, []);

  const handleClearSymbol = useCallback(() => {
    setSelectedSymbol(null);
    setEntryTimes([]);
    setEntrySpread(null);
  }, []);

  // Fetch entry times and entry spread from trades when symbol is selected
  useEffect(() => {
    if (!selectedSymbol || runIds.length === 0) {
      setEntryTimes([]);
      setEntrySpread(null);
      return;
    }

    const fetchEntryData = async () => {
      const supabase = createClient();

      // Fetch the latest trade with action = 'open' for this symbol
      console.log(`[AllPositions] Fetching entry data for ${selectedSymbol}, runIds:`, runIds);

      // Get the latest Open trades for this symbol from both exchanges
      const { data: trades, error } = await supabase
        .from("trades")
        .select("ts, symbol, action, run_id, exchange, price")
        .eq("symbol", selectedSymbol)
        .eq("action", "Open")
        .order("ts", { ascending: false })
        .limit(10);

      console.log(`[AllPositions] Open trades query result:`, { trades, error });

      if (error) {
        console.error("[AllPositions] Error fetching entry data:", error);
        return;
      }

      if (trades && trades.length > 0) {
        // Get timestamp of the latest open trade as entry point
        const latestTrade = trades[0] as { ts: string; symbol: string; action: string; run_id: string; exchange: string; price: number };
        const entryTime = new Date(latestTrade.ts).getTime();
        console.log(`[AllPositions] Found entry time for ${selectedSymbol}: ${latestTrade.ts} (${entryTime}ms)`);
        setEntryTimes([entryTime]);

        // Find entry prices for both exchanges from the same entry event (similar timestamp)
        // Trades usually come in pairs (Binance + Bybit) at similar times
        type TradeRecord = { ts: string; symbol: string; action: string; run_id: string; exchange: string; price: number };
        const typedTrades = trades as TradeRecord[];
        const binanceTrade = typedTrades.find((t) => t.exchange.toLowerCase() === "binance");
        const bybitTrade = typedTrades.find((t) => t.exchange.toLowerCase() === "bybit");

        console.log(`[AllPositions] Entry trades - Binance:`, binanceTrade, `Bybit:`, bybitTrade);

        if (binanceTrade && bybitTrade) {
          const binancePrice = binanceTrade.price;
          const bybitPrice = bybitTrade.price;
          // Calculate spread: (Bybit - Binance) / Binance * 10000 (basis points)
          const spread = ((bybitPrice - binancePrice) / binancePrice) * 10000;
          console.log(`[AllPositions] Entry spread calculated: Binance=${binancePrice}, Bybit=${bybitPrice}, Spread=${spread.toFixed(2)} bp`);
          setEntrySpread(spread);
        } else {
          console.log(`[AllPositions] Could not find trades for both exchanges`);
          setEntrySpread(null);
        }
      } else {
        console.log(`[AllPositions] No entry time found for ${selectedSymbol}`);
        setEntryTimes([]);
        setEntrySpread(null);
      }
    };

    fetchEntryData();
  }, [selectedSymbol, runIds]);

  // Subscribe to realtime position updates for all running runs
  useEffect(() => {
    if (runIds.length === 0) return;

    const supabase = createClient();
    const channels: ReturnType<typeof supabase.channel>[] = [];

    for (const runId of runIds) {
      const channel = supabase
        .channel(`all-positions-${runId}-${Date.now()}`)
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "positions",
            filter: `run_id=eq.${runId}`,
          },
          (payload) => {
            const newPosition = payload.new as Position;
            const strategyInfo = runToStrategyMap[runId];

            const positionWithStrategy: PositionWithStrategy = {
              ...newPosition,
              strategy_name: strategyInfo?.name ?? "Unknown",
              strategy_id: strategyInfo?.id ?? "",
            };

            // Record insert time for this position
            const newKey = `${newPosition.run_id}-${newPosition.symbol}-${newPosition.exchange}`;
            lastInsertTimesRef.current.set(newKey, Date.now());

            setPositions((prev) => {
              // Create map for latest positions
              const posMap = new Map<string, PositionWithStrategy>();

              // Add existing positions
              for (const pos of prev) {
                const key = `${pos.run_id}-${pos.symbol}-${pos.exchange}`;
                posMap.set(key, pos);
              }

              // Update with new position
              posMap.set(newKey, positionWithStrategy);

              return Array.from(posMap.values());
            });

            setLastUpdateTime(new Date());
          }
        )
        .subscribe();

      channels.push(channel);
    }

    return () => {
      channels.forEach((channel) => supabase.removeChannel(channel));
    };
  }, [runIds, runToStrategyMap]);

  // Engines don't write a flat row on close; they stop writing. A position is
  // closed after its run's own window passes with no INSERT (5 s for Newtonz,
  // ~20 min for Kepler, which writes every ~15 min) — see positions/page.tsx.
  // Last traded price, straight from the exchanges (/api/tickers), not the DB:
  // shown next to the engine's mark price, which can sit far from where the
  // contract trades (Binance INITUSDT 2026-12-22: mark 0.1352, last 0.1247).
  const [lastPrices, setLastPrices] = useState<Record<string, number>>({});
  const venuesKey = useMemo(
    () => [...new Set(positions.map((p) => p.exchange.toLowerCase()))].sort().join(","),
    [positions]
  );
  useEffect(() => {
    const venues = venuesKey.split(",").filter((v) => TICKER_EXCHANGES[v]);
    if (venues.length === 0) return;
    let alive = true;
    const load = async () => {
      const out: Record<string, number> = {};
      await Promise.all(
        venues.map(async (v) => {
          try {
            const res = await fetch(`/api/tickers?exchange=${TICKER_EXCHANGES[v]}&market=perp`, { cache: "no-store" });
            if (!res.ok) return;
            const map = (await res.json()) as Record<string, { last: number }>;
            for (const [sym, q] of Object.entries(map)) if (q?.last > 0) out[`${v}|${sym}`] = q.last;
          } catch {
            // One venue failing leaves its cells blank.
          }
        })
      );
      if (alive) setLastPrices(out);
    };
    void load();
    const id = setInterval(load, LAST_PRICE_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [venuesKey]);

  const activePositions = useMemo<PositionWithStrategy[]>(() => {
    return positions.filter((pos) => {
      const key = `${pos.run_id}-${pos.symbol}-${pos.exchange}`;
      const lastInsert = lastInsertTimesRef.current.get(key) ?? 0;
      return currentTime - lastInsert <= (staleMsByRun[pos.run_id] ?? 5000);
    });
  }, [positions, currentTime, staleMsByRun]);

  // Calculate summary stats from active positions
  const { totalNotionalValue, totalUnrealizedPnl, positionCount } = useMemo(() => {
    const notional = activePositions.reduce((sum, p) => sum + Math.abs(p.notional_value), 0);
    const pnl = activePositions.reduce((sum, p) => sum + p.unrealized_pnl, 0);
    return {
      totalNotionalValue: notional,
      totalUnrealizedPnl: pnl,
      positionCount: activePositions.length,
    };
  }, [activePositions]);

  // Group positions by strategy
  const positionsByStrategy = useMemo(() => {
    const grouped = new Map<string, PositionWithStrategy[]>();

    for (const pos of activePositions) {
      const key = pos.strategy_name;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(pos);
    }

    // Sort positions within each group by symbol
    for (const [, posArr] of grouped) {
      posArr.sort((a, b) => a.symbol.localeCompare(b.symbol));
    }

    return grouped;
  }, [activePositions]);

  return (
    <div className="space-y-4 sm:space-y-6">
      <div>
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight">Positions</h2>
        <p className="text-sm text-muted-foreground" suppressHydrationWarning>
          All running strategy positions • Updated {formatTime(lastUpdateTime)}
        </p>
      </div>

      {/* Summary Strip */}
      <Card className="overflow-hidden">
        <div className="grid grid-cols-3 gap-px bg-border">
          <div className="bg-card p-3 sm:p-4 lg:p-5">
            <p className="text-xs uppercase tracking-wider text-muted-foreground">
              Notional Value
            </p>
            <p className="text-lg sm:text-2xl lg:text-3xl font-bold font-mono tabular-nums mt-1">
              ${formatCurrency(totalNotionalValue)}
            </p>
          </div>
          <div className="bg-card p-3 sm:p-4 lg:p-5">
            <p className="text-xs uppercase tracking-wider text-muted-foreground">
              Unrealized P&L
            </p>
            <p className={cn("text-lg sm:text-2xl lg:text-3xl font-bold font-mono tabular-nums mt-1", getPnlColor(totalUnrealizedPnl))}>
              {totalUnrealizedPnl >= 0 ? "+" : ""}${formatCurrency(totalUnrealizedPnl)}
            </p>
          </div>
          <div className="bg-card p-3 sm:p-4 lg:p-5">
            <p className="text-xs uppercase tracking-wider text-muted-foreground">
              Open Positions
            </p>
            <p className="text-lg sm:text-2xl lg:text-3xl font-bold font-mono tabular-nums mt-1">
              {positionCount}
            </p>
          </div>
        </div>
      </Card>

      {/* Positions Table */}
      <Card>
        <CardHeader className="px-3 sm:px-6 py-3 sm:py-4">
          <CardTitle className="text-sm sm:text-base font-medium">Position List</CardTitle>
          <p className="text-xs sm:text-sm text-muted-foreground">
            Click a symbol to view cross-exchange spread chart
          </p>
        </CardHeader>
        <CardContent className="px-0 sm:px-6">
          {activePositions.length === 0 ? (
            <div className="flex h-[140px] sm:h-[200px] items-center justify-center text-sm text-muted-foreground">
              No open positions
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table className="min-w-[880px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>Strategy</TableHead>
                    <TableHead>Symbol</TableHead>
                    <TableHead>Exchange</TableHead>
                    <TableHead className="text-right">Side</TableHead>
                    <TableHead className="text-right hidden sm:table-cell">Qty</TableHead>
                    <TableHead className="text-right hidden md:table-cell">Avg Price</TableHead>
                    <TableHead className="text-right">Mark Price</TableHead>
                    <TableHead className="text-right">Last Price</TableHead>
                    <TableHead className="text-right">Notional</TableHead>
                    <TableHead className="text-right">Unrealized P&L</TableHead>
                    <TableHead className="text-right hidden sm:table-cell">Lev</TableHead>
                    <TableHead className="text-right hidden md:table-cell">Liq Price</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {Array.from(positionsByStrategy.entries()).map(([strategyName, strategyPositions]) => (
                    strategyPositions.map((pos, idx) => (
                      <TableRow key={`${pos.run_id}-${pos.symbol}-${pos.exchange}`}>
                        {idx === 0 ? (
                          <TableCell rowSpan={strategyPositions.length} className="align-top border-r py-2.5">
                            <Link
                              href={`/strategies/${pos.strategy_id}`}
                              className="hover:underline font-medium text-primary text-sm"
                            >
                              {strategyName}
                            </Link>
                            <div className="text-xs text-muted-foreground mt-0.5">
                              {strategyPositions.length} positions
                            </div>
                          </TableCell>
                        ) : null}
                        <TableCell className="py-2.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            className={cn(
                              "font-medium text-sm px-2 h-7",
                              selectedSymbol === pos.symbol && "bg-primary/10 text-primary"
                            )}
                            onClick={() => handleSymbolClick(pos.symbol)}
                          >
                            {pos.symbol}
                          </Button>
                        </TableCell>
                        <TableCell className="py-2.5">
                          <Badge variant="outline" className={cn("text-xs px-1.5 py-0", getExchangeColor(pos.exchange))}>
                            {pos.exchange}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right py-2.5">
                          <Badge variant="outline" className={cn("text-xs px-1.5 py-0", getPositionSideColor(pos.position))}>
                            {pos.position > 0 ? "LONG" : pos.position < 0 ? "SHORT" : "FLAT"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm py-2.5 hidden sm:table-cell">
                          {formatNumber(Math.abs(pos.position), 4)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm py-2.5 hidden md:table-cell">
                          ${formatNumber(pos.avg_price, 4)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm py-2.5">
                          ${formatNumber(pos.mark_price, 4)}
                        </TableCell>
                        <LastPriceCell last={lastPrices[`${pos.exchange.toLowerCase()}|${pos.symbol}`]} mark={pos.mark_price} />
                        <TableCell className="text-right font-mono text-sm py-2.5">
                          ${formatCurrency(Math.abs(pos.notional_value))}
                        </TableCell>
                        <TableCell className={cn("text-right font-mono text-sm py-2.5", getPnlColor(pos.unrealized_pnl))}>
                          {pos.unrealized_pnl >= 0 ? "+" : ""}${formatCurrency(pos.unrealized_pnl)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm py-2.5 hidden sm:table-cell">
                          {pos.leverage == null ? "—" : `${pos.leverage}x`}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm py-2.5 hidden md:table-cell">
                          ${formatNumber(pos.liq_price, 4)}
                        </TableCell>
                      </TableRow>
                    ))
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Funding Rate Monitor */}
      <FundingRateMonitor
        positions={activePositions.map((p) => ({ symbol: p.symbol, exchange: p.exchange, run_id: p.run_id }))}
      />

      {/* Spread Chart */}
      <SpreadChart symbol={selectedSymbol} entryTimes={entryTimes} entrySpread={entrySpread} onSymbolClear={handleClearSymbol} />
    </div>
  );
}
