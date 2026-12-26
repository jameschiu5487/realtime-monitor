"use client";

import { usePaperEpisodes } from "@/lib/hooks/use-paper-episodes";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { cn } from "@/lib/utils";
import { formatDateTime, taipeiDayKey, TZ_LABEL } from "@/lib/time";
import type { ShareSchedule } from "@/lib/share";
import { bestPaperStrategy, inSpans, liveWindow, PaperVsLive, parseLive, type LiveCapital, type LiveJfmTrade } from "@/components/paper/paper-vs-live";

/** One jfm_observe row: a finished jump-fade episode with simulated fills. PnL in USDT, combined_trades signs. */
export interface PaperEpisode {
  run_id: string;
  /** Strategy version (jump_fade_maker_v1, _v2, …); params differ between them. */
  strategy: string | null;
  episode_id: string;
  venue: string;
  symbol: string;
  side: string | null;
  /** Signal time, epoch ms. */
  t_sig: number;
  /** Entry price. */
  e: number | null;
  qty_filled: number;
  qty_kept: number;
  fill_minute: number | null;
  exit_reason: string | null;
  exit_vwap: number | null;
  /** Flat time, epoch ms. */
  t_flat: number;
  dup: boolean;
  roundtrip: boolean;
  straggler: boolean;
  flat_reason: string;
  price_pnl: number;
  commission_fee: number;
  total_pnl: number;
  /** params.size_frac: each position's share of the account (null on v1 rows). */
  size_frac: string | number | null;
}

const AUTO_REFRESH_MS = 5 * 60 * 1000;
/** Fallback account size when a strategy's can't be derived (user, 2026-10-21). */
const FALLBACK_CAPITAL = 10_000;
/** size_frac when params don't carry it (v1); every later version runs 0.05. */
const DEFAULT_SIZE_FRAC = 0.05;
const POS = "#34d399";
const NEG = "#f87171";

