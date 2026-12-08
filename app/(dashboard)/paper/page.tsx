export const dynamic = "force-dynamic";

import { returnBase, runStartEquity } from "@/lib/run-start-equity";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { loadShareSchedule } from "@/lib/share";
import { PaperContent } from "@/components/paper/paper-content";
import type { LiveCapital, LiveJfmTrade } from "@/components/paper/paper-vs-live";

const PAGE_SIZE = 1000;

/** The parent whose live books the paper episodes are compared against (PTA mode). */
const LIVE_PARENT_NAME = "Lagrange";

/**
 * Live positions (combined_trades) of every live run of Lagrange's children
 * (Jump Fade Maker, Jump Fade Taker, …). Empty when the viewer has no access
 * to them (RLS).
 */
async function loadLiveTrades(supabase: SupabaseClient) {
  const { data: parents } = await supabase.from("strategies").select("strategy_id").eq("name", LIVE_PARENT_NAME);
  const parentIds = (parents ?? []).map((p) => p.strategy_id);
  const { data: children } = parentIds.length
    ? await supabase.from("strategies").select("strategy_id, name").in("parent_strategy_id", parentIds)
    : { data: [] as { strategy_id: string; name: string }[] };
  const nameOf = new Map((children ?? []).map((c) => [c.strategy_id, c.name]));
  const { data: runs, error: runsError } = await supabase
    .from("strategy_runs")
    .select("run_id, strategy_id, start_time, end_time, initial_capital, start_usd:params->capital->>start_usd, total_capital:params->strategy->>total_capital")
    .in("strategy_id", [...nameOf.keys()])
    .eq("mode", "live");
  if (runsError) {
    console.error("[paper] live runs:", runsError);
    return { trades: [] as LiveJfmTrade[], capital: [] as LiveCapital[], error: runsError.message };
  }
  // Each run's span and capital (start_time can be null while the engine
  // creates it). Capital is the run's actual equity at start
  // (lib/run-start-equity.ts), else the configured initial_capital.
  const startEquity = await runStartEquity(supabase, (runs ?? []).map((r) => r.run_id));
  const capital: LiveCapital[] = (runs ?? [])
    .filter((r) => r.start_time)
    .map((r) => ({
      runId: r.run_id,
      strategy: nameOf.get(r.strategy_id) ?? "Unknown",
      fromMs: Date.parse(r.start_time as string),
      toMs: r.end_time ? Date.parse(r.end_time) : null,
      capital: returnBase(Number(r.initial_capital) || 0, startEquity.get(r.run_id), r.start_usd != null ? Number(r.start_usd) : r.total_capital != null ? Number(r.total_capital) : null),
    }))
    .sort((a, b) => a.fromMs - b.fromMs);
  const runIds = (runs ?? []).map((r) => r.run_id);
  const trades: LiveJfmTrade[] = [];
  if (runIds.length === 0) return { trades, capital, error: null };
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("combined_trades")
      .select("combined_trade_id, run_id, symbol, exchange, side, quantity, entry_price, exit_price, entry_time, exit_time, ts, exit_type, price_pnl, commission_fee, funding_fee_realized, total_pnl")
      .in("run_id", runIds)
      .order("ts", { ascending: true })
      // Unique tiebreak: positions closing in the same instant tie on ts.
      .order("combined_trade_id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) {
      console.error("[paper] live combined_trades:", error);
      return { trades, capital, error: error.message };
    }
    const batch = (data ?? []) as unknown as LiveJfmTrade[];
    trades.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return { trades, capital, error: null };
}

export default async function PaperPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  // jfm_observe is read in the browser (usePaperEpisodes, cached), so the page
  // doesn't wait for it; only the live trades and the share load here.
  const [live, share] = await Promise.all([
    loadLiveTrades(supabase),
    // Live amounts are the viewer's share (lib/share.ts); paper is not an account anyone owns.
    loadShareSchedule(supabase, user?.id),
  ]);
  return <PaperContent live={live.trades} liveCapital={live.capital} liveError={live.error} share={share} />;
}
