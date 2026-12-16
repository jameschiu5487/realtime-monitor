"use client";

import { useEffect, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";
import { Badge } from "@/components/ui/badge";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createClient } from "@/lib/supabase/client";
import { ratioAt, type ShareSchedule } from "@/lib/share";
import { formatDateTime, TZ_LABEL } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { CombinedTrade } from "@/lib/types/database";

/**
 * One position in detail, opened from Historical Positions (run and combined
 * pages): both legs of a hedge, or the one leg of a no-hedge trade.
 *
 * - Price: each leg's closes from 2 h before entry to 1 h after exit
 *   (/api/position-market), holding period shaded, entry/exit marked at the
 *   legs' average fill prices, funding settlements as dashed lines; a hedge
 *   also gets the spread (B − A) / A.
 * - Funding: each leg's rate at entry (the Open fill's funding_rate), every
 *   settlement held through with its settled rate and what it paid on the leg's
 *   entry notional, against the book's funding_fee_realized.
 * - V1 (exit_type 'V1', the collect-once exit): expected net at entry vs the
 *   first settlement, decay = 1 − settled ÷ expected (user, 2026-12-16).
 * Funding received on a leg = −side × rate × notional (longs pay a positive
 * rate). Net bp are over one leg's notional (the legs' average).
 */

const LEG_COLORS = ["#3b82f6", "#eab308"];
const BEFORE_MS = 2 * 3_600_000;
const AFTER_MS = 3_600_000;
/**
 * The spread chart matches the opportunity page's: a 1-day moving average of
 * the spread with ±1/2/3σ bands (opportunity-spread-modal.tsx). A day before
 * the window is fetched so the bands exist from the window's start.
 */
const MA_SPAN_MS = 24 * 3_600_000;
/** Fills this close to the position's entry/exit belong to it. */
const FILL_WINDOW_MS = 2 * 60_000;
/** A settlement at the exit minute still counts (exits land a few seconds after it). */
const SETTLE_GRACE_MS = 90_000;

const EXIT_TYPES: Record<string, string> = {
  V1: "Collect-once: closed after the one settlement it entered for",
  TimeStop: "Time stop: held for the maximum time",
  StopLoss: "Stop loss",
  FundingReversal: "Funding reversed before settlement",
  ZReverted: "Basis z-score reverted",
  MaxHoldingTime: "Maximum holding time reached",
  Trim: "Partial close",
};

interface Fill {
  ts: string;
  action: string;
  exchange: string;
  price: number | null;
  quantity_actual: number | null;
  funding_rate: number | null;
  /** Stored as text, e.g. "1h". */
  interval_hours: string | null;
  exec_slippage_bps: number | null;
}
interface Market {
  klines: [number, number][];
  funding: [number, number][];
  /** Candle size, minutes. */
  interval: number;
}

