import { logger } from "./logger.js";

export interface MarketOverview {
  btcPrice:       number;
  btcChange24h:   number;
  btcChange1h:    number;
  btcDominance:   number;
  breadthPct:     number;
  risingCoins:    number;
  fallingCoins:   number;
  totalCoins:     number;
  altcoinSeason:  boolean;
  fearGreedProxy: number;
  orchBreadthPct: number | null;
  breadthDiff:    number | null;
  source:         "binance-direct";
  updatedAt:      number;
  stale:          boolean;
}

const CACHE_MS = 5 * 60_000;
let _cached:   MarketOverview | null = null;
let _cachedAt: number = 0;

async function fetchBinanceTickers(): Promise<{
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  volume: string;
  quoteVolume: string;
}[]> {
  const res = await fetch(
    "https://api.binance.com/api/v3/ticker/24hr",
    { signal: AbortSignal.timeout(8_000) }
  );
  if (!res.ok) throw new Error(`Binance ticker: ${res.status}`);
  return res.json() as Promise<any[]>;
}

/** Sync — mevcut cache'deki breadth değeri */
export function getCachedBreadth(): number {
  return _cached?.breadthPct ?? 50;
}

/** Sync — mevcut cache'deki BTC 24s değişim (%) */
export function getCachedBtcChange24h(): number {
  return _cached?.btcChange24h ?? 0;
}

/** Sync — mevcut cache'deki fear/greed proxy (0–100) */
export function getCachedFearGreed(): number {
  return _cached?.fearGreedProxy ?? 50;
}

// ── BTC Perpetual Funding Rate (Binance Futures) ──────────────────────────────
let _fundingRate     = 0;
let _fundingFetchedAt = 0;
const FUNDING_CACHE_MS = 60 * 60_000; // 1 saat

export async function getCachedFundingRate(): Promise<number> {
  if (Date.now() - _fundingFetchedAt < FUNDING_CACHE_MS) return _fundingRate;
  try {
    const res = await fetch(
      "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
      { signal: AbortSignal.timeout(5_000) }
    );
    if (!res.ok) return _fundingRate;
    const d = await res.json() as { lastFundingRate?: string };
    const rate = parseFloat(d.lastFundingRate ?? "0");
    if (!isNaN(rate)) {
      _fundingRate      = rate * 100; // decimal → yüzde (0.0001 → 0.01%)
      _fundingFetchedAt = Date.now();
    }
  } catch { /* silent — 0 döndür */ }
  return _fundingRate;
}

/** Sync — son bilinen funding rate (async fetch beklemeden) */
export function getCachedFundingRateSync(): number {
  return _fundingRate;
}

export async function getMarketOverview(orchBreadth?: number): Promise<MarketOverview> {
  if (_cached && Date.now() - _cachedAt < CACHE_MS) {
    return {
      ..._cached,
      orchBreadthPct: orchBreadth ?? null,
      breadthDiff:    orchBreadth != null ? Math.abs(_cached.breadthPct - orchBreadth) : null,
      stale:          false,
    };
  }

  try {
    const tickers = await fetchBinanceTickers();

    const usdtTickers = tickers.filter(t =>
      t.symbol.endsWith("USDT") &&
      !t.symbol.includes("BUSD") &&
      !t.symbol.includes("USDC")
    );

    const btcTicker    = tickers.find(t => t.symbol === "BTCUSDT");
    const btcPrice     = parseFloat(btcTicker?.lastPrice ?? "0") || 0;
    const btcChange24h = parseFloat(btcTicker?.priceChangePercent ?? "0") || 0;

    let rising  = 0;
    let falling = 0;
    for (const t of usdtTickers) {
      const change = parseFloat(String(t.priceChangePercent ?? "0"));
      if (isNaN(change)) continue;
      if (change > 0) rising++;
      else            falling++;
    }

    const total      = rising + falling;
    const breadthPct = total > 0 ? Math.round((rising / total) * 100) : 50;

    const btcVolume    = parseFloat(btcTicker?.quoteVolume ?? "0") || 0;
    const totalVolume  = usdtTickers.reduce((s, t) => s + (parseFloat(String(t.quoteVolume ?? "0")) || 0), 0);
    const btcDominance = totalVolume > 0 ? Math.round((btcVolume / totalVolume) * 100) : 60;

    const fearGreedProxy = Math.min(100, Math.max(0,
      breadthPct * 0.6 + (btcChange24h > 0 ? 30 : 10)
    ));

    const altcoinSeason = breadthPct > 60 && btcDominance < 55;

    _cached = {
      btcPrice,
      btcChange24h,
      btcChange1h:    btcChange24h / 4,
      btcDominance,
      breadthPct,
      risingCoins:    rising,
      fallingCoins:   falling,
      totalCoins:     total,
      altcoinSeason,
      fearGreedProxy: Math.round(fearGreedProxy),
      orchBreadthPct: orchBreadth ?? null,
      breadthDiff:    null,
      source:         "binance-direct",
      updatedAt:      Date.now(),
      stale:          false,
    };
    _cachedAt = Date.now();

    logger.info({ btcPrice, btcChange24h, breadthPct, rising, total }, "market-overview: güncellendi");
    return _cached;

  } catch (err) {
    logger.warn({ err }, "market-overview: hata");
    if (_cached) return { ..._cached, stale: true };
    return {
      btcPrice: 0, btcChange24h: 0, btcChange1h: 0,
      btcDominance: 60, breadthPct: 50,
      risingCoins: 0, fallingCoins: 0, totalCoins: 0,
      altcoinSeason: false, fearGreedProxy: 50,
      orchBreadthPct: orchBreadth ?? null,
      breadthDiff: null,
      source: "binance-direct", updatedAt: Date.now(), stale: true,
    };
  }
}
