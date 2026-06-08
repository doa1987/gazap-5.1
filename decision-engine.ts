// ── Central Decision Engine v4 ─────────────────────────────────────────────
// Single source of truth: all trade decisions pass through here.
//
// HARD STOPS (immediate DO_NOT_ENTER)
//   cooldown · spread > 0.22% · riskScore < 22 · liquidity < 40 · exposure > 55%
//
// SOFT FILTERS (score penalty only — no hard block)
//   Regime (0 pts for DANGER) · Breadth (<35% adds -8 soft) · Volatility · Correlation
//
// WEIGHTED SCORING  (weights sum to 1.0)
//   Regime       30 %  — macro market condition (0 pts if DANGER)
//   Quality      30 %  — per-signal edge
//   Breadth      15 %  — overall market health
//   Volatility   10 %  — stress level inverted
//   Risk         15 %  — drawdown + exposure + utilisation
//   Corr penalty  direct subtraction (correlationRisk × 0.3, max −30 pts)
//
// THRESHOLDS
//   ≥ 58  ENTER        sizeMult 1.0 (0.6 in CAUTION)
//   42-57 REDUCE_SIZE  sizeMult 0.4
//   < 42  DO_NOT_ENTER sizeMult 0.0

import type { RegimeResult }     from "./market-regime-engine";
import type { VolatilityResult } from "./volatility-engine";
import type { BreadthResult }    from "./breadth-engine";

export type TradeDecision = "ENTER" | "REDUCE_SIZE" | "DO_NOT_ENTER";

export interface DecisionInput {
  // optional label
  symbol?:           string;

  // signal quality (0-100)
  qualityScore:      number;

  // raw engine objects (used when normalized values not provided)
  regime:            RegimeResult     | null;
  volatility:        VolatilityResult | null;
  breadth:           BreadthResult    | null;

  // pre-normalized inputs (override raw objects when set)
  volatilityStress?: number;   // 0-100, higher = worse (low→20 normal→40 high→70 extreme→90)
  riskScore?:        number;   // 0-100, higher = safer (precomputed from dailyLoss+exposure+util)

  // risk / execution
  correlationRisk:   number;   // 0-100
  spreadPct?:        number;   // percentage value e.g. 0.15 = 0.15%
  liquidityScore?:   number;   // 0-100
  cooldown?:         boolean;
  adx4h?:            number;   // regime ADX(4H); < 20 = sideways/ranging market

  // legacy fields used by computeRiskScore when riskScore not provided
  openPositions?:    number;
  maxPositions?:     number;
  dailyLossPct?:     number;
  exposurePct?:      number;

  // Bull market extended risk controls
  btcDistFromEma200Pct?: number;  // +% BTC is above EMA200; > +15 → size -30%
}

