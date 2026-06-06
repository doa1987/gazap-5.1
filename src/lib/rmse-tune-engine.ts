// ── RMSE Auto-Tune Engine v2 ──────────────────────────────────────────────────
// Trades RMSE scalp params (tp1, tp2, sl, momTick, qualMin) for live & shadow.
// COMPLETELY SEPARATE from auto-tuning-engine.ts (which tunes DCA params).
//
// Phase flow: collecting → optimizing → validating → promoting
// Shadow: 50 trades, step 0.01 | Live: 100 trades, step 0.005
// Param changes only applied when user clicks "Promote" → writes override file.
// strategy-mode.ts reads override file via getLiveTuneOverride/getShadowTuneOverride.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname }         from "node:path";
import { fileURLToPath }         from "node:url";
import { logger }                from "./logger.js";
import { sendTelegram, isTelegramEnabled } from "./notifier.js";

const DATA_DIR     = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const TUNE_LOG_FILE = join(DATA_DIR, "tune-log.json");
const MAX_TUNE_LOG  = 500;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TuneParams {
  tp1:      number;   // min 0.20, max 1.0
  tp2:      number;   // min 0.35, max 2.0
  sl:       number;   // min 0.25, max 1.5
  momTick:  number;   // min 2, max 8
  qualMin:  number;   // min 45, max 80
}

export interface TuneTradeResult {
  ts:      number;
  coin:    string;
  pnl:     number;
  pnlPct:  number;
  reason:  string;
  params:  TuneParams;
  regime:  string;
  winLoss: "win" | "loss" | "neutral";
}

export interface TuneScore {
  avgPnl:       number;
  winRate:      number;
  profitFactor: number;
  sharpe:       number;
  score:        number;
  tradeCount:   number;
  coinCount:    number;
  daySpan:      number;
}

export interface TuneHistoryEntry {
  ts:           number;
  param:        keyof TuneParams;
  fromValue:    number;
  toValue:      number;
  scoreBefore:  number;
  scoreAfter:   number;
  result:       "improved" | "degraded" | "neutral";
  tradeCount:   number;
}

export interface TuneLogEntry {
  ts:         number;
  side:       "live" | "shadow";
  event:      "optimize_step" | "degrade_reset" | "validation_ok" | "validation_fail" | "frozen" | "phase_change";
  phase?:     string;
  param?:     keyof TuneParams;
  fromValue?: number;
  toValue?:   number;
  score?:     number;
  baseline?:  number;
  reason?:    string;
  params?:    TuneParams;
}

export interface TuneState {
  side:              "live" | "shadow";
  enabled:           boolean;
  currentParams:     TuneParams;
  baseline:          TuneScore | null;
  activeParam:       keyof TuneParams | null;
  direction:         "up" | "down" | "idle";
  stepCount:         number;
  phase:             "collecting" | "optimizing" | "validating" | "promoting";
  tradeWindow:       TuneTradeResult[];
  history:           TuneHistoryEntry[];
  lastTuneAt:        number | null;
  pendingPromotion:  TuneParams | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────

export const DEFAULT_PARAMS: TuneParams = {
  tp1: 0.25, tp2: 0.40, sl: 0.40, momTick: 3, qualMin: 55,
};

const PARAM_LIMITS: Record<keyof TuneParams, { min: number; max: number; step: number }> = {
  tp1:     { min: 0.20, max: 1.0, step: 0.01  },
  tp2:     { min: 0.35, max: 2.0, step: 0.01  },
  sl:      { min: 0.25, max: 1.5, step: 0.01  },
  momTick: { min: 2,    max: 8,   step: 1     },
  qualMin: { min: 45,   max: 80,  step: 1     },
};

// ── State ─────────────────────────────────────────────────────────────────────

function makeInitialState(side: "live" | "shadow"): TuneState {
  return {
    side,
    enabled:          false,
    currentParams:    { ...DEFAULT_PARAMS },
    baseline:         null,
    activeParam:      null,
    direction:        "idle",
    stepCount:        0,
    phase:            "collecting",
    tradeWindow:      [],
    history:          [],
    lastTuneAt:       null,
    pendingPromotion: null,
  };
}

let liveState:   TuneState = makeInitialState("live");
let shadowState: TuneState = makeInitialState("shadow");

// Override: applied to strategy-mode when user promotes
let liveOverride:   TuneParams | null = null;
let shadowOverride: TuneParams | null = null;

// ── Stability Context ─────────────────────────────────────────────────────────
// Populated by recordSignalSnapshot every bot cycle (~10s)
const healthHistory: number[] = [];   // breadth health 0–100, last 30 readings
const lastFrozenLogAt: Record<"live" | "shadow", number> = { live: 0, shadow: 0 };

// ── Persist / Load ────────────────────────────────────────────────────────────

function stateFile(side: "live" | "shadow")     { return join(DATA_DIR, `tune-state-${side}.json`); }
function overrideFile(side: "live" | "shadow")  { return join(DATA_DIR, `tune-override-${side}.json`); }

function persist(s: TuneState): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(stateFile(s.side), JSON.stringify(s, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, `rmse-tune: persist(${s.side}) failed`); }
}

