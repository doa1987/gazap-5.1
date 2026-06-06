// ── Sniper Fırsat Dedektörü ───────────────────────────────────────────────────
// Volume spike + breakout + yüksek güven = SNIPER tetiklenir
// Nadir — günde 0-2 kez

import { logger } from "./logger.js";
import { getActiveMarketContext } from "./orchestrator.js";
import { getApexState } from "./apex-engine.js";

export interface SniperOpportunity {
  coin:          string;
  symbol:        string;
  trigger:       string;
  volumeRatio:   number;
  priceChange1h: number;
  confidence:    number;
  score:         number;
  ts:            number;
}

let _opportunities: SniperOpportunity[] = [];

const MIN_CONFIDENCE   = 82;
const MIN_BREADTH      = 55;
const MIN_VOLUME_RATIO = 2.5;
const MIN_PRICE_CHANGE = 1.5;

// Per-coin sniper score cache (dışarıdan set edilebilir)
const _coinScores: Record<string, { score: number; ts: number }> = {};

export function setSniperScore(coin: string, score: number): void {
  _coinScores[coin] = { score, ts: Date.now() };
}

export function getSniperScore(coin: string): number {
  const entry = _coinScores[coin];
  if (!entry) return 0;
  if (Date.now() - entry.ts > 10 * 60_000) return 0;
  return entry.score;
}

export function detectSniperOpportunity(
  coin:          string,
  symbol:        string,
  volumeRatio:   number,
  priceChange1h: number,
): SniperOpportunity | null {

  const mktCtx = getActiveMarketContext();
  const apex   = getApexState();

  const breadth    = mktCtx?.breadthPct     ?? 0;
  const regime     = mktCtx?.regime         ?? "SIDEWAYS";
  const confidence = apex.lastDecision?.confidence ?? 0;

  if (regime === "BEAR" || regime === "SIDEWAYS") return null;
  if (breadth    < MIN_BREADTH)       return null;
  if (confidence < MIN_CONFIDENCE)    return null;
  if (volumeRatio < MIN_VOLUME_RATIO) return null;
  if (priceChange1h < MIN_PRICE_CHANGE) return null;

  const volScore     = Math.min(40, Math.round((volumeRatio - 2.5) * 10));
  const priceScore   = Math.min(30, Math.round(priceChange1h * 8));
  const confScore    = Math.min(20, Math.round((confidence - 82) * 2));
  const breadthScore = Math.min(10, Math.round((breadth - 55) / 4));

  const score = volScore + priceScore + confScore + breadthScore;
  if (score < 40) return null;

  const trigger = [
    `Hacim ${volumeRatio.toFixed(1)}x`,
    `+${priceChange1h.toFixed(1)}% 1s`,
    `Güven %${confidence}`,
    `Breadth %${breadth}`,
  ].join(" · ");

  const opp: SniperOpportunity = {
    coin, symbol, trigger, volumeRatio,
    priceChange1h, confidence, score, ts: Date.now(),
  };

  _opportunities.unshift(opp);
  _opportunities = _opportunities.slice(0, 10);

  setSniperScore(coin, score);

  logger.info({ coin, score, trigger }, "sniper: fırsat tespit edildi 🎯");
  return opp;
}

export function getLastSniperOpportunities(): SniperOpportunity[] {
  return [..._opportunities];
}

export function clearOldOpportunities(): void {
  const cutoff = Date.now() - 60 * 60_000;
  _opportunities = _opportunities.filter(o => o.ts > cutoff);
}

setInterval(clearOldOpportunities, 5 * 60_000);
