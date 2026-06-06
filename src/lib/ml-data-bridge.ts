// ── ML Data Bridge ────────────────────────────────────────────────────────────
//
// 1000+ işlemden şunları çıkarır:
//   - Coin+Rejim+Strateji kombinasyon skorları (CoinRanking)
//   - Yasaklı kombinasyonlar (MetaLearning.is_banned)
//   - Kelly pozisyon boyutu (win rate + avg PnL'den)
//   - Saat bazlı performans haritası
//
// APEX v2 ve GAZAP bu veriye abone olur.
// Her 30 dakikada güncellenir, disk'e cache'lenir.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { type ClosedTrade } from "./analytics-engine.js";

const DATA_DIR    = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const BRIDGE_FILE = join(DATA_DIR, "ml-bridge-cache.json");
const COIN_LISTS_FILE = join(DATA_DIR, "apex-coin-lists.json");
const UPDATE_INTERVAL_MS = 30 * 60_000; // 30 dakika

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface CombinationStats {
  coin:       string;
  regime:     string;
  mode:       string;
  trades:     number;
  wins:       number;
  winRate:    number;
  totalPnl:   number;
  avgPnl:     number;
  avgPnlPct:  number;
  expectancy: number;
  banned:     boolean;
  banReason:  string;
}

export interface CoinRankEntry {
  coin:            string;
  score:           number;
  trades:          number;
  winRate:         number;
  totalPnl:        number;
  avgPnl:          number;
  bestRegime:      string;
  worstRegime:     string;
  recommendation:  "BUY" | "WATCH" | "AVOID";
}

export interface KellyResult {
  coin:          string;
  winRate:       number;
  winLossRatio:  number;
  kellyFraction: number;
  safeFraction:  number;
  suggestedUsdt: number;
  confidence:    "HIGH" | "MEDIUM" | "LOW";
}

export interface HourStats {
  hour:     number;
  trades:   number;
  winRate:  number;
  avgPnl:   number;
  bestMode: string;
}

export interface MLBridgeCache {
  updatedAt:    number;
  totalTrades:  number;
  combinations: CombinationStats[];
  coinRanking:  CoinRankEntry[];
  kellyByMode:  Record<string, KellyResult>;
  hourMap:      HourStats[];
  bannedCombos: string[];
  topCombos:    CombinationStats[];
  worstCombos:  CombinationStats[];
}

export interface CoinLists {
  whitelist: string[];
  blacklist: string[];
}

// ── State ──────────────────────────────────────────────────────────────────────

let _cache: MLBridgeCache = {
  updatedAt:    0,
  totalTrades:  0,
  combinations: [],
  coinRanking:  [],
  kellyByMode:  {},
  hourMap:      [],
  bannedCombos: [],
  topCombos:    [],
  worstCombos:  [],
};

function loadCache(): void {
  try {
    _cache = JSON.parse(readFileSync(BRIDGE_FILE, "utf-8")) as MLBridgeCache;
  } catch { /* ilk çalışma */ }
}

function saveCache(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(BRIDGE_FILE, JSON.stringify(_cache, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "ml-bridge: cache kayıt hatası"); }
}

loadCache();

// ── Coin list yönetimi ────────────────────────────────────────────────────────

export function loadCoinLists(): CoinLists {
  try {
    return JSON.parse(readFileSync(COIN_LISTS_FILE, "utf-8")) as CoinLists;
  } catch { return { whitelist: [], blacklist: [] }; }
}

export function saveCoinLists(lists: CoinLists): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(COIN_LISTS_FILE, JSON.stringify(lists, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "ml-bridge: coin-lists kayıt hatası"); }
}

// ── Kombinasyon analizi ───────────────────────────────────────────────────────