export interface DecisionResult {
  decision:  TradeDecision;
  score:     number;    // 0-100 composite
  sizeMult:  number;    // 0.0-1.0 position size multiplier
  reasons:   string[];
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// ── Exported helpers (called by autotrade-engine before CDE) ──────────────────

/** Map VolatilityResult.regime → stress level 0-100 (higher = worse). */
export function computeVolatilityStress(v: VolatilityResult | null): number {
  if (!v) return 40;
  switch (v.regime) {
    case "low":     return 20;
    case "normal":  return 40;
    case "high":    return 70;
    case "extreme": return 90;
    default:        return 40;
  }
}

/** Safety score 0-100 (higher = safer). Penalises drawdown, exposure, utilisation. */
export function computeRiskScore(
  dailyLossPct:  number,   // negative for losses, e.g. -1.5
  exposurePct:   number,   // 0-100 wallet exposure
  openPositions: number,
  maxPositions:  number,
): number {
  let s = 100;
  const dd = Math.abs(Math.min(dailyLossPct, 0));
  if (dd > 5)        s -= 60;
  else if (dd > 2.5) s -= 30;
  else if (dd > 1.0) s -= 10;
  if (exposurePct > 80)      s -= 40;
  else if (exposurePct > 50) s -= 20;
  s -= (openPositions / Math.max(maxPositions, 1)) * 20;
  return clamp(s, 0, 100);
}

// ── Internal scorers ──────────────────────────────────────────────────────────

function getRegimeScore(r: RegimeResult | null): number {
  if (!r) return 70;
  switch (r.mode) {
    case "NORMAL":   return 100;
    case "RECOVERY": return 75;
    case "CAUTION":  return 50;
    case "DANGER":   return 0;
    default:         return 70;
  }
}

// ── Main decision function ────────────────────────────────────────────────────

export function decide(input: DecisionInput): DecisionResult {
  const reasons: string[] = [];

  // ── HARD STOPS ─────────────────────────────────────────────────────────────

  // Global max exposure cap (tüm modlar)
  // MİKRO-HESAP DÜZELTMESİ: %55 → %92. Küçük sermayede tek pozisyon bile bu limiti
  // geçip tüm alımları bloklıyordu. Gerçek koruma slot sistemi + MAX_WALLET_EXPOSURE_PCT'de.
  if ((input.exposurePct ?? 0) > 92) {
    return { decision: "DO_NOT_ENTER", score: 0, sizeMult: 0,
      reasons: [`⛔ MAX_EXPOSURE — toplam risk %${(input.exposurePct ?? 0).toFixed(0)} > %92`] };
  }

  // ── RECOVERY mode: relaxed execution thresholds ────────────────────────────
  const isRecovery     = input.regime?.mode === "RECOVERY";
  const isHighQuality  = input.qualityScore >= 70;
  const inRecoveryMode = isRecovery && isHighQuality;

  // Cooldown: RECOVERY + top-score sinyalinde görmezden gel
  if (input.cooldown && !inRecoveryMode) {
    return { decision: "DO_NOT_ENTER", score: 0, sizeMult: 0,
      reasons: ["⛔ COOLDOWN — coin bekleme süresinde"] };
  }
  if (input.cooldown && inRecoveryMode) {
    reasons.push("⚠️ COOLDOWN atlandı — RECOVERY + yüksek kalite");
  }

  // Spread: RECOVERY'de %0.30'a kadar tolere et (normal %0.22)
  const spreadLimit   = inRecoveryMode ? 0.003 : 0.0022;
  const spreadDecimal = (input.spreadPct ?? 0) / 100;
  if (spreadDecimal > spreadLimit) {
    return { decision: "DO_NOT_ENTER", score: 0, sizeMult: 0,
      reasons: [`⛔ SPREAD_TOO_HIGH — %${(input.spreadPct ?? 0).toFixed(3)} (limit:%${(spreadLimit * 100).toFixed(2)})`] };
  }

  // ── SCORING ────────────────────────────────────────────────────────────────
  // Regime, Breadth, Volatility, Correlation → SOFT (score penalty, no hard block)
  const regimeScore    = getRegimeScore(input.regime);   // 0 pts for DANGER
  const quality        = input.qualityScore;
  const bPct           = input.breadth?.breadthPct ?? 50;
  const breadthScore   = bPct;   // 0-100 direct

  const volStress      = input.volatilityStress ?? computeVolatilityStress(input.volatility);
  const volatilitySafe = 100 - volStress;

  const riskScore      = input.riskScore ?? computeRiskScore(
    input.dailyLossPct  ?? 0,
    input.exposurePct   ?? 0,
    input.openPositions ?? 0,
    input.maxPositions  ?? 5,
  );

  const corrPenalty   = input.correlationRisk * 0.3;   // max −30 pts
  const adx           = input.adx4h;
  const sidewaysPenalty = adx === undefined ? 0
    : adx >= 15 ? 0
    : adx >= 12 ? 4
    : 8;
  // Soft breadth penalty: çok zayıf piyasada ekstra -8 (hard stop değil)
  const breadthPenalty = bPct < 35 ? 8 : 0;

  reasons.push(`Rejim:${regimeScore}[${input.regime?.mode ?? "?"}]`);
  reasons.push(`Kalite:${quality.toFixed(0)}`);
  reasons.push(`Genişlik:${breadthScore.toFixed(0)}${breadthPenalty > 0 ? `(-${breadthPenalty}zayıf)` : ""}`);
  reasons.push(`Vol:${volatilitySafe.toFixed(0)}[stres:${volStress}]`);
  reasons.push(`Risk:${riskScore.toFixed(0)}`);
  if (corrPenalty     > 0) reasons.push(`Korelasyon:-${corrPenalty.toFixed(1)}`);
  if (sidewaysPenalty > 0) reasons.push(`Sideways:-${sidewaysPenalty}[ADX:${input.adx4h?.toFixed(0)}]`);

  const finalScore = clamp(
    regimeScore    * 0.30 +
    quality        * 0.30 +
    breadthScore   * 0.15 +
    volatilitySafe * 0.10 +
    riskScore      * 0.15 -
    corrPenalty    -
    sidewaysPenalty -
    breadthPenalty,
    0, 100,
  );

  // ── FINAL SAFETY OVERRIDES ─────────────────────────────────────────────────
  // riskScore eşiği: RECOVERY'de daha toleranslı (14 vs 22)
  const riskThreshold = inRecoveryMode ? 14 : 22;
  if (riskScore < riskThreshold) {
    return { decision: "DO_NOT_ENTER", score: Math.round(finalScore), sizeMult: 0,
      reasons: [...reasons, `⛔ RISK_TOO_HIGH — riskScore:${riskScore.toFixed(0)} < ${riskThreshold}`] };
  }

  // Likidite eşiği: RECOVERY'de 25'e indir (normal 40)
  const liqThreshold = inRecoveryMode ? 25 : 40;
  const liq = input.liquidityScore ?? 80;
  if (liq < liqThreshold) {
    return { decision: "DO_NOT_ENTER", score: Math.round(finalScore), sizeMult: 0,
      reasons: [...reasons, `⛔ LOW_LIQUIDITY — likidite:${liq.toFixed(0)} < ${liqThreshold}`] };
  }

  // ── DECISION MAP ───────────────────────────────────────────────────────────
  let decision: TradeDecision;
  let sizeMult: number;

  // MİKRO-HESAP/SCALP DÜZELTMESİ: Eşikler indirildi (58→50 ENTER, 42→35 REDUCE).
  // Eski eşikler bull içindi; bear/nötr/zayıf-breadth'te finalScore hep 42 altında
  // kalıp hiç işlem açılmıyordu. Skor FORMÜLÜNE dokunulmadı, sadece karar eşikleri.
  if (finalScore >= 50) {
    decision = "ENTER";
    sizeMult = input.regime?.mode === "CAUTION" ? 0.6 : 1.0;
    // BTC too far above EMA200 (>+15%): local top risk → size -30%
    const btcDist = input.btcDistFromEma200Pct ?? 0;
    if (btcDist > 15) {
      sizeMult = parseFloat((sizeMult * 0.7).toFixed(2));
      reasons.push(`⚠️ BTC_EMA200_FAR +%${btcDist.toFixed(1)} → boyut -%30`);
    }
  } else if (finalScore >= 35) {
    decision = "REDUCE_SIZE";
    sizeMult = 0.4;
    reasons.push(`📉 REDUCE_SIZE — skor ${finalScore.toFixed(0)}/100`);
  } else {
    decision = "DO_NOT_ENTER";
    sizeMult = 0;
    reasons.push(`🚫 LOW_SCORE — skor ${finalScore.toFixed(0)}/100 < 35`);
  }

  return { decision, score: Math.round(finalScore), sizeMult, reasons };
}
