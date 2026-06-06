// ── GAZAP Engine ─────────────────────────────────────────────────────────────
// Kapalı çevrim adaptif parametre iyileştirme motoru.
// Wilson CI → dominant sebep → tek parametre adımı → deney penceresi → commit/rollback
// Live ve shadow tamamen bağımsız. Her 10 dakikada çalışır.
// Parametreler: tp1, tp2, sl, momTick, qualMin (rmse-tune-engine üzerinden)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { setTradingLock } from "./trading-lock.js";
import {
  getLossBreakdown, getAnalytics,
  type LossCategory, type LossBreakdown,
} from "./analytics-engine.js";
import {
  type TuneParams, getLiveTuneState, getShadowTuneState,
  applyTuneOverride, getAutoTuneLiveParams, getAutoTuneShadowParams,
  DEFAULT_PARAMS, PARAM_LIMITS_PUBLIC,
} from "./rmse-tune-engine.js";
import { getOrchestratorState } from "./orchestrator.js";

const DATA_DIR    = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const LIVE_FILE   = join(DATA_DIR, "gazap-live.json");
const SHADOW_FILE = join(DATA_DIR, "gazap-shadow.json");
const AUDIT_FILE  = join(DATA_DIR, "gazap-audit.json");

// ── Constants ─────────────────────────────────────────────────────────────────

const EXPERIMENT_WINDOW_TRADES = 25;
const COOLDOWN_TRADES          = 50;
const MIN_LOSSES_TO_ACT        = 8;
const WILSON_THRESHOLD         = 0.30;
const MIN_DOMINANT_SHARE       = 0.38;
const AUDIT_MAX                = 100;
const TICK_INTERVAL_MS         = 10 * 60_000; // 10 dk

// Tier1: 3 ardışık kayıp → %50 uyarı
// Tier2: 5 ardışık kayıp → yeni giriş durdur 30 dk
// Tier3: günlük P&L < -1.5% → 24h dur
const CB_TIER1_LOSSES = 3;
const CB_TIER2_LOSSES = 5;
const CB_DAILY_DD_PCT = -1.5;

// ── Cause → Param mapping ──────────────────────────────────────────────────────

type CauseAction = {
  primaryParam: keyof TuneParams;
  direction:    "up" | "down";
  label:        string;
};

const CAUSE_MAP: Record<LossCategory, CauseAction> = {
  VOLATILITY_SPIKE:    { primaryParam: "sl",       direction: "up",   label: "SL genişlet (volatilite)" },
  LATE_ENTRY:          { primaryParam: "qualMin",  direction: "up",   label: "Kalite eşiği yükselt (geç giriş)" },
  TREND_FALSE_START:   { primaryParam: "momTick",  direction: "up",   label: "Momentum tick artır (yanlış trend)" },
  REGIME_MISMATCH:     { primaryParam: "qualMin",  direction: "up",   label: "Kalite eşiği yükselt (rejim uyumsuz)" },
  OVEREXPOSURE:        { primaryParam: "qualMin",  direction: "up",   label: "Kalite eşiği yükselt (aşırı pozisyon)" },
  NO_EDGE:             { primaryParam: "tp1",      direction: "down", label: "TP1 düşür (edge yok, erken çık)" },
};

// ── Types ──────────────────────────────────────────────────────────────────────

export interface GazapExperiment {
  target:          keyof TuneParams;
  direction:       "up" | "down";
  prevValue:       number;
  newValue:        number;
  startedAt:       number;
  startTradeCount: number;
  window:          number;
  dominantCause:   string;
  actionLabel:     string;
}

export interface GazapCircuitBreaker {
  consecutiveLosses:  number;
  tier:               0 | 1 | 2 | 3;
  triggeredAt:        number | null;
  resumeAt:           number | null;
  dailyPnlUsd:        number;
  lastReset:          string;   // YYYY-MM-DD
  cbEnabled:          boolean;  // test: devre kesiciyi devre dışı bırak
}

export interface GazapPolicy {
  version:            number;
  side:               "live" | "shadow";
  phase:              "stable" | "experiment" | "cooldown" | "observe";
  params:             TuneParams;
  experiment?:        GazapExperiment;
  cooldownUntilTrade: number;
  lastDominant:       string | null;
  lastRunAt:          number | null;
  driftScore:         number;   // 0-100
  driftBaseline:      number;   // baseline expectancy
  cb:                 GazapCircuitBreaker;
  enabled:            boolean;
  windowPnlHistory:   number[]; // last 20 avg-pnl samples for drift
}