function analyzeCombinations(allTrades: ClosedTrade[]): CombinationStats[] {
  const map = new Map<string, {
    coin: string; regime: string; mode: string;
    wins: number; trades: number; totalPnl: number; pnlPcts: number[];
  }>();

  for (const t of allTrades) {
    const mode = (t as unknown as Record<string, unknown>).mode as string | undefined ?? "UNKNOWN";
    const coin = t.symbol.replace("/USDT", "").replace("USDT", "");
    const key  = `${coin}|${t.regime}|${mode}`;

    if (!map.has(key)) {
      map.set(key, { coin, regime: t.regime, mode, wins: 0, trades: 0, totalPnl: 0, pnlPcts: [] });
    }
    const e = map.get(key)!;
    e.trades++;
    e.totalPnl += t.pnlUsdt;
    e.pnlPcts.push(t.pnlPct);
    if (t.pnlUsdt > 0) e.wins++;
  }

  const results: CombinationStats[] = [];

  for (const [, e] of map) {
    if (e.trades < 3) continue;

    const winRate   = e.wins / e.trades;
    const avgPnl    = e.totalPnl / e.trades;
    const avgPnlPct = e.pnlPcts.reduce((s, v) => s + v, 0) / e.pnlPcts.length;

    const wins   = e.pnlPcts.filter(p => p > 0);
    const losses = e.pnlPcts.filter(p => p <= 0);
    const avgWin  = wins.length   > 0 ? wins.reduce((s, v)   => s + v, 0) / wins.length   : 0;
    const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, v) => s + v, 0) / losses.length) : 0;
    const expectancy = winRate * avgWin - (1 - winRate) * avgLoss;

    const banned    = e.trades >= 5 && winRate < 0.35 && avgPnl < 0;
    const banReason = banned
      ? `${e.trades} işlem, %${Math.round(winRate * 100)} win, $${avgPnl.toFixed(3)} avg PnL`
      : "";

    results.push({
      coin: e.coin, regime: e.regime, mode: e.mode,
      trades: e.trades, wins: e.wins,
      winRate:    Math.round(winRate * 1000) / 10,
      totalPnl:   Math.round(e.totalPnl * 100) / 100,
      avgPnl:     Math.round(avgPnl * 10000) / 10000,
      avgPnlPct:  Math.round(avgPnlPct * 100) / 100,
      expectancy: Math.round(expectancy * 100) / 100,
      banned, banReason,
    });
  }

  return results.sort((a, b) => b.totalPnl - a.totalPnl);
}

// ── Coin sıralama ─────────────────────────────────────────────────────────────

function rankCoins(allTrades: ClosedTrade[]): CoinRankEntry[] {
  const map = new Map<string, {
    wins: number; trades: number; totalPnl: number; pnlPcts: number[];
    regimePnl: Record<string, number>;
  }>();

  for (const t of allTrades) {
    const coin = t.symbol.replace("/USDT", "").replace("USDT", "");
    if (!map.has(coin)) {
      map.set(coin, { wins: 0, trades: 0, totalPnl: 0, pnlPcts: [], regimePnl: {} });
    }
    const e = map.get(coin)!;
    e.trades++;
    e.totalPnl += t.pnlUsdt;
    e.pnlPcts.push(t.pnlPct);
    if (t.pnlUsdt > 0) e.wins++;
    e.regimePnl[t.regime] = (e.regimePnl[t.regime] ?? 0) + t.pnlUsdt;
  }

  const results: CoinRankEntry[] = [];

  for (const [coin, e] of map) {
    if (e.trades < 5) continue;

    const winRate = e.wins / e.trades;
    const avgPnl  = e.totalPnl / e.trades;

    const mean   = e.pnlPcts.reduce((s, v) => s + v, 0) / e.pnlPcts.length;
    const stdDev = Math.sqrt(e.pnlPcts.reduce((s, v) => s + (v - mean) ** 2, 0) / e.pnlPcts.length);

    const winScore = Math.min(40, Math.round(winRate * 40));
    const pnlScore = avgPnl > 0
      ? Math.min(40, Math.round(avgPnl * 300))
      : Math.max(0, 20 + Math.round(avgPnl * 100));
    const stdScore = Math.max(0, 20 - Math.round(stdDev * 5));
    const score    = Math.min(100, winScore + pnlScore + stdScore);

    const regimeEntries = Object.entries(e.regimePnl).sort((a, b) => b[1] - a[1]);
    const bestRegime    = regimeEntries[0]?.[0]  ?? "N/A";
    const worstRegime   = regimeEntries[regimeEntries.length - 1]?.[0] ?? "N/A";

    const recommendation: CoinRankEntry["recommendation"] =
      score >= 65 ? "BUY" : score >= 40 ? "WATCH" : "AVOID";

    results.push({
      coin, score, trades: e.trades,
      winRate:  Math.round(winRate * 1000) / 10,
      totalPnl: Math.round(e.totalPnl * 100) / 100,
      avgPnl:   Math.round(avgPnl * 10000) / 10000,
      bestRegime, worstRegime, recommendation,
    });
  }

  return results.sort((a, b) => b.score - a.score);
}

