// ── APEX — Adaptif Piyasa Eşleştirme Motoru ──────────────────────────────────
//
// 6 boyutlu puanlama sistemi:
//   1. Rejim skoru (0-40)  — Bu mod bu piyasada teorik uyum
//   2. Performans skoru (0-30) — Geçmişte bu rejimde win rate + avg PnL
//   3. Saat skoru (0-15)   — Bu mod bu saatte nasıl çalışıyor?
//   4. Trend skoru (0-10)  — Son 5 işlem kötüleşiyor mu?
//   5. Risk skoru (0-5)    — Portföy büyüklüğüne göre uygun mu?
//
// PANIC/CHAOS'ta otomatik KAOS moduna kilitlenir, güven <55 ise değiştirmez.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { sendAlert } from "./notifier.js";
import {
  type StrategyModeName,
  STRATEGY_MODES,
  setStrategyMode,
  getEffectiveLiveMode,
  getEffectiveShadowMode,
} from "./strategy-mode.js";
import { getStrategyStats } from "./strategy-performance.js";
import { getActiveMarketContext, getOrchestratorState } from "./orchestrator.js";
import { predictBestMode, type MLPredictInput } from "./ml-client.js";
import { isGazapActive, isSniperAllowed } from "./gazap-engine.js";

const DATA_DIR  = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const APEX_FILE = join(DATA_DIR, "apex-state.json");

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface ApexContext {
  scenario:      string;   // BULL | CHAOS | SIDEWAYS | BEAR | RECOVERY | PANIC | CAUTION
  volRegime:     string;   // low | normal | high | extreme
  breadthPct:    number;   // 0-100
  adx:           number;   // ADX(14) 4h
  btcDrop4h:     number;   // BTC son 4 saat % değişim (negatif = düşüş)
  portfolioUsdt: number;   // toplam portföy büyüklüğü tahmini
  currentHour:   number;   // 0-23
  side:          "live" | "shadow";
}

export interface ModeScore {
  mode:          StrategyModeName;
  totalScore:    number;
  regimeScore:   number;
  perfScore:     number;
  hourScore:     number;
  trendScore:    number;
  riskScore:     number;
  reason:        string;
  winRate:       number;
  avgPnl:        number;
  trades:        number;
}

export interface ApexDecision {
  selectedMode:    StrategyModeName;
  scores:          ModeScore[];
  reason:          string;
  confidence:      number;
  alternativeMode: StrategyModeName;
  changedFrom:     StrategyModeName | null;
  ts:              number;
  side:            "live" | "shadow" | "both";
}

export interface ApexState {
  active:            boolean;
  target:            "live" | "shadow" | "both";
  lastDecision:      ApexDecision | null;
  history:           ApexDecision[];
  intervalMs:        number;
  minTradesRequired: number;
  locked:            boolean;
}

// ── State ──────────────────────────────────────────────────────────────────────

let _state: ApexState = {
  active:            false,
  target:            "both",
  lastDecision:      null,
  history:           [],
  intervalMs:        300_000,
  minTradesRequired: 10,
  locked:            false,
};

function loadState(): void {
  try {
    const raw = JSON.parse(readFileSync(APEX_FILE, "utf-8")) as Partial<ApexState>;
    _state = { ..._state, ...raw, history: (raw.history ?? []).slice(-50) };
  } catch { /* ilk çalışma */ }
}

function saveState(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(APEX_FILE, JSON.stringify({ ..._state, history: _state.history.slice(-50) }, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "apex-engine: persist hatası"); }
}

loadState();

// ── Puan hesaplama ────────────────────────────────────────────────────────────

