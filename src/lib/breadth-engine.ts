// ── Market Breadth Engine ────────────────────────────────────────────────────
// Binance spot piyasasındaki USDT pair'lerinin 24s verisiyle breadth hesaplar.
// breadthPct < 35 % → "weak"    → block new buys
// breadthPct 35-60% → "neutral" → allow buys at normal size
// breadthPct > 60 % → "strong"  → full conviction

import { logger } from "./logger";

export interface BreadthResult {
  aboveEma50:    number;
  belowEma50:    number;
  total:         number;
  breadthPct:    number;
  regime:        "strong" | "neutral" | "weak";
  allowBuys:     boolean;
  velocity:      number;
  deteriorating: boolean;
  reason:        string;
  timestamp:     string;
}

const CACHE_MS    = 10 * 60_000;
const HISTORY_MAX = 12;
const MIN_VOLUME  = 5_000_000;   // min $5M 24s hacim
const MIN_COINS   = 20;          // en az 20 coin verisi gelmeli

let cached:   BreadthResult | null = null;
let cachedAt  = 0;

interface BreadthHistoryEntry { breadthPct: number; timestamp: number; }
const breadthHistory: BreadthHistoryEntry[] = [];

interface Ticker24h {
  symbol:             string;
  priceChangePercent: string;
  quoteVolume:        string;
}

export async function getMarketBreadth(): Promise<BreadthResult> {
  if (cached && Date.now() - cachedAt < CACHE_MS) return cached;

  // Binance 24h mini ticker — tek API çağrısı, tüm spot çiftleri
  const res  = await fetch("https://api.binance.com/api/v3/ticker/24hr", {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Breadth fetch failed: ${res.status}`);

  const tickers = await res.json() as Ticker24h[];

  // USDT çiftlerini filtrele, min hacim uygula, stablecoin hariç tut
  const STABLE = new Set(["USDT", "BUSD", "USDC", "TUSD", "DAI", "FDUSD", "USDP"]);
  const filtered = tickers.filter(t => {
    if (!t.symbol.endsWith("USDT")) return false;
    const base = t.symbol.replace(/USDT$/, "");
    if (STABLE.has(base)) return false;
    if (parseFloat(t.quoteVolume) < MIN_VOLUME) return false;
    return true;
  });

  let above = 0, below = 0;
  for (const t of filtered) {
    const chg = parseFloat(t.priceChangePercent);
    if (chg > 0) above++; else below++;
  }

  const total      = above + below;
  const breadthPct = total >= MIN_COINS ? (above / total) * 100 : 50;

  // Velocity tracking
  breadthHistory.push({ breadthPct, timestamp: Date.now() });
  if (breadthHistory.length > HISTORY_MAX) breadthHistory.shift();

  let velocity = 0;
  if (breadthHistory.length >= 2) {
    const prev = breadthHistory[breadthHistory.length - 2]!;
    const curr = breadthHistory[breadthHistory.length - 1]!;
    velocity = curr.breadthPct - prev.breadthPct;
  }
  const deteriorating = velocity < -5;

  // Regime sınıflandırma
  let regime:    BreadthResult["regime"];
  let allowBuys: boolean;
  let reason:    string;

  if (breadthPct >= 60) {
    regime    = "strong";
    allowBuys = true;
    reason    = `${above}/${total} coin pozitif (%${breadthPct.toFixed(0)}) — güçlü piyasa genişliği`;
  } else if (breadthPct >= 35) {
    regime    = "neutral";
    allowBuys = !deteriorating;
    reason    = `${above}/${total} coin pozitif (%${breadthPct.toFixed(0)}) — nötr genişlik${deteriorating ? ` ⚠️ hızlı kötüleşiyor (Δ${velocity.toFixed(1)}pp)` : ""}`;
  } else {
    regime    = "weak";
    allowBuys = false;
    reason    = `Sadece ${above}/${total} coin pozitif (%${breadthPct.toFixed(0)}) — zayıf piyasa, alım yok`;
  }

  cached   = {
    aboveEma50: above, belowEma50: below, total,
    breadthPct, regime, allowBuys, velocity, deteriorating, reason,
    timestamp: new Date().toISOString(),
  };
  cachedAt = Date.now();
  logger.info(
    { breadthPct: breadthPct.toFixed(1), above, total, regime, velocity: velocity.toFixed(1) },
    "Market breadth updated (Binance 24h)"
  );
  return cached;
}
