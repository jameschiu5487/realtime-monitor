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
