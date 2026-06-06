// Volatility Regime Engine
// Measures BTC 24H realized volatility → adjusts position size, max positions, SL

import { logger } from "./logger";

export type VolatilityRegime = "low" | "normal" | "high" | "extreme";

export interface VolatilityResult {
  regime:                 VolatilityRegime;
  realizedVol24h:         number;   // daily realized vol in %
  positionSizeMultiplier: number;   // 1.0 | 0.6 | 0.3
  maxPositionsReduction:  number;   // subtract from effective max
  slMultiplier:           number;   // widen SL in high vol
  reason:                 string;
  timestamp:              string;
}

interface Candle { open: number; high: number; low: number; close: number; volume: number; }

async function fetchBtcOHLCV1h(limit: number): Promise<Candle[]> {
  const url = `https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=60`;
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`Kraken ${res.status}`);
  const json = await res.json() as {
    error: string[];
    result: Record<string, [number, string, string, string, string, string, string, number][]>;
  };
  if (json.error?.length) throw new Error(`Kraken: ${json.error.join(", ")}`);
  const pair = Object.keys(json.result).find(k => k !== "last");
  if (!pair) throw new Error("No data");
  return json.result[pair]!.slice(-limit).map(c => ({
    open: parseFloat(c[1]), high: parseFloat(c[2]),
    low:  parseFloat(c[3]), close: parseFloat(c[4]), volume: parseFloat(c[6]),
  }));
}

// 24H realized vol = std-dev of 24 log-returns × sqrt(24) × 100 → daily %
function realizedVolatility(candles: Candle[]): number {
  if (candles.length < 2) return 0;
  const logRet = candles.slice(1).map((c, i) => Math.log(c.close / candles[i]!.close));
  const mean   = logRet.reduce((a, b) => a + b, 0) / logRet.length;
  const variance = logRet.reduce((a, r) => a + (r - mean) ** 2, 0) / logRet.length;
  return Math.sqrt(variance) * Math.sqrt(logRet.length) * 100;
}

const CACHE_MS = 5 * 60_000;
let cached:      VolatilityResult | null = null;
let fetchedAt:   number = 0;

export async function getVolatilityRegime(): Promise<VolatilityResult> {
  if (cached && Date.now() - fetchedAt < CACHE_MS) return cached;

  const candles = await fetchBtcOHLCV1h(26);  // 25 returns = 25H window
  const vol     = realizedVolatility(candles);

  let regime:                 VolatilityRegime;
  let positionSizeMultiplier: number;
  let maxPositionsReduction:  number;
  let slMultiplier:           number;
  let reason:                 string;

  if (vol >= 6) {
    regime = "extreme";
    positionSizeMultiplier = 0.3;
    maxPositionsReduction  = 2;
    slMultiplier           = 1.5;
    reason = `Aşırı volatilite: ${vol.toFixed(2)}% — pozisyon %70 azaltıldı, SL ×1.5`;
  } else if (vol >= 4) {
    regime = "high";
    positionSizeMultiplier = 0.6;
    maxPositionsReduction  = 1;
    slMultiplier           = 1.3;
    reason = `Yüksek volatilite: ${vol.toFixed(2)}% — pozisyon %40 azaltıldı, SL ×1.3`;
  } else if (vol >= 2) {
    regime = "normal";
    positionSizeMultiplier = 1.0;
    maxPositionsReduction  = 0;
    slMultiplier           = 1.0;
    reason = `Normal volatilite: ${vol.toFixed(2)}%`;
  } else {
    regime = "low";
    positionSizeMultiplier = 1.0;
    maxPositionsReduction  = 0;
    slMultiplier           = 0.9;
    reason = `Düşük volatilite: ${vol.toFixed(2)}% — normal boyutlama`;
  }

  logger.debug({ vol: vol.toFixed(2), regime }, "Volatility regime updated");

  cached    = { regime, realizedVol24h: vol, positionSizeMultiplier, maxPositionsReduction, slMultiplier, reason, timestamp: new Date().toISOString() };
  fetchedAt = Date.now();
  return cached;
}