export interface GazapAuditEntry {
  ts:           number;
  side:         "live" | "shadow";
  version:      number;
  phase:        string;
  cause:        string;
  causeShare:   number;
  wilsonLower:  number;
  action:       string;
  verdict:      "EXPERIMENT_START" | "COMMITTED" | "ROLLED_BACK" | "COOLDOWN" | "CIRCUIT_BREAKER" | "DRIFT" | "OBSERVE" | "NO_ACTION";
  prevParams:   Partial<TuneParams>;
  newParams:    Partial<TuneParams>;
}

export interface GazapCauseEntry {
  category:   LossCategory;
  count:      number;
  sharePct:   number;
  avgLossPct: number;
  wilsonLow:  number;
  dominant:   boolean;
}

export interface GazapSnapshot {
  policy:  GazapPolicy;
  causes:  GazapCauseEntry[];
}

// ── State ──────────────────────────────────────────────────────────────────────

let livePolicy:   GazapPolicy = makeDefault("live");
let shadowPolicy: GazapPolicy = makeDefault("shadow");
let auditLog:     GazapAuditEntry[] = [];
let active        = false;
let _tickRunning  = false;
let tickHandle:   ReturnType<typeof setInterval> | null = null;

function makeDefault(side: "live" | "shadow"): GazapPolicy {
  return {
    version: 1, side,
    phase:   "stable",
    params:  { ...DEFAULT_PARAMS },
    cooldownUntilTrade: 0,
    lastDominant: null,
    lastRunAt: null,
    driftScore: 0,
    driftBaseline: 0,
    windowPnlHistory: [],
    enabled: false,
    cb: { consecutiveLosses: 0, tier: 0, triggeredAt: null, resumeAt: null, dailyPnlUsd: 0, lastReset: todayStr(), cbEnabled: true },
  };
}

function policyFile(side: "live" | "shadow") { return side === "live" ? LIVE_FILE : SHADOW_FILE; }

function loadPolicy(side: "live" | "shadow"): GazapPolicy {
  try {
    const raw = JSON.parse(readFileSync(policyFile(side), "utf-8")) as Partial<GazapPolicy>;
    return { ...makeDefault(side), ...raw, side };
  } catch { return makeDefault(side); }
}

function savePolicy(p: GazapPolicy): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(policyFile(p.side), JSON.stringify(p, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, `gazap: savePolicy(${p.side}) failed`); }
}

function loadAudit(): void {
  try { auditLog = JSON.parse(readFileSync(AUDIT_FILE, "utf-8")) as GazapAuditEntry[]; }
  catch { auditLog = []; }
}

function saveAudit(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(AUDIT_FILE, JSON.stringify(auditLog.slice(-AUDIT_MAX), null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "gazap: saveAudit failed"); }
}

function appendAudit(entry: GazapAuditEntry): void {
  auditLog.push(entry);
  if (auditLog.length > AUDIT_MAX) auditLog.splice(0, auditLog.length - AUDIT_MAX);
  saveAudit();
}

function todayStr() { return new Date().toISOString().slice(0, 10); }

// ── Wilson CI ──────────────────────────────────────────────────────────────────

function wilsonLower(successes: number, trials: number): number {
  if (trials === 0) return 0;
  const z = 1.96;
  const p = successes / trials;
  const denom = 1 + (z * z) / trials;
  const center = p + (z * z) / (2 * trials);
  const margin = z * Math.sqrt(p * (1 - p) / trials + (z * z) / (4 * trials * trials));
  return Math.max(0, (center - margin) / denom);
}

// ── Dominant cause selection ───────────────────────────────────────────────────

function computeCauses(last: number): GazapCauseEntry[] {
  const breakdown: LossBreakdown[] = getLossBreakdown(last);
  const total = breakdown.reduce((s, b) => s + b.count, 0);
  if (total === 0) return [];
  const sorted = [...breakdown].sort((a, b) => b.sharePct - a.sharePct);
  return sorted.map(b => ({
    category:   b.category,
    count:      b.count,
    sharePct:   b.sharePct,
    avgLossPct: b.avgLossPct,
    wilsonLow:  wilsonLower(b.count, total),
    dominant:   false,
  }));
}

