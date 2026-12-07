"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { PaperEpisode } from "@/components/paper/paper-content";

/**
 * jfm_observe for /paper, read in the browser and kept in IndexedDB.
 *
 * The table is ~14k rows (24 MB) and only grows; reading it all on the server
 * held the page for the whole read. Now the page renders at once, the cached
 * rows show immediately, and only rows uploaded since the cache's newest
 * uploaded_at are fetched (jfm-checkpoint stamps uploaded_at on every write,
 * re-uploads included). Rows merge by the table's key (run_id, episode_id,
 * t_flat). Rows deleted upstream stay in the cache until it is rebuilt: bump
 * CACHE_VERSION, or call `rebuild`.
 */

const COLUMNS =
  "run_id, strategy, episode_id, venue, symbol, side, t_sig, e, qty_filled, qty_kept, fill_minute, exit_reason, exit_vwap, t_flat, dup, roundtrip, straggler, flat_reason, price_pnl, commission_fee, total_pnl, size_frac:params->>size_frac, uploaded_at";
/** Bump when COLUMNS or the row shape changes, so old caches are dropped. */
const CACHE_VERSION = 1;
const PAGE_SIZE = 1000;
/** Parallel page reads on a full load. */
const CONCURRENCY = 6;
const POLL_MS = 5 * 60 * 1000;

const DB_NAME = "paper-cache";
const STORE = "jfm_observe";
const CACHE_KEY = "rows";

type Row = PaperEpisode & { uploaded_at: string };
interface Cached {
  version: number;
  rows: Row[];
  /** Newest uploaded_at in `rows`. */
  maxUploadedAt: string | null;
}

const keyOf = (r: Pick<Row, "run_id" | "episode_id" | "t_flat">) => `${r.run_id}|${r.episode_id}|${r.t_flat}`;

// IndexedDB can be missing or throw (private mode, blocked storage); the page
// then just loads everything each time.
function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCache(): Promise<Cached | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(CACHE_KEY);
      req.onsuccess = () => {
        const v = req.result as Cached | undefined;
        resolve(v && v.version === CACHE_VERSION ? v : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCache(value: Cached): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    db.transaction(STORE, "readwrite").objectStore(STORE).put(value, CACHE_KEY);
  } catch {
    // Quota or blocked storage: the next visit loads in full.
  }
}

const maxUploaded = (rows: Row[]) =>
  rows.reduce<string | null>((m, r) => (m === null || r.uploaded_at > m ? r.uploaded_at : m), null);

export function usePaperEpisodes() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cacheRef = useRef<Cached | null>(null);
  const busy = useRef(false);

  /** Everything, pages read in parallel on the table's unique key. */
  const fullLoad = useCallback(async (): Promise<Row[]> => {
    const supabase = createClient();
    const { count, error: e } = await supabase.from("jfm_observe").select("run_id", { count: "exact", head: true });
    if (e) throw new Error(e.message);
    const pages = Math.ceil((count ?? 0) / PAGE_SIZE) + 1; // +1: rows added while reading
    const out: Row[][] = new Array(pages);
    let next = 0;
    const worker = async () => {
      while (next < pages) {
        const i = next++;
        const { data, error: pe } = await supabase
          .from("jfm_observe")
          .select(COLUMNS)
          // Unique order, or OFFSET paging drops/repeats rows at page edges.
          .order("run_id", { ascending: true })
          .order("episode_id", { ascending: true })
          .order("t_flat", { ascending: true })
          .range(i * PAGE_SIZE, i * PAGE_SIZE + PAGE_SIZE - 1);
        if (pe) throw new Error(pe.message);
        out[i] = (data ?? []) as unknown as Row[];
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // Dedupe: a row inserted mid-read can shift into the next page.
    const byKey = new Map<string, Row>();
    for (const r of out.flat()) byKey.set(keyOf(r), r);
    return [...byKey.values()];
  }, []);

  /** Rows uploaded at or after `since`, merged into `base` by key. */
  const diffLoad = useCallback(async (base: Row[], since: string): Promise<Row[]> => {
    const supabase = createClient();
    const fresh: Row[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error: e } = await supabase
        .from("jfm_observe")
        .select(COLUMNS)
        // gte, not gt: a batch shares one uploaded_at; repeats merge by key.
        .gte("uploaded_at", since)
        .order("uploaded_at", { ascending: true })
        .order("run_id", { ascending: true })
        .order("episode_id", { ascending: true })
        .order("t_flat", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (e) throw new Error(e.message);
      const batch = (data ?? []) as unknown as Row[];
      fresh.push(...batch);
      if (batch.length < PAGE_SIZE) break;
    }
    if (fresh.length === 0) return base;
    const byKey = new Map(base.map((r) => [keyOf(r), r]));
    for (const r of fresh) byKey.set(keyOf(r), r);
    return [...byKey.values()];
  }, []);

  const sync = useCallback(
    async (forceFull = false) => {
      if (busy.current) return;
      busy.current = true;
      setSyncing(true);
      try {
        const cached = forceFull ? null : cacheRef.current;
        const next = cached?.maxUploadedAt ? await diffLoad(cached.rows, cached.maxUploadedAt) : await fullLoad();
        if (next !== cached?.rows) {
          const value: Cached = { version: CACHE_VERSION, rows: next, maxUploadedAt: maxUploaded(next) };
          cacheRef.current = value;
          setRows(next);
          void writeCache(value);
        }
        setError(null);
      } catch (e) {
        console.error("[paper] jfm_observe:", e);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        busy.current = false;
        setSyncing(false);
        setLoading(false);
      }
    },
    [diffLoad, fullLoad]
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      const cached = await readCache();
      if (!alive) return;
      if (cached) {
        cacheRef.current = cached;
        setRows(cached.rows);
        setLoading(false);
      }
      await sync();
    })();
    const id = setInterval(() => void sync(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [sync]);

  return { rows, loading, syncing, error, rebuild: () => sync(true) };
}
