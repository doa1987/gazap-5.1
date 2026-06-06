// ── Dynamic Kelly — Öğrenen Pozisyon Boyutlandırma ────────────────────────────
//
// 4 katmanlı öğrenme:
// Katman 1: Temel Kelly (win rate + avg PnL)
// Katman 2: Volatilite ayarı (sigma yüksek → küçül)
// Katman 3: Drawdown hafızası (kayıp sonrası küçül, toparlayınca büyü)
// Katman 4: Fırsat skalası (SNIPER/APEX güven/breadth → büyü)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const KELLY_FILE = join(DATA_DIR, "dynamic-kelly.json");

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface KellyInput {
  portfolioUsdt:   number;
  openExposure:    number;
  regime:          string;
  volatilitySigma: number;
  breadthPct:      number;
  apexConfidence:  number;
  qualityScore:    number;
  strategyMode:    string;
  sniperScore:     number;
  side:            "live" | "shadow";
}

export interface KellyDecision {
  finalUsdt:     number;
  fraction:      number;
  baseKelly:     number;
  adjustedKelly: number;
  scaledKelly:   number;
  reason:        string;
  confidence:    "HIGH" | "MEDIUM" | "LOW";
  layers: {
    kelly:       number;
    volatility:  number;
    drawdown:    number;
    opportunity: number;
  };
}

export interface KellyState {
  trades:          KellyTradeRecord[];
  peakEquity:      number;
  currentDrawdown: number;
  consecutiveLoss: number;
  lastLossAt:      number | null;
  learnedWinRate:  number;
  learnedAvgWin:   number;
  learnedAvgLoss:  number;
  modeStats:       Record<string, { trades: number; wins: number; avgWin: number; avgLoss: number }>;
  updatedAt:       number;
}

export interface KellyTradeRecord {
  ts:          number;
  mode:        string;
  pnlUsdt:     number;
  pnlPct:      number;
  portfolioAt: number;
  sniperScore: number;
  confidence:  number;
}

// ── State ──────────────────────────────────────────────────────────────────────

const DEFAULT_STATE: KellyState = {
  trades:          [],
  peakEquity:      0,
  currentDrawdown: 0,
  consecutiveLoss: 0,
  lastLossAt:      null,
  learnedWinRate:  0.55,
  learnedAvgWin:   0.4,
  learnedAvgLoss:  0.35,
  modeStats:       {},
  updatedAt:       Date.now(),
};

let _state: KellyState = { ...DEFAULT_STATE };

function loadState(): void {
  try {
    const raw = JSON.parse(readFileSync(KELLY_FILE, "utf-8")) as KellyState;
    _state = { ...DEFAULT_STATE, ...raw, trades: (raw.trades ?? []).slice(-500) };
  } catch { /* ilk çalışma */ }
}

function saveState(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(KELLY_FILE, JSON.stringify({ ..._state, trades: _state.trades.slice(-500) }, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "dynamic-kelly: kayıt hatası"); }
}

loadState();

// ── KATMAN 1: Temel Kelly ─────────────────────────────────────────────────────

function computeBaseKelly(mode: string): number {
  const modeData = _state.modeStats[mode];
  let winRate: number, avgWin: number, avgLoss: number;

  if (modeData && modeData.trades >= 10) {
    winRate = modeData.wins / modeData.trades;
    avgWin  = modeData.avgWin;
    avgLoss = modeData.avgLoss;
  } else if (_state.trades.length >= 10) {
    winRate = _state.learnedWinRate;
    avgWin  = _state.learnedAvgWin;
    avgLoss = _state.learnedAvgLoss;
  } else {
    return 0.03;
  }

  if (avgLoss <= 0 || winRate <= 0) return 0.02;
  const b      = avgWin / avgLoss;
  const p      = winRate;
  const kelly  = (p * (b + 1) - 1) / b;
  return Math.min(Math.max(0, kelly / 2), 0.15);
}

// ── KATMAN 2: Volatilite ──────────────────────────────────────────────────────

function applyVolatilityAdjustment(kelly: number, sigma: number): number {
  let m: number;
  if      (sigma >= 6)   m = 0.30;
  else if (sigma >= 4)   m = 0.50;
  else if (sigma >= 2.5) m = 0.70;
  else if (sigma >= 1.5) m = 0.90;
  else                   m = 1.10;
  return kelly * m;
}

// ── KATMAN 3: Drawdown ────────────────────────────────────────────────────────