function pickDominant(causes: GazapCauseEntry[], sampleSize: number): GazapCauseEntry | null {
  if (causes.length === 0 || sampleSize < MIN_LOSSES_TO_ACT) return null;
  const top = causes[0]!;
  const second = causes[1];
  const shareOk     = top.sharePct / 100 >= MIN_DOMINANT_SHARE;
  const wilsonOk    = top.wilsonLow >= WILSON_THRESHOLD;
  const marginOk    = !second || (top.sharePct - second.sharePct) >= 10;
  if (shareOk && wilsonOk && marginOk) {
    top.dominant = true;
    return top;
  }
  return null;
}

// ── Parameter stepping ─────────────────────────────────────────────────────────

function clamp(val: number, min: number, max: number) { return Math.max(min, Math.min(max, val)); }

function stepParam(
  params: TuneParams,
  target: keyof TuneParams,
  direction: "up" | "down",
): { newParams: TuneParams; prevValue: number; newValue: number } | null {
  const limits = PARAM_LIMITS_PUBLIC[target];
  if (!limits) return null;
  const prevValue = params[target];
  const delta = direction === "up" ? limits.step : -limits.step;
  const raw = (prevValue as number) + delta;
  const newValue = clamp(raw, limits.min, limits.max);
  if (Math.abs(newValue - (prevValue as number)) < 0.0001) return null; // at boundary
  return { newParams: { ...params, [target]: parseFloat(newValue.toFixed(4)) }, prevValue: prevValue as number, newValue };
}

// ── Circuit Breaker ────────────────────────────────────────────────────────────

function updateCircuitBreaker(p: GazapPolicy): void {
  // Backward compat: persisted policy may not have cbEnabled field
  if (p.cb.cbEnabled === undefined) p.cb.cbEnabled = true;

  // Devre kesici devre dışıysa istatistikleri güncelle ama tier'ı sıfırda tut
  if (!p.cb.cbEnabled) {
    p.cb.tier = 0;
    p.cb.triggeredAt = null;
    p.cb.resumeAt    = null;
    return;
  }

  const analytics = getAnalytics();
  const today = todayStr();

  // Reset daily stats
  if (p.cb.lastReset !== today) {
    p.cb.dailyPnlUsd = 0;
    p.cb.lastReset = today;
  }

  // Calculate today's P&L from recent trades
  const todayPnl = analytics.recentTrades
    .filter(t => t.sellTimestamp.startsWith(today))
    .reduce((s, t) => s + t.pnlUsdt, 0);
  p.cb.dailyPnlUsd = todayPnl;

  // Count consecutive losses from recent trades
  const sorted = [...analytics.recentTrades].sort((a, b) =>
    new Date(b.sellTimestamp).getTime() - new Date(a.sellTimestamp).getTime()
  );
  let consecutive = 0;
  for (const t of sorted) {
    if (t.pnlUsdt < 0) consecutive++;
    else break;
  }
  p.cb.consecutiveLosses = consecutive;

  // Determine tier
  const prevTier = p.cb.tier;
  if (todayPnl < (CB_DAILY_DD_PCT / 100) * 500) {
    p.cb.tier = 3;
    p.cb.triggeredAt = Date.now();
    p.cb.resumeAt    = Date.now() + 24 * 60 * 60_000;
  } else if (consecutive >= CB_TIER2_LOSSES) {
    p.cb.tier = 2;
    p.cb.triggeredAt = Date.now();
    p.cb.resumeAt    = Date.now() + 30 * 60_000;
  } else if (consecutive >= CB_TIER1_LOSSES) {
    p.cb.tier = 1;
    p.cb.triggeredAt = Date.now();
    p.cb.resumeAt    = null;
  } else {
    if (p.cb.resumeAt && Date.now() > p.cb.resumeAt) {
      p.cb.tier = 0;
      p.cb.triggeredAt = null;
      p.cb.resumeAt = null;
    }
  }

  if (p.cb.tier !== prevTier && p.cb.tier > 0) {
    logger.warn({ side: p.side, tier: p.cb.tier, consecutive, dailyPnl: todayPnl },
      "gazap: circuit breaker tier changed");
  }
}

// ── Drift Detection (rolling expectancy comparison) ───────────────────────────

function updateDrift(p: GazapPolicy): void {
  const analytics = getAnalytics();
  const currentEV = analytics.expectancyUsdt;

  // Seed baseline
  if (p.driftBaseline === 0 && analytics.totalTrades >= 20) {
    p.driftBaseline = currentEV;
    return;
  }

  // Keep rolling window of expectancy samples (1 per tick)
  p.windowPnlHistory.push(currentEV);
  if (p.windowPnlHistory.length > 20) p.windowPnlHistory.shift();

  if (p.windowPnlHistory.length < 10) { p.driftScore = 0; return; }

  const avg = p.windowPnlHistory.reduce((a, b) => a + b, 0) / p.windowPnlHistory.length;
  const baseline = p.driftBaseline || 0;

  if (baseline === 0) { p.driftScore = 0; return; }

  // Drift score: how much worse than baseline (clamped 0-100)
  const deterioration = (baseline - avg) / Math.abs(baseline || 1);
  p.driftScore = Math.round(clamp(deterioration * 200, 0, 100));
}