function persistOverride(side: "live" | "shadow", p: TuneParams | null): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    if (p) {
      writeFileSync(overrideFile(side), JSON.stringify(p, null, 2), "utf-8");
    } else {
      // Remove override by writing null
      writeFileSync(overrideFile(side), "null", "utf-8");
    }
  } catch (err) { logger.warn({ err }, `rmse-tune: persistOverride(${side}) failed`); }
}

function loadState(side: "live" | "shadow"): TuneState {
  try {
    const raw = JSON.parse(readFileSync(stateFile(side), "utf-8")) as Partial<TuneState>;
    const base = makeInitialState(side);
    return { ...base, ...raw, side };
  } catch { return makeInitialState(side); }
}

function loadOverride(side: "live" | "shadow"): TuneParams | null {
  try {
    const raw = JSON.parse(readFileSync(overrideFile(side), "utf-8")) as TuneParams | null;
    return raw;
  } catch { return null; }
}

// ── Tune Log ──────────────────────────────────────────────────────────────────

function appendTuneLog(entry: TuneLogEntry): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    let log: TuneLogEntry[] = [];
    try { log = JSON.parse(readFileSync(TUNE_LOG_FILE, "utf-8")) as TuneLogEntry[]; } catch { /* new file */ }
    log.push(entry);
    if (log.length > MAX_TUNE_LOG) log = log.slice(-MAX_TUNE_LOG);
    writeFileSync(TUNE_LOG_FILE, JSON.stringify(log, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "rmse-tune: appendTuneLog failed"); }
}

export function getTuneLog(limit = 50): TuneLogEntry[] {
  try {
    const log = JSON.parse(readFileSync(TUNE_LOG_FILE, "utf-8")) as TuneLogEntry[];
    return log.slice(-limit).reverse();
  } catch { return []; }
}

// Load on startup
liveState     = loadState("live");
shadowState   = loadState("shadow");
liveOverride  = loadOverride("live");
shadowOverride = loadOverride("shadow");

logger.info(
  { livePhase: liveState.phase, shadowPhase: shadowState.phase,
    liveEnabled: liveState.enabled, shadowEnabled: shadowState.enabled },
  "rmse-tune-engine: loaded",
);

// ── Score Computation ─────────────────────────────────────────────────────────

function computeScore(trades: TuneTradeResult[]): TuneScore {
  const sells  = trades.filter(t => t.pnl !== 0);
  if (sells.length === 0) {
    return { avgPnl: 0, winRate: 0, profitFactor: 0, sharpe: 0, score: 0, tradeCount: 0, coinCount: 0, daySpan: 0 };
  }
  const wins   = sells.filter(t => t.pnl > 0);
  const losses = sells.filter(t => t.pnl < 0);

  const avgPnl       = sells.reduce((s, t) => s + t.pnl, 0) / sells.length;
  const winRate      = wins.length / sells.length;
  const grossProfit  = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss    = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : 0;

  const std    = Math.sqrt(sells.reduce((s, t) => s + Math.pow(t.pnl - avgPnl, 2), 0) / sells.length);
  const sharpe = std > 0 ? avgPnl / std : 0;

  const score =
    (avgPnl                           * 0.5) +
    (winRate                          * 0.2) +
    (Math.min(profitFactor / 10, 1)   * 0.2) +
    (Math.min(Math.max(sharpe, 0), 1) * 0.1);

  const coinCount = new Set(sells.map(t => t.coin)).size;
  const daySpan   = sells.length > 1
    ? (sells[sells.length - 1]!.ts - sells[0]!.ts) / (1000 * 60 * 60 * 24)
    : 0;

  return {
    avgPnl:       parseFloat(avgPnl.toFixed(4)),
    winRate:      parseFloat(winRate.toFixed(4)),
    profitFactor: parseFloat(profitFactor.toFixed(4)),
    sharpe:       parseFloat(sharpe.toFixed(4)),
    score:        parseFloat(score.toFixed(6)),
    tradeCount:   sells.length,
    coinCount,
    daySpan:      parseFloat(daySpan.toFixed(2)),
  };
}