// ── Kelly pozisyon boyutu ─────────────────────────────────────────────────────

function computeKellyByMode(allTrades: ClosedTrade[]): Record<string, KellyResult> {
  const modeMap = new Map<string, { wins: number[]; losses: number[] }>();

  for (const t of allTrades) {
    const mode = (t as unknown as Record<string, unknown>).mode as string | undefined ?? "UNKNOWN";
    if (!modeMap.has(mode)) modeMap.set(mode, { wins: [], losses: [] });
    const e = modeMap.get(mode)!;
    if (t.pnlPct > 0) e.wins.push(t.pnlPct);
    else               e.losses.push(Math.abs(t.pnlPct));
  }

  const result: Record<string, KellyResult> = {};

  for (const [mode, e] of modeMap) {
    const totalTrades = e.wins.length + e.losses.length;
    if (totalTrades < 10) continue;

    const winRate      = e.wins.length   / totalTrades;
    const avgWin       = e.wins.length   > 0 ? e.wins.reduce((s, v)   => s + v, 0) / e.wins.length   : 0;
    const avgLoss      = e.losses.length > 0 ? e.losses.reduce((s, v) => s + v, 0) / e.losses.length : 1;
    const winLossRatio = avgLoss > 0 ? avgWin / avgLoss : avgWin;

    const b     = winLossRatio;
    const p     = winRate;
    const kelly = b > 0 ? (p * (b + 1) - 1) / b : 0;
    const safe  = Math.max(0, kelly / 2);
    const final = Math.min(safe, 0.10);

    const confidence: KellyResult["confidence"] =
      totalTrades >= 50 ? "HIGH" : totalTrades >= 20 ? "MEDIUM" : "LOW";

    result[mode] = {
      coin:          "ALL",
      winRate:       Math.round(winRate * 1000) / 10,
      winLossRatio:  Math.round(winLossRatio * 100) / 100,
      kellyFraction: Math.round(kelly * 10000) / 10000,
      safeFraction:  Math.round(final * 10000) / 10000,
      suggestedUsdt: 0,
      confidence,
    };
  }

  return result;
}

// ── Saat haritası ─────────────────────────────────────────────────────────────

function buildHourMap(allTrades: ClosedTrade[]): HourStats[] {
  const map = new Map<number, {
    wins: number; trades: number; totalPnl: number;
    modePnl: Record<string, number>;
  }>();

  for (const t of allTrades) {
    const hour = new Date(t.sellTimestamp).getHours();
    const mode = (t as unknown as Record<string, unknown>).mode as string | undefined ?? "UNKNOWN";
    if (!map.has(hour)) map.set(hour, { wins: 0, trades: 0, totalPnl: 0, modePnl: {} });
    const e = map.get(hour)!;
    e.trades++;
    e.totalPnl += t.pnlUsdt;
    if (t.pnlUsdt > 0) e.wins++;
    e.modePnl[mode] = (e.modePnl[mode] ?? 0) + t.pnlUsdt;
  }

  const results: HourStats[] = [];
  for (const [hour, e] of map) {
    const bestMode = Object.entries(e.modePnl).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "N/A";
    results.push({
      hour,
      trades:  e.trades,
      winRate: Math.round((e.wins / e.trades) * 1000) / 10,
      avgPnl:  Math.round((e.totalPnl / e.trades) * 10000) / 10000,
      bestMode,
    });
  }

  return results.sort((a, b) => a.hour - b.hour);
}

// ── Ana güncelleme fonksiyonu ─────────────────────────────────────────────────