// ── Experiment Evaluation ──────────────────────────────────────────────────────

function evaluateExperiment(p: GazapPolicy, analytics: ReturnType<typeof getAnalytics>): void {
  const exp = p.experiment;
  if (!exp) return;

  const tradesSinceStart = analytics.totalTrades - exp.startTradeCount;
  if (tradesSinceStart < exp.window) return; // not enough trades yet

  // Get recent N trades
  const recent = analytics.recentTrades.slice(0, exp.window);
  if (recent.length < Math.min(10, exp.window)) return;

  const winRate    = recent.filter(t => t.pnlUsdt > 0).length / recent.length;
  const avgPnl     = recent.reduce((s, t) => s + t.pnlPct, 0) / recent.length;
  const beforeSnap = analytics; // we'll compare against overall trend

  // Success if: winRate improved or avgPnl per trade ≥ -0.2% (less negative)
  const recentWins = recent.filter(t => t.pnlUsdt > 0).length;
  const overallWinRate = analytics.winRate / 100;
  const improved = winRate >= overallWinRate || avgPnl >= -0.20;

  if (improved) {
    p.phase = "stable";
    p.version++;
    p.driftBaseline = analytics.expectancyUsdt; // reset drift baseline
    logger.info({ side: p.side, exp, winRate, avgPnl }, "gazap: experiment COMMITTED");
    appendAudit({
      ts: Date.now(), side: p.side, version: p.version, phase: "stable",
      cause: exp.dominantCause, causeShare: 0, wilsonLower: 0,
      action: `${String(exp.target)}: ${exp.prevValue} → ${exp.newValue}`,
      verdict: "COMMITTED",
      prevParams: { [exp.target]: exp.prevValue },
      newParams:  { [exp.target]: exp.newValue },
    });
  } else {
    // Rollback
    p.params[exp.target] = exp.prevValue as never;
    applyTuneOverride(p.side, p.params);
    p.version++;
    if (p.side === "shadow") {
      // Shadow: cooldown yok — hemen stable'a dön, bir sonraki tick'te yeni deney başlasın
      p.phase = "stable";
      p.cooldownUntilTrade = 0;
      logger.info({ side: p.side, exp, winRate, avgPnl }, "gazap: shadow experiment ROLLED BACK → retrain immediately");
      appendAudit({
        ts: Date.now(), side: p.side, version: p.version, phase: "stable",
        cause: exp.dominantCause, causeShare: 0, wilsonLower: 0,
        action: `ROLLBACK+RETRAIN ${String(exp.target)}: ${exp.newValue} → ${exp.prevValue}`,
        verdict: "ROLLED_BACK",
        prevParams: { [exp.target]: exp.newValue },
        newParams:  { [exp.target]: exp.prevValue },
      });
    } else {
      // Live: cooldown — başarısız deney sonrası COOLDOWN_TRADES işlem bekle
      p.phase = "cooldown";
      p.cooldownUntilTrade = analytics.totalTrades + COOLDOWN_TRADES;
      logger.info({ side: p.side, exp, winRate, avgPnl }, "gazap: live experiment ROLLED BACK → cooldown");
      appendAudit({
        ts: Date.now(), side: p.side, version: p.version, phase: "cooldown",
        cause: exp.dominantCause, causeShare: 0, wilsonLower: 0,
        action: `ROLLBACK ${String(exp.target)}: ${exp.newValue} → ${exp.prevValue}`,
        verdict: "ROLLED_BACK",
        prevParams: { [exp.target]: exp.newValue },
        newParams:  { [exp.target]: exp.prevValue },
      });
    }
  }

  delete p.experiment;
  savePolicy(p);
}

// ── Main Tick ─────────────────────────────────────────────────────────────────

