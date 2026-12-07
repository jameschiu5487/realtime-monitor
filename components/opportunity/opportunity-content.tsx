"use client";

import { useState, useMemo } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AlertCircle, RefreshCw } from "lucide-react";
import { useOpportunitySSE } from "@/lib/hooks/use-opportunity-sse";
import { useVolumes } from "@/lib/hooks/use-volumes";
import { OpportunityStatsHeader } from "./opportunity-stats";
import { OpportunityTable } from "./opportunity-table";
import { TradeableBlock } from "./tradeable-block";
import { ScreenPresets } from "./screen-presets";
import type { ScreenThresholds } from "@/lib/opportunity-screen";
import { FundingRatesTable } from "./funding-rates-table";
import { OpportunitySpreadModal } from "./opportunity-spread-modal";
import type { Exchange, OpportunityStats } from "@/lib/types/opportunity";
import { getExchangePairsFromSelections, ALL_EXCHANGES } from "@/lib/types/opportunity";
import { cn } from "@/lib/utils";

export function OpportunityContent() {
  const [selectedExchanges, setSelectedExchanges] = useState<Exchange[]>(['Binance', 'Bybit']);
  const [activeTab, setActiveTab] = useState<'opportunities' | 'funding-rates'>('opportunities');
  const [costBpsInput, setCostBpsInput] = useState<string>("20"); // String for input
  const costBps = parseInt(costBpsInput) || 0; // Parse for calculations
  // Screen thresholds are kept as strings so the fields can be cleared; an
  // empty field means "don't test this criterion" rather than "threshold 0".
  const [maxBasisInput, setMaxBasisInput] = useState<string>("");
  const [minVolumeMInput, setMinVolumeMInput] = useState<string>("");
  const [minSpreadInput, setMinSpreadInput] = useState<string>("");
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [selectedExchangeA, setSelectedExchangeA] = useState<Exchange>('Binance');
  const [selectedExchangeB, setSelectedExchangeB] = useState<Exchange>('Bybit');

  const {
    opportunities,
    stats,
    fundingRates,
    connected,
    lastUpdate,
    error,
    refresh,
    isLoading,
  } = useOpportunitySSE();

  const handleExchangeToggle = (exchange: Exchange) => {
    setSelectedExchanges(prev => {
      if (prev.includes(exchange)) {
        // Don't allow deselecting if only one exchange remains
        if (prev.length === 1) return prev;
        return prev.filter(e => e !== exchange);
      }
      return [...prev, exchange];
    });
  };

  // Filter opportunities by selected exchange pairs and apply cost
  const filteredOpportunities = useMemo(() => {
    const selectedPairs = getExchangePairsFromSelections(selectedExchanges);
    return opportunities
      .filter(opp => selectedPairs.includes(opp.exchange_pair))
      .map(opp => ({
        ...opp,
        total_spread_cost_bps: costBps,
        net_profit_bps: opp.rate_spread_bps - costBps,
      }))
      .sort((a, b) => (b.net_profit_bps ?? 0) - (a.net_profit_bps ?? 0));
  }, [opportunities, selectedExchanges, costBps]);

  // Volume is pulled for the rows actually on screen, not the full opportunity
  // set — the exchange filter usually cuts this down by an order of magnitude.
  const { volumes } = useVolumes(filteredOpportunities);

  const thresholds = useMemo((): ScreenThresholds => {
    const parse = (raw: string) => {
      const trimmed = raw.trim();
      if (trimmed === "") return null;
      const value = Number(trimmed);
      return Number.isFinite(value) ? value : null;
    };
    const volumeMillions = parse(minVolumeMInput);
    return {
      maxAbsBasisBps: parse(maxBasisInput),
      // Entered in millions because typing 10 is nicer than typing 10000000.
      minDailyVolume: volumeMillions === null ? null : volumeMillions * 1e6,
      minSpreadBps: parse(minSpreadInput),
    };
  }, [maxBasisInput, minVolumeMInput, minSpreadInput]);

  // Calculate filtered stats
  const filteredStats = useMemo((): OpportunityStats | null => {
    if (!stats) return null;

    const filtered = filteredOpportunities;
    const rateArbCount = filtered.filter(o => o.opportunity_type === 'RateArbitrage').length;
    const intervalMismatchCount = filtered.filter(o => o.opportunity_type === 'IntervalMismatch').length;
    const inEntryWindow = filtered.filter(o => o.is_in_entry_window).length;
    const profitable = filtered.filter(o => o.net_profit_bps !== null && o.net_profit_bps > 0).length;

    // Find best opportunity from filtered list
    const bestOpportunity = filtered.length > 0 ? filtered[0] : null;
    const bestNetProfit = filtered
      .filter(o => o.net_profit_bps !== null)
      .reduce((max, o) => Math.max(max, o.net_profit_bps!), -Infinity);

    const avgSpreadBps = filtered.length > 0
      ? filtered.reduce((sum, o) => sum + o.rate_spread_bps, 0) / filtered.length
      : null;

    return {
      ...stats,
      total: filtered.length,
      rate_arb_count: rateArbCount,
      interval_mismatch_count: intervalMismatchCount,
      in_entry_window: inEntryWindow,
      profitable,
      best_opportunity: bestOpportunity,
      best_net_profit: bestNetProfit === -Infinity ? null : bestNetProfit,
      avg_spread_bps: avgSpreadBps,
    };
  }, [stats, filteredOpportunities]);

  return (
    <div className="space-y-6">
      {/* Error Alert */}
      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Stats Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1">
          <OpportunityStatsHeader
            stats={filteredStats}
            connected={connected}
            lastUpdate={lastUpdate}
            selectedExchanges={selectedExchanges}
            onExchangeToggle={handleExchangeToggle}
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={refresh}
          disabled={isLoading}
          className="shrink-0"
        >
          <RefreshCw className={cn("h-4 w-4 mr-2", isLoading && "animate-spin")} />
          Refresh
        </Button>
      </div>

      {/* Whatever currently clears the screen, pulled up out of the table */}
      <TradeableBlock
        opportunities={filteredOpportunities}
        volumes={volumes}
        thresholds={thresholds}
        onSymbolClick={(symbol, exchangeA, exchangeB) => {
          setSelectedSymbol(symbol);
          setSelectedExchangeA(exchangeA);
          setSelectedExchangeB(exchangeB);
        }}
      />

      {/* Tabs with Cost Input */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as typeof activeTab)}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <TabsList>
            <TabsTrigger value="opportunities">
              Opportunities ({filteredOpportunities.length})
            </TabsTrigger>
            <TabsTrigger value="funding-rates">
              Funding Rates
            </TabsTrigger>
          </TabsList>

          <div className="flex items-center gap-2">
            <Label htmlFor="cost-input" className="text-sm text-muted-foreground whitespace-nowrap">
              Cost (bps):
            </Label>
            <Input
              id="cost-input"
              type="number"
              value={costBpsInput}
              onChange={(e) => setCostBpsInput(e.target.value)}
              className="w-20 h-8"
              step="1"
              min="0"
            />
          </div>

          {/* Screen: leave a field blank to skip that criterion entirely. */}
          <div className="flex flex-wrap items-center gap-2 sm:border-l sm:pl-4">
            <span className="text-sm text-muted-foreground whitespace-nowrap">Screen:</span>
            <Label htmlFor="max-basis-input" className="text-sm text-muted-foreground whitespace-nowrap">
              |Basis| ≤
            </Label>
            <Input
              id="max-basis-input"
              type="number"
              value={maxBasisInput}
              onChange={(e) => setMaxBasisInput(e.target.value)}
              className="w-20 h-8"
              placeholder="bps"
              step="1"
              min="0"
            />
            <Label htmlFor="min-volume-input" className="text-sm text-muted-foreground whitespace-nowrap">
              Vol ≥
            </Label>
            <Input
              id="min-volume-input"
              type="number"
              value={minVolumeMInput}
              onChange={(e) => setMinVolumeMInput(e.target.value)}
              className="w-20 h-8"
              placeholder="$M"
              step="1"
              min="0"
            />
            <Label htmlFor="min-spread-input" className="text-sm text-muted-foreground whitespace-nowrap">
              Spread ≥
            </Label>
            <Input
              id="min-spread-input"
              type="number"
              value={minSpreadInput}
              onChange={(e) => setMinSpreadInput(e.target.value)}
              className="w-20 h-8"
              placeholder="bps"
              step="1"
              min="0"
            />
          </div>
        </div>

        <div className="mt-3">
          <ScreenPresets
            current={thresholds}
            onApply={(next) => {
              // Presets store volume in USD; the field is in millions.
              setMaxBasisInput(next.maxAbsBasisBps === null ? "" : String(next.maxAbsBasisBps));
              setMinVolumeMInput(
                next.minDailyVolume === null ? "" : String(next.minDailyVolume / 1e6),
              );
              setMinSpreadInput(next.minSpreadBps === null ? "" : String(next.minSpreadBps));
            }}
          />
        </div>

        <TabsContent value="opportunities" className="mt-4">
          <OpportunityTable
            opportunities={filteredOpportunities}
            volumes={volumes}
            thresholds={thresholds}
            onSymbolClick={(symbol, exchangeA, exchangeB) => {
              setSelectedSymbol(symbol);
              setSelectedExchangeA(exchangeA);
              setSelectedExchangeB(exchangeB);
            }}
          />
        </TabsContent>

        <TabsContent value="funding-rates" className="mt-4">
          <FundingRatesTable
            fundingRates={fundingRates}
            selectedExchanges={selectedExchanges}
          />
        </TabsContent>
      </Tabs>

      {/* Spread Chart Modal */}
      <Dialog open={selectedSymbol !== null} onOpenChange={(open) => !open && setSelectedSymbol(null)}>
        {/* Full screen on phones, scrolling; a 95vw panel from sm up. */}
        <DialogContent className="!max-w-[100vw] h-[100dvh] max-h-[100dvh] w-[100vw] overflow-y-auto rounded-none p-3 sm:!max-w-[95vw] sm:h-auto sm:max-h-[90vh] sm:w-[95vw] sm:rounded-lg sm:p-6">
          <DialogHeader>
            <DialogTitle>{selectedSymbol} - {selectedExchangeA} vs {selectedExchangeB}</DialogTitle>
            <DialogDescription className="sr-only">Spread and price chart comparison</DialogDescription>
          </DialogHeader>
          <div className="sm:h-[75vh]">
            <OpportunitySpreadModal symbol={selectedSymbol} exchangeA={selectedExchangeA} exchangeB={selectedExchangeB} />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
