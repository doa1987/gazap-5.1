// RSI + SMA + MACD + ATR + Multi-Timeframe strategy engine — multi-coin
// Uses Kraken public OHLC API (no auth, no geo-block)
// Timeframes: 1H (primary signal) + 4H (trend confirmation)
// Global BTC filter: 4H EMA200, RSI, 24h change

export type Signal = "buy" | "sell" | "hold";
export type MarketRegime = "bull" | "bear" | "neutral" | "freeze";

export interface MarketFilter {
  regime: MarketRegime;
  reason: string;
  allowBuys: boolean;
  btcRsi: number;
  btcChange24h: number;
  btcPrice: number;
  ema200_4h: number;
  timestamp: string;
}

export interface StrategyAnalysis {
  symbol: string;
  rsi: number;
  sma20: number;
  sma50: number;
  currentPrice: number;
  volume: number;
  avgVolume: number;
  volumeOk: boolean;
  macd: number;
  macdSignal: number;
  macdBullish: boolean;
  atr: number;           // 1H ATR in price units
  atrPct: number;        // ATR as % of current price
  trend4h: "bull" | "bear" | "neutral";
  dynamicSlPct: number;  // suggested SL: 1.5 × ATR%  (min 2.5%)
  dynamicTpPct: number;  // suggested TP: 2.5 × ATR%  (min 5%)
  signal:       Signal;
  qualityScore: number;    // 0–100 composite signal quality
  reason:       string;
  timestamp:    string;
}

// ── Kraken pair codes ──────────────────────────────────────────────────────────
const KRAKEN_PAIRS: Record<string, string> = {
  "BTC/USDT":   "XBTUSD",
  "ETH/USDT":   "ETHUSD",
  "SOL/USDT":   "SOLUSD",
  "XRP/USDT":   "XRPUSD",
  "ADA/USDT":   "ADAUSD",
  "DOGE/USDT":  "XDGUSD",
  "BNB/USDT":   "BNBUSD",
  "DOT/USDT":   "DOTUSD",
  "AVAX/USDT":  "AVAXUSD",
  "LINK/USDT":  "LINKUSD",
  "ATOM/USDT":  "ATOMUSD",
  "LTC/USDT":   "LTCUSD",
  "MATIC/USDT": "MATICUSD",
};

export const SUPPORTED_SYMBOLS = Object.keys(KRAKEN_PAIRS);

export const BINANCE_SYMBOLS: Record<string, string> = {
  "BTC/USDT":   "BTCUSDT",
  "ETH/USDT":   "ETHUSDT",
  "SOL/USDT":   "SOLUSDT",
  "XRP/USDT":   "XRPUSDT",
  "ADA/USDT":   "ADAUSDT",
  "DOGE/USDT":  "DOGEUSDT",
  "BNB/USDT":   "BNBUSDT",
  "DOT/USDT":   "DOTUSDT",
  "AVAX/USDT":  "AVAXUSDT",
  "LINK/USDT":  "LINKUSDT",
  "ATOM/USDT":  "ATOMUSDT",
  "LTC/USDT":   "LTCUSDT",
  "MATIC/USDT": "MATICUSDT",
};