function applyDrawdownAdjustment(kelly: number): number {
  const dd = _state.currentDrawdown;
  const cl = _state.consecutiveLoss;
  let m    = 1.0;

  if      (dd >= 0.20) m *= 0.25;
  else if (dd >= 0.15) m *= 0.40;
  else if (dd >= 0.10) m *= 0.55;
  else if (dd >= 0.05) m *= 0.75;

  if      (cl >= 6) m *= 0.30;
  else if (cl >= 4) m *= 0.50;
  else if (cl >= 2) m *= 0.75;

  if (_state.lastLossAt && Date.now() - _state.lastLossAt > 2 * 60 * 60_000 && cl === 0) {
    m = Math.min(m * 1.15, 1.0);
  }
  return kelly * Math.max(0.1, m);
}

// ── KATMAN 4: Fırsat Skalası ──────────────────────────────────────────────────

function applyOpportunityScale(
  kelly: number, input: KellyInput,
): { scaled: number; multiplier: number; reason: string } {
  let m = 1.0;
  const reasons: string[] = [];

  if      (input.sniperScore >= 80) { m *= 2.0; reasons.push(`SNIPER:${input.sniperScore}`); }
  else if (input.sniperScore >= 60) { m *= 1.5; reasons.push(`SNIPER:${input.sniperScore}`); }

  if      (input.apexConfidence >= 90) { m *= 1.4; reasons.push(`Güven:%${input.apexConfidence}`); }
  else if (input.apexConfidence >= 80) { m *= 1.2; reasons.push(`Güven:%${input.apexConfidence}`); }
  else if (input.apexConfidence < 55)  { m *= 0.6; reasons.push(`DüşükGüven:%${input.apexConfidence}`); }

  if      (input.breadthPct >= 70) { m *= 1.2; reasons.push(`Breadth:%${input.breadthPct}`); }
  else if (input.breadthPct < 30)  { m *= 0.5; reasons.push(`ZayıfBreadth:%${input.breadthPct}`); }

  if      (input.qualityScore >= 85) { m *= 1.15; reasons.push(`Kalite:${input.qualityScore}`); }
  else if (input.qualityScore < 55)  { m *= 0.7;  reasons.push(`DüşükKalite:${input.qualityScore}`); }

  const maxMult = input.strategyMode === "SNIPER" ? 3.0 : 1.8;
  m = Math.min(m, maxMult);

  return { scaled: kelly * m, multiplier: Math.round(m * 100) / 100, reason: reasons.join(" · ") || "normal" };
}

// ── Ana Hesaplama ─────────────────────────────────────────────────────────────

export function computeKellySize(input: KellyInput): KellyDecision {
  const { portfolioUsdt, openExposure, regime, volatilitySigma } = input;
  const totalPortfolio = portfolioUsdt + openExposure;

  if (totalPortfolio <= 0) {
    return {
      finalUsdt: 5, fraction: 0, baseKelly: 0.03, adjustedKelly: 0.03,
      scaledKelly: 0.03, reason: "Portföy boş", confidence: "LOW",
      layers: { kelly: 0.03, volatility: 1, drawdown: 1, opportunity: 1 },
    };
  }

  if (regime === "PANIC" || regime === "CHAOS") {
    const minUsdt = Math.max(1, totalPortfolio * 0.01);
    return {
      finalUsdt: Math.round(minUsdt * 100) / 100,
      fraction: 0.01, baseKelly: 0.01, adjustedKelly: 0.01, scaledKelly: 0.01,
      reason: `${regime} — minimum pozisyon`, confidence: "LOW",
      layers: { kelly: 0.01, volatility: 0.5, drawdown: 0.5, opportunity: 0.4 },
    };
  }

  const baseKelly      = computeBaseKelly(input.strategyMode);
  const volMultiplier  = volatilitySigma > 0
    ? applyVolatilityAdjustment(1, volatilitySigma)
    : 1.0;
  const adjustedKelly  = applyDrawdownAdjustment(baseKelly * volMultiplier);
  const ddMultiplier   = baseKelly > 0 ? adjustedKelly / (baseKelly * volMultiplier) : 1.0;

  const { scaled: scaledKelly, multiplier: oppMultiplier, reason: oppReason } =
    applyOpportunityScale(adjustedKelly, input);

  const maxFraction   = 0.20;
  const minFraction   = 0.01;
  const finalFraction = Math.max(minFraction, Math.min(maxFraction, scaledKelly));

  const currentExposurePct = openExposure / totalPortfolio;
  const remainingCapacity  = Math.max(0, 0.60 - currentExposurePct);
  const exposureLimited    = Math.min(finalFraction, remainingCapacity);

  const finalUsdt = Math.max(1, Math.round(totalPortfolio * exposureLimited * 100) / 100);

  const tradesForMode = _state.modeStats[input.strategyMode]?.trades ?? 0;
  const confidence: KellyDecision["confidence"] =
    tradesForMode >= 50 ? "HIGH" : tradesForMode >= 20 ? "MEDIUM" : "LOW";

  const reason = [
    `Kelly:%${Math.round(baseKelly * 100)}`,
    `Vol:×${volMultiplier.toFixed(2)}`,
    `DD:×${ddMultiplier.toFixed(2)}`,
    `Fırsat:×${oppMultiplier}(${oppReason})`,
    `→ $${finalUsdt}`,
  ].join(" ");

  logger.debug({ mode: input.strategyMode, finalUsdt, fraction: exposureLimited, baseKelly, adjustedKelly, scaledKelly }, "dynamic-kelly: hesaplandı");

  return {
    finalUsdt,
    fraction:      Math.round(exposureLimited * 10000) / 10000,
    baseKelly:     Math.round(baseKelly * 10000) / 10000,
    adjustedKelly: Math.round(adjustedKelly * 10000) / 10000,
    scaledKelly:   Math.round(scaledKelly * 10000) / 10000,
    reason, confidence,
    layers: { kelly: baseKelly, volatility: volMultiplier, drawdown: ddMultiplier, opportunity: oppMultiplier },
  };
}