// ── Window Readiness ──────────────────────────────────────────────────────────

function isWindowReady(s: TuneState): boolean {
  const trades    = s.tradeWindow;
  const minTrades = s.side === "shadow" ? 50 : 100;
  const coins     = new Set(trades.map(t => t.coin)).size;
  const daySpan   = trades.length > 1
    ? (trades[trades.length - 1]!.ts - trades[0]!.ts) / (1000 * 60 * 60 * 24)
    : 0;
  return trades.length >= minTrades && coins >= 5 && daySpan >= 7;
}

// ── Market Stability ──────────────────────────────────────────────────────────
// Freezes tuning when: CHAOS/HALTED regime, breadth < 20%, or volatility > 4σ

function isMarketStable(regime: string): boolean {
  void regime; // Auto-Tune orkestratörden bağımsız çalışır — CHAOS/HALTED'da dondurulmaz
  if (healthHistory.length >= 5) {
    const latest = healthHistory[healthHistory.length - 1] ?? 0;
    if (latest < 20) return false;                             // breadth < %20
    if (healthHistory.length >= 10) {
      const mean = healthHistory.reduce((a, b) => a + b, 0) / healthHistory.length;
      const std  = Math.sqrt(healthHistory.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / healthHistory.length);
      if (std > 12) return false;                             // volatilite > 12σ
    }
  }
  return true;
}

function getStabilityReason(regime: string): string {
  void regime; // Orkestratör rejimi artık tune'u dondurmaz
  if (healthHistory.length >= 5) {
    const latest = healthHistory[healthHistory.length - 1] ?? 0;
    if (latest < 20) return `Breadth zayıf (%${latest.toFixed(0)} < 20)`;
    if (healthHistory.length >= 10) {
      const mean = healthHistory.reduce((a, b) => a + b, 0) / healthHistory.length;
      const std  = Math.sqrt(healthHistory.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / healthHistory.length);
      if (std > 12) return `Volatilite aşırı (σ=${std.toFixed(1)} > 12)`;
    }
  }
  return "ADX düşük / stabilite yetersiz";
}

// ── Param Selection ───────────────────────────────────────────────────────────

function selectNextParam(s: TuneState): keyof TuneParams {
  const losses = s.tradeWindow.filter(t => t.pnl < 0);
  if (losses.length === 0) return "qualMin";

  const slHits   = losses.filter(t => t.reason.includes("SL") || t.reason.includes("-SL")).length;
  const tp1Miss  = losses.filter(t => t.reason.includes("TP1")).length;
  const momMiss  = losses.filter(t => t.reason.toLowerCase().includes("erken")).length;

  if (slHits  > losses.length * 0.5)  return "sl";
  if (tp1Miss > losses.length * 0.4)  return "tp1";
  if (momMiss > losses.length * 0.3)  return "momTick";
  return "qualMin";
}

function getStep(param: keyof TuneParams, side: "live" | "shadow"): number {
  const base = PARAM_LIMITS[param].step;
  return side === "live" ? base * 0.5 : base;
}

// ── Apply Tune Step ───────────────────────────────────────────────────────────

function applyTuneStep(s: TuneState, score: TuneScore): TuneParams {
  const param   = s.activeParam ?? selectNextParam(s);
  const step    = getStep(param, s.side);
  const limits  = PARAM_LIMITS[param];
  const current = s.currentParams[param];

  let newValue: number;

  if (s.direction === "idle") {
    newValue = Math.min(current + step, limits.max);
  } else if (score.score > (s.baseline?.score ?? 0)) {
    if (s.direction === "up") {
      newValue = Math.min(current + step, limits.max);
    } else {
      newValue = Math.max(current - step, limits.min);
    }
  } else {
    if (s.direction === "up") {
      newValue = Math.max(current - step * 2, limits.min);
    } else {
      newValue = Math.min(current + step * 2, limits.max);
    }
  }

  // Round to avoid floating point drift
  newValue = parseFloat(newValue.toFixed(3));

  return { ...s.currentParams, [param]: newValue };
}