const sideSign = (side: string) => (side.toLowerCase() === "long" ? 1 : -1);
const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
const fmt = (ms: number) => formatDateTime(ms, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const signed = (v: number | null | undefined, d = 2, unit = "") =>
  v == null || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(d)}${unit}`;
const tone = (v: number | null | undefined) => (v == null ? "" : v > 0 ? "text-emerald-500" : v < 0 ? "text-red-500" : "");
const pctRate = (r: number | null) => (r == null ? "—" : `${(r * 100).toFixed(4)}%`);
const minuteKey = (t: number) => Math.round(t / 60_000);

export function PositionDetail({
  legs,
  share,
  onClose,
}: {
  /** One leg, or the two legs of a hedge. */
  legs: CombinedTrade[] | null;
  share: ShareSchedule;
  onClose: () => void;
}) {
  const open = legs != null && legs.length > 0;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="!max-w-[100vw] h-[100dvh] max-h-[100dvh] w-[100vw] overflow-y-auto rounded-none p-3 sm:!max-w-4xl sm:h-auto sm:max-h-[92vh] sm:rounded-lg sm:p-6">
        {open && <Body legs={legs} share={share} />}
      </DialogContent>
    </Dialog>
  );
}

function Body({ legs: legsRaw, share }: { legs: CombinedTrade[]; share: ShareSchedule }) {
  const legs = useMemo(() => [...legsRaw].sort((a, b) => a.exchange.localeCompare(b.exchange)), [legsRaw]);
  const first = legs[0];
  const hedge = legs.length > 1;
  const entryMs = Math.min(...legs.map((l) => Date.parse(l.entry_time ?? l.ts)));
  const exitMs = Math.max(...legs.map((l) => Date.parse(l.exit_time ?? l.ts)));
  const ratio = ratioAt(share, exitMs);

  const [fills, setFills] = useState<Fill[] | null>(null);
  const [markets, setMarkets] = useState<Record<string, Market> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const supabase = createClient();
    void supabase
      .from("trades")
      .select("ts, action, exchange, price, quantity_actual, funding_rate, interval_hours, exec_slippage_bps")
      .eq("run_id", first.run_id)
      .eq("symbol", first.symbol)
      .gte("ts", new Date(entryMs - FILL_WINDOW_MS).toISOString())
      .lte("ts", new Date(exitMs + FILL_WINDOW_MS).toISOString())
      .order("ts", { ascending: true })
      .order("trade_id", { ascending: true })
      .then(({ data, error: e }) => {
        if (!alive) return;
        if (e) setError(e.message);
        setFills((data ?? []) as unknown as Fill[]);
      });
    const start = entryMs - BEFORE_MS - MA_SPAN_MS;
    const end = Math.min(exitMs + AFTER_MS, Date.now());
    void Promise.all(
      legs.map(async (l) => {
        const res = await fetch(
          `/api/position-market?exchange=${encodeURIComponent(l.exchange)}&symbol=${encodeURIComponent(l.symbol)}&start=${start}&end=${end}`
        );
        const m = (await res.json()) as Market;
        return [l.exchange, { klines: m.klines ?? [], funding: m.funding ?? [], interval: Number(m.interval) || 1 }] as const;
      })
    )
      .then((pairs) => alive && setMarkets(Object.fromEntries(pairs)))
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [first.run_id, first.symbol, entryMs, exitMs, legs]);

  // Per leg: entry notional, fills, rate at entry, settlements held through.
  const legView = useMemo(
    () =>
      legs.map((l, i) => {
        const s = sideSign(l.side);
        const notional = Math.abs(Number(l.quantity) * Number(l.entry_price));
        const legEntry = Date.parse(l.entry_time ?? l.ts);
        const legExit = Date.parse(l.exit_time ?? l.ts);
        const mine = (fills ?? []).filter((f) => f.exchange.toLowerCase() === l.exchange.toLowerCase());
        const opens = mine.filter((f) => f.action === "Open" && Math.abs(Date.parse(f.ts) - legEntry) <= FILL_WINDOW_MS);
        const closes = mine.filter((f) => f.action === "Close" && Math.abs(Date.parse(f.ts) - legExit) <= FILL_WINDOW_MS);
        const slip = (fs: Fill[]) => {
          const w = fs.reduce((a, f) => a + Math.abs((num(f.quantity_actual) ?? 0) * (num(f.price) ?? 0)), 0);
          if (fs.length === 0 || w === 0) return null;
          // Maker fills carry no value: 0 slippage (CLAUDE.md, trades).
          return fs.reduce((a, f) => a + (num(f.exec_slippage_bps) ?? 0) * Math.abs((num(f.quantity_actual) ?? 0) * (num(f.price) ?? 0)), 0) / w;
        };
        const rateAtEntry = num(opens[0]?.funding_rate);
        const settlements = (markets?.[l.exchange]?.funding ?? []).filter(([t]) => t > legEntry && t <= legExit + SETTLE_GRACE_MS);
        return {
          leg: l,
          color: LEG_COLORS[i % LEG_COLORS.length],
          sign: s,
          notional,
          entryMs: legEntry,
          exitMs: legExit,
          entryPrice: Number(l.entry_price),
          exitPrice: num(l.exit_price),
          rateAtEntry,
          interval: opens[0]?.interval_hours ?? null,
          qty: Math.abs(Number(l.quantity)),
          klines: markets?.[l.exchange]?.klines ?? [],
          expectedBp: rateAtEntry == null ? null : -s * rateAtEntry * 1e4,
          settlements,
          openSlip: slip(opens),
          closeSlip: slip(closes),
          fillCount: opens.length + closes.length,
        };
      }),
    [legs, fills, markets]
  );
  const unitNotional = legView.reduce((a, v) => a + v.notional, 0) / legView.length;

  // Settlements across legs, matched by minute (binance stamps a few ms late).
  const settleRows = useMemo(() => {
    const byMinute = new Map<number, { t: number; perLeg: (number | null)[] }>();
    legView.forEach((v, i) => {
      for (const [t, rate] of v.settlements) {
        const k = minuteKey(t);
        const row = byMinute.get(k) ?? { t, perLeg: legView.map(() => null) };
        row.perLeg[i] = rate;
        byMinute.set(k, row);
      }
    });
    return [...byMinute.values()]
      .sort((a, b) => a.t - b.t)
      .map((r) => {
        // USD: the exchange charges on the position's value at settlement, so
        // quantity × the leg's last close at or before it (entry price if none).
        // bp: rates only, on entry notional, so price moves don't leak in.
        const usd = r.perLeg.map((rate, i) => {
          if (rate == null) return 0;
          const v = legView[i];
          const px = v.klines.filter(([t]) => t < r.t).at(-1)?.[1] ?? v.entryPrice;
          return -v.sign * rate * v.qty * px;
        });
        const bpUsd = r.perLeg.reduce<number>((a, rate, i) => a + (rate == null ? 0 : -legView[i].sign * rate * legView[i].notional), 0);
        return { ...r, usd, totalUsd: usd.reduce((a, v) => a + v, 0), netBp: unitNotional > 0 ? (bpUsd / unitNotional) * 1e4 : null };
      });
  }, [legView, unitNotional]);

  const expectedNetBp = legView.every((v) => v.expectedBp != null) ? legView.reduce((a, v) => a + (v.expectedBp ?? 0), 0) : null;
  const firstSettle = settleRows[0] ?? null;
  const decay = expectedNetBp && firstSettle?.netBp != null ? 1 - firstSettle.netBp / expectedNetBp : null;
  const realized = legs.reduce((a, l) => a + Number(l.funding_fee_realized ?? 0), 0);
  // A hedge's net funding is a small difference of two large legs; judge the
  // estimate against the legs' gross, not the net.
  const grossRealized = legs.reduce((a, l) => a + Math.abs(Number(l.funding_fee_realized ?? 0)), 0);
  const estimated = settleRows.reduce((a, r) => a + r.totalUsd, 0);
  const isV1 = legs.some((l) => l.exit_type === "V1");

  // Prices on one timeline; a hedge adds the spread (B − A) / A in bp.
  const chart = useMemo(() => {
    if (!markets) return [];
    const byT = new Map<number, Record<string, number>>();
    legView.forEach((v, i) => {
      for (const [t, c] of markets[v.leg.exchange]?.klines ?? []) {
        const row = byT.get(t) ?? { t };
        row[`p${i}`] = c;
        byT.set(t, row);
      }
    });
    // Carry each leg's last close forward so the spread has a value at every candle.
    const rows = [...byT.values()].sort((a, b) => a.t - b.t);
    const last: Record<string, number> = {};
    for (const r of rows) {
      for (let i = 0; i < legView.length; i++) {
        const k = `p${i}`;
        if (r[k] != null) last[k] = r[k];
        else if (last[k] != null) r[k] = last[k];
      }
      if (hedge && r.p0 > 0 && r.p1 > 0) r.spread = ((r.p1 - r.p0) / r.p0) * 1e4;
    }
    // 1-day MA and σ bands of the spread, as on the opportunity page.
    if (hedge) {
      const interval = markets[legView[0].leg.exchange]?.interval ?? 1;
      const n = Math.max(2, Math.round(MA_SPAN_MS / (interval * 60_000)));
      const withSpread = rows.filter((r) => r.spread != null);
      for (let i = n - 1; i < withSpread.length; i++) {
        let sum = 0;
        for (let j = i - n + 1; j <= i; j++) sum += withSpread[j].spread;
        const ma = sum / n;
        let sq = 0;
        for (let j = i - n + 1; j <= i; j++) sq += (withSpread[j].spread - ma) ** 2;
        const sd = Math.sqrt(sq / n);
        Object.assign(withSpread[i], { ma, upper1: ma + sd, lower1: ma - sd, upper2: ma + 2 * sd, lower2: ma - 2 * sd, upper3: ma + 3 * sd, lower3: ma - 3 * sd });
      }
    }
    // The warm-up day only feeds the bands; show from 2 h before entry.
    return rows.filter((r) => r.t >= entryMs - BEFORE_MS);
  }, [markets, legView, hedge, entryMs]);
  const spreadAt = (ms: number) => {
    const a = legView[0];
    const b = legView[1];
    if (!b) return null;
    const pa = ms === entryMs ? a.entryPrice : a.exitPrice;
    const pb = ms === entryMs ? b.entryPrice : b.exitPrice;
    return pa && pb ? ((pb - pa) / pa) * 1e4 : null;
  };
  const settleLines = settleRows.map((r) => r.t);

  const pricePnl = legs.reduce((a, l) => a + Number(l.price_pnl ?? 0), 0);
  const fee = legs.reduce((a, l) => a + Number(l.commission_fee ?? 0), 0);
  const total = legs.reduce((a, l) => a + Number(l.total_pnl ?? 0), 0);
  const holdMin = Math.round((exitMs - entryMs) / 60_000);
  const exitType = legs.find((l) => l.exit_type)?.exit_type ?? null;

  return (
    <div className="space-y-5">
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          {first.symbol}
          <Badge variant="outline">{hedge ? "Hedge" : "No hedge"}</Badge>
          {exitType && <Badge variant={isV1 ? "default" : "secondary"}>{exitType}</Badge>}
        </DialogTitle>
        <DialogDescription className="text-xs">
          {legView.map((v) => `${v.leg.side} ${v.leg.exchange}`).join(" / ")} · {fmt(entryMs)} → {fmt(exitMs)} {TZ_LABEL} (
          {holdMin < 120 ? `${holdMin} min` : `${(holdMin / 60).toFixed(1)} h`}) · notional{" "}
          {legView.map((v) => Math.round(v.notional).toLocaleString("en-US")).join(" / ")} U
        </DialogDescription>
      </DialogHeader>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Figure label="Total PnL" value={signed(total * ratio)} className={tone(total)} />
        <Figure label="Price" value={signed(pricePnl * ratio)} className={tone(pricePnl)} />
        <Figure label="Funding" value={signed(realized * ratio)} className={tone(realized)} />
        <Figure label="Fees" value={signed(fee * ratio)} className={tone(fee)} />
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}

      {/* ① Price */}
      <Section title="Price">
        {!markets ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Loading prices…</p>
        ) : chart.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No price data from the exchange for this window.</p>
        ) : (
          <>
            <ChartContainer
              config={Object.fromEntries(legView.map((v, i) => [`p${i}`, { label: `${v.leg.exchange} (${v.leg.side})`, color: v.color }]))}
              className="aspect-auto h-[260px] w-full"
            >
              <LineChart data={chart} margin={{ left: 4, right: 8, top: 8 }} syncId="pos">
                <CartesianGrid vertical={false} />
                <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={fmt} minTickGap={50} tickLine={false} axisLine={false} className="text-xs" />
                <YAxis domain={["auto", "auto"]} width={64} tickLine={false} axisLine={false} className="text-xs" tickFormatter={(v: number) => Number(v.toPrecision(4)).toString()} />
                <ReferenceArea x1={entryMs} x2={exitMs} fill="var(--muted-foreground)" fillOpacity={0.12} />
                {settleLines.map((t) => (
                  <ReferenceLine key={t} x={t} stroke="#ef4444" strokeDasharray="4 2" />
                ))}
                <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => fmt(Number(p?.[0]?.payload?.t))} />} />
                <ChartLegend content={<ChartLegendContent />} />
                {legView.map((v, i) => (
                  <Line key={i} dataKey={`p${i}`} stroke={v.color} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                ))}
                {legView.map((v, i) => (
                  <ReferenceDot key={`e${i}`} x={v.entryMs} y={v.entryPrice} r={5} fill="#10b981" stroke="white" />
                ))}
                {legView.map((v, i) =>
                  v.exitPrice == null ? null : <ReferenceDot key={`x${i}`} x={v.exitMs} y={v.exitPrice} r={5} fill="#ef4444" stroke="white" />
                )}
              </LineChart>
            </ChartContainer>
            <p className="text-[11px] text-muted-foreground">
              Shaded: held. Green dot entry, red dot exit (average fill price). Dashed red: funding settlements held through.
            </p>
            {hedge && (
              <>
                <ChartContainer
                  config={{
                    spread: { label: `Spread (${legView[1].leg.exchange} − ${legView[0].leg.exchange}) / ${legView[0].leg.exchange}, bp`, color: "#3b82f6" },
                    ma: { label: "MA (1 day)", color: "#f59e0b" },
                    upper1: { label: "±1σ", color: "#a855f7" },
                    upper2: { label: "±2σ", color: "#c084fc" },
                    upper3: { label: "±3σ", color: "#d8b4fe" },
                  }}
                  className="aspect-auto h-[240px] w-full"
                >
                  <LineChart data={chart} margin={{ left: 4, right: 8, top: 8 }} syncId="pos">
                    <CartesianGrid vertical={false} />
                    <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={fmt} minTickGap={50} tickLine={false} axisLine={false} className="text-xs" />
                    <YAxis width={64} domain={["auto", "auto"]} tickLine={false} axisLine={false} className="text-xs" tickFormatter={(v: number) => `${Number(v.toFixed(1))}bp`} />
                    <ReferenceArea x1={entryMs} x2={exitMs} fill="var(--muted-foreground)" fillOpacity={0.12} />
                    <ReferenceLine y={0} stroke="var(--muted-foreground)" strokeDasharray="3 3" />
                    {settleLines.map((t) => (
                      <ReferenceLine key={`s${t}`} x={t} stroke="#ef4444" strokeDasharray="4 2" />
                    ))}
                    <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => fmt(Number(p?.[0]?.payload?.t))} />} />
                    <ChartLegend content={<ChartLegendContent />} />
                    {/* Same lines and colours as the opportunity spread chart. */}
                    <Line dataKey="upper3" stroke="#d8b4fe" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="lower3" stroke="#d8b4fe" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="upper2" stroke="#c084fc" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="lower2" stroke="#c084fc" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="upper1" stroke="#a855f7" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="lower1" stroke="#a855f7" strokeWidth={1} dot={false} isAnimationActive={false} legendType="none" />
                    <Line dataKey="ma" stroke="#f59e0b" strokeWidth={2} dot={false} isAnimationActive={false} />
                    <Line dataKey="spread" stroke="#3b82f6" strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                    {spreadAt(entryMs) != null && <ReferenceDot x={entryMs} y={spreadAt(entryMs) as number} r={5} fill="#10b981" stroke="white" />}
                    {spreadAt(exitMs) != null && <ReferenceDot x={exitMs} y={spreadAt(exitMs) as number} r={5} fill="#ef4444" stroke="white" />}
                  </LineChart>
                </ChartContainer>
                <p className="text-[11px] text-muted-foreground">
                  Entry spread {signed(spreadAt(entryMs), 1, " bp")} → exit {signed(spreadAt(exitMs), 1, " bp")} (fill prices). Amber: 1-day MA;
                  purple: ±1/2/3σ; dashed red: funding settlements held through.
                </p>
              </>
            )}
          </>
        )}
      </Section>

      {/* ③ V1: what the one settlement paid vs what entry expected */}
      {isV1 && (
        <Section title="V1: expected vs settled">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Figure label="Expected at entry (net)" value={signed(expectedNetBp, 1, " bp")} className={tone(expectedNetBp)} />
            <Figure label="Settled (net)" value={signed(firstSettle?.netBp, 1, " bp")} className={tone(firstSettle?.netBp)} />
            <Figure
              label="Decay (1 − settled ÷ expected)"
              value={decay == null ? "—" : `${(decay * 100).toFixed(1)}%`}
              className={decay == null ? "" : decay > 0 ? "text-red-500" : "text-emerald-500"}
            />
            <Figure label="Entered before settlement" value={firstSettle ? `${Math.round((firstSettle.t - entryMs) / 60_000)} min` : "—"} />
          </div>
          {hedge && expectedNetBp != null && (
            <p className="text-[11px] text-muted-foreground">
              Entry spread {signed(spreadAt(entryMs), 1, " bp")}; the trade exits after this settlement, so the spread round trip
              ({signed(pricePnl * ratio)} U) is what decay has to beat.
            </p>
          )}
        </Section>
      )}

      {/* ② Funding */}
      <Section title="Funding">
        <Grid
          head={["Leg", "Side", "Rate at entry", "Interval", "Expected", "Entry notional"]}
          rows={legView.map((v) => [
            <span key="l" style={{ color: v.color }} className="font-sans font-medium">{v.leg.exchange}</span>,
            v.leg.side,
            pctRate(v.rateAtEntry),
            v.interval ?? "—",
            <span key="e" className={tone(v.expectedBp)}>{signed(v.expectedBp, 1, " bp")}</span>,
            Math.round(v.notional).toLocaleString("en-US"),
          ])}
        />
        {hedge && (
          <p className="text-xs">
            Expected net at entry <b className={cn("font-mono", tone(expectedNetBp))}>{signed(expectedNetBp, 1, " bp")}</b> (per settlement, of one leg&apos;s notional)
          </p>
        )}
        {!markets ? (
          <p className="text-sm text-muted-foreground">Loading settlements…</p>
        ) : (
          <Grid
            head={["Settlement", ...legView.map((v) => v.leg.exchange), "Net bp", "Net U"]}
            rows={settleRows.map((r) => [
              fmt(r.t),
              ...r.perLeg.map((rate, i) => (
                <span key={i} className={tone(rate == null ? null : -legView[i].sign * rate)}>{pctRate(rate)}</span>
              )),
              <span key="b" className={tone(r.netBp)}>{signed(r.netBp, 1)}</span>,
              <span key="u" className={tone(r.totalUsd)}>{signed(r.totalUsd * ratio)}</span>,
            ])}
            empty="No settlement while held."
          />
        )}
        <p className="text-xs text-muted-foreground">
          {settleRows.length} settlement{settleRows.length === 1 ? "" : "s"} held through. Estimated from settled rates × position value at each settlement{" "}
          <b className={cn("font-mono", tone(estimated))}>{signed(estimated * ratio)} U</b>; booked (funding_fee_realized){" "}
          <b className={cn("font-mono", tone(realized))}>{signed(realized * ratio)} U</b>
          {Math.abs(estimated - realized) > Math.max(0.5, grossRealized * 0.05) && (
            <span className="text-amber-500"> — differ by {signed((realized - estimated) * ratio)} U (notional moved, or a settlement not in the window)</span>
          )}
          .
        </p>
      </Section>

      {/* ④ Exit */}
      <Section title="Exit">
        <p className="text-sm">
          <b>{exitType ?? "—"}</b>
          {exitType && EXIT_TYPES[exitType] ? <span className="text-muted-foreground"> — {EXIT_TYPES[exitType]}</span> : null}
        </p>
        <Grid
          head={["Leg", "Entry", "Exit", "Move", "Entry slippage", "Exit slippage", "Fills"]}
          rows={legView.map((v) => {
            const move = v.exitPrice == null ? null : v.sign * ((v.exitPrice - v.entryPrice) / v.entryPrice) * 1e4;
            return [
              <span key="l" style={{ color: v.color }} className="font-sans font-medium">{v.leg.exchange}</span>,
              Number(v.entryPrice.toPrecision(6)),
              v.exitPrice == null ? "—" : Number(v.exitPrice.toPrecision(6)),
              <span key="m" className={tone(move)}>{signed(move, 1, " bp")}</span>,
              signed(v.openSlip, 2, " bp"),
              signed(v.closeSlip, 2, " bp"),
              v.fillCount,
            ];
          })}
        />
        <p className="text-[11px] text-muted-foreground">
          Move is in the leg&apos;s favour (+ = profit). Slippage from the fills&apos; exec_slippage_bps, notional-weighted; maker fills count 0.
        </p>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Figure({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className="rounded-md border p-2.5">
      <div className={cn("font-mono text-base font-bold tabular-nums", className)}>{value}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}

function Grid({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full font-mono text-xs [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap">
        <thead className="text-muted-foreground">
          <tr className="border-b">
            {head.map((h, i) => (
              <th key={i} className={cn("px-2 py-1.5 font-medium", i === 0 ? "text-left" : "text-right")}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b last:border-0">
              {r.map((c, j) => (
                <td key={j} className={cn("px-2 py-1.5", j === 0 ? "text-left" : "text-right")}>{c}</td>
              ))}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={head.length} className="py-3 text-center font-sans text-muted-foreground">{empty ?? "—"}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
