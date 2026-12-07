export const dynamic = "force-dynamic";

import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { loadShareSchedule } from "@/lib/share";
import { PaperContent, type PaperEpisode } from "@/components/paper/paper-content";
import type { LiveCapital, LiveJfmTrade } from "@/components/paper/paper-vs-live";

const PAGE_SIZE = 1000;

/**
 * jfm_observe: jump-fade observe mode's finished episodes (simulated fills),
 * one row per episode, keyed (run_id, episode_id, t_flat). Written by
 * jfm-checkpoint; needs the authenticated read policy in
 * supabase/manual/2026-10-21-jfm-observe-read-policy.sql or reads come back empty.
 */
async function loadEpisodes(supabase: SupabaseClient) {
  const rows: PaperEpisode[] = [];
  let error: string | null = null;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error: e } = await supabase
      .from("jfm_observe")
      .select(
        "run_id, strategy, episode_id, venue, symbol, side, t_sig, e, qty_filled, qty_kept, fill_minute, exit_reason, exit_vwap, t_flat, dup, roundtrip, straggler, flat_reason, price_pnl, commission_fee, total_pnl, size_frac:params->>size_frac"
      )
      // The full key (run_id, episode_id, t_flat): ordering by t_flat +
      // episode_id alone ties whenever two strategies or runs record the same
      // episode (3,439 such pairs on 2026-12-07), and OFFSET paging over ties
      // silently drops or repeats rows at page boundaries (a 12-05 LYNUSDT
      // episode went missing).
      .order("t_flat", { ascending: true })
      .order("episode_id", { ascending: true })
      .order("run_id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (e) {
      console.error("[paper] jfm_observe:", e);
      error = e.message;
      break;
    }
    const batch = (data ?? []) as PaperEpisode[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return { rows, error };
}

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
    .select("run_id, strategy_id, start_time, end_time, initial_capital")
    .in("strategy_id", [...nameOf.keys()])
    .eq("mode", "live");
  if (runsError) {
    console.error("[paper] live runs:", runsError);
    return { trades: [] as LiveJfmTrade[], capital: [] as LiveCapital[], error: runsError.message };
  }
  // Each run's span and capital (start_time can be null while the engine creates it).
  const capital: LiveCapital[] = (runs ?? [])
    .filter((r) => r.start_time)
    .map((r) => ({
      runId: r.run_id,
      strategy: nameOf.get(r.strategy_id) ?? "Unknown",
      fromMs: Date.parse(r.start_time as string),
      toMs: r.end_time ? Date.parse(r.end_time) : null,
      capital: Number(r.initial_capital) || 0,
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
  const [{ rows, error }, live, share] = await Promise.all([
    loadEpisodes(supabase),
    loadLiveTrades(supabase),
    // Live amounts are the viewer's share (lib/share.ts); paper is not an account anyone owns.
    loadShareSchedule(supabase, user?.id),
  ]);
  return <PaperContent episodes={rows} error={error} live={live.trades} liveCapital={live.capital} liveError={live.error} share={share} />;
}