// ── Run Tune Cycle ────────────────────────────────────────────────────────────

function runTuneCycle(s: TuneState, lastRegime: string): TuneState {
  if (!s.enabled) return s;

  if (!isMarketStable(lastRegime)) {
    const now = Date.now();
    if (now - lastFrozenLogAt[s.side] > 3_600_000) {  // max 1/saat log
      lastFrozenLogAt[s.side] = now;
      const reason = getStabilityReason(lastRegime);
      appendTuneLog({ ts: now, side: s.side, event: "frozen", phase: s.phase, reason });
      logger.info({ side: s.side, reason, phase: s.phase }, "rmse-tune: donduruldu (piyasa stabilite)");
    }
    return s;
  }

  const score = computeScore(s.tradeWindow);

  // Degradation guard — if score dropped >20% from baseline, reset
  if (s.baseline && score.score < s.baseline.score * 0.80 && s.phase !== "collecting") {
    logger.warn({ side: s.side, scoreDrop: s.baseline.score - score.score }, "rmse-tune: degradation guard — resetting");
    void sendTuneAlert(s.side, "⚠️ Performans %20 düştü — parametreler varsayılana döndürüldü");
    appendTuneLog({ ts: Date.now(), side: s.side, event: "degrade_reset", score: score.score, baseline: s.baseline.score, params: s.currentParams });
    return {
      ...makeInitialState(s.side),
      enabled: s.enabled,
      history: s.history,
    };
  }

  if (s.phase === "collecting") {
    if (!isWindowReady(s)) return s;
    logger.info({ side: s.side, trades: s.tradeWindow.length, score: score.score }, "rmse-tune: collecting → optimizing");
    appendTuneLog({ ts: Date.now(), side: s.side, event: "phase_change", phase: "collecting→optimizing", score: score.score });
    return { ...s, phase: "optimizing", baseline: score, lastTuneAt: Date.now() };
  }

  if (s.phase === "optimizing") {
    if (!isWindowReady(s)) return s;
    const param     = selectNextParam(s);
    const newParams = applyTuneStep(s, score);
    const direction = newParams[param] > s.currentParams[param] ? "up" : "down";
    logger.info({ side: s.side, param, from: s.currentParams[param], to: newParams[param] }, "rmse-tune: optimizing step");
    appendTuneLog({
      ts: Date.now(), side: s.side, event: "optimize_step", param,
      fromValue: s.currentParams[param], toValue: newParams[param],
      score: score.score, baseline: s.baseline?.score, params: newParams,
    });
    return {
      ...s,
      phase:         "validating",
      currentParams: newParams,
      activeParam:   param,
      direction,
      stepCount:     s.stepCount + 1,
      tradeWindow:   [],   // Start fresh window for validation
      lastTuneAt:    Date.now(),
    };
  }

  if (s.phase === "validating") {
    if (!isWindowReady(s)) return s;

    const baseline = s.baseline?.score ?? 0;
    const entry: TuneHistoryEntry = {
      ts:          Date.now(),
      param:       s.activeParam ?? "tp1",
      fromValue:   parseFloat(s.history.length > 0 ? String(s.history[s.history.length - 1]!.toValue) : String(DEFAULT_PARAMS[s.activeParam ?? "tp1"])),
      toValue:     s.currentParams[s.activeParam ?? "tp1"],
      scoreBefore: baseline,
      scoreAfter:  score.score,
      result:      score.score > baseline ? "improved" : score.score < baseline * 0.95 ? "degraded" : "neutral",
      tradeCount:  s.tradeWindow.length,
    };
    const history = [...s.history, entry].slice(-50);

    if (score.score > baseline) {
      logger.info({ side: s.side, score: score.score, baseline }, "rmse-tune: validation SUCCESS → promoting");
      void sendTuneReport(s, score);
      appendTuneLog({ ts: Date.now(), side: s.side, event: "validation_ok", score: score.score, baseline, params: s.currentParams });
      return { ...s, phase: "promoting", pendingPromotion: s.currentParams, history, lastTuneAt: Date.now() };
    } else {
      logger.info({ side: s.side, score: score.score, baseline }, "rmse-tune: validation failed → retry optimizing");
      appendTuneLog({ ts: Date.now(), side: s.side, event: "validation_fail", score: score.score, baseline, params: s.currentParams });
      return { ...s, phase: "optimizing", tradeWindow: [], history, lastTuneAt: Date.now() };
    }
  }

  // promoting — stays here until user acts
  return s;
}

