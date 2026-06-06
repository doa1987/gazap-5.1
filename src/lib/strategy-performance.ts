// ── Strateji Performans Logu + Adaptif Sistem ────────────────────────────────
// Her işlem kapanınca kaydedilir. Coin listesi simple-bot state'inden dinamik okunur.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { type StrategyModeName, setStrategyMode, getEffectiveLiveMode, getEffectiveShadowMode } from "./strategy-mode.js";
import { sendAlert } from "./notifier.js";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const PERF_FILE  = join(DATA_DIR, "strategy-performance.json");
const MAX_LOG    = 200;   // Mod başına max kayıt
const MAX_ADAPT  = 50;    // Adaptasyon geçmişi max

// ── Tip tanımları ──────────────────────────────────────────────────────────────

export interface TradeRecord {
  ts:         number;
  coin:       string;
  pnl:        number;
  pnlPct:     number;
  regime:     string;  // BULL / CHAOS / CAUTION / SIDEWAYS / RECOVERY
  hour:       number;  // 0-23
  reason:     string;  // TP1 / TP2 / SL / TRAILING / BREAKEVEN
  durationMs: number;
  mode:       StrategyModeName;
  side:       "live" | "shadow";
}

interface PnlStat { trades: number; wins: number; totalPnl: number; }

interface ModeLog {
  trades:  number;
  wins:    number;
  losses:  number;
  totalPnl: number;
  log:     TradeRecord[];
}

interface AdaptRecord {
  ts:     number;
  side:   "live" | "shadow";
  from:   StrategyModeName;
  to:     StrategyModeName;
  reason: string;
}

interface PerfStore {
  live:            Record<string, ModeLog>;
  shadow:          Record<string, ModeLog>;
  adaptationLog:   AdaptRecord[];
}

// ── Mod sırası (adaptasyon için) ──────────────────────────────────────────────

const MODE_RANK: Record<StrategyModeName, number> = {
  GUVENLI:        1,
  MEAN_REVERSION: 2,
  SCALP:          3,
  VOLATILITE:     4,
  DINAMIK:        5,
  MOMENTUM_RIDE:  6,
  AGRESIF:        7,
  OTOMATIK:       0,
  KAOS:           0,
  AUTO_TUNE:      0,
  SNIPER:         0,
};

const RANK_TO_MODE: Record<number, StrategyModeName> = {
  1: "GUVENLI",
  2: "MEAN_REVERSION",
  3: "SCALP",
  4: "VOLATILITE",
  5: "DINAMIK",
  6: "MOMENTUM_RIDE",
  7: "AGRESIF",
};

// ── State ──────────────────────────────────────────────────────────────────────

function emptyModeLog(): ModeLog {
  return { trades: 0, wins: 0, losses: 0, totalPnl: 0, log: [] };
}

function emptyStore(): PerfStore {
  return { live: {}, shadow: {}, adaptationLog: [] };
}

let store: PerfStore = emptyStore();
let _adaptFrozen = false; // CHAOS'ta dondurulur

function loadStore(): void {
  try {
    const raw = JSON.parse(readFileSync(PERF_FILE, "utf-8")) as PerfStore;
    store = { ...emptyStore(), ...raw };
    if (!store.adaptationLog) store.adaptationLog = [];
  } catch { /* ilk çalışma */ }
}

function saveStore(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(PERF_FILE, JSON.stringify(store), "utf-8");
  } catch (err) { logger.warn({ err }, "strategy-performance: persist hatası"); }
}

loadStore();

function getModeLog(side: "live" | "shadow", mode: StrategyModeName): ModeLog {
  if (!store[side][mode]) store[side][mode] = emptyModeLog();
  return store[side][mode]!;
}

// ── Kayıt ──────────────────────────────────────────────────────────────────────