// ── OHLCV fetch ────────────────────────────────────────────────────────────────

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// interval: 1|5|15|30|60|240|1440 (Kraken supported intervals in minutes)
async function fetchOHLCV(symbol: string, interval = 60, limit = 100): Promise<Candle[]> {
  const krakenPair = KRAKEN_PAIRS[symbol];
  if (!krakenPair) throw new Error(`Unsupported symbol: ${symbol}`);
  const url = `https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=${interval}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`Kraken OHLC error ${res.status} for ${symbol} ${interval}m`);
  const json = await res.json() as {
    error: string[];
    result: Record<string, [number, string, string, string, string, string, string, number][]>;
  };
  if (json.error?.length) throw new Error(`Kraken: ${json.error.join(", ")}`);
  const pair = Object.keys(json.result).find(k => k !== "last");
  if (!pair) throw new Error(`No Kraken OHLC data for ${symbol}`);
  const candles = json.result[pair]!;
  return candles.slice(-limit).map(c => ({
    open:   parseFloat(c[1]),
    high:   parseFloat(c[2]),
    low:    parseFloat(c[3]),
    close:  parseFloat(c[4]),
    volume: parseFloat(c[6]),
  }));
}

// ── Indicators ────────────────────────────────────────────────────────────────

function calculateRSI(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gains = 0; let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

function calculateSMA(values: number[], period: number): number {
  if (values.length < period) return values[values.length - 1] ?? 0;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function calculateEMA(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const ema: number[] = [];
  values.forEach((v, i) => {
    if (i === 0) ema.push(v);
    else ema.push(v * k + ema[i - 1]! * (1 - k));
  });
  return ema;
}

interface MACDResult { macd: number; signal: number; bullish: boolean; crossedBullish: boolean; crossedBearish: boolean; }

function calculateMACD(closes: number[]): MACDResult {
  if (closes.length < 35) return { macd: 0, signal: 0, bullish: false, crossedBullish: false, crossedBearish: false };
  const ema12    = calculateEMA(closes, 12);
  const ema26    = calculateEMA(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]!);
  const sigLine  = calculateEMA(macdLine, 9);
  const last      = macdLine.length - 1;
  const macdVal   = macdLine[last]!;
  const sigVal    = sigLine[last]!;
  const prevMacd  = macdLine[last - 1]!;
  const prevSig   = sigLine[last - 1]!;
  const bullish   = macdVal > sigVal;
  const prevBull  = prevMacd > prevSig;
  return {
    macd: macdVal, signal: sigVal, bullish,
    crossedBullish: !prevBull &&  bullish,  // just turned bullish
    crossedBearish:  prevBull && !bullish,  // just turned bearish
  };
}

// Average True Range — requires high/low/close
function calculateATR(candles: Candle[], period = 14): number {
  if (candles.length < period + 1) return 0;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const h  = candles[i]!.high;
    const l  = candles[i]!.low;
    const pc = candles[i - 1]!.close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  // Wilder's EMA smoothing (α = 1/period) — reduces noise vs simple average
  const k = 1 / period;
  let atr = trs.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = trs[i]! * k + atr * (1 - k);
  }
  return atr;
}

// ── 4H trend helper ───────────────────────────────────────────────────────────

function compute4hTrend(candles4h: Candle[]): "bull" | "bear" | "neutral" {
  if (candles4h.length < 26) return "neutral";
  const closes = candles4h.map(c => c.close);
  const price  = closes[closes.length - 1]!;
  const sma50  = calculateSMA(closes, Math.min(50, closes.length));
  const macd   = calculateMACD(closes);
  if (price > sma50 && macd.bullish) return "bull";
  if (price < sma50 && !macd.bullish) return "bear";
  return "neutral";
}

// ── Signal builder ────────────────────────────────────────────────────────────

function buildSignal(
  symbol: string,
  candles1h: Candle[],
  candles4h: Candle[],
): StrategyAnalysis {
  const closes  = candles1h.map(c => c.close);
  const volumes = candles1h.map(c => c.volume);

  const currentPrice  = closes[closes.length - 1]!;
  const currentVolume = volumes[volumes.length - 1]!;
  const rsi           = calculateRSI(closes);
  const sma20         = calculateSMA(closes, 20);
  const sma50         = calculateSMA(closes, 50);
  const macdResult    = calculateMACD(closes);
  const avgVolume     = calculateSMA(volumes, 20);
  const volumeOk      = avgVolume === 0 || currentVolume >= avgVolume * 0.70;

  // ATR-based dynamic SL/TP
  const atr     = calculateATR(candles1h);
  const atrPct  = currentPrice > 0 ? (atr / currentPrice) * 100 : 0;
  const dynamicSlPct = Math.max(1.5 * atrPct, 2.5);
  const dynamicTpPct = Math.max(2.5 * atrPct, 5.0);

  // 4H trend confirmation
  const trend4h = compute4hTrend(candles4h);

  // ── Trend reversal indicators (needs previous candle data) ──────────────────
  const prevCloses  = closes.slice(0, -1);
  const prevClose   = closes[closes.length - 2]!;
  const prevRsi     = calculateRSI(prevCloses);
  const prevSma20   = calculateSMA(prevCloses, 20);

  // RSI recovery: was oversold/neutral-low (<42), now recovering (>40)
  const rsiRecovery    = prevRsi < 42 && rsi >= 40 && rsi < 55;
  // MACD bullish crossover (just flipped bullish this candle)
  const macdCrossUp    = macdResult.crossedBullish;
  // Price crossed above SMA20 from below
  const sma20Breakout  = prevClose < prevSma20 && currentPrice > sma20;

  // Reversal buy: at least 2 of 3 triggers AND not in a bear 4H
  const reversalTriggers = [rsiRecovery, macdCrossUp, sma20Breakout].filter(Boolean).length;
  const reversalBuy = reversalTriggers >= 2 && trend4h !== "bear";

  // RSI cooling: was overbought (>62) and dropped to sub-52 with MACD bullish — momentum exhaustion play
  const rsiCooling = prevRsi >= 62 && rsi < 52 && rsi >= 38 && macdResult.bullish && trend4h !== "bear";

  // MACD bearish crossover as early sell hint
  const macdCrossDown = macdResult.crossedBearish;

  let signal: Signal = "hold";
  let reason = "";

  // ── Primary RSI signals ───────────────────────────────────────────────────
  if (rsi < 30) {
    // Confluence required: RSI oversold alone is not enough — need MACD bullish OR price > SMA20
    const hasConfluence = macdResult.bullish || currentPrice > sma20;
    if (trend4h !== "bear" && hasConfluence) {
      signal = "buy";
      const confStr = macdResult.bullish ? "MACD onaylı" : "SMA20 üstü";
      reason = `RSI ${rsi.toFixed(1)} — güçlü aşırı satım (<30) + ${confStr}${trend4h === "bull" ? " | 4H boğa" : ""}`;
    } else {
      reason = `RSI ${rsi.toFixed(1)} — aşırı satım ama ${trend4h === "bear" ? "4H ayı trendi" : "confluence eksik (MACD/SMA20 onayı yok)"}`;
    }
  } else if (rsi < 40 && currentPrice > sma50 && macdResult.bullish && volumeOk && trend4h === "bull") {
    signal = "buy";
    reason = `RSI ${rsi.toFixed(1)} + SMA50 üstü + MACD onaylı + 4H boğa`;

  // ── Trend reversal buy ────────────────────────────────────────────────────
  } else if (reversalBuy) {
    signal = "buy";
    const triggers: string[] = [];
    if (macdCrossUp)   triggers.push(`MACD boğa kesişimi`);
    if (rsiRecovery)   triggers.push(`RSI ${prevRsi.toFixed(0)}→${rsi.toFixed(0)} toparlanma`);
    if (sma20Breakout) triggers.push(`SMA20 üstüne çıktı`);
    reason = `↗ TREND DÖNÜŞÜ: ${triggers.join(" + ")}${trend4h === "bull" ? " | 4H boğa" : ""}`;

  // ── RSI cooling buy — overbought soğuması ────────────────────────────────
  } else if (rsiCooling) {
    signal = "buy";
    reason = `↘ RSI SOĞUMA: ${prevRsi.toFixed(0)}→${rsi.toFixed(0)} | MACD boğa${macdCrossUp ? " ✓ kesişim" : ""} | momentum tükeniyor`;

  // ── Sell signals ──────────────────────────────────────────────────────────
  } else if (rsi > 70) {
    signal = "sell";
    reason = `RSI ${rsi.toFixed(1)} — güçlü aşırı alım (>70)`;
  } else if (rsi > 60 && currentPrice < sma20 && !macdResult.bullish) {
    signal = "sell";
    reason = `RSI ${rsi.toFixed(1)} yüksek + SMA20 altı + MACD satış`;
  } else if (macdCrossDown && rsi > 55 && currentPrice < sma20) {
    signal = "sell";
    reason = `↘ MACD ayı kesişimi | RSI ${rsi.toFixed(1)} | SMA20 altı`;

  // ── Hold ─────────────────────────────────────────────────────────────────
  } else {
    const notes: string[] = [];
    if (!volumeOk)          notes.push("düşük hacim");
    if (rsi < 40 && !macdResult.bullish) notes.push("MACD onay yok");
    if (trend4h === "bear") notes.push("4H ayı trendi");
    if (reversalTriggers === 1) notes.push("tek dönüş sinyali (zayıf)");
    reason = `RSI ${rsi.toFixed(1)} — nötr${notes.length ? ` (${notes.join(", ")})` : ""}`;
  }

  // ── Quality Score (0–100) ─────────────────────────────────────────────────
  let quality = 0;
  // RSI oversold depth (0-25)
  if (rsi < 25)      quality += 25;
  else if (rsi < 30) quality += 20;
  else if (rsi < 35) quality += 13;
  else if (rsi < 40) quality += 8;
  else if (rsi < 45) quality += 3;
  // MACD confirmation (0-20)
  if (macdResult.crossedBullish) quality += 20;
  else if (macdResult.bullish)   quality += 10;
  // Volume activity (0-15)
  if (avgVolume > 0) {
    if (currentVolume >= avgVolume * 2.0)        quality += 15;
    else if (currentVolume >= avgVolume * 1.5)   quality += 10;
    else if (currentVolume >= avgVolume * 1.0)   quality += 6;
  } else { quality += 8; }
  // 4H trend alignment (0-20)
  if (trend4h === "bull")         quality += 20;
  else if (trend4h === "neutral") quality += 8;
  // Reversal trigger count (0-15)
  if (reversalTriggers >= 2)      quality += 15;
  else if (reversalTriggers === 1) quality += 5;
  // RSI cooling bonus: significant drop from overbought (0-15)
  if (prevRsi >= 62 && rsi < prevRsi - 12)      quality += 15;
  else if (prevRsi >= 58 && rsi < prevRsi - 8)  quality += 8;
  // SMA structure (0-5)
  if (currentPrice > sma50)       quality += 5;
  const qualityScore = Math.min(100, Math.max(0, quality));

  return {
    symbol, rsi, sma20, sma50, currentPrice,
    volume: currentVolume, avgVolume, volumeOk,
    macd: macdResult.macd, macdSignal: macdResult.signal, macdBullish: macdResult.bullish,
    atr, atrPct, trend4h,
    dynamicSlPct, dynamicTpPct,
    signal, qualityScore, reason,
    timestamp: new Date().toISOString(),
  };
}

// ── Global BTC Market Filter ───────────────────────────────────────────────────

let cachedFilter: MarketFilter | null = null;
let filterFetchedAt = 0;
const FILTER_CACHE_MS = 4 * 60_000; // re-fetch every 4 minutes
let filterFetchInFlight: Promise<MarketFilter> | null = null; // paralel çağrı tekilleştirme

export async function getBtcGlobalFilter(): Promise<MarketFilter> {
  if (cachedFilter && Date.now() - filterFetchedAt < FILTER_CACHE_MS) return cachedFilter;
  if (filterFetchInFlight) return filterFetchInFlight; // uçuştaki isteği bekle, yeni istek açma
  filterFetchInFlight = (async () => {
    try {
      return await _fetchBtcGlobalFilter();
    } finally {
      filterFetchInFlight = null;
    }
  })();
  return filterFetchInFlight;
}

async function _fetchBtcGlobalFilter(): Promise<MarketFilter> {
  const [candles1h, candles4h] = await Promise.all([
    fetchOHLCV("BTC/USDT", 60, 100),
    fetchOHLCV("BTC/USDT", 240, 220),
  ]);

  const closes1h = candles1h.map(c => c.close);
  const closes4h = candles4h.map(c => c.close);

  const btcPrice    = closes1h[closes1h.length - 1]!;
  const btcRsi      = calculateRSI(closes1h);
  const prev24h     = closes1h.length >= 25 ? closes1h[closes1h.length - 25]! : closes1h[0]!;
  const btcChange24h = ((btcPrice - prev24h) / prev24h) * 100;

  const ema200arr   = calculateEMA(closes4h, 200);
  const ema200_4h   = ema200arr[ema200arr.length - 1]!;

  let regime: MarketRegime;
  let reason: string;
  let allowBuys: boolean;

  if (btcChange24h < -5) {
    // Tek gerçek blok: BTC serbest düşüşte — yeni trade yok, mevcut pozisyonlar yönetilir
    regime    = "freeze";
    reason    = `BTC 24s ${btcChange24h.toFixed(1)}% — serbest düşüş, yeni alım donduruldu`;
    allowBuys = false;
  } else if (btcPrice < ema200_4h && btcRsi < 35) {
    // EMA200 altı + aşırı satım → boyut ×0.35, karar engine'e bırakılır
    regime    = "bear";
    reason    = `BTC EMA200 ($${ema200_4h.toFixed(0)}) altı + RSI ${btcRsi.toFixed(0)} — sert ayı, boyut ×0.35`;
    allowBuys = true;
  } else if (btcPrice < ema200_4h) {
    // EMA200 altında ama RSI ≥35 → boyut ×0.65, karar engine'e bırakılır
    regime    = "bear";
    reason    = `BTC EMA200 ($${ema200_4h.toFixed(0)}) altında, RSI ${btcRsi.toFixed(0)} — boyut ×0.65`;
    allowBuys = true;
  } else if (btcRsi < 35) {
    // RSI aşırı satım ama EMA200 üstü → boyut ×0.55, karar engine'e bırakılır
    regime    = "neutral";
    reason    = `BTC RSI ${btcRsi.toFixed(0)} aşırı satım — boyut ×0.55, alım açık`;
    allowBuys = true;
  } else if (btcPrice > ema200_4h && btcRsi > 45) {
    regime    = "bull";
    reason    = `BTC EMA200 üstü + RSI ${btcRsi.toFixed(0)} — boğa, tam boyut`;
    allowBuys = true;
  } else {
    regime    = "neutral";
    reason    = `BTC nötr (EMA200 üstü, RSI ${btcRsi.toFixed(0)}) — temkinli alım`;
    allowBuys = true;
  }

  cachedFilter    = { regime, reason, allowBuys, btcRsi, btcChange24h, btcPrice, ema200_4h, timestamp: new Date().toISOString() };
  filterFetchedAt = Date.now();
  return cachedFilter;
}

// ── Public analysis functions ─────────────────────────────────────────────────

export async function analyzeSymbol(symbol: string): Promise<StrategyAnalysis> {
  const [c1h, c4h] = await Promise.all([
    fetchOHLCV(symbol, 60, 100),
    fetchOHLCV(symbol, 240, 60),
  ]);
  return buildSignal(symbol, c1h, c4h);
}

export async function analyzeMarket(): Promise<StrategyAnalysis> {
  return analyzeSymbol("BTC/USDT");
}

export async function scanAllMarkets(): Promise<StrategyAnalysis[]> {
  const results = await Promise.allSettled(
    SUPPORTED_SYMBOLS.map(sym => analyzeSymbol(sym))
  );
  return results
    .filter((r): r is PromiseFulfilledResult<StrategyAnalysis> => r.status === "fulfilled")
    .map(r => r.value);
}

// ── Dynamic Coin Rotation ─────────────────────────────────────────────────────
// Every 6 hours, ranks the full universe by trading quality (ATR% sweet-spot,
// volume activity, 4H trend) and returns the top N symbols.
// BTC/USDT is always included as the anchor.

let cachedActiveSymbols: string[] | null = null;
let activeSymbolsAt = 0;
const ROTATION_CACHE_MS    = 6 * 60 * 60_000;   // list refresh interval
const ROTATION_MIN_STAY_MS = 8 * 60 * 60_000;   // cooldown: coin must stay ≥8h after entering
const rotationEnteredAt: Record<string, number> = {};

export async function getActiveTradingSymbols(topN = 12): Promise<string[]> {
  if (cachedActiveSymbols && Date.now() - activeSymbolsAt < ROTATION_CACHE_MS) {
    return cachedActiveSymbols;
  }

  const altcoins = SUPPORTED_SYMBOLS.filter(s => s !== "BTC/USDT");

  const results = await Promise.allSettled(
    altcoins.map(async (symbol) => {
      const [c1h, c4h] = await Promise.all([
        fetchOHLCV(symbol, 60, 80),
        fetchOHLCV(symbol, 240, 60),
      ]);
      const closes   = c1h.map(c => c.close);
      const volumes  = c1h.map(c => c.volume);
      const price    = closes[closes.length - 1]!;
      const atr      = calculateATR(c1h);
      const atrPct   = price > 0 ? (atr / price) * 100 : 0;
      const avgVol   = calculateSMA(volumes, 20);
      const recVol   = volumes.slice(-5).reduce((a, b) => a + b, 0) / 5;
      const volRatio = avgVol > 0 ? recVol / avgVol : 1;
      const trend4h  = compute4hTrend(c4h);

      // ATR 1.5-6% = sweet spot, volume ratio, trend bonus
      const atrScore   = atrPct < 0.5 ? 0 : atrPct < 1.5 ? 25 : atrPct <= 6 ? 55 : atrPct <= 10 ? 35 : 10;
      const volScore   = Math.min(25, volRatio * 15);
      const trendScore = trend4h === "bull" ? 25 : trend4h === "neutral" ? 10 : 0;
      return { symbol, score: atrScore + volScore + trendScore };
    })
  );

  const ranked = results
    .filter((r): r is PromiseFulfilledResult<{ symbol: string; score: number }> => r.status === "fulfilled")
    .map(r => r.value)
    .sort((a, b) => b.score - a.score);

  // ── Rotation cooldown: recently-entered coins are protected ───────────────
  const prevList = cachedActiveSymbols ?? [];
  const now      = Date.now();

  const protected_ = prevList
    .filter(s => s !== "BTC/USDT")
    .filter(s => {
      const t = rotationEnteredAt[s];
      return t !== undefined && (now - t) < ROTATION_MIN_STAY_MS;
    });

  // Fill remaining slots from top-ranked candidates not already protected
  const slotsNeeded   = Math.max(0, topN - 1 - protected_.length);
  const newCandidates = ranked
    .map(s => s.symbol)
    .filter(s => !protected_.includes(s))
    .slice(0, slotsNeeded);

  // Record entry time for brand-new coins joining the list
  for (const s of newCandidates) {
    if (!prevList.includes(s)) rotationEnteredAt[s] = now;
  }

  const topSymbols = ["BTC/USDT", ...protected_, ...newCandidates];
  cachedActiveSymbols = topSymbols;
  activeSymbolsAt     = now;
  return topSymbols;
}

// ── scanActiveMarkets: like scanAllMarkets but uses dynamic rotation list ─────
export async function scanActiveMarkets(): Promise<StrategyAnalysis[]> {
  const symbols = await getActiveTradingSymbols(12);
  const results = await Promise.allSettled(symbols.map(sym => analyzeSymbol(sym)));
  return results
    .filter((r): r is PromiseFulfilledResult<StrategyAnalysis> => r.status === "fulfilled")
    .map(r => r.value);
}