const REGIME_MATRIX: Record<string, Partial<Record<StrategyModeName, number>>> = {
  BULL: {
    AGRESIF: 40, MOMENTUM_RIDE: 38, DINAMIK: 32, VOLATILITE: 25,
    SCALP: 20, GUVENLI: 15, MEAN_REVERSION: 10, KAOS: 5, AUTO_TUNE: 30, SNIPER: 35,
  },
  SIDEWAYS: {
    SCALP: 40, MEAN_REVERSION: 35, VOLATILITE: 30, GUVENLI: 25,
    DINAMIK: 20, MOMENTUM_RIDE: 10, AGRESIF: 5, KAOS: 15, AUTO_TUNE: 28,
  },
  CHAOS: {
    KAOS: 40, GUVENLI: 25, MEAN_REVERSION: 20, SCALP: 10,
    DINAMIK: 5, VOLATILITE: 15, AGRESIF: 0, MOMENTUM_RIDE: 0, AUTO_TUNE: 18,
  },
  PANIC: {
    KAOS: 40, GUVENLI: 30, MEAN_REVERSION: 10, SCALP: 5,
    DINAMIK: 0, VOLATILITE: 5, AGRESIF: 0, MOMENTUM_RIDE: 0, AUTO_TUNE: 10,
  },
  BEAR: {
    MEAN_REVERSION: 40, GUVENLI: 35, KAOS: 25, SCALP: 15,
    VOLATILITE: 20, DINAMIK: 10, MOMENTUM_RIDE: 5, AGRESIF: 0, AUTO_TUNE: 20,
  },
  RECOVERY: {
    GUVENLI: 40, DINAMIK: 35, SCALP: 28, MEAN_REVERSION: 25,
    MOMENTUM_RIDE: 20, VOLATILITE: 22, AGRESIF: 15, KAOS: 5, AUTO_TUNE: 30, SNIPER: 22,
  },
  CAUTION: {
    GUVENLI: 40, SCALP: 32, MEAN_REVERSION: 30, VOLATILITE: 25,
    DINAMIK: 20, MOMENTUM_RIDE: 12, AGRESIF: 5, KAOS: 15, AUTO_TUNE: 28,
  },
};

function computeRegimeScore(mode: StrategyModeName, ctx: ApexContext): number {
  const { scenario, volRegime, adx, breadthPct, btcDrop4h } = ctx;
  let base = REGIME_MATRIX[scenario]?.[mode] ?? 15;

  if (volRegime === "high" || volRegime === "extreme") {
    if (mode === "AGRESIF")    base = Math.min(base + 8, 40);
    if (mode === "VOLATILITE") base = Math.min(base + 6, 40);
    if (mode === "SCALP")      base = Math.max(base - 5, 0);
  }
  if (volRegime === "low") {
    if (mode === "MEAN_REVERSION") base = Math.min(base + 6, 40);
    if (mode === "SCALP")          base = Math.min(base + 4, 40);
    if (mode === "AGRESIF")        base = Math.max(base - 8, 0);
  }
  if (adx > 30) {
    if (mode === "MOMENTUM_RIDE")  base = Math.min(base + 6, 40);
    if (mode === "DINAMIK")        base = Math.min(base + 4, 40);
    if (mode === "MEAN_REVERSION") base = Math.max(base - 6, 0);
  }
  if (adx < 15) {
    if (mode === "MEAN_REVERSION") base = Math.min(base + 5, 40);
    if (mode === "SCALP")          base = Math.min(base + 3, 40);
    if (mode === "MOMENTUM_RIDE")  base = Math.max(base - 8, 0);
  }
  if (btcDrop4h < -1.5) {
    if (mode === "KAOS")           base = Math.min(base + 5, 40);
    if (mode === "GUVENLI")        base = Math.min(base + 4, 40);
    if (mode === "AGRESIF")        base = Math.max(base - 10, 0);
  }
  if (btcDrop4h > 2.0) {
    if (mode === "MOMENTUM_RIDE")  base = Math.min(base + 5, 40);
    if (mode === "AGRESIF")        base = Math.min(base + 4, 40);
  }
  if (breadthPct < 25) {
    if (mode === "GUVENLI")        base = Math.min(base + 5, 40);
    if (mode === "KAOS")           base = Math.min(base + 3, 40);
    if (mode === "AGRESIF")        base = Math.max(base - 8, 0);
    if (mode === "MOMENTUM_RIDE")  base = Math.max(base - 6, 0);
  }
  if (breadthPct > 70) {
    if (mode === "AGRESIF")        base = Math.min(base + 4, 40);
    if (mode === "MOMENTUM_RIDE")  base = Math.min(base + 3, 40);
  }

  // SNIPER özel boost
  if (mode === "SNIPER") {
    if (breadthPct < 55 || ["CHAOS", "PANIC", "BEAR"].includes(scenario)) {
      base = 0;
    } else if (!isSniperAllowed()) {
      base = 0;
    }
    // Breadth >70 bonusu
    if (base > 0 && breadthPct >= 70) {
      base = Math.min(40, base + 8);
    }
  }

  return Math.round(Math.max(0, Math.min(40, base)));
}