export function recordStrategyTrade(params: {
  mode:       StrategyModeName;
  side:       "live" | "shadow";
  coin:       string;
  pnl:        number;
  pnlPct:     number;
  durationMs: number;
  regime:     string;
  hour:       number;
  reason:     string;
}): void {
  const { mode, side, coin, pnl, pnlPct, durationMs, regime, hour, reason } = params;
  const ml = getModeLog(side, mode);

  const rec: TradeRecord = {
    ts: Date.now(), coin, pnl, pnlPct, regime, hour, reason, durationMs, mode, side,
  };

  ml.log.push(rec);
  if (ml.log.length > MAX_LOG) ml.log.shift();

  ml.trades++;
  if (pnl >= 0) ml.wins++; else ml.losses++;
  ml.totalPnl = Math.round((ml.totalPnl + pnl) * 10000) / 10000;

  saveStore();
  logger.info({ side, mode, coin, pnl: pnl.toFixed(4), pnlPct: pnlPct.toFixed(2) }, "strategy-performance: trade recorded");
}

// ── İstatistik ─────────────────────────────────────────────────────────────────

export function getStrategyStats(mode: StrategyModeName, side: "live" | "shadow") {
  const ml = getModeLog(side, mode);
  const log = ml.log;

  const winRate    = ml.trades > 0 ? (ml.wins / ml.trades) * 100 : 0;
  const avgPnl     = ml.trades > 0 ? ml.totalPnl / ml.trades    : 0;
  const bestTrade  = log.length ? Math.max(...log.map(r => r.pnl)) : 0;
  const worstTrade = log.length ? Math.min(...log.map(r => r.pnl)) : 0;
  const avgDuration= log.length ? log.reduce((s, r) => s + r.durationMs, 0) / log.length : 0;

  // Rejime göre
  const byRegime: Record<string, PnlStat> = {};
  for (const r of log) {
    if (!byRegime[r.regime]) byRegime[r.regime] = { trades: 0, wins: 0, totalPnl: 0 };
    byRegime[r.regime]!.trades++;
    if (r.pnl >= 0) byRegime[r.regime]!.wins++;
    byRegime[r.regime]!.totalPnl += r.pnl;
  }

  // Saate göre
  const byHour: Record<number, PnlStat> = {};
  for (const r of log) {
    if (!byHour[r.hour]) byHour[r.hour] = { trades: 0, wins: 0, totalPnl: 0 };
    byHour[r.hour]!.trades++;
    if (r.pnl >= 0) byHour[r.hour]!.wins++;
    byHour[r.hour]!.totalPnl += r.pnl;
  }

  // Coin bazlı
  const byCoin: Record<string, { trades: number; wins: number; totalPnl: number }> = {};
  for (const r of log) {
    if (!byCoin[r.coin]) byCoin[r.coin] = { trades: 0, wins: 0, totalPnl: 0 };
    byCoin[r.coin]!.trades++;
    if (r.pnl >= 0) byCoin[r.coin]!.wins++;
    byCoin[r.coin]!.totalPnl += r.pnl;
  }

  // Son 5 işlem trend
  const last5   = log.slice(-5).map(r => r.pnl >= 0);
  const last5Wins = last5.filter(Boolean).length;
  const recentTrend: "improving" | "declining" | "stable" =
    last5.length < 3 ? "stable"
    : last5Wins >= 4 ? "improving"
    : last5Wins <= 1 ? "declining"
    : "stable";

  return {
    trades: ml.trades, wins: ml.wins, losses: ml.losses,
    winRate: Math.round(winRate * 10) / 10,
    totalPnl: ml.totalPnl,
    avgPnl: Math.round(avgPnl * 10000) / 10000,
    bestTrade: Math.round(bestTrade * 10000) / 10000,
    worstTrade: Math.round(worstTrade * 10000) / 10000,
    avgDurationMs: Math.round(avgDuration),
    byRegime, byHour, byCoin,
    recentTrend,
    last5: log.slice(-5).map(r => ({ pnl: r.pnl, coin: r.coin, reason: r.reason, ts: r.ts })),
    log: log.slice(-20), // son 20 kayıt API'ye
  };
}