// ── Telegram ──────────────────────────────────────────────────────────────────

async function sendTuneAlert(side: "live" | "shadow", msg: string): Promise<void> {
  if (!isTelegramEnabled()) return;
  try {
    await sendTelegram(`🎯 Auto-Tune [${side.toUpperCase()}]\n${msg}`);
  } catch (err) { logger.warn({ err }, "rmse-tune: Telegram alert failed"); }
}

async function sendTuneReport(s: TuneState, score: TuneScore): Promise<void> {
  if (!isTelegramEnabled()) return;
  const last    = s.history.slice(-5);
  const changes = last.map(h =>
    `  ${String(h.param).toUpperCase()}: ${h.fromValue}→${h.toValue} (${h.result === "improved" ? "✅" : "❌"})`
  ).join("\n");

  const tag = s.side === "live" ? "🔴 LIVE" : "🔵 SHADOW";
  const lines = [
    `🎯 Auto-Tune Raporu [${tag}]`,
    `${s.tradeWindow.length} işlem analiz edildi`,
    ``,
    `📊 Mevcut Skor: ${score.score.toFixed(3)}`,
    `Win Rate: %${(score.winRate * 100).toFixed(0)}`,
    `Profit Factor: ${score.profitFactor.toFixed(2)}`,
    `Ort PnL: $${score.avgPnl.toFixed(3)}`,
    ``,
    `🔧 Son Ayarlamalar:`,
    changes || "  (ilk optimizasyon)",
    ``,
    `⚡ Faz: ${s.phase}`,
    s.phase === "promoting" ? "✅ Live'a öneri hazır — dashboard'dan onayla" : "",
  ].filter(l => l !== undefined);

  try { await sendTelegram(lines.join("\n")); }
  catch (err) { logger.warn({ err }, "rmse-tune: Telegram report failed"); }
}

// ── Internal state getter/setter ──────────────────────────────────────────────

function getState(side: "live" | "shadow"): TuneState {
  return side === "live" ? liveState : shadowState;
}