function computePerfScore(mode: StrategyModeName, ctx: ApexContext): {
  score: number; winRate: number; avgPnl: number; trades: number;
} {
  const stats = getStrategyStats(mode, ctx.side);
  if (stats.trades < 3) return { score: 15, winRate: 0, avgPnl: 0, trades: 0 };

  const regimeStats   = stats.byRegime[ctx.scenario];
  const regimeWinRate = regimeStats && regimeStats.trades > 0
    ? regimeStats.wins / regimeStats.trades
    : stats.winRate / 100;
  const regimePnl    = regimeStats?.totalPnl ?? stats.totalPnl;
  const regimeTrades = regimeStats?.trades    ?? stats.trades;

  const winRateScore = Math.min(12, Math.round(regimeWinRate * 12));
  const avgPnl       = regimeTrades > 0 ? regimePnl / regimeTrades : 0;
  const pnlScore     = avgPnl > 0
    ? Math.min(12, Math.round(avgPnl * 100))
    : Math.max(0, 6 + Math.round(avgPnl * 50));

  const trendBonus = stats.recentTrend === "improving" ? 6
                   : stats.recentTrend === "stable"    ? 3
                   : 0;

  return {
    score:   Math.min(30, Math.round(winRateScore + pnlScore + trendBonus)),
    winRate: Math.round(regimeWinRate * 100),
    avgPnl:  Math.round(avgPnl * 10000) / 10000,
    trades:  regimeTrades,
  };
}

function computeHourScore(mode: StrategyModeName, ctx: ApexContext): number {
  const stats     = getStrategyStats(mode, ctx.side);
  const hourStats = stats.byHour[ctx.currentHour];
  if (!hourStats || hourStats.trades < 2) return 7;

  const hourWinRate = hourStats.wins / hourStats.trades;
  const hourAvgPnl  = hourStats.totalPnl / hourStats.trades;
  return Math.min(15, Math.round(hourWinRate * 10) + (hourAvgPnl > 0 ? Math.min(5, Math.round(hourAvgPnl * 50)) : 0));
}

function computeTrendScore(mode: StrategyModeName, ctx: ApexContext): number {
  const stats = getStrategyStats(mode, ctx.side);
  const last5 = stats.last5 ?? [];
  if (last5.length < 3) return 5;

  const wins   = last5.filter((t: { pnl: number }) => t.pnl > 0).length;
  const losses = last5.filter((t: { pnl: number }) => t.pnl < 0).length;
  if (wins >= 4)   return 10;
  if (wins === 3)  return 7;
  if (wins === 2)  return 4;
  if (losses >= 4) return 0;
  return 2;
}

function computeRiskScore(mode: StrategyModeName, ctx: ApexContext): number {
  const { portfolioUsdt } = ctx;
  if (portfolioUsdt < 100) {
    if (mode === "AGRESIF")       return 0;
    if (mode === "MOMENTUM_RIDE") return 1;
    if (mode === "DINAMIK")       return 2;
    if (mode === "GUVENLI")       return 5;
    if (mode === "SCALP")         return 4;
    return 3;
  }
  if (portfolioUsdt < 500) {
    if (mode === "AGRESIF")       return 2;
    if (mode === "GUVENLI")       return 5;
    if (mode === "SCALP")         return 5;
    return 3;
  }
  return 4;
}

// ── Ana karar motoru ──────────────────────────────────────────────────────────

const CANDIDATE_MODES: StrategyModeName[] = [
  "SCALP", "GUVENLI", "DINAMIK", "AGRESIF",
  "MEAN_REVERSION", "MOMENTUM_RIDE", "VOLATILITE", "KAOS", "AUTO_TUNE", "SNIPER",
];

