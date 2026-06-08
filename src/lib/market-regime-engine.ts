// Adaptive Market Regime Engine v2
// 4-mode system: NORMAL | CAUTION | DANGER | RECOVERY
// 45-minute cooldown prevents mode flickering (hysteresis)

import { logger } from "./logger";

export type MarketMode = "NORMAL" | "CAUTION" | "DANGER" | "RECOVERY";

export interface RegimeResult {
  mode:                   MarketMode;
  reason:                 string;
  budgetMultiplier:       number;  // 1.0 | 0.7 | 0.0 | 0.3
  maxPositions:           number;  // 3   | 1   | 0   | 2
  rsiThreshold:           number;  // max RSI for buys: 40 | 25 | 0 | 35
  volumeStrictness:       number;  // 1.0 | 1.3 | — | 1.1
  slMultiplier:           number;  // 1.0 | 1.0 | — | 1.2
  allowBuys:              boolean;
  adx4h:                  number;
  ema200_4h:              number;
  btcPrice:               number;
  btcDrop4h:              number;  // % 4 saatlik BTC fiyat değişimi (negatif = düşüş)
  inCooldown:             boolean;
  cooldownRemainingMin:   number;
  timestamp:              string;
}

interface Candle { open: number; high: number; low: number; close: number; volume: number; }

// ── Kraken fetch ────────────────────────────────────────────────────────────