const usd = (v: number | null | undefined, d = 2) =>
  v == null || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(d)}`;
const tone = (v: number | null | undefined) =>
  v == null ? "text-muted-foreground" : v > 0 ? "text-emerald-500" : v < 0 ? "text-red-500" : "";
const signedPct = (v: number, d: number) => `${v > 0 ? "+" : ""}${v.toFixed(d)}%`;
const fmt = (ms: number) => formatDateTime(ms, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** A parsed jfm_observe row (numbers as numbers, plus entry notional). */
type PaperRow = Omit<PaperEpisode, "e" | "exit_vwap"> & {
  e: number | null;
  exit_vwap: number | null;
  notional: number | null;
  /** Why the row is left out of every figure, when its PnL can't be trusted. */
  invalid: string | null;
};

/**
 * A "residual" flatten with no exit price: jfm-checkpoint values the residual
 * at 0, so its price_pnl is −qty × entry (seen 2026-11-09: CSOPSAMSUNG2LUSDT,
 * −0.7 × 4.59 = −3.213 U on a 3.67 U position, −8,768 bp, which dragged Σ bp
 * down by ~9,000). Such rows are left out of the stats, curves and PTA.
 */
function invalidReason(r: Pick<PaperEpisode, "flat_reason" | "exit_vwap">): string | null {
  return r.flat_reason === "residual" && r.exit_vwap == null ? "residual flatten with no exit price" : null;
}

/**
 * Each strategy's paper account size. jfm_observe doesn't record it, so it is
 * derived: the largest entry fill is one full slot, size_frac of the account
 * (v1 200 U → 4,000; v2 500 → 10,000; v3/v4 2,500 → 50,000; confirmed by the
 * user 2026-11-05). Live works the same way: 10,000 U × 0.05 = 500 U max.
 */
function strategyCapitals(rows: PaperRow[]): Map<string, number> {
  const maxFill = new Map<string, number>();
  const frac = new Map<string, number>();
  for (const r of rows) {
    const k = strategyOf(r);
    if (r.e != null) maxFill.set(k, Math.max(maxFill.get(k) ?? 0, Math.abs(r.qty_filled * r.e)));
    const f = Number(r.size_frac);
    if (r.size_frac != null && f > 0) frac.set(k, f);
  }
  const out = new Map<string, number>();
  for (const [k, m] of maxFill) {
    const cap = Math.round(m / (frac.get(k) ?? DEFAULT_SIZE_FRAC) / 100) * 100;
    out.set(k, cap > 0 ? cap : FALLBACK_CAPITAL);
  }
  return out;
}

/**
 * A strategy's paper account size at a time. It can change without the params
 * saying so: jump_fade_maker_sec_b30k8 went 50,000 → 5,000 on 2026-12-23 (max
 * fill 2,500 → 250, params unchanged), and a fixed size made its later returns
 * ~10× too small. So: the largest fill in the 24 h from t on ÷ size_frac — a
 * forward window, since a cut shows only as fills stopping being large. Near
 * the end of the data, where that window is short, the data's last 24 h count
 * (not the 24 h before t, which reaches back past a cut).
 */
const CAPITAL_WINDOW_MS = 24 * 3600_000;
function strategyCapitalAt(rows: PaperRow[], fallback: Map<string, number>) {
  const fills = new Map<string, { t: number; n: number }[]>();
  const frac = new Map<string, number>();
  for (const r of rows) {
    const k = strategyOf(r);
    if (r.e != null) {
      const arr = fills.get(k) ?? [];
      arr.push({ t: r.t_sig, n: Math.abs(r.qty_filled * r.e) });
      fills.set(k, arr);
    }
    const f = Number(r.size_frac);
    if (r.size_frac != null && f > 0) frac.set(k, f);
  }
  for (const arr of fills.values()) arr.sort((a, b) => a.t - b.t);
  const lowerBound = (arr: { t: number }[], t: number) => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const memo = new Map<string, number>();
  return (k: string, t: number): number => {
    const key = `${k}|${t}`;
    const hit = memo.get(key);
    if (hit != null) return hit;
    const arr = fills.get(k);
    let out = fallback.get(k) ?? FALLBACK_CAPITAL;
    if (arr && arr.length) {
      const last = arr[arr.length - 1].t;
      const from = Math.min(t, last - CAPITAL_WINDOW_MS);
      let m = 0;
      for (let i = lowerBound(arr, from); i < arr.length && arr[i].t <= t + CAPITAL_WINDOW_MS; i++) m = Math.max(m, arr[i].n);
      const cap = Math.round(m / (frac.get(k) ?? DEFAULT_SIZE_FRAC) / 100) * 100;
      if (cap > 0) out = cap;
    }
    memo.set(key, out);
    return out;
  };
}

/** A selection's capital: one account per (strategy, venue) it trades on. */
function accountCapital(rows: PaperRow[], capitalAt: (k: string, t: number) => number): (t: number) => number {
  const accounts = [...new Set(rows.map((r) => `${strategyOf(r)}|${r.venue}`))].map((a) => a.split("|")[0]);
  return (t) => accounts.reduce((sum, k) => sum + capitalAt(k, t), 0) || FALLBACK_CAPITAL;
}

/** One line on the page: a strategy, a venue and a run, each "all" or a value. */
interface Selection {
  strategy: string;
  venue: string;
  run: string;
}

const strategyOf = (r: { strategy: string | null }) => r.strategy ?? "unknown";

/** Strategies, the one that traded last first. */
function strategyOrder(rows: PaperRow[]): string[] {
  const last = new Map<string, number>();
  for (const r of rows) last.set(strategyOf(r), Math.max(last.get(strategyOf(r)) ?? 0, r.t_flat));
  return [...last.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

/**
 * A selection made valid against the data: a strategy, venue or run that no
 * longer fits (the strategy changed under it) falls back to "all", and the
 * venues and runs it can choose from are listed with it.
 */
function resolve(rows: PaperRow[], strategies: string[], sel: Selection) {
  const strategy = sel.strategy === "all" || strategies.includes(sel.strategy) ? sel.strategy : strategies[0] ?? "all";
  const inStrategy = rows.filter((r) => strategy === "all" || strategyOf(r) === strategy);
  // Each venue is its own paper account.
  const venues = [...new Set(inStrategy.map((r) => r.venue))].sort();
  const venue = sel.venue !== "all" && venues.includes(sel.venue) ? sel.venue : "all";
  const venueOf = new Map<string, string>();
  for (const r of inStrategy) if (venue === "all" || r.venue === venue) venueOf.set(r.run_id, r.venue);
  const runs = [...venueOf.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([id, v]) => ({ id, venue: v }));
  const run = sel.run !== "all" && venueOf.has(sel.run) ? sel.run : "all";
  return { sel: { strategy, venue, run }, venues, runs };
}

function select(rows: PaperRow[], sel: Selection, hideDup: boolean): PaperRow[] {
  return rows.filter(
    (r) =>
      (sel.strategy === "all" || strategyOf(r) === sel.strategy) &&
      (sel.venue === "all" || r.venue === sel.venue) &&
      (sel.run === "all" || r.run_id === sel.run) &&
      // Duplicates are the same episode recorded twice; counting them would double its P&L.
      (!hideDup || !r.dup) &&
      // Rows with untrustworthy PnL never count (invalidReason).
      !r.invalid
  );
}

function selectionLabel(sel: Selection): string {
  return [
    sel.strategy === "all" ? "all strategies" : sel.strategy,
    sel.venue === "all" ? "all venues" : sel.venue,
    sel.run === "all" ? null : sel.run.replace(/^observe-/, ""),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Return % adds each episode's PnL over the selection's capital at its signal,
 * so a paper account resized mid-way (strategyCapitalAt) doesn't shrink or
 * inflate the episodes on the other side of the change.
 */
function computeStats(shown: PaperRow[], capitalAt: (t: number) => number) {
  const n = shown.length;
  const total = shown.reduce((a, r) => a + r.total_pnl, 0);
  const fees = shown.reduce((a, r) => a + r.commission_fee, 0);
  const wins = shown.filter((r) => r.total_pnl > 0).length;
  let cum = 0;
  let peak = 0;
  let maxDd = 0;
  let pct = 0;
  let peakPct = 0;
  let maxDdPct = 0;
  const caps: number[] = [];
  const curve = [...shown]
    .sort((a, b) => a.t_flat - b.t_flat)
    .map((r) => {
      const cap = capitalAt(r.t_sig);
      if (caps.at(-1) !== cap) caps.push(cap);
      cum += r.total_pnl;
      pct += (100 * r.total_pnl) / cap;
      peak = Math.max(peak, cum);
      maxDd = Math.max(maxDd, peak - cum);
      peakPct = Math.max(peakPct, pct);
      maxDdPct = Math.max(maxDdPct, peakPct - pct);
      return { ts: r.t_flat, cum, pct };
    });
  const capital = caps.at(-1) ?? capitalAt(Date.now());
  // The account sizes the selection ran on, in order, e.g. "50,000 → 5,000".
  const capLabel = (caps.length ? [...new Set(caps)] : [capital]).map((c) => c.toLocaleString("en-US")).join(" → ");
  const byDay = new Map<string, number>();
  for (const r of shown) byDay.set(taipeiDayKey(r.t_flat), (byDay.get(taipeiDayKey(r.t_flat)) ?? 0) + r.total_pnl);
  const daily = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, pnl]) => ({ day, pnl }));
  const byReason = new Map<string, { n: number; pnl: number }>();
  for (const r of shown) {
    const k = r.exit_reason ?? r.flat_reason;
    const e = byReason.get(k) ?? { n: 0, pnl: 0 };
    e.n++;
    e.pnl += r.total_pnl;
    byReason.set(k, e);
  }
  const notional = shown.reduce((a, r) => a + (r.notional ?? 0), 0);
  return { capital, capLabel, retPct: pct, maxDdPct, n, total, fees, notional, winRate: n ? wins / n : null, perTrade: n ? total / n : null, maxDd, curve, daily, byReason: [...byReason.entries()] };
}
type PaperStats = ReturnType<typeof computeStats>;

/** A blue, B yellow, and in combine mode A + B in violet. */
const COMPARE_COLORS = { a: "#3b82f6", b: "#eab308" } as const;
const COMBINED_COLOR = "#a78bfa";
const rowKey = (r: { run_id: string; episode_id: string; t_flat: number }) => `${r.run_id}|${r.episode_id}|${r.t_flat}`;

export function PaperContent({
  live,
  liveCapital,
  liveError,
  share,
}: {
  live: LiveJfmTrade[];
  liveCapital: LiveCapital[];
  liveError: string | null;
  share: ShareSchedule;
}) {
  // Episodes load in the browser, cached in IndexedDB; only new rows are fetched.
  const { rows: episodes, loading, syncing, error } = usePaperEpisodes();
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), AUTO_REFRESH_MS);
    return () => clearInterval(id);
  }, [router]);

  // Numeric columns come back from PostgREST as strings.
  const rows = useMemo(
    () =>
      episodes.map((r) => ({
        ...r,
        t_sig: Number(r.t_sig),
        t_flat: Number(r.t_flat),
        fill_minute: r.fill_minute == null ? null : Number(r.fill_minute),
        e: r.e == null ? null : Number(r.e),
        exit_vwap: r.exit_vwap == null ? null : Number(r.exit_vwap),
        qty_kept: Number(r.qty_kept),
        qty_filled: Number(r.qty_filled),
        // Entry notional of everything filled. Not qty_kept: total_pnl includes
        // the trimmed part's PnL, so dividing by the kept part alone overstated
        // the bp of every trimmed episode (v4 vs live Maker, 11-28 run: −31.7 bp
        // read, −40.2 bp real; ROBOUSDT +530 bp read, +301 real).
        notional: r.e == null ? null : Math.abs(Number(r.qty_filled) * Number(r.e)),
        invalid: invalidReason(r),
        price_pnl: Number(r.price_pnl),
        commission_fee: Number(r.commission_fee),
        total_pnl: Number(r.total_pnl),
      })),
    [episodes]
  );

  // Strategy versions run different params and each venue is its own paper
  // account. Both modes pick two selections, A and B: combine adds them up
  // (plus their own lines), compare puts them side by side.
  const strategies = useMemo(() => strategyOrder(rows), [rows]);
  const [mode, setMode] = useState<"solo" | "combine" | "compare" | "pta">("combine");
  // Solo: just A, with combine's stats, tables and charts.
  const solo = mode === "solo";
  const [hideDup, setHideDup] = useState(true);
  const [selA, setSelA] = useState<Selection | null>(null);
  const [selB, setSelB] = useState<Selection | null>(null);
  // Defaults: the newest strategy; to compare, its first two venues if it has
  // two, else it against the previous strategy.
  const defaults = useMemo(() => {
    const newest = strategies[0] ?? "all";
    const venues = resolve(rows, strategies, { strategy: newest, venue: "all", run: "all" }).venues;
    const a: Selection = { strategy: newest, venue: venues[0] ?? "all", run: "all" };
    const b: Selection =
      venues.length > 1
        ? { strategy: newest, venue: venues[1], run: "all" }
        : { strategy: strategies[1] ?? newest, venue: "all", run: "all" };
    return { a, b };
  }, [rows, strategies]);
  const lineA = useMemo(() => resolve(rows, strategies, selA ?? defaults.a), [rows, strategies, selA, defaults]);
  const lineB = useMemo(() => resolve(rows, strategies, selB ?? defaults.b), [rows, strategies, selB, defaults]);

  // PTA: one paper selection against one live run of a Lagrange book (default
  // the book and run that traded last); the window is that run's span. Paper
  // default: the strategy whose episodes match the most of its positions.
  const tradedRuns = useMemo(() => {
    const n = new Map<string, number>();
    for (const t of live) n.set(t.run_id, (n.get(t.run_id) ?? 0) + 1);
    return liveCapital.filter((r) => n.has(r.runId)).map((r) => ({ ...r, trades: n.get(r.runId) ?? 0 })).reverse();
  }, [live, liveCapital]);
  const liveStrategies = useMemo(() => [...new Set(tradedRuns.map((r) => r.strategy))], [tradedRuns]);
  const [liveStrategySel, setLiveStrategySel] = useState<string | null>(null);
  const liveStrategy = liveStrategySel && liveStrategies.includes(liveStrategySel) ? liveStrategySel : liveStrategies[0] ?? null;
  const liveRuns = useMemo(() => tradedRuns.filter((r) => r.strategy === liveStrategy), [tradedRuns, liveStrategy]);
  // Everything below sees only the chosen book's runs and trades.
  const bookCapital = useMemo(() => liveCapital.filter((r) => r.strategy === liveStrategy), [liveCapital, liveStrategy]);
  const bookLive = useMemo(() => {
    const ids = new Set(bookCapital.map((r) => r.runId));
    return live.filter((t) => ids.has(t.run_id));
  }, [live, bookCapital]);
  // Several runs can be chosen; default the newest. Ids from another book are dropped.
  const [liveRunSel, setLiveRun] = useState<string[] | null>(null);
  const liveRun = useMemo(() => {
    const valid = (liveRunSel ?? []).filter((id) => liveRuns.some((r) => r.runId === id));
    return valid.length > 0 ? valid : liveRuns[0] ? [liveRuns[0].runId] : [];
  }, [liveRunSel, liveRuns]);
  const toggleLiveRun = (id: string) =>
    setLiveRun(liveRun.includes(id) ? (liveRun.length > 1 ? liveRun.filter((x) => x !== id) : liveRun) : [...liveRun, id]);
  const allLiveRuns = liveRuns.length > 0 && liveRun.length === liveRuns.length;
  const [selP, setSelP] = useState<Selection | null>(null);
  const defaultP = useMemo<Selection>(() => {
    let best: string | null = null;
    const win = liveWindow(bookCapital, liveRun);
    if (mode === "pta" && win) {
      const runTrades = bookLive.filter((t) => liveRun.includes(t.run_id));
      best = bestPaperStrategy(rows.filter((r) => inSpans(r.t_sig, win.spans)), parseLive(runTrades, share));
    }
    return { strategy: best ?? strategies[0] ?? "all", venue: "all", run: "all" };
  }, [mode, rows, bookLive, bookCapital, liveRun, share, strategies]);
  const lineP = useMemo(() => resolve(rows, strategies, selP ?? defaultP), [rows, strategies, selP, defaultP]);
  const rowsP = useMemo(() => (mode === "pta" ? select(rows, lineP.sel, hideDup) : []), [mode, rows, lineP.sel, hideDup]);

  const allA = useMemo(() => select(rows, lineA.sel, hideDup), [rows, lineA.sel, hideDup]);
  const allB = useMemo(() => select(rows, lineB.sel, hideDup), [rows, lineB.sel, hideDup]);
  // Compare starts both at the later of their first signals, so neither gets
  // a head start; the earlier episodes are left out of every compare figure.
  const compareStart = useMemo(() => {
    if (mode !== "compare" || allA.length === 0 || allB.length === 0) return null;
    const first = (rs: PaperRow[]) => Math.min(...rs.map((r) => r.t_sig));
    return Math.max(first(allA), first(allB));
  }, [mode, allA, allB]);
  const rowsA = useMemo(() => (compareStart == null ? allA : allA.filter((r) => r.t_sig >= compareStart)), [allA, compareStart]);
  const rowsB = useMemo(() => (compareStart == null ? allB : allB.filter((r) => r.t_sig >= compareStart)), [allB, compareStart]);
  const capitals = useMemo(() => strategyCapitals(rows), [rows]);
  const capitalAt = useMemo(() => strategyCapitalAt(rows, capitals), [rows, capitals]);
  const statsA = useMemo(() => computeStats(rowsA, accountCapital(rowsA, capitalAt)), [rowsA, capitalAt]);
  const statsB = useMemo(() => computeStats(rowsB, accountCapital(rowsB, capitalAt)), [rowsB, capitalAt]);
  // A + B as a union, so an episode in both selections is counted once. Each
  // selection is its own 10,000 U account unless one contains the other.
  const combined = useMemo(() => {
    if (solo) return { rows: rowsA, capital: accountCapital(rowsA, capitalAt), tag: (): string => "A" };
    const inA = new Set(rowsA.map(rowKey));
    const inB = new Set(rowsB.map(rowKey));
    const union = [...rowsA, ...rowsB.filter((r) => !inA.has(rowKey(r)))];
    const tag = (r: PaperRow) => (inA.has(rowKey(r)) && inB.has(rowKey(r)) ? "A+B" : inA.has(rowKey(r)) ? "A" : "B");
    return { rows: union, capital: accountCapital(union, capitalAt), tag };
  }, [rowsA, rowsB, capitalAt, solo]);
  const shown = combined.rows;
  const stats = useMemo(() => computeStats(shown, combined.capital), [shown, combined.capital]);
  const capital = stats.capLabel;

  // Both curves on one timeline, each carried forward between its own trades.
  const compareCurve = useMemo(() => {
    const at = (st: PaperStats) => new Map(st.curve.map((p) => [p.ts, p]));
    const ma = at(statsA);
    const mb = at(statsB);
    const mc = at(stats);
    let ca = 0;
    let cb = 0;
    let cc = 0;
    let pa = 0;
    let pb = 0;
    let pc = 0;
    // Solo plots A alone, so B's episodes must not stretch the timeline.
    const times = [...new Set([...ma.keys(), ...(solo ? [] : mb.keys())])].sort((x, y) => x - y);
    // Every line starts from 0, a minute before the first episode closes.
    const origin = times.length ? [{ ts: times[0] - 60_000, a: 0, b: 0, c: 0, aPct: 0, bPct: 0, cPct: 0 }] : [];
    return [
      ...origin,
      ...times.map((ts) => {
        ca = ma.get(ts)?.cum ?? ca;
        cb = mb.get(ts)?.cum ?? cb;
        cc = mc.get(ts)?.cum ?? cc;
        pa = ma.get(ts)?.pct ?? pa;
        pb = mb.get(ts)?.pct ?? pb;
        pc = mc.get(ts)?.pct ?? pc;
        return {
          ts,
          a: ca,
          b: cb,
          c: cc,
          aPct: pa,
          bPct: pb,
          cPct: pc,
        };
      }),
    ];
  }, [statsA, statsB, stats, solo]);
  const compareDaily = useMemo(() => {
    const days = new Map<string, { day: string; a: number; b: number }>();
    for (const d of statsA.daily) days.set(d.day, { day: d.day, a: d.pnl, b: 0 });
    for (const d of statsB.daily) days.set(d.day, { ...(days.get(d.day) ?? { day: d.day, a: 0, b: 0 }), b: d.pnl });
    return [...days.values()].sort((x, y) => x.day.localeCompare(y.day));
  }, [statsA, statsB]);

  const [unit, setUnit] = useState<"usd" | "pct">("pct");
  const table = useMemo(() => [...shown].sort((a, b) => b.t_flat - a.t_flat), [shown]);

  return (
    <div className="space-y-4 sm:space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Paper</h1>
        <p className="text-sm text-muted-foreground">
          Jump-fade observe mode (jfm_observe): finished episodes with simulated fills. Times {TZ_LABEL}.
        </p>
      </div>

      {error && <p className="text-sm text-red-500">Failed to load jfm_observe: {error}</p>}
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading episodes… (the first visit reads everything; later visits only fetch new ones)</p>
      ) : (
        syncing && <p className="text-xs text-muted-foreground">Fetching new episodes…</p>
      )}

      <div className="flex flex-wrap items-center gap-1">
        {(["solo", "combine", "compare", "pta"] as const).map((m) => (
          <Button key={m} size="sm" variant={m === mode ? "default" : "outline"} className="h-7 px-3 text-xs" onClick={() => setMode(m)}>
            {m === "solo" ? "Solo" : m === "combine" ? "Combine" : m === "compare" ? "Compare" : "PTA (vs live)"}
          </Button>
        ))}
        <Button size="sm" variant={hideDup ? "default" : "outline"} className="ml-2 h-7 px-2 text-xs" onClick={() => setHideDup((v) => !v)}>
          {hideDup ? "Duplicates hidden" : "Duplicates shown"}
        </Button>
      </div>

      {mode === "pta" ? (
        <>
          {liveError && <p className="text-sm text-red-500">Failed to load live trades: {liveError}</p>}
          <Card>
            <CardContent className="space-y-1 p-3">
              <div className="text-xs font-semibold" style={{ color: COMPARE_COLORS.a }}>Live · Lagrange</div>
              <div className="flex flex-wrap items-center gap-1">
                <span className="w-14 text-xs text-muted-foreground">Strategy</span>
                {liveStrategies.map((k) => (
                  <Button
                    key={k}
                    size="sm"
                    variant={k === liveStrategy ? "default" : "outline"}
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      setLiveStrategySel(k);
                      setLiveRun(null);
                      setSelP(null);
                    }}
                  >
                    {k}
                  </Button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <span className="w-14 text-xs text-muted-foreground">Run</span>
                {liveRuns.map((r) => (
                  <Button key={r.runId} size="sm" variant={liveRun.includes(r.runId) ? "default" : "outline"} className="h-7 px-2 text-xs" onClick={() => toggleLiveRun(r.runId)}>
                    {fmt(r.fromMs)} – {r.toMs == null ? "now" : fmt(r.toMs)} · {Math.round(r.capital).toLocaleString("en-US")} U · {r.trades}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant={allLiveRuns ? "default" : "outline"}
                  className="h-7 px-2 text-xs"
                  onClick={() => setLiveRun(allLiveRuns ? null : liveRuns.map((r) => r.runId))}
                >
                  All runs
                </Button>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="space-y-1 p-3">
              <div className="text-xs font-semibold" style={{ color: COMPARE_COLORS.b }}>Paper</div>
              <SelectionPicker strategies={strategies} resolved={lineP} onChange={setSelP} />
            </CardContent>
          </Card>
          <PaperVsLive paper={rowsP} live={bookLive} liveCapital={bookCapital} liveRun={liveRun} paperCapitalAt={capitalAt} share={share} paperLabel={selectionLabel(lineP.sel)} />
        </>
      ) : (
      <>
        <div className={cn("grid gap-3", !solo && "lg:grid-cols-2")}>
          <Card>
            <CardContent className="space-y-1 p-3">
              <div className="text-xs font-semibold" style={{ color: COMPARE_COLORS.a }}>{solo ? "Strategy" : "A"}</div>
              <SelectionPicker strategies={strategies} resolved={lineA} onChange={setSelA} />
            </CardContent>
          </Card>
          {!solo && (
          <Card>
            <CardContent className="space-y-1 p-3">
              <div className="text-xs font-semibold" style={{ color: COMPARE_COLORS.b }}>B</div>
              <SelectionPicker strategies={strategies} resolved={lineB} onChange={setSelB} />
            </CardContent>
          </Card>
          )}
        </div>

      {mode === "compare" && (
        <Card>
          <CardContent className="overflow-x-auto p-3">
            {compareStart != null && (
              <p className="mb-2 font-sans text-xs text-muted-foreground">
                Both from {fmt(compareStart)} {TZ_LABEL}, the later of A&apos;s and B&apos;s first signal; earlier episodes are left out.
              </p>
            )}
            <table className="w-full font-mono text-xs">
              <thead className="text-muted-foreground">
                <tr className="border-b">
                  {["", "Capital (U)", "Return", "Total PnL (U)", "Trades", "Win rate", "Per trade (U)", "Fees (U)", "Max DD", "Volume (U)"].map((h, i) => (
                    <th key={h} className={cn("whitespace-nowrap px-2 py-1.5 font-medium", i === 0 ? "text-left" : "text-right")}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {([["A", lineA.sel, statsA], ["B", lineB.sel, statsB]] as const).map(([k, sel, st]) => (
                  <tr key={k} className="border-b last:border-0">
                    <td className="whitespace-nowrap px-2 py-1.5 font-sans">
                      <span className="font-semibold" style={{ color: COMPARE_COLORS[k === "A" ? "a" : "b"] }}>{k}</span> {selectionLabel(sel)}
                    </td>
                    <td className="px-2 py-1.5 text-right">{st.capLabel}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(st.retPct))}>{signedPct(st.retPct, 2)}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(st.total))}>{usd(st.total)}</td>
                    <td className="px-2 py-1.5 text-right">{st.n}</td>
                    <td className="px-2 py-1.5 text-right">{st.winRate == null ? "—" : `${(st.winRate * 100).toFixed(1)}%`}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(st.perTrade))}>{usd(st.perTrade, 3)}</td>
                    <td className="px-2 py-1.5 text-right">{usd(st.fees)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right">{st.maxDd.toFixed(2)} U · {st.maxDdPct.toFixed(2)}%</td>
                    <td className="px-2 py-1.5 text-right">{Math.round(st.notional).toLocaleString("en-US")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {(mode === "combine" || solo) && (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
        <Stat label={`${solo ? "Return" : "A + B return"} (on ${capital} U)`} value={signedPct(stats.retPct, 2)} className={tone(stats.retPct)} />
        <Stat label="Total PnL (U)" value={usd(stats.total)} className={tone(stats.total)} />
        <Stat label="Trades" value={String(stats.n)} />
        <Stat label="Win rate" value={stats.winRate == null ? "—" : `${(stats.winRate * 100).toFixed(1)}%`} />
        <Stat label="Per trade (U)" value={usd(stats.perTrade, 3)} className={tone(stats.perTrade)} />
        <Stat label="Fees (U)" value={usd(stats.fees)} />
        <Stat label="Max DD" value={`${stats.maxDd.toFixed(2)} U · ${stats.maxDdPct.toFixed(2)}%`} />
        <Stat label="Volume (entry notional, U)" value={Math.round(stats.notional).toLocaleString("en-US")} />
      </div>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Cumulative PnL</CardTitle>
          <CardDescription className="text-xs">
            After fees, in flat-time order. Each strategy × venue is its own paper account, sized from its largest fill ÷
            size_frac{" "}
            {solo
              ? `(${statsA.capLabel} U).`
              : `(A ${statsA.capLabel} U, B ${statsB.capLabel} U). A + B (combine) counts an episode in both once, and its % is of ${capital} U.`}
            {" "}When an account was resized mid-way, Return % takes each episode over the size it ran on.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 px-2 sm:px-6">
          <div className="flex gap-1">
            {(["pct", "usd"] as const).map((u) => (
              <Button key={u} size="sm" variant={u === unit ? "default" : "outline"} className="h-7 px-2 text-xs" onClick={() => setUnit(u)}>
                {u === "pct" ? "Return %" : "USDT"}
              </Button>
            ))}
          </div>
          {compareCurve.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">No episodes.</p>
            ) : (
              <ChartContainer
                config={{
                  [unit === "pct" ? "aPct" : "a"]: { label: `A ${selectionLabel(lineA.sel)}`, color: COMPARE_COLORS.a },
                  ...(solo ? {} : { [unit === "pct" ? "bPct" : "b"]: { label: `B ${selectionLabel(lineB.sel)}`, color: COMPARE_COLORS.b } }),
                  ...(mode === "combine"
                    ? { [unit === "pct" ? "cPct" : "c"]: { label: `A + B (on ${capital} U)`, color: COMBINED_COLOR } }
                    : {}),
                }}
                className="aspect-auto h-[260px] w-full"
              >
                <LineChart data={compareCurve} margin={{ left: 4, right: 4, top: 8 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="ts" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={fmt} tickLine={false} axisLine={false} minTickGap={40} className="text-xs" />
                  <YAxis tickLine={false} axisLine={false} width={48} className="text-xs" tickFormatter={(v: number) => (unit === "pct" ? `${v.toFixed(2)}%` : `${v}`)} />
                  <ReferenceLine y={0} stroke="currentColor" opacity={0.3} />
                  <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => fmt(Number(p?.[0]?.payload?.ts))} />} />
                  <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />
                  {(solo ? (["a"] as const) : mode === "combine" ? (["a", "b", "c"] as const) : (["a", "b"] as const)).map((k) => (
                    <Line
                      key={k}
                      dataKey={unit === "pct" ? `${k}Pct` : k}
                      type="stepAfter"
                      stroke={k === "c" ? COMBINED_COLOR : COMPARE_COLORS[k]}
                      strokeWidth={k === "c" ? 2.5 : 1.5}
                      dot={false}
                      isAnimationActive={false}
                    />
                  ))}
                </LineChart>
              </ChartContainer>
            )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Daily PnL</CardTitle>
            <CardDescription className="text-xs">By flat time, {TZ_LABEL} days.</CardDescription>
          </CardHeader>
          <CardContent className="px-2 sm:px-6">
            {mode === "compare" ? (
              <ChartContainer
                config={{ a: { label: "A (U)", color: COMPARE_COLORS.a }, b: { label: "B (U)", color: COMPARE_COLORS.b } }}
                className="aspect-auto h-[200px] w-full"
              >
                <BarChart data={compareDaily} margin={{ left: 4, right: 4, top: 8 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} tickLine={false} axisLine={false} className="text-xs" />
                  <YAxis tickLine={false} axisLine={false} width={40} className="text-xs" />
                  <ReferenceLine y={0} stroke="currentColor" opacity={0.3} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Bar dataKey="a" fill={COMPARE_COLORS.a} radius={2} isAnimationActive={false} />
                  <Bar dataKey="b" fill={COMPARE_COLORS.b} radius={2} isAnimationActive={false} />
                </BarChart>
              </ChartContainer>
            ) : (
            <ChartContainer config={{ pnl: { label: "PnL (U)", color: POS } }} className="aspect-auto h-[200px] w-full">
              <BarChart data={stats.daily} margin={{ left: 4, right: 4, top: 8 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} tickLine={false} axisLine={false} className="text-xs" />
                <YAxis tickLine={false} axisLine={false} width={40} className="text-xs" />
                <ReferenceLine y={0} stroke="currentColor" opacity={0.3} />
                <ChartTooltip content={<ChartTooltipContent />} />
                <Bar dataKey="pnl" radius={2} isAnimationActive={false}>
                  {stats.daily.map((d) => (
                    <Cell key={d.day} fill={d.pnl >= 0 ? POS : NEG} />
                  ))}
                </Bar>
              </BarChart>
            </ChartContainer>
            )}
          </CardContent>
        </Card>
        {(mode === "combine" || solo) && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">By exit reason</CardTitle>
          </CardHeader>
          <CardContent>
            <table className="w-full font-mono text-xs">
              <thead className="text-muted-foreground">
                <tr className="border-b">
                  <th className="px-2 py-1.5 text-left font-medium">Reason</th>
                  <th className="px-2 py-1.5 text-right font-medium">Trades</th>
                  <th className="px-2 py-1.5 text-right font-medium">PnL (U)</th>
                  <th className="px-2 py-1.5 text-right font-medium">Per trade</th>
                </tr>
              </thead>
              <tbody>
                {stats.byReason.map(([k, v]) => (
                  <tr key={k} className="border-b last:border-0">
                    <td className="px-2 py-1.5 font-sans">{k}</td>
                    <td className="px-2 py-1.5 text-right">{v.n}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(v.pnl))}>{usd(v.pnl)}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(v.pnl))}>{usd(v.pnl / v.n, 3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
        )}
      </div>

      {(mode === "combine" || solo) && (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Trades</CardTitle>
          <CardDescription className="text-xs">{table.length} episodes, newest first.</CardDescription>
        </CardHeader>
        <CardContent className="px-2 sm:px-6">
          <div className="max-h-[480px] overflow-auto rounded-md border">
            <table className="w-full font-mono text-xs">
              <thead className="sticky top-0 z-10 bg-card text-muted-foreground">
                <tr className="border-b">
                  {["Line", "Signal", "Flat", "Symbol", "Side", "Entry", "Exit", "Qty", "Notional (U)", "Exit reason", "Price PnL", "Fee", "Total PnL", "Return on notional"].map((h, i) => (
                    <th key={h} className={cn("whitespace-nowrap px-2 py-1.5 font-medium", i < 5 || i === 9 ? "text-left" : "text-right", solo && i === 0 && "hidden")}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.map((r) => (
                  <tr key={rowKey(r)} className="border-b last:border-0">
                    <td className={cn("px-2 py-1.5 font-sans font-semibold", solo && "hidden")} style={{ color: combined.tag(r) === "B" ? COMPARE_COLORS.b : combined.tag(r) === "A" ? COMPARE_COLORS.a : COMBINED_COLOR }}>
                      {combined.tag(r)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5">{fmt(r.t_sig)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5">{fmt(r.t_flat)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5 font-sans">
                      {r.symbol}
                      {r.dup && <span className="text-amber-500"> · dup</span>}
                      {r.straggler && <span className="text-amber-500"> · straggler</span>}
                    </td>
                    <td className={cn("px-2 py-1.5 font-sans", r.side === "long" ? "text-emerald-500" : r.side === "short" ? "text-red-500" : "")}>{r.side ?? "—"}</td>
                    <td className="px-2 py-1.5 text-right">{r.e ?? "—"}</td>
                    <td className="px-2 py-1.5 text-right">{r.exit_vwap ?? "—"}</td>
                    <td className="px-2 py-1.5 text-right">{r.qty_kept}</td>
                    <td className="px-2 py-1.5 text-right">{r.notional == null ? "—" : r.notional.toFixed(2)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5 font-sans">{r.exit_reason ?? r.flat_reason}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(r.price_pnl))}>{usd(r.price_pnl, 3)}</td>
                    <td className="px-2 py-1.5 text-right">{usd(r.commission_fee, 3)}</td>
                    <td className={cn("px-2 py-1.5 text-right font-semibold", tone(r.total_pnl))}>{usd(r.total_pnl, 3)}</td>
                    <td className={cn("px-2 py-1.5 text-right", tone(r.total_pnl))}>
                      {r.notional ? `${usd((1e4 * r.total_pnl) / r.notional, 1)} bp` : "—"}
                    </td>
                  </tr>
                ))}
                {table.length === 0 && (
                  <tr>
                    <td colSpan={14} className="py-6 text-center text-muted-foreground">No episodes.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
      )}
      </>
      )}
    </div>
  );
}

/** Strategy / venue / run buttons for one selection. */
function SelectionPicker({
  strategies,
  resolved,
  onChange,
}: {
  strategies: string[];
  resolved: ReturnType<typeof resolve>;
  onChange: (sel: Selection) => void;
}) {
  const { sel, venues, runs } = resolved;
  const row = (label: string, items: { key: string; text: string }[], current: string, pick: (k: string) => void) => (
    <div className="flex flex-wrap items-center gap-1">
      <span className="w-14 text-xs text-muted-foreground">{label}</span>
      {items.map((it) => (
        <Button key={it.key} size="sm" variant={it.key === current ? "default" : "outline"} className="h-7 px-2 text-xs" onClick={() => pick(it.key)}>
          {it.text}
        </Button>
      ))}
    </div>
  );
  return (
    <div className="space-y-1">
      {row(
        "Strategy",
        [...strategies.map((k) => ({ key: k, text: k })), { key: "all", text: "All strategies" }],
        sel.strategy,
        (k) => onChange({ strategy: k, venue: "all", run: "all" })
      )}
      {row(
        "Venue",
        [{ key: "all", text: "All venues" }, ...venues.map((v) => ({ key: v, text: v }))],
        sel.venue,
        (v) => onChange({ ...sel, venue: v, run: "all" })
      )}
      {row(
        "Run",
        [{ key: "all", text: "All runs" }, ...runs.map((r) => ({ key: r.id, text: `${r.id.replace(/^observe-/, "")} · ${r.venue}` }))],
        sel.run,
        (r) => onChange({ ...sel, run: r })
      )}
    </div>
  );
}

function Stat({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className={cn("font-mono text-lg font-bold", className)}>{value}</div>
        <div className="text-[11px] text-muted-foreground">{label}</div>
      </CardContent>
    </Card>
  );
}