export function computeApexDecision(ctx: ApexContext): ApexDecision {
  const scores: ModeScore[] = [];

  for (const mode of CANDIDATE_MODES) {
    const regimeScore = computeRegimeScore(mode, ctx);
    const perfData    = computePerfScore(mode, ctx);
    const hourScore   = computeHourScore(mode, ctx);
    const trendScore  = computeTrendScore(mode, ctx);
    const riskScore   = computeRiskScore(mode, ctx);
    const totalScore  = regimeScore + perfData.score + hourScore + trendScore + riskScore;
    scores.push({
      mode, totalScore, regimeScore, perfScore: perfData.score,
      hourScore, trendScore, riskScore,
      winRate: perfData.winRate, avgPnl: perfData.avgPnl, trades: perfData.trades,
      reason: `Rejim:${regimeScore} Perf:${perfData.score} Saat:${hourScore} Trend:${trendScore} Risk:${riskScore}`,
    });
  }

  scores.sort((a, b) => b.totalScore - a.totalScore);
  const best   = scores[0]!;
  const second = scores[1]!;

  const confidence = Math.min(100, Math.round(50 + (best.totalScore - second.totalScore) * 3));

  const currentMode = ctx.side === "live"
    ? getEffectiveLiveMode()
    : getEffectiveShadowMode();

  const def    = STRATEGY_MODES[best.mode];
  const reason = [
    `${def.emoji} ${best.mode} seçildi (${best.totalScore} puan)`,
    `Rejim:${ctx.scenario} Vol:${ctx.volRegime} ADX:${ctx.adx.toFixed(0)}`,
    `Win:%${best.winRate} AvgPnL:$${best.avgPnl.toFixed(3)} (${best.trades} işlem)`,
    `Güven:%${confidence}`,
  ].join(" | ");

  return {
    selectedMode:    best.mode,
    scores,
    reason,
    confidence,
    alternativeMode: second.mode,
    changedFrom:     best.mode !== currentMode ? currentMode : null,
    ts:              Date.now(),
    side:            ctx.side,
  };
}

// ── Döngü ─────────────────────────────────────────────────────────────────────

export async function runApexCycle(ctx: ApexContext): Promise<ApexDecision | null> {
  if (!_state.active) return null;

  // PANIC/CHAOS → KAOS moduna kilitle
  if (ctx.scenario === "PANIC" || ctx.scenario === "CHAOS") {
    const safeMode: StrategyModeName = "KAOS";
    const currentMode = ctx.side === "live" ? getEffectiveLiveMode() : getEffectiveShadowMode();
    if (currentMode !== safeMode) {
      const targets = _state.target === "both" ? (["live", "shadow"] as const) : [_state.target];
      for (const t of targets) await setStrategyMode(t, safeMode);
      void sendAlert(
        `🚨 APEX — ${ctx.scenario} Koruması`,
        `${currentMode} → ${safeMode}\nSermaye koruma modu aktif`,
      );
    }
    _state.locked = true;
    saveState();
    return null;
  }

  _state.locked = false;

  // GAZAP aktifken strateji modunu değiştirme — GAZAP tek karar verici
  if (isGazapActive()) {
    logger.debug({ side: ctx.side }, "apex-engine: GAZAP aktif — strateji seçimi atlandı");
    return null;
  }

  // ── ML Bonus hesapla (XGBoost servisi varsa) ──────────────────────────────
  const mlBonus: Partial<Record<string, number>> = {};
  const volSigmaMap: Record<string, number> = { low: 0.5, normal: 1.5, high: 3.0, extreme: 6.0 };
  try {
    const mlInput: MLPredictInput = {
      regime:            ctx.scenario,
      volatility_sigma:  volSigmaMap[ctx.volRegime] ?? 1.5,
      breadth_pct:       ctx.breadthPct,
      adx:               ctx.adx,
      btc_change_1h:     ctx.btcDrop4h,
      btc_change_4h:     ctx.btcDrop4h * 2,
      hour_of_day:       ctx.currentHour,
      quality_score:     55,
      portfolio_usdt:    ctx.portfolioUsdt,
      open_exposure_pct: 0.3,
    };
    const mlPred = await predictBestMode(mlInput);
    if (mlPred && mlPred.source === "xgboost" && mlPred.confidence > 0.6) {
      const { computeMaturityStatus } = await import("./system-maturity.js");
      const mlBonusCap = computeMaturityStatus().mlBonusCap;
      mlBonus[mlPred.mode] = Math.min(Math.round(mlPred.confidence * mlBonusCap), mlBonusCap);
      logger.debug({ mode: mlPred.mode, bonus: mlBonus[mlPred.mode], mlBonusCap }, "apex: ML bonus uygulandı");
    }
  } catch { /* ML servisi yoksa sessizce devam et */ }

  const decision = computeApexDecision(ctx);

  // ML bonus uygula — yeniden sırala
  if (Object.keys(mlBonus).length > 0) {
    for (const score of decision.scores) {
      const bonus = mlBonus[score.mode];
      if (bonus) {
        score.totalScore += bonus;
        score.reason     += ` ML:+${bonus}`;
      }
    }
    decision.scores.sort((a, b) => b.totalScore - a.totalScore);
    const best = decision.scores[0];
    if (best) decision.selectedMode = best.mode;
  }

  if (decision.changedFrom === null) return decision;
  if (decision.confidence < 55) {
    logger.info({ confidence: decision.confidence }, "apex-engine: güven düşük, mod değiştirilmedi");
    return decision;
  }

  const targets = _state.target === "both" ? (["live", "shadow"] as const) : [_state.target];
  for (const t of targets) await setStrategyMode(t, decision.selectedMode);

  _state.lastDecision = decision;
  _state.history.push(decision);
  if (_state.history.length > 100) _state.history.shift();
  saveState();

  logger.info({
    from: decision.changedFrom, to: decision.selectedMode,
    confidence: decision.confidence, reason: decision.reason,
  }, "apex-engine: strateji değişti");

  void sendAlert(
    "🧠 APEX — Strateji Değişti",
    `${decision.changedFrom} → ${STRATEGY_MODES[decision.selectedMode].emoji} ${decision.selectedMode}\n` +
    `${decision.reason}\n` +
    `Alternatif: ${decision.alternativeMode} (${decision.scores[1]?.totalScore ?? 0} puan)`,
  );

  return decision;
}