function setState(side: "live" | "shadow", next: TuneState): void {
  if (side === "live") liveState = next;
  else                  shadowState = next;
  persist(next);
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Called after each sell in simple-bot.ts (live) */
export function recordLiveTuneTrade(t: {
  coin:    string;
  pnl:     number;
  pnlPct:  number;
  reason:  string;
  regime?: string;
}): void {
  recordTrade("live", t);
}

/** Called after each sell in shadow-engine.ts */
export function recordShadowTuneTrade(t: {
  coin:    string;
  pnl:     number;
  pnlPct:  number;
  reason:  string;
  regime?: string;
}): void {
  recordTrade("shadow", t);
}

function recordTrade(side: "live" | "shadow", t: {
  coin: string; pnl: number; pnlPct: number; reason: string; regime?: string;
}): void {
  const s = getState(side);
  if (!s.enabled) return;

  const regime  = t.regime ?? "SIDEWAYS";
  const entry: TuneTradeResult = {
    ts:      Date.now(),
    coin:    t.coin,
    pnl:     t.pnl,
    pnlPct:  t.pnlPct,
    reason:  t.reason,
    params:  { ...s.currentParams },
    regime,
    winLoss: t.pnl > 0.001 ? "win" : t.pnl < -0.001 ? "loss" : "neutral",
  };

  // Keep last 200 trades in window
  const window = [...s.tradeWindow, entry].slice(-200);
  let next = { ...s, tradeWindow: window };

  // Try to advance phase every 10 new trades
  if (window.length % 10 === 0 || isWindowReady(next)) {
    next = runTuneCycle(next, regime);
  }

  setState(side, next);
}

/** GET tune state for API */
export function getLiveTuneState():   TuneState { return { ...liveState };   }
export function getShadowTuneState(): TuneState { return { ...shadowState }; }

/** Enable / disable tuning for a side */
export function setTuneEnabled(side: "live" | "shadow", enabled: boolean): void {
  const s = getState(side);
  setState(side, { ...s, enabled });
  logger.info({ side, enabled }, "rmse-tune: toggle");
}

/** Reset a side to initial state (keeps history) */
export function resetTune(side: "live" | "shadow"): void {
  const s = getState(side);
  const next: TuneState = { ...makeInitialState(side), enabled: s.enabled, history: s.history };
  setState(side, next);
  logger.info({ side }, "rmse-tune: reset");
}

/** Manually trigger a tune cycle (for testing / manual override) */
export function runManualTuneCycle(side: "live" | "shadow"): TuneState {
  const s   = getState(side);
  const last = s.tradeWindow.length > 0 ? s.tradeWindow[s.tradeWindow.length - 1]! : null;
  const next = runTuneCycle(s, last?.regime ?? "SIDEWAYS");
  setState(side, next);
  return { ...next };
}

/** Promote pending shadow params to live (called from route when user confirms) */
export function promoteShadowToLive(): { ok: boolean; params?: TuneParams; message?: string } {
  const s = shadowState;
  if (!s.pendingPromotion) return { ok: false, message: "Bekleyen öneri yok" };

  const params = { ...s.pendingPromotion };
  liveOverride = params;
  persistOverride("live", params);

  // Clear pendingPromotion in shadow state
  const next = { ...s, pendingPromotion: null, phase: "collecting" as const, tradeWindow: [] };
  setState("shadow", next);

  logger.info({ params }, "rmse-tune: shadow promoted to live");
  void sendTuneAlert("live", `✅ Shadow parametreleri live'a uygulandı\nTP1:%${params.tp1} TP2:%${params.tp2} SL:%${params.sl}`);

  return { ok: true, params };
}

/** Apply a param override directly (called from promote action on live state too) */
export function applyPromotionToLive(params: TuneParams): void {
  liveOverride = params;
  persistOverride("live", params);
  logger.info({ params }, "rmse-tune: live override applied");
}

/** Generic override setter used by GAZAP engine */
export function applyTuneOverride(side: "live" | "shadow", params: TuneParams): void {
  if (side === "live") { liveOverride = params; }
  else                 { shadowOverride = params; }
  persistOverride(side, params);
  logger.info({ side, params }, "rmse-tune: override applied by GAZAP");
}

/** Expose param limits for GAZAP engine */
export const PARAM_LIMITS_PUBLIC = PARAM_LIMITS;

/** Clear overrides (revert to mode defaults) */
export function clearTuneOverride(side: "live" | "shadow"): void {
  if (side === "live") liveOverride = null;
  else                  shadowOverride = null;
  persistOverride(side, null);
  logger.info({ side }, "rmse-tune: override cleared");
}

/** Read by strategy-mode.ts to apply on top of mode defaults */
export function getLiveTuneOverride():   TuneParams | null { return liveOverride;   }
export function getShadowTuneOverride(): TuneParams | null { return shadowOverride; }

/** Score for current window (for UI display) */
export function getCurrentScore(side: "live" | "shadow"): TuneScore {
  return computeScore(getState(side).tradeWindow);
}

// ── Signal Snapshot & Micro-Adjust Layer ──────────────────────────────────────
// Called every bot check cycle (~5s). Keeps params fresh without waiting for
// full trade windows. Adjustments are in-memory only — never written to disk.

export interface SignalSnapshot {
  ts:          number;
  coins:       Record<string, string>;
  health:      number;
  regime:      string;
  greenCount:  number;
  redCount:    number;
  amberCount:  number;
  totalCount:  number;
}

export interface MicroAdjust {
  active:  boolean;
  health:  number;
  reason:  string;
  delta:   Partial<TuneParams>;
  ts:      number;
}

let liveSignalSnapshot: SignalSnapshot | null = null;
let liveMicroAdjust:    MicroAdjust    | null = null;

function _computeHealth(coins: Record<string, string>): { health: number; green: number; amber: number; red: number; total: number } {
  const vals  = Object.values(coins);
  const total = vals.length || 1;
  const green = vals.filter(s => s === "GREEN").length;
  const amber = vals.filter(s => s === "AMBER").length;
  const red   = vals.filter(s => s === "RED").length;
  return { health: (green * 1.0 + amber * 0.5) / total, green, amber, red, total };
}

function _buildMicroAdjust(health: number, base: TuneParams): MicroAdjust {
  if (health < 0.30) {
    const pct    = Math.round((1 - health) * 100);
    const newSl  = parseFloat(Math.max(base.sl  * 0.85, 0.25).toFixed(3));
    const newTp2 = parseFloat(Math.max(base.tp2 * 0.90, 0.35).toFixed(3));
    return { active: true, health, reason: `Sinyaller %${pct} bearish — SL/TP2 sıkılaştırıldı`, delta: { sl: newSl, tp2: newTp2 }, ts: Date.now() };
  }
  if (health > 0.72) {
    const pct    = Math.round(health * 100);
    const newTp1 = parseFloat(Math.min(base.tp1 * 1.08, 1.0).toFixed(3));
    const newTp2 = parseFloat(Math.min(base.tp2 * 1.12, 2.0).toFixed(3));
    return { active: true, health, reason: `Sinyaller %${pct} bullish — TP1/TP2 genişletildi`, delta: { tp1: newTp1, tp2: newTp2 }, ts: Date.now() };
  }
  return { active: false, health, reason: "Nötr piyasa — parametre ayarı yok", delta: {}, ts: Date.now() };
}

/** Called from simple-bot check loop after all coins are evaluated. */
export function recordSignalSnapshot(coins: Record<string, string>, regime: string): void {
  const { health, green, amber, red, total } = _computeHealth(coins);
  liveSignalSnapshot = { ts: Date.now(), coins, health, regime, greenCount: green, redCount: red, amberCount: amber, totalCount: total };
  const base: TuneParams = { ...DEFAULT_PARAMS, ...(liveOverride ?? {}) };
  liveMicroAdjust        = _buildMicroAdjust(health, base);
  logger.debug({ health: health.toFixed(2), regime, microActive: liveMicroAdjust.active }, "rmse-tune: signal snapshot");

  // Track breadth health for stability context (0-100 scale)
  healthHistory.push(health * 100);
  if (healthHistory.length > 30) healthHistory.shift();
}

export function getSignalSnapshot():  SignalSnapshot | null { return liveSignalSnapshot; }
export function getLiveMicroAdjust(): MicroAdjust    | null { return liveMicroAdjust; }

/** Current market stability context for UI display */
export function getMarketStabilityStatus(): { ok: boolean; reason: string; breadthHealthPct: number; volatilitySigma: number } {
  const latest = healthHistory.length > 0 ? healthHistory[healthHistory.length - 1]! : -1;
  let ok = true; let reason = "";
  let sigma = 0;

  if (healthHistory.length >= 5 && latest >= 0) {
    if (latest < 20) {
      ok = false; reason = `Breadth zayıf (%${latest.toFixed(0)} < 20)`;
    } else if (healthHistory.length >= 10) {
      const mean = healthHistory.reduce((a, b) => a + b, 0) / healthHistory.length;
      sigma = parseFloat(Math.sqrt(healthHistory.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / healthHistory.length).toFixed(1));
      if (sigma > 12) { ok = false; reason = `Volatilite aşırı (σ=${sigma} > 12)`; }
    }
  }
  return { ok, reason, breadthHealthPct: latest >= 0 ? parseFloat(latest.toFixed(1)) : -1, volatilitySigma: sigma };
}

/**
 * AUTO_TUNE strateji modu için etkin parametreler.
 * currentParams + anlık sinyal micro-adjust uygulanmış hali.
 * strategy-mode.ts getLiveParams() tarafından AUTO_TUNE modunda çağrılır.
 */
export function getAutoTuneLiveParams(): TuneParams {
  const p = { ...liveState.currentParams };
  const ma = liveMicroAdjust;
  if (!ma?.active) return p;
  return {
    tp1:     ma.delta.tp1 !== undefined ? ma.delta.tp1 : p.tp1,
    tp2:     ma.delta.tp2 !== undefined ? ma.delta.tp2 : p.tp2,
    sl:      ma.delta.sl  !== undefined ? ma.delta.sl  : p.sl,
    momTick: p.momTick,
    qualMin: p.qualMin,
  };
}

/** AUTO_TUNE shadow modu için etkin parametreler (micro-adjust uygulanmaz, sadece window opt). */
export function getAutoTuneShadowParams(): TuneParams {
  return { ...shadowState.currentParams };
}