// ── Öğrenme ───────────────────────────────────────────────────────────────────

export function recordKellyTrade(params: {
  mode:          string;
  pnlUsdt:       number;
  pnlPct:        number;
  portfolioUsdt: number;
  sniperScore:   number;
  confidence:    number;
}): void {
  const { mode, pnlUsdt, pnlPct, portfolioUsdt, sniperScore, confidence } = params;

  _state.trades.push({ ts: Date.now(), mode, pnlUsdt, pnlPct, portfolioAt: portfolioUsdt, sniperScore, confidence });
  if (_state.trades.length > 500) _state.trades.shift();

  if (portfolioUsdt > _state.peakEquity) _state.peakEquity = portfolioUsdt;
  if (_state.peakEquity > 0) {
    _state.currentDrawdown = Math.max(0, (_state.peakEquity - portfolioUsdt) / _state.peakEquity);
  }

  if (pnlUsdt < 0) { _state.consecutiveLoss++; _state.lastLossAt = Date.now(); }
  else             { _state.consecutiveLoss = 0; }

  if (!_state.modeStats[mode]) _state.modeStats[mode] = { trades: 0, wins: 0, avgWin: 0, avgLoss: 0 };
  const ms = _state.modeStats[mode]!;
  ms.trades++;
  if (pnlPct > 0) { ms.wins++; ms.avgWin  = ms.avgWin  * 0.9 + Math.abs(pnlPct) * 0.1; }
  else            {              ms.avgLoss = ms.avgLoss * 0.9 + Math.abs(pnlPct) * 0.1; }

  const recentTrades  = _state.trades.slice(-100);
  const wins          = recentTrades.filter(t => t.pnlUsdt > 0);
  const losses        = recentTrades.filter(t => t.pnlUsdt < 0);
  _state.learnedWinRate = recentTrades.length > 0 ? wins.length / recentTrades.length : 0.55;
  _state.learnedAvgWin  = wins.length   > 0 ? wins.reduce((s, t)   => s + Math.abs(t.pnlPct), 0) / wins.length   : 0.4;
  _state.learnedAvgLoss = losses.length > 0 ? losses.reduce((s, t) => s + Math.abs(t.pnlPct), 0) / losses.length : 0.35;

  _state.updatedAt = Date.now();
  saveState();
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getKellyState(): KellyState {
  return { ..._state, trades: _state.trades.slice(-20) };
}

export function getKellyStats(): {
  learnedWinRate:  number;
  learnedAvgWin:   number;
  learnedAvgLoss:  number;
  currentDrawdown: number;
  consecutiveLoss: number;
  peakEquity:      number;
  modeCount:       number;
  totalTrades:     number;
} {
  return {
    learnedWinRate:  Math.round(_state.learnedWinRate * 1000) / 10,
    learnedAvgWin:   Math.round(_state.learnedAvgWin * 100) / 100,
    learnedAvgLoss:  Math.round(_state.learnedAvgLoss * 100) / 100,
    currentDrawdown: Math.round(_state.currentDrawdown * 1000) / 10,
    consecutiveLoss: _state.consecutiveLoss,
    peakEquity:      Math.round(_state.peakEquity * 100) / 100,
    modeCount:       Object.keys(_state.modeStats).length,
    totalTrades:     _state.trades.length,
  };
}

export function resetKellyDrawdown(): void {
  _state.consecutiveLoss = 0;
  _state.currentDrawdown = 0;
  _state.lastLossAt      = null;
  saveState();
  logger.info("dynamic-kelly: drawdown sıfırlandı");
}