function runTick(side: "live" | "shadow"): void {
  const p = side === "live" ? livePolicy : shadowPolicy;
  if (!p.enabled) return;

  _tickRunning = true;
  setTradingLock(false, "GAZAP: parametre optimizasyonu çalışıyor");

  try {
  p.lastRunAt = Date.now();

  const analytics = getAnalytics();
  const totalTrades = analytics.totalTrades;
  const losses = analytics.losingTrades;

  // 1. Circuit breaker update
  updateCircuitBreaker(p);

  // 2. Drift detection
  updateDrift(p);

  // 3. If drift critical and stable, switch to observe
  if (p.driftScore >= 80 && p.phase === "stable") {
    p.phase = "observe";
    appendAudit({
      ts: Date.now(), side, version: p.version, phase: "observe",
      cause: "DRIFT", causeShare: 0, wilsonLower: 0,
      action: `Drift score ${p.driftScore} — gözlem moduna geçildi`,
      verdict: "DRIFT",
      prevParams: {}, newParams: {},
    });
    savePolicy(p);
    return;
  }

  // If drift recovers, exit observe
  if (p.phase === "observe" && p.driftScore < 40) {
    p.phase = "stable";
  }

  // 4. Evaluate ongoing experiment
  if (p.phase === "experiment" && p.experiment) {
    evaluateExperiment(p, analytics);
    if (side === "live")   livePolicy   = p;
    else                   shadowPolicy = p;
    return;
  }

  // 5. Cooldown check
  if (p.phase === "cooldown") {
    if (totalTrades >= p.cooldownUntilTrade) {
      p.phase = "stable";
      logger.info({ side }, "gazap: cooldown ended, back to stable");
    } else {
      savePolicy(p);
      return;
    }
  }

  // 6. Circuit breaker gate (devre kesici aktifse)
  if (p.cb.cbEnabled && p.cb.tier >= 2) {
    savePolicy(p);
    return;
  }

  // 7. Compute causes and find dominant
  const causes = computeCauses(Math.min(losses, 30));
  const dominant = pickDominant(causes, losses);

  if (!dominant) {
    savePolicy(p);
    return;
  }

  // 8. Map to param action
  const action = CAUSE_MAP[dominant.category];
  if (!action) { savePolicy(p); return; }

  // 9. Flip-flop protection: don't alternate same param in same direction repeatedly
  const lastWasSame = p.lastDominant === dominant.category;
  if (lastWasSame && p.phase === "stable") {
    // Allow, but note it in log
  }

  // 10. Apply step
  const currentParams = side === "live" ? getAutoTuneLiveParams() : getAutoTuneShadowParams();
  const mergedParams = { ...currentParams };
  const stepped = stepParam(mergedParams, action.primaryParam, action.direction);

  if (!stepped) {
    logger.info({ side, param: action.primaryParam }, "gazap: param at boundary, no change");
    savePolicy(p);
    return;
  }

  // 11. Start experiment
  p.params = stepped.newParams;
  p.phase = "experiment";
  p.lastDominant = dominant.category;
  p.experiment = {
    target:          action.primaryParam,
    direction:       action.direction,
    prevValue:       stepped.prevValue,
    newValue:        stepped.newValue,
    startedAt:       Date.now(),
    startTradeCount: totalTrades,
    window:          EXPERIMENT_WINDOW_TRADES,
    dominantCause:   dominant.category,
    actionLabel:     action.label,
  };
  p.version++;

  applyTuneOverride(side, stepped.newParams);

  const paramLabel = `${String(action.primaryParam)}: ${stepped.prevValue.toFixed(3)} → ${stepped.newValue.toFixed(3)}`;
  logger.info({ side, paramLabel, cause: dominant.category, wilsonLow: dominant.wilsonLow },
    "gazap: experiment started");

  appendAudit({
    ts: Date.now(), side, version: p.version, phase: "experiment",
    cause:        dominant.category,
    causeShare:   dominant.sharePct,
    wilsonLower:  dominant.wilsonLow,
    action:       paramLabel,
    verdict:      "EXPERIMENT_START",
    prevParams:   { [action.primaryParam]: stepped.prevValue },
    newParams:    { [action.primaryParam]: stepped.newValue },
  });

  if (side === "live")   livePolicy   = p;
  else                   shadowPolicy = p;
  savePolicy(p);
  } finally {
    _tickRunning = false;
    setTradingLock(true, "GAZAP: optimizasyon tamamlandı");
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export function startGazap(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  livePolicy   = loadPolicy("live");
  shadowPolicy = loadPolicy("shadow");
  loadAudit();
  active = true;
  if (tickHandle) clearInterval(tickHandle);
  tickHandle = setInterval(() => {
    try { runTick("live");   } catch (err) { logger.error({ err }, "gazap: live tick error"); }
    try { runTick("shadow"); } catch (err) { logger.error({ err }, "gazap: shadow tick error"); }
  }, TICK_INTERVAL_MS);
  logger.info("gazap: started (10 min ticks)");
}

export function stopGazap(): void {
  if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
  active = false;
}

export function setGazapEnabled(side: "live" | "shadow", enabled: boolean): void {
  const p = side === "live" ? livePolicy : shadowPolicy;
  p.enabled = enabled;
  savePolicy(p);
  if (side === "live")   livePolicy   = p;
  else                   shadowPolicy = p;
  logger.info({ side, enabled }, "gazap: enabled changed");
}

export function getGazapState(side: "live" | "shadow"): GazapPolicy {
  return side === "live" ? { ...livePolicy } : { ...shadowPolicy };
}

export function getGazapSnapshot(side: "live" | "shadow"): GazapSnapshot {
  const p = side === "live" ? { ...livePolicy } : { ...shadowPolicy };
  const losses = getAnalytics().losingTrades;
  const causes = computeCauses(Math.min(losses, 30));
  const dominant = pickDominant([...causes], losses);
  if (dominant) {
    const found = causes.find(c => c.category === dominant.category);
    if (found) found.dominant = true;
  }
  return { policy: p, causes };
}

export function getGazapAudit(limit = 20): GazapAuditEntry[] {
  return auditLog.slice(-limit).reverse();
}

export function isGazapActive(): boolean { return active; }
export function isGazapRunning(): boolean { return _tickRunning; }

export function runGazapNow(side: "live" | "shadow"): void {
  try { runTick(side); }
  catch (err) { logger.error({ err }, `gazap: manual tick(${side}) error`); }
}

export function setGazapCbEnabled(side: "live" | "shadow", enabled: boolean): void {
  const p = side === "live" ? livePolicy : shadowPolicy;
  p.cb.cbEnabled = enabled;
  if (!enabled) { p.cb.tier = 0; p.cb.triggeredAt = null; p.cb.resumeAt = null; }
  savePolicy(p);
  logger.info({ side, enabled }, "gazap: devre kesici durumu değiştirildi");
}

export function resetGazapDrift(side: "live" | "shadow" | "both"): void {
  const reset = (p: GazapPolicy) => {
    p.driftScore        = 0;
    p.driftBaseline     = 0;
    p.windowPnlHistory  = [];
    if (p.phase === "observe") p.phase = "stable";
    savePolicy(p);
    logger.info({ side: p.side }, "gazap: drift sıfırlandı, observe → stable");
  };
  if (side === "live"   || side === "both") reset(livePolicy);
  if (side === "shadow" || side === "both") reset(shadowPolicy);
}

// ── SNIPER Takibi ─────────────────────────────────────────────────────────────

let _sniperFailCount     = 0;
let _sniperCooldownUntil = 0;

export function evaluateSniperTrade(pnl: number, _volumeRatio: number, _confidence: number): void {
  if (pnl < 0) {
    _sniperFailCount++;
    if (_sniperFailCount >= 3) {
      _sniperCooldownUntil = Date.now() + 6 * 60 * 60_000;
      logger.warn({ failCount: _sniperFailCount }, "gazap: SNIPER 3 başarısız → 6 saat cooldown");
    }
  } else {
    _sniperFailCount = Math.max(0, _sniperFailCount - 1);
  }
}

export function isSniperAllowed(): boolean {
  return Date.now() > _sniperCooldownUntil;
}

export function getSniperCooldownState(): { failCount: number; cooldownUntil: number; allowed: boolean } {
  return { failCount: _sniperFailCount, cooldownUntil: _sniperCooldownUntil, allowed: isSniperAllowed() };
}

export function promoteShadowToLive(): { ok: boolean; message: string } {
  if (shadowPolicy.phase !== "stable") {
    return { ok: false, message: `Shadow ${shadowPolicy.phase} fazında — önce stable olmalı` };
  }
  const prevParams = { ...livePolicy.params };
  livePolicy.params = { ...shadowPolicy.params };
  livePolicy.version++;
  applyTuneOverride("live", livePolicy.params);
  savePolicy(livePolicy);
  appendAudit({
    ts: Date.now(), side: "live", version: livePolicy.version, phase: "stable",
    cause: "SHADOW_PROMOTE", causeShare: 100, wilsonLower: 1,
    action: "Shadow → Live promote",
    verdict: "COMMITTED",
    prevParams, newParams: livePolicy.params,
  });
  return { ok: true, message: "Shadow parametreleri live'a kopyalandı" };
}