async function fetchOHLCV(interval: number, limit: number): Promise<Candle[]> {
  const url = `https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=${interval}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`Kraken error ${res.status}`);
  const json = await res.json() as {
    error: string[];
    result: Record<string, [number, string, string, string, string, string, string, number][]>;
  };
  if (json.error?.length) throw new Error(`Kraken: ${json.error.join(", ")}`);
  const pair = Object.keys(json.result).find(k => k !== "last");
  if (!pair) throw new Error("No OHLCV data");
  return json.result[pair]!.slice(-limit).map(c => ({
    open: parseFloat(c[1]), high: parseFloat(c[2]),
    low:  parseFloat(c[3]), close: parseFloat(c[4]), volume: parseFloat(c[6]),
  }));
}

// ── Indicators ─────────────────────────────────────────────────────────────

function calculateEMA(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const ema: number[] = [];
  values.forEach((v, i) => {
    if (i === 0) ema.push(v);
    else ema.push(v * k + ema[i - 1]! * (1 - k));
  });
  return ema;
}

function calculateSMA(values: number[], period: number): number {
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

// Wilder smoothed ADX — industry-standard formula
function calculateADX(candles: Candle[], period = 14): { adx: number; plusDI: number; minusDI: number } {
  if (candles.length < period * 2 + 2) return { adx: 0, plusDI: 0, minusDI: 0 };

  const trs:      number[] = [];
  const plusDMs:  number[] = [];
  const minusDMs: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const cur  = candles[i]!;
    const prev = candles[i - 1]!;
    const upMove   = cur.high  - prev.high;
    const downMove = prev.low  - cur.low;
    trs.push(Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)));
    plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  // Wilder's running smoothing (not simple average)
  function wilderSmooth(arr: number[], p: number): number[] {
    const out: number[] = [];
    let sum = arr.slice(0, p).reduce((a, b) => a + b, 0);
    out.push(sum);
    for (let i = p; i < arr.length; i++) {
      sum = sum - sum / p + arr[i]!;
      out.push(sum);
    }
    return out;
  }

  const sTR   = wilderSmooth(trs,      period);
  const sPlus = wilderSmooth(plusDMs,  period);
  const sMinus= wilderSmooth(minusDMs, period);

  const dxArr: number[] = [];
  for (let i = 0; i < sTR.length; i++) {
    const tr14 = sTR[i]!;
    if (tr14 === 0) { dxArr.push(0); continue; }
    const pdi = (sPlus[i]!  / tr14) * 100;
    const mdi = (sMinus[i]! / tr14) * 100;
    dxArr.push(Math.abs(pdi - mdi) / ((pdi + mdi) || 1) * 100);
  }

  const adx    = calculateSMA(dxArr, period);
  const lastI  = sTR.length - 1;
  const trLast = sTR[lastI] ?? 1;
  return {
    adx,
    plusDI:  trLast > 0 ? (sPlus[lastI]!  / trLast) * 100 : 0,
    minusDI: trLast > 0 ? (sMinus[lastI]! / trLast) * 100 : 0,
  };
}

// RECOVERY condition helpers (1H)
function hasThreeClosesAboveEMA20(candles: Candle[]): boolean {
  if (candles.length < 25) return false;
  const closes  = candles.map(c => c.close);
  const ema20   = calculateEMA(closes, 20);
  const n       = candles.length;
  // Last 3 completed candles (exclude current)
  return [n - 4, n - 3, n - 2].every(i => i >= 0 && closes[i]! > ema20[i]!);
}

function isVolumeAboveAvg(candles: Candle[]): boolean {
  if (candles.length < 21) return false;
  const vols = candles.map(c => c.volume);
  const avg  = calculateSMA(vols.slice(0, -1), 20);
  return vols[vols.length - 1]! > avg;
}

function isMomentumPositive(candles: Candle[]): boolean {
  if (candles.length < 4) return false;
  const closes = candles.map(c => c.close);
  return closes[closes.length - 1]! > closes[closes.length - 4]!;
}

// ── Risk params per mode ────────────────────────────────────────────────────

function paramsFor(mode: MarketMode) {
  const table: Record<MarketMode, { budgetMultiplier: number; maxPositions: number; rsiThreshold: number; volumeStrictness: number; slMultiplier: number; allowBuys: boolean }> = {
    NORMAL:   { budgetMultiplier: 1.0, maxPositions: 12, rsiThreshold: 40, volumeStrictness: 1.0, slMultiplier: 1.0, allowBuys: true },
    CAUTION:  { budgetMultiplier: 0.7, maxPositions: 8, rsiThreshold: 53, volumeStrictness: 1.1, slMultiplier: 1.0, allowBuys: true },
    DANGER:   { budgetMultiplier: 0.35, maxPositions: 1, rsiThreshold: 40, volumeStrictness: 1.2, slMultiplier: 1.0, allowBuys: true },
    RECOVERY: { budgetMultiplier: 0.3, maxPositions: 5, rsiThreshold: 35, volumeStrictness: 1.1, slMultiplier: 1.2, allowBuys: true },
  };
  return table[mode];
}

// ── Cooldown / hysteresis ───────────────────────────────────────────────────

const COOLDOWN_MS = 45 * 60_000;
const CACHE_MS    =  4 * 60_000;

let cachedRegime:    RegimeResult | null = null;
let regimeFetchedAt: number = 0;
let currentMode:     MarketMode = "NORMAL";
let modeChangedAt:   number = 0;

// ── Public API ──────────────────────────────────────────────────────────────

export async function getMarketRegime(): Promise<RegimeResult> {
  if (cachedRegime && Date.now() - regimeFetchedAt < CACHE_MS) return cachedRegime;

  const [candles4h, candles1h] = await Promise.all([
    fetchOHLCV(240, 250),
    fetchOHLCV(60,  100),
  ]);

  const closes4h  = candles4h.map(c => c.close);
  const btcPrice  = closes4h[closes4h.length - 1]!;

  // BTC 4 saatlik fiyat değişimi (son 4 mum = 16 saat öncesi ile kıyasla)
  const btcPrice4hAgo = closes4h[closes4h.length - 5] ?? btcPrice;
  const btcDrop4h     = btcPrice4hAgo > 0 ? ((btcPrice - btcPrice4hAgo) / btcPrice4hAgo) * 100 : 0;

  const ema200arr = calculateEMA(closes4h, 200);
  const ema200_4h = ema200arr[ema200arr.length - 1]!;
  const aboveEMA200 = btcPrice > ema200_4h;

  const { adx: adx4h } = calculateADX(candles4h, 14);
  const strongTrend     = adx4h > 30;

  const recoveryOk = !aboveEMA200
    && hasThreeClosesAboveEMA20(candles1h)
    && isVolumeAboveAvg(candles1h)
    && isMomentumPositive(candles1h);

  // ── Raw target mode ─────────────────────────────────────────────────────
  let targetMode: MarketMode;
  let reason: string;

  if (aboveEMA200 && !strongTrend) {
    targetMode = "NORMAL";
    reason     = `BTC EMA200 üstünde ($${ema200_4h.toFixed(0)}) | ADX ${adx4h.toFixed(0)} < 30 — normal piyasa`;
  } else if (aboveEMA200 && strongTrend) {
    targetMode = "NORMAL";
    reason     = `BTC EMA200 üstünde ($${ema200_4h.toFixed(0)}) | ADX ${adx4h.toFixed(0)} — güçlü yükseliş`;
  } else if (!aboveEMA200 && !strongTrend && recoveryOk) {
    targetMode = "RECOVERY";
    reason     = `BTC EMA200 altında ama 1H EMA20 üstünde 3 mum + hacim + momentum — recovery rally`;
  } else if (!aboveEMA200 && !strongTrend) {
    targetMode = "CAUTION";
    reason     = `BTC EMA200 ($${ema200_4h.toFixed(0)}) altında | ADX ${adx4h.toFixed(0)} < 30 — temkinli`;
  } else {
    // DANGER yerine CAUTION: %70 bütçeyle işlem yapar, tamamen bloklamaz
    targetMode = "CAUTION";
    reason     = `BTC EMA200 ($${ema200_4h.toFixed(0)}) altında | ADX ${adx4h.toFixed(0)} > 30 — güçlü düşüş — CAUTION modu`;
  }

  // ── 45-minute cooldown (hysteresis) ────────────────────────────────────
  const now               = Date.now();
  const elapsed           = now - modeChangedAt;
  const cooldownRemaining = Math.max(0, COOLDOWN_MS - elapsed);
  let inCooldown          = false;

  if (targetMode !== currentMode && cooldownRemaining > 0) {
    const mins = Math.ceil(cooldownRemaining / 60_000);
    reason     = `[Cooldown ${mins}dk] Hedef: ${targetMode} — ${reason}`;
    targetMode = currentMode;
    inCooldown = true;
    logger.debug({ targetMode, currentMode, cooldownRemaining }, "Regime transition blocked by cooldown");
  } else if (targetMode !== currentMode) {
    logger.info({ from: currentMode, to: targetMode, adx: adx4h.toFixed(1), ema200: ema200_4h.toFixed(0) }, "Market regime changed");
    currentMode   = targetMode;
    modeChangedAt = now;
  }

  const params   = paramsFor(currentMode);
  cachedRegime   = {
    mode: currentMode, reason,
    ...params,
    adx4h, ema200_4h, btcPrice, btcDrop4h,
    inCooldown,
    cooldownRemainingMin: Math.ceil(cooldownRemaining / 60_000),
    timestamp: new Date().toISOString(),
  };
  regimeFetchedAt = now;
  return cachedRegime;
}

export function getCurrentMode(): MarketMode { return currentMode; }