export function getAllPerformance() {
  const MODES: StrategyModeName[] = [
    "SCALP", "GUVENLI", "DINAMIK", "AGRESIF",
    "MEAN_REVERSION", "MOMENTUM_RIDE", "VOLATILITE", "OTOMATIK",
    "KAOS", "AUTO_TUNE",
  ];
  // Store'da kayıtlı ama MODES listesinde olmayan dinamik modları da dahil et
  const extraLive   = Object.keys(store.live)   as StrategyModeName[];
  const extraShadow = Object.keys(store.shadow) as StrategyModeName[];
  const allModes    = [...new Set([...MODES, ...extraLive, ...extraShadow])];

  const result: Record<string, { live: ReturnType<typeof getStrategyStats>; shadow: ReturnType<typeof getStrategyStats> }> = {};
  for (const mode of allModes) {
    result[mode] = { live: getStrategyStats(mode, "live"), shadow: getStrategyStats(mode, "shadow") };
  }
  return { modes: result, adaptationLog: [...store.adaptationLog].reverse().slice(0, 20) };
}

/** Diskteki tüm modların toplam trade sayısını döner (KAOS/AUTO_TUNE dahil). */
export function getTotalStrategyTrades(): number {
  let total = 0;
  for (const ml of Object.values(store.live))   total += ml.trades;
  for (const ml of Object.values(store.shadow)) total += ml.trades;
  return total;
}

export function resetPerformance(side?: "live" | "shadow"): void {
  if (!side) { store = emptyStore(); }
  else { store[side] = {}; }
  saveStore();
  logger.info({ side: side ?? "all" }, "strategy-performance: sıfırlandı");
}

// ── Adaptasyon ─────────────────────────────────────────────────────────────────

export function setAdaptationFrozen(frozen: boolean): void {
  _adaptFrozen = frozen;
}

export function evaluateAdaptation(
  side:    "live" | "shadow",
  regime:  string,
): { shouldChange: boolean; fromMode: StrategyModeName; toMode: StrategyModeName; reason: string } | null {
  if (_adaptFrozen) return null;
  if (regime === "CHAOS") return null;

  const currentMode = side === "live" ? getEffectiveLiveMode() : getEffectiveShadowMode();
  if (currentMode === "OTOMATIK") return null; // OTOMATIK dışarıdan yönetilir

  const rank = MODE_RANK[currentMode];
  if (!rank) return null;

  const ml   = getModeLog(side, currentMode);
  const last5 = ml.log.slice(-5);
  if (last5.length < 3) return null; // yeterli veri yok

  const losses   = last5.filter(r => r.pnl < 0).length;
  const wins     = last5.filter(r => r.pnl >= 0).length;
  const isCaution = regime === "CAUTION" || regime === "SIDEWAYS";

  const lossThreshold = isCaution ? 2 : 3; // CAUTION daha hassas
  const winThreshold  = 4;

  if (losses >= lossThreshold && rank > 1) {
    const toMode = RANK_TO_MODE[rank - 1]!;
    return {
      shouldChange: true, fromMode: currentMode, toMode,
      reason: `Son 5 işlemde ${losses} zarar (${isCaution ? "CAUTION" : "normal"} mod)`,
    };
  }
  if (wins >= winThreshold && rank < 7) {
    const toMode = RANK_TO_MODE[rank + 1]!;
    return {
      shouldChange: true, fromMode: currentMode, toMode,
      reason: `Son 5 işlemde ${wins} kâr — performans iyi`,
    };
  }
  return null;
}

export async function applyAdaptation(
  side:   "live" | "shadow",
  regime: string,
): Promise<void> {
  const adapt = evaluateAdaptation(side, regime);
  if (!adapt?.shouldChange) return;

  await setStrategyMode(side, adapt.toMode);

  const rec: AdaptRecord = {
    ts: Date.now(), side, from: adapt.fromMode, to: adapt.toMode, reason: adapt.reason,
  };
  store.adaptationLog.push(rec);
  if (store.adaptationLog.length > MAX_ADAPT) store.adaptationLog.shift();
  saveStore();

  logger.info({ side, from: adapt.fromMode, to: adapt.toMode, reason: adapt.reason },
    "strategy-performance: adaptasyon uygulandı");

  try {
    await sendAlert(
      `📊 Strateji Adaptasyon [${side === "live" ? "LIVE" : "SHADOW"}]`,
      `${adapt.fromMode} → ${adapt.toMode}\n${adapt.reason}`,
    );
  } catch { /* Telegram hatası kritik değil */ }
}