// ── Context oluşturma ─────────────────────────────────────────────────────────

function deriveVolRegime(realizedVol24h: number): string {
  if (realizedVol24h < 1)   return "low";
  if (realizedVol24h < 2.5) return "normal";
  if (realizedVol24h < 5)   return "high";
  return "extreme";
}

export function buildApexContext(side: "live" | "shadow"): ApexContext {
  const mktCtx     = getActiveMarketContext();
  const orchState  = getOrchestratorState();
  const scenario   = orchState.lastDecision?.scenario ?? mktCtx?.regime ?? "SIDEWAYS";
  const adx        = mktCtx?.adx        ?? 20;
  const breadthPct = mktCtx?.breadthPct ?? 50;
  const btcDrop4h  = mktCtx?.btcDrop4h  ?? 0;
  const volatility = mktCtx?.volatility ?? 1.5;

  return {
    scenario,
    volRegime:     deriveVolRegime(volatility),
    breadthPct,
    adx,
    btcDrop4h,
    portfolioUsdt: 1000,
    currentHour:   new Date().getHours(),
    side,
  };
}

// ── Zamanlayıcı ───────────────────────────────────────────────────────────────

let _timer: ReturnType<typeof setTimeout> | null = null;

async function runCycleAndSchedule(): Promise<void> {
  if (!_state.active) return;
  try {
    const targets: Array<"live" | "shadow"> =
      _state.target === "both" ? ["live", "shadow"] : [_state.target];
    for (const side of targets) {
      const ctx = buildApexContext(side);
      await runApexCycle(ctx);
    }
  } catch (err) {
    logger.warn({ err }, "apex-engine: döngü hatası");
  }
  _timer = setTimeout(() => void runCycleAndSchedule(), _state.intervalMs);
}

export function startApexEngine(): void {
  if (_timer) clearTimeout(_timer);
  _timer = setTimeout(() => void runCycleAndSchedule(), _state.intervalMs);
  logger.info({ intervalMs: _state.intervalMs }, "apex-engine: başlatıldı");
}

export function stopApexEngine(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  logger.info({}, "apex-engine: durduruldu");
}

// ── Kontrol API ───────────────────────────────────────────────────────────────

export function getApexState(): ApexState {
  return { ..._state, history: [..._state.history] };
}

export function setApexActive(active: boolean, target: "live" | "shadow" | "both"): void {
  _state.active = active;
  _state.target = target;
  if (!active) { _state.locked = false; stopApexEngine(); }
  else { startApexEngine(); }
  saveState();
  logger.info({ active, target }, "apex-engine: durum değişti");
}

export function getApexLastScores(): ModeScore[] | null {
  return _state.lastDecision?.scores ?? null;
}

export async function runApexNow(): Promise<ApexDecision | null> {
  const targets: Array<"live" | "shadow"> =
    _state.target === "both" ? ["live", "shadow"] : [_state.target];
  let last: ApexDecision | null = null;
  for (const side of targets) {
    const ctx = buildApexContext(side);
    const result = await runApexCycle(ctx);
    if (result) last = result;
  }
  return last;
}