export function updateMLBridge(): void {
  try {
    let fullTrades: ClosedTrade[] = [];
    try {
      fullTrades = JSON.parse(
        readFileSync(join(DATA_DIR, "closed-trades.json"), "utf-8")
      ) as ClosedTrade[];
    } catch { fullTrades = []; }

    if (fullTrades.length < 10) {
      logger.info({ trades: fullTrades.length }, "ml-bridge: yeterli veri yok (min 10)");
      return;
    }

    const combinations = analyzeCombinations(fullTrades);
    const coinRanking  = rankCoins(fullTrades);
    const kellyByMode  = computeKellyByMode(fullTrades);
    const hourMap      = buildHourMap(fullTrades);

    const bannedCombos = combinations
      .filter(c => c.banned)
      .map(c => `${c.coin}|${c.regime}|${c.mode}`);

    const topCombos   = combinations.filter(c => !c.banned && c.trades >= 5).slice(0, 10);
    const worstCombos = [...combinations].filter(c => c.trades >= 5)
      .sort((a, b) => a.avgPnl - b.avgPnl).slice(0, 10);

    _cache = {
      updatedAt:   Date.now(),
      totalTrades: fullTrades.length,
      combinations,
      coinRanking,
      kellyByMode,
      hourMap,
      bannedCombos,
      topCombos,
      worstCombos,
    };

    saveCache();
    logger.info({
      trades:    fullTrades.length,
      banned:    bannedCombos.length,
      coinCount: coinRanking.length,
    }, "ml-bridge: güncellendi");

  } catch (err) {
    logger.warn({ err }, "ml-bridge: güncelleme hatası");
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export function isComboBanned(coin: string, regime: string, mode: string): boolean {
  return _cache.bannedCombos.includes(`${coin}|${regime}|${mode}`);
}

export function getTopCoins(limit = 5): CoinRankEntry[] {
  return _cache.coinRanking.filter(c => c.recommendation !== "AVOID").slice(0, limit);
}

export function getKellySize(mode: string, portfolioUsdt: number): number {
  const kelly = _cache.kellyByMode[mode];
  if (!kelly) return portfolioUsdt * 0.05;
  return Math.round(portfolioUsdt * kelly.safeFraction * 100) / 100;
}

export function getBestModeForHour(hour: number): string | null {
  const h = _cache.hourMap.find(e => e.hour === hour);
  return h?.bestMode ?? null;
}

export function getMLBridgeCache(): MLBridgeCache {
  return { ..._cache };
}

export function recordMLTrade(params: {
  coin:         string;
  pnl:          number;
  pnlPct:       number;
  regime:       string;
  reason:       string;
  side:         "live" | "shadow";
  buyPrice:     number;
  sellPrice:    number;
  amount:       number;
  buyTimestamp: string;
  qualityScore?: number;
  mode?:        string;
}): void {
  void params.pnl; void params.pnlPct; void params.mode;
  void (async () => {
    try {
      const { getCurrentGeneration, recordGenerationTrade } = await import("./generation-engine.js");
      const generation = getCurrentGeneration();
      recordGenerationTrade();
      const { recordTrade } = await import("./analytics-engine.js");
      recordTrade({
        symbol:       `${params.coin}USDT`,
        buyPrice:     params.buyPrice,
        sellPrice:    params.sellPrice,
        amount:       params.amount,
        buyTimestamp: params.buyTimestamp,
        regime:       params.regime,
        exitReason:   params.reason,
        qualityScore: params.qualityScore ?? 52,
        entryReason:  `${params.side.toUpperCase()} GREEN: ${params.coin}`,
        generation,
      });
    } catch (err) {
      logger.warn({ err }, "ml-data-bridge: recordMLTrade hatası");
    }
  })();
}

export function getCoinScore(coin: string): number {
  return _cache.coinRanking.find(c => c.coin === coin)?.score ?? 50;
}

export function getBannedCombos(): string[] {
  return [..._cache.bannedCombos];
}

export function getMLStats(): { recordCount: number; lastUpdated: number } {
  return {
    recordCount: _cache.totalTrades,
    lastUpdated: _cache.updatedAt,
  };
}

// ── Zamanlayıcı ───────────────────────────────────────────────────────────────

let _updateTimer: ReturnType<typeof setInterval> | null = null;

export function startMLBridge(): void {
  updateMLBridge();
  _updateTimer = setInterval(updateMLBridge, UPDATE_INTERVAL_MS);
  logger.info({ intervalMs: UPDATE_INTERVAL_MS }, "ml-bridge: başlatıldı");
}

export function stopMLBridge(): void {
  if (_updateTimer) { clearInterval(_updateTimer); _updateTimer = null; }
}
