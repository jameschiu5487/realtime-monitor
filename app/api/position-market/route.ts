import { NextRequest, NextResponse } from "next/server";

/**
 * Market data around one position, for the position detail panel
 * (components/trades/position-detail.tsx): close prices and funding
 * settlements of one perp over [start, end] (epoch ms).
 *
 * Only the venues the live strategies trade (binance, bybit, zoomex); the
 * opportunity routes walk back from now, which can't reach an old position in
 * one request. The candle size is picked so the span fits one request
 * (≤ 1000 candles). Funding is every settlement in the span with its settled
 * rate (a fraction, e.g. -0.0075).
 */

export const runtime = "edge";
// Exchanges geo-block some regions; same regions as the other market routes.
export const preferredRegion = ["sin1", "hkg1", "kix1"];

const INTERVALS = [1, 3, 5, 15, 30, 60, 120, 240, 360, 720] as const;
const MAX_CANDLES = 1000;

type Venue = "binance" | "bybit" | "zoomex";
const BYBIT_BASE: Record<"bybit" | "zoomex", string> = {
  bybit: "https://api.bybit.com/v5/market",
  zoomex: "https://openapi.zoomex.com/cloud/trade/v3/market",
};

function pickInterval(spanMs: number): number {
  const minutes = spanMs / 60_000;
  return INTERVALS.find((i) => minutes / i <= MAX_CANDLES) ?? INTERVALS[INTERVALS.length - 1];
}

async function json(url: string): Promise<unknown> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function klines(venue: Venue, symbol: string, start: number, end: number, interval: number): Promise<[number, number][]> {
  if (venue === "binance") {
    const iv = interval < 60 ? `${interval}m` : `${interval / 60}h`;
    const rows = (await json(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${iv}&startTime=${start}&endTime=${end}&limit=1500`
    )) as (string | number)[][];
    return rows.map((k) => [Number(k[0]), Number(k[4])]);
  }
  const data = (await json(
    `${BYBIT_BASE[venue]}/kline?category=linear&symbol=${symbol}&interval=${interval}&start=${start}&end=${end}&limit=${MAX_CANDLES}`
  )) as { retCode: number; result?: { list?: string[][] } };
  if (data.retCode !== 0) return [];
  // Bybit-style lists are newest first.
  return (data.result?.list ?? []).map((k): [number, number] => [Number(k[0]), Number(k[4])]).sort((a, b) => a[0] - b[0]);
}

async function funding(venue: Venue, symbol: string, start: number, end: number): Promise<[number, number][]> {
  if (venue === "binance") {
    const rows = (await json(
      `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&startTime=${start}&endTime=${end}&limit=1000`
    )) as { fundingTime: number; fundingRate: string }[];
    return rows.map((r) => [Number(r.fundingTime), Number(r.fundingRate)]);
  }
  const data = (await json(
    `${BYBIT_BASE[venue]}/funding/history?category=linear&symbol=${symbol}&startTime=${start}&endTime=${end}&limit=200`
  )) as { retCode: number; result?: { list?: { fundingRateTimestamp: string; fundingRate: string }[] } };
  if (data.retCode !== 0) return [];
  return (data.result?.list ?? [])
    .map((r): [number, number] => [Number(r.fundingRateTimestamp), Number(r.fundingRate)])
    .sort((a, b) => a[0] - b[0]);
}

export async function GET(request: NextRequest) {
  const p = request.nextUrl.searchParams;
  const venue = (p.get("exchange") ?? "").toLowerCase() as Venue;
  const symbol = (p.get("symbol") ?? "").toUpperCase();
  const start = Number(p.get("start"));
  const end = Number(p.get("end"));
  if (!["binance", "bybit", "zoomex"].includes(venue)) {
    return NextResponse.json({ error: "exchange must be binance, bybit or zoomex" }, { status: 400 });
  }
  if (!/^[A-Z0-9]{2,30}$/.test(symbol) || !(start > 0) || !(end > start)) {
    return NextResponse.json({ error: "bad symbol / start / end" }, { status: 400 });
  }
  const interval = pickInterval(end - start);
  const [k, f] = await Promise.allSettled([klines(venue, symbol, start, end, interval), funding(venue, symbol, start, end)]);
  return NextResponse.json({
    interval,
    klines: k.status === "fulfilled" ? k.value : [],
    funding: f.status === "fulfilled" ? f.value : [],
    errors: [k, f].filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)),
  });
}
