import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Each run's actual equity when it started: the total_equity of its first
 * equity_curve row. Return % uses this rather than strategy_runs.initial_capital,
 * which is the engine's configured size and can be several % off the money
 * really in the account (Super_Newtonz runs are all set to 20,000 but started
 * between 19,145 and 20,291). Runs with no equity rows are left out; callers
 * fall back to initial_capital.
 */
export async function runStartEquity(supabase: SupabaseClient, runIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  await Promise.all(
    runIds.map(async (runId) => {
      const { data, error } = await supabase
        .from("equity_curve")
        .select("total_equity")
        .eq("run_id", runId)
        .order("ts", { ascending: true })
        .limit(1);
      if (error) {
        console.error("[run-start-equity]", runId, error);
        return;
      }
      const v = Number(data?.[0]?.total_equity);
      if (Number.isFinite(v) && v > 0) out.set(runId, v);
    })
  );
  return out;
}

/**
 * The base for a run's return %: its equity at start, unless that is much more
 * than the run's own size. A book on a shared account reports the whole
 * account's equity — Jump Fade Maker 30s is a 400 U book (~15 U positions) on
 * zoomex_1 at ~5,858 — and dividing by that shrank its returns ~15×; then
 * initial_capital is the book's money. Start equity below initial_capital is
 * the real money behind a larger configured size (Jump Fade Maker: 20,000 set,
 * ~10,150 in the account; Super_Newtonz: 20,000 set, 19,145–20,291 real), so
 * it is used.
 */
export function returnBase(initialCapital: number, startEquity: number | undefined, startUsd?: number | null): number {
  // The engine's own configured book size, when the config carries one, is the
  // base (user's rule, 2026-12-08): params.capital.start_usd on Jump Fade /
  // Lagrange books, params.strategy.total_capital on Super_Newtonz (60,000;
  // its params.capital is 20,000 at 3x default leverage). Callers pass
  // whichever the run has.
  if (startUsd != null && startUsd > 0) return startUsd;
  if (startEquity == null) return initialCapital;
  if (!(initialCapital > 0)) return startEquity;
  return startEquity <= initialCapital * 1.25 ? startEquity : initialCapital;
}
