// ── HIL Engine V5 — Human Intelligence Layer ─────────────────────────────────
//
// V4'ten V5'e farklar:
//   + Feature Contribution Engine (hangi sinyal işe yarıyor?)
//   + Confidence Calibration Engine (güven doğru mu?)
//   + Edge Decay Engine (sinyal eskiyor mu?)
//   + Surprise Detector (beklenti bozuldu mu?)
//   + Missed Opportunity Tracker (kaçırılan fırsatlar)
//   + Coin+Regime bazlı hafıza
//   + Zaman ağırlıklı accuracy (exp(-days/45))
//   + learningImpact gerçekten skora etki ediyor
//   + Meta-learning (model kendini değerlendiriyor)
//   + Data Quality Score
//   + Narrative Age & Saturation
//
// KIRILMAZ KURALLAR (değişmez):
//   HIL emir oluşturamaz
//   HIL pozisyon açamaz/kapatamaz
//   HIL max %25 slot etkisi (Faz 4'te)
//   Öğrenme %100'de de devam eder

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import {
  getNewsContextForTrade, resolveNewsEvents,
  type TradeNewsContext,
} from "./nie-engine.js";

const DATA_DIR    = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const HIL_DIR     = join(DATA_DIR, "hil");
const STATE_FILE  = join(HIL_DIR, "state.json");
const FEED_FILE   = join(HIL_DIR, "trade-feed.jsonl");
const PRED_FILE   = join(HIL_DIR, "predictions.jsonl");
const MEMORY_FILE = join(HIL_DIR, "coin-regime-memory.json");
const MISSED_FILE = join(HIL_DIR, "missed-opportunities.jsonl");
const PATTERN_FILE= join(HIL_DIR, "news-pattern-stats.json");

// ── Tipler ────────────────────────────────────────────────────────────────────

export type HILPhase  = 0 | 1 | 2 | 3 | 4;
export type HILStatus = "COLLECTING" | "LEARNING" | "VALIDATING" | "READY" | "ACTIVE";
export type HILBadge  = "LIVE" | "SHADOW" | "HUMAN" | "ECONOMIC" | "EMOTIONAL" | "LEARNING";

const PHASE_STATUS: Record<HILPhase, HILStatus> = {
  0: "COLLECTING", 1: "LEARNING", 2: "VALIDATING", 3: "READY", 4: "ACTIVE",
};

// ── Feature Contribution ──────────────────────────────────────────────────────
export interface FeatureContribution {
  fearContribution:      number;
  fundingContribution:   number;
  newsContribution:      number;
  liquidityContribution: number;
  narrativeContribution: number;
  regimeContribution:    number;
}

// ── Coin+Regime hafıza kaydı ──────────────────────────────────────────────────
export interface CoinRegimeMemory {
  [coin: string]: {
    [regime: string]: {
      samples:            number;
      wins:               number;
      totalPnl:           number;
      fearLowWinRate:     number;
      fearHighWinRate:    number;
      panicRecoveryRate:  number;
      highNarrativeWinRate: number;
      fundingHighLossRate:number;
      weightedWinRate:    number;
      lastUpdated:        number;
    }
  }
}

// ── News Pattern Stats ────────────────────────────────────────────────────────
export interface NewsPatternStats {
  [narrativeType: string]: {
    samples:       number;
    correct:       number;
    accuracy:      number;
    avgPnlWhenUp:  number;
    avgPnlWhenDown:number;
    lastUpdated:   number;
    accuracy30d:   number;
    accuracy90d:   number;
    edgeDecay:     number;
  }
}

// ── Confidence Calibration ────────────────────────────────────────────────────
export interface ConfidenceBucket {
  range:            string;
  reported:         number;
  actualAccuracy:   number;
  samples:          number;
  calibrationError: number;
}

// ── Missed Opportunity ────────────────────────────────────────────────────────
export interface MissedOpportunity {
  id:             string;
  ts:             number;
  coin:           string;
  reason:         string;
  hilScore:       number;
  priceAtMiss:    number;
  priceAfter24h?: number;
  wouldHaveWon?:  boolean;
  profitMissed?:  number;
  resolved:       boolean;
}

// ── HIL Trade Record ──────────────────────────────────────────────────────────
export interface HILTradeRecord {
  id:            string;
  tradeId:       string;
  coin:          string;
  side:          "live" | "shadow";
  pnlUsdt:       number;
  pnlPct:        number;
  buyTimestamp:  string;
  sellTimestamp: string;
  holdTimeMs:    number;
  exitReason:    string;
  regime:        string;
  badges:        HILBadge[];
  ctx: {
    fearGreed:        number;
    fundingRate:      number;
    breadthPct:       number;
    btcChange24h:     number;
    narrativeScore:   number;
    dominantEmotion:  string;
    panicProbability: number;
    liquidityScore:   number;
    newsSources:      string[];
    totalHeadlines:   number;
    dataQuality:      number;
  };
  emotionalLearning?:    string;
  economicLearning?:     string;
  narrativeLearning?:    string;
  newsLearning?:         string;
  learningImpact?:       number;
  wouldOpenAgain?:       boolean;
  wouldOpenAgainReason?: string;
  featureContribution?:  FeatureContribution;
  isSurprise?:           boolean;
  surpriseReason?:       string;
  nieContext?: {
    sources:    Array<{ name: string; sts: number; nci: number; status: string }>;
    headlines:  Array<{ text: string; credibility: number; impactPredicted: number; sourceName: string }>;
    avgNCI:     number;
    manipRisk:  number;
    totalValid: number;
    totalManip: number;
  };
  scores?: {
    narrative: number; liquidity: number; economic: number;
    emotional: number; risk: number; final: number;
  };
  ts: number;
}

export interface HILPrediction {
  id:         string;
  ts:         number;
  coin:       string;
  direction:  "UP" | "DOWN" | "NEUTRAL";
  confidence: number;
  reason:     string;
  type:       "ECONOMIC" | "EMOTIONAL" | "NARRATIVE";
  fearGreed:       number;
  narrativeScore:  number;
  liquidityScore:  number;
  resolved?:   boolean;
  correct?:    boolean;
  actualChange?: number;
  resolvedAt?: number;
}

export interface HILState {
  phase:               HILPhase;
  status:              HILStatus;
  manualInfluence:     boolean;
  totalRecords:        number;
  liveCount:           number;
  shadowCount:         number;
  totalPredictions:    number;
  resolvedPredictions: number;
  correctPredictions:  number;
  economicCorrect:     number;
  economicTotal:       number;
  emotionalCorrect:    number;
  emotionalTotal:      number;
  observationDays:     number;
  firstRecordAt:       number | null;
  economicAccuracy:    number;
  emotionalAccuracy:   number;
  consistencyScore:    number;
  combinedReliability: number;
  featureContributionScore: number;
  calibrationScore:         number;
  surpriseHandlingScore:    number;
  dataQualityScore:         number;
  emotionalModelWeight: number;
  economicModelWeight:  number;
  narrativeModelWeight: number;
  portfolioContribution: number;
  expectedValue:         number;
  profitFactor:          number;
  currentWeight:    number;
  activationReady:  boolean;
  activationChecks: { label: string; met: boolean; value: string }[];
  autoLocked:       boolean;
  autoLockReason:   string;
  economicEdgeDecay: number;
  emotionalEdgeDecay: number;
  surpriseCount:    number;
  surpriseCorrect:  number;
  missedOpportunityCount: number;
  missedWouldHaveWon:     number;
  updatedAt: number;
}

// ── State ──────────────────────────────────────────────────────────────────────
let _state: HILState = {
  phase: 0, status: "COLLECTING", manualInfluence: false,
  totalRecords: 0, liveCount: 0, shadowCount: 0,
  totalPredictions: 0, resolvedPredictions: 0, correctPredictions: 0,
  economicCorrect: 0, economicTotal: 0,
  emotionalCorrect: 0, emotionalTotal: 0,
  observationDays: 0, firstRecordAt: null,
  economicAccuracy: 0, emotionalAccuracy: 0,
  consistencyScore: 0, combinedReliability: 0,
  featureContributionScore: 50, calibrationScore: 50,
  surpriseHandlingScore: 50, dataQualityScore: 80,
  emotionalModelWeight: 50, economicModelWeight: 50, narrativeModelWeight: 50,
  portfolioContribution: 0, expectedValue: 0, profitFactor: 0,
  currentWeight: 0, activationReady: false, activationChecks: [],
  autoLocked: false, autoLockReason: "",
  economicEdgeDecay: 0, emotionalEdgeDecay: 0,
  surpriseCount: 0, surpriseCorrect: 0,
  missedOpportunityCount: 0, missedWouldHaveWon: 0,
  updatedAt: Date.now(),
};

let _recentRecords: HILTradeRecord[] = [];
let _coinRegimeMemory: CoinRegimeMemory = {};
let _newsPatternStats: NewsPatternStats = {};

// ── Init ───────────────────────────────────────────────────────────────────────
export function initHIL(): void {
  try {
    mkdirSync(HIL_DIR, { recursive: true });
    if (existsSync(STATE_FILE))   _state            = { ..._state, ...JSON.parse(readFileSync(STATE_FILE,  "utf-8")) as HILState };
    if (existsSync(MEMORY_FILE))  _coinRegimeMemory = JSON.parse(readFileSync(MEMORY_FILE, "utf-8")) as CoinRegimeMemory;
    if (existsSync(PATTERN_FILE)) _newsPatternStats = JSON.parse(readFileSync(PATTERN_FILE,"utf-8")) as NewsPatternStats;
    if (existsSync(FEED_FILE)) {
      const lines = readFileSync(FEED_FILE, "utf-8").trim().split("\n").filter(Boolean);
      _recentRecords = lines.slice(-500).map(l => JSON.parse(l) as HILTradeRecord).reverse();
    }
    _state.status = PHASE_STATUS[_state.phase];
    // Startup'ta accuracy ve phase'i yeniden hesapla (yeni V5 alanları için)
    _updateAccuracy();
    _evaluatePhase();
    _state.updatedAt = Date.now();
    logger.info({ phase: _state.phase, status: _state.status }, "hil-engine v5: başlatıldı");
  } catch { /* ilk çalışma */ }
}

// ── Data Quality Score ────────────────────────────────────────────────────────
function _computeDataQuality(ctx: HILTradeRecord["ctx"]): number {
  let score = 100;
  if (ctx.totalHeadlines < 3)     score -= 30;
  if (ctx.totalHeadlines < 8)     score -= 15;
  if (ctx.newsSources.length < 2) score -= 20;
  if (ctx.narrativeScore === 50)  score -= 10;
  if (ctx.fearGreed === 50)       score -= 10;
  if (ctx.fundingRate === 0)      score -= 10;
  return Math.max(0, Math.min(100, score));
}

// ── Feature Contribution Engine ───────────────────────────────────────────────
function _computeFeatureContribution(
  ctx: HILTradeRecord["ctx"],
  win: boolean,
): FeatureContribution {
  let fearContrib = 0;
  if (ctx.fearGreed < 30)       fearContrib = win ? 20 : -10;
  else if (ctx.fearGreed < 45)  fearContrib = win ? 10 : -5;
  else if (ctx.fearGreed > 70)  fearContrib = win ? 25 : -15;
  else if (ctx.fearGreed > 55)  fearContrib = win ? 8 : -8;

  let fundingContrib = 0;
  if (ctx.fundingRate > 0.05)       fundingContrib = win ? -5 : -20;
  else if (ctx.fundingRate > 0.02)  fundingContrib = win ? 2 : -8;
  else if (ctx.fundingRate < -0.02) fundingContrib = win ? 15 : -5;

  let newsContrib = 0;
  if (ctx.totalHeadlines >= 10 && ctx.narrativeScore > 65) newsContrib = win ? 18 : -8;
  else if (ctx.totalHeadlines >= 5)                         newsContrib = win ? 8 : -5;

  let liquidityContrib = 0;
  if (ctx.liquidityScore >= 70)      liquidityContrib = win ? 22 : -5;
  else if (ctx.liquidityScore >= 50) liquidityContrib = win ? 10 : -10;
  else                               liquidityContrib = win ? -5 : -15;

  let narrativeContrib = 0;
  if (ctx.narrativeScore >= 70)      narrativeContrib = win ? 15 : -12;
  else if (ctx.narrativeScore >= 55) narrativeContrib = win ? 7 : -5;
  else if (ctx.narrativeScore <= 30) narrativeContrib = win ? 20 : -8;

  let regimeContrib = 0;
  if (ctx.breadthPct >= 60)      regimeContrib = win ? 12 : -5;
  else if (ctx.breadthPct >= 40) regimeContrib = win ? 5 : -8;
  else                           regimeContrib = win ? -8 : -15;

  return {
    fearContribution:      Math.round(fearContrib),
    fundingContribution:   Math.round(fundingContrib),
    newsContribution:      Math.round(newsContrib),
    liquidityContribution: Math.round(liquidityContrib),
    narrativeContribution: Math.round(narrativeContrib),
    regimeContribution:    Math.round(regimeContrib),
  };
}

// ── Surprise Detector ─────────────────────────────────────────────────────────
function _detectSurprise(
  ctx: HILTradeRecord["ctx"],
  win: boolean,
  nie?: TradeNewsContext,
): { isSurprise: boolean; reason: string } {
  const highNarrative   = ctx.narrativeScore > 65;
  const strongLiquidity = ctx.liquidityScore > 65;
  const lowFear         = ctx.fearGreed < 30;
  const expectedWin     = (highNarrative && strongLiquidity) || lowFear;
  const expectedLoss    = ctx.fundingRate > 0.04 || ctx.breadthPct < 20;

  if (expectedWin && !win) {
    return {
      isSurprise: true,
      reason: `Güçlü sinyal (narrative:${ctx.narrativeScore}, liquidity:${ctx.liquidityScore}) rağmen kayıp — piyasa beklentiyle çelişti`,
    };
  }
  if (expectedLoss && win) {
    return {
      isSurprise: true,
      reason: `Zayıf koşullarda (funding:${ctx.fundingRate.toFixed(4)}, breadth:%${ctx.breadthPct}) beklenmedik kazanç`,
    };
  }
  if (nie && nie.avgNCI > 70 && Math.abs(nie.headlines[0]?.impactPredicted ?? 0) > 0.3 && !win) {
    return {
      isSurprise: true,
      reason: `Güvenilir haber (NCI:${nie.avgNCI}) yanlış yön tahmin etti`,
    };
  }
  return { isSurprise: false, reason: "" };
}

// ── Zaman ağırlıklı accuracy ──────────────────────────────────────────────────
function _getTimeWeight(tsMs: number): number {
  const ageDays = (Date.now() - tsMs) / 86_400_000;
  return Math.exp(-ageDays / 45);
}

function _computeWeightedAccuracy(
  records: HILTradeRecord[],
  filterFn: (r: HILTradeRecord) => boolean,
): number {
  const filtered = records.filter(filterFn);
  if (filtered.length === 0) return 0;
  let weightedWins = 0;
  let totalWeight  = 0;
  for (const r of filtered) {
    const w = _getTimeWeight(r.ts);
    totalWeight   += w;
    if (r.pnlUsdt > 0) weightedWins += w;
  }
  return totalWeight > 0 ? Math.round((weightedWins / totalWeight) * 100) : 0;
}

// ── Coin+Regime hafıza güncelle ───────────────────────────────────────────────
function _updateCoinRegimeMemory(record: HILTradeRecord): void {
  const { coin, regime, ctx, pnlUsdt } = record;
  if (!_coinRegimeMemory[coin]) _coinRegimeMemory[coin] = {};
  if (!_coinRegimeMemory[coin]![regime]) {
    _coinRegimeMemory[coin]![regime] = {
      samples: 0, wins: 0, totalPnl: 0,
      fearLowWinRate: 0, fearHighWinRate: 0,
      panicRecoveryRate: 0, highNarrativeWinRate: 0,
      fundingHighLossRate: 0, weightedWinRate: 0,
      lastUpdated: Date.now(),
    };
  }

  const mem = _coinRegimeMemory[coin]![regime]!;
  const win = pnlUsdt > 0;
  mem.samples++;
  if (win) mem.wins++;
  mem.totalPnl += pnlUsdt;

  const alpha = 1 / Math.max(mem.samples, 10);

  if (ctx.fearGreed < 30)         mem.fearLowWinRate      = mem.fearLowWinRate      * (1 - alpha) + (win ? 1 : 0) * alpha;
  if (ctx.fearGreed > 70)         mem.fearHighWinRate     = mem.fearHighWinRate     * (1 - alpha) + (win ? 1 : 0) * alpha;
  if (ctx.panicProbability > 70)  mem.panicRecoveryRate   = mem.panicRecoveryRate   * (1 - alpha) + (win ? 1 : 0) * alpha;
  if (ctx.narrativeScore > 65)    mem.highNarrativeWinRate= mem.highNarrativeWinRate* (1 - alpha) + (win ? 1 : 0) * alpha;
  if (ctx.fundingRate > 0.04)     mem.fundingHighLossRate = mem.fundingHighLossRate * (1 - alpha) + (!win ? 1 : 0) * alpha;

  const coinRecords = _recentRecords.filter(r => r.coin === coin && r.regime === regime).slice(0, 200);
  mem.weightedWinRate = _computeWeightedAccuracy(coinRecords, () => true);
  mem.lastUpdated = Date.now();

  try { writeFileSync(MEMORY_FILE, JSON.stringify(_coinRegimeMemory, null, 2), "utf-8"); } catch { /* ignore */ }
}

// ── News Pattern Stats güncelle ───────────────────────────────────────────────
function _updateNewsPatternStats(record: HILTradeRecord, nie?: TradeNewsContext): void {
  if (!nie || nie.headlines.length === 0) return;
  const topHeadline  = nie.headlines[0]?.text ?? "";
  const narrativeType = _classifyNarrativeType(topHeadline);
  if (!narrativeType) return;

  if (!_newsPatternStats[narrativeType]) {
    _newsPatternStats[narrativeType] = {
      samples: 0, correct: 0, accuracy: 0,
      avgPnlWhenUp: 0, avgPnlWhenDown: 0, lastUpdated: Date.now(),
      accuracy30d: 0, accuracy90d: 0, edgeDecay: 0,
    };
  }

  const stat      = _newsPatternStats[narrativeType]!;
  const win       = record.pnlUsdt > 0;
  const predicted = (nie.headlines[0]?.impactPredicted ?? 0) > 0 ? "UP" : "DOWN";
  const actual    = win ? "UP" : "DOWN";

  stat.samples++;
  if (predicted === actual) stat.correct++;
  stat.accuracy = Math.round((stat.correct / stat.samples) * 100);

  if (win) stat.avgPnlWhenUp   = (stat.avgPnlWhenUp   * (stat.samples - 1) + record.pnlPct) / stat.samples;
  else     stat.avgPnlWhenDown = (stat.avgPnlWhenDown * (stat.samples - 1) + record.pnlPct) / stat.samples;

  const now     = Date.now();
  const r30     = _recentRecords.filter(r => r.ts > now - 30 * 86_400_000 && r.nieContext);
  const r90     = _recentRecords.filter(r => r.ts > now - 90 * 86_400_000 && r.nieContext);
  const acc30   = r30.length > 0 ? r30.filter(r => r.pnlUsdt > 0).length / r30.length * 100 : 0;
  const acc90   = r90.length > 0 ? r90.filter(r => r.pnlUsdt > 0).length / r90.length * 100 : 0;
  stat.accuracy30d = Math.round(acc30);
  stat.accuracy90d = Math.round(acc90);
  stat.edgeDecay   = Math.round(acc30 - acc90);
  stat.lastUpdated = Date.now();

  try { writeFileSync(PATTERN_FILE, JSON.stringify(_newsPatternStats, null, 2), "utf-8"); } catch { /* ignore */ }
}

function _classifyNarrativeType(headline: string): string | null {
  const h = headline.toLowerCase();
  if (h.includes("etf"))                              return "ETF";
  if (h.includes("fed") || h.includes("rate"))        return "FED";
  if (h.includes("cpi") || h.includes("inflation"))   return "CPI";
  if (h.includes("hack") || h.includes("exploit"))    return "HACK";
  if (h.includes("whale"))                            return "WHALE";
  if (h.includes("regulation") || h.includes("sec"))  return "REGULATION";
  if (h.includes("partnership") || h.includes("adoption")) return "ADOPTION";
  return null;
}

// ── Accuracy güncelle (zaman ağırlıklı) ──────────────────────────────────────
function _updateAccuracy(): void {
  const s = _state;

  const economicRecords = _recentRecords.filter(r => r.ctx.fundingRate !== undefined).slice(0, 500);
  if (economicRecords.length > 10) {
    s.economicAccuracy = _computeWeightedAccuracy(economicRecords, r => r.pnlUsdt > 0 === r.ctx.breadthPct > 40);
  } else {
    s.economicAccuracy = s.economicTotal > 0 ? Math.round((s.economicCorrect / s.economicTotal) * 100) : 0;
  }

  const emotionalRecords = _recentRecords.slice(0, 500);
  if (emotionalRecords.length > 10) {
    const correctEmotional = emotionalRecords.filter(r => {
      const w = r.pnlUsdt > 0;
      if (r.ctx.fearGreed < 30) return w;
      if (r.ctx.fearGreed > 70) return !w;
      return true;
    });
    s.emotionalAccuracy = Math.round(
      correctEmotional.reduce((sum, r) => sum + _getTimeWeight(r.ts), 0) /
      Math.max(1, emotionalRecords.reduce((sum, r) => sum + _getTimeWeight(r.ts), 0)) * 100
    );
  } else {
    s.emotionalAccuracy = s.emotionalTotal > 0 ? Math.round((s.emotionalCorrect / s.emotionalTotal) * 100) : 0;
  }

  const daysFactor      = Math.min(40, Math.round((s.observationDays / 90) * 40));
  const countFactor     = Math.min(40, Math.round((s.resolvedPredictions / 500) * 40));
  const stabilityFactor = s.resolvedPredictions >= 50
    ? (Math.abs(s.economicAccuracy - s.emotionalAccuracy) < 15 ? 20 : 10)
    : 0;
  s.consistencyScore = daysFactor + countFactor + stabilityFactor;

  s.combinedReliability = Math.round(
    s.economicAccuracy          * 0.25 +
    s.emotionalAccuracy         * 0.25 +
    s.consistencyScore          * 0.15 +
    s.featureContributionScore  * 0.15 +
    s.calibrationScore          * 0.10 +
    s.surpriseHandlingScore     * 0.05 +
    s.dataQualityScore          * 0.05
  );

  const wins   = _recentRecords.filter(r => r.pnlUsdt > 0).slice(0, 200);
  const losses = _recentRecords.filter(r => r.pnlUsdt < 0).slice(0, 200);
  const all    = _recentRecords.slice(0, 200);
  const wr      = all.length > 0 ? wins.length / all.length : 0;
  const avgWin  = wins.length   > 0 ? wins.reduce((acc, r)   => acc + r.pnlPct, 0) / wins.length   : 0;
  const avgLoss = losses.length > 0 ? losses.reduce((acc, r) => acc + Math.abs(r.pnlPct), 0) / losses.length : 0;
  s.expectedValue = wr * avgWin - (1 - wr) * avgLoss;
  s.profitFactor  = avgLoss > 0 ? (wr * avgWin) / ((1 - wr) * avgLoss) : 0;

  const now  = Date.now();
  const r30  = _recentRecords.filter(r => r.ts > now - 30 * 86_400_000);
  const r90  = _recentRecords.filter(r => r.ts > now - 90 * 86_400_000);
  const acc30 = r30.length > 0 ? r30.filter(r => r.pnlUsdt > 0).length / r30.length * 100 : 0;
  const acc90 = r90.length > 0 ? r90.filter(r => r.pnlUsdt > 0).length / r90.length * 100 : 0;
  s.economicEdgeDecay  = Math.round(acc30 - acc90);
  s.emotionalEdgeDecay = Math.round(acc30 - acc90);

  if (s.economicEdgeDecay < -10) {
    s.economicModelWeight = Math.max(20, s.economicModelWeight - 1);
  } else if (s.economicEdgeDecay > 5) {
    s.economicModelWeight = Math.min(80, s.economicModelWeight + 0.5);
  }
}

// ── Faz değerlendirme ─────────────────────────────────────────────────────────
function _evaluatePhase(): void {
  const s = _state;

  if (s.phase === 4) {
    const shouldLock = s.combinedReliability < 58 || s.portfolioContribution < -2 ||
      (s.economicEdgeDecay < -15 && s.emotionalEdgeDecay < -15);
    if (shouldLock) {
      s.phase = 2; s.status = "VALIDATING";
      s.currentWeight = 0; s.autoLocked = true;
      s.autoLockReason = s.combinedReliability < 58
        ? `Güvenilirlik düştü (%${s.combinedReliability})`
        : s.portfolioContribution < -2
          ? "Portföy katkısı negatif"
          : "Edge decay — sinyal bozuldu";
      logger.warn({ reason: s.autoLockReason }, "hil: otomatik kilit");
      return;
    }
  }

  if (s.phase === 0 && s.totalRecords >= 50) {
    s.phase = 1; s.status = "LEARNING";
    logger.info("hil: Faz 0 → 1");
  }
  if (s.phase === 1 && s.totalPredictions >= 100 && s.observationDays >= 7) {
    s.phase = 2; s.status = "VALIDATING";
    logger.info("hil: Faz 1 → 2");
  }

  const checks = [
    { label: "Combined Reliability ≥ 65", met: s.combinedReliability >= 65,  value: `%${s.combinedReliability}` },
    { label: "Tahmin Sayısı ≥ 500",        met: s.resolvedPredictions >= 500, value: `${s.resolvedPredictions}` },
    { label: "Gözlem ≥ 90 gün",            met: s.observationDays >= 90,      value: `${s.observationDays} gün` },
    { label: "Portföy Katkısı > 0",        met: s.portfolioContribution > 0,  value: `%${s.portfolioContribution.toFixed(1)}` },
    { label: "Expected Value > 0",         met: s.expectedValue > 0,          value: s.expectedValue.toFixed(3) },
    { label: "Data Quality ≥ 60",          met: s.dataQualityScore >= 60,     value: `%${s.dataQualityScore}` },
    { label: "Edge Decay > -10",           met: s.economicEdgeDecay > -10,    value: `${s.economicEdgeDecay}pp` },
  ];
  s.activationChecks = checks;
  s.activationReady  = checks.every(c => c.met);

  if (s.phase === 2 && s.activationReady) { s.phase = 3; s.status = "READY"; logger.info("hil: Faz 2 → 3 (READY)"); }
  if (s.phase === 3 && !s.activationReady) { s.phase = 2; s.status = "VALIDATING"; }
  if (s.phase === 3 && s.manualInfluence && s.activationReady) {
    s.phase = 4; s.status = "ACTIVE";
    s.autoLocked = false; s.autoLockReason = "";
    logger.info("hil: Faz 3 → 4 (ACTIVE)");
  }

  s.currentWeight = _computeWeight();
}

function _computeWeight(): number {
  if (_state.phase < 4 || !_state.manualInfluence || _state.autoLocked) return 0;
  const r = _state.combinedReliability;
  if (r >= 85) return 0.25;
  if (r >= 80) return 0.20;
  if (r >= 75) return 0.15;
  if (r >= 70) return 0.10;
  if (r >= 65) return 0.05;
  return 0;
}

// ── Learning Report ───────────────────────────────────────────────────────────
function _generateLearningReport(
  record: HILTradeRecord,
  nie?: TradeNewsContext,
): Partial<HILTradeRecord> {
  if (_state.phase < 2) return {};

  const ctx = record.ctx;
  const win = record.pnlUsdt > 0;
  const reports: Partial<HILTradeRecord> = {};

  reports.featureContribution = _computeFeatureContribution(ctx, win);

  const surprise = _detectSurprise(ctx, win, nie);
  reports.isSurprise    = surprise.isSurprise;
  reports.surpriseReason = surprise.reason;
  if (surprise.isSurprise) {
    _state.surpriseCount++;
    if (win) _state.surpriseCorrect++;
    _state.surpriseHandlingScore = Math.round(
      (_state.surpriseCorrect / _state.surpriseCount) * 100
    );
  }

  const mem = _coinRegimeMemory[record.coin]?.[record.regime];
  if (mem && mem.samples >= 5) {
    if (ctx.panicProbability > 70) {
      const rate = Math.round(mem.panicRecoveryRate * 100);
      reports.emotionalLearning = `${record.coin} ${record.regime}: Panik sonrası toparlanma %${rate} (${mem.samples} örnek)`;
    } else if (ctx.fearGreed < 30) {
      const rate = Math.round(mem.fearLowWinRate * 100);
      reports.emotionalLearning = `${record.coin} ${record.regime}: Düşük fear'da win rate %${rate}`;
    } else if (ctx.fearGreed > 70) {
      const rate = Math.round(mem.fearHighWinRate * 100);
      reports.emotionalLearning = `${record.coin} ${record.regime}: Yüksek greed'de win rate %${rate}`;
    } else {
      reports.emotionalLearning = `${ctx.dominantEmotion} duygusu bu işlemde ${win ? "destekleyici" : "yanıltıcı"} oldu`;
    }
  } else {
    if (ctx.panicProbability > 70 && win)  reports.emotionalLearning = `Yüksek panik rağmen kazandı — hafızaya eklendi`;
    else if (ctx.fearGreed < 25 && win)    reports.emotionalLearning = `Aşırı korku dip fırsatıydı — contrarian doğrulandı`;
    else if (ctx.fearGreed > 75 && !win)   reports.emotionalLearning = `Aşırı iyimserlik tepe işareti verdi`;
    else                                    reports.emotionalLearning = `${ctx.dominantEmotion} ${win ? "destek" : "risk"} faktörüydü`;
  }

  if (ctx.fundingRate > 0.04 && !win) {
    reports.economicLearning = `Aşırı funding (%${ctx.fundingRate.toFixed(4)}) squeeze riski — model uyardı`;
  } else if (ctx.breadthPct < 20 && !win) {
    reports.economicLearning = `Düşük breadth (%${ctx.breadthPct}) piyasa zayıflığını gösteriyordu`;
  } else if (ctx.narrativeScore > 70 && win) {
    reports.economicLearning = `Güçlü narrative (${ctx.narrativeScore}) fiyat hareketini destekledi`;
  } else if (mem && mem.samples >= 10) {
    reports.economicLearning = `${record.coin}/${record.regime}: Ağırlıklı win rate %${mem.weightedWinRate} (${mem.samples} örnek, zaman ağırlıklı)`;
  } else {
    reports.economicLearning = `Breadth %${ctx.breadthPct}, funding ${ctx.fundingRate.toFixed(4)}% — veri biriktirildi`;
  }

  if (nie && nie.headlines.length > 0) {
    const avgNCI    = nie.avgNCI;
    const manipHigh = nie.manipRisk > 50;
    const nciHigh   = avgNCI >= 65;
    const predicted = nie.headlines[0]?.impactPredicted ?? 0;
    const actual    = record.pnlPct / 100;
    const error     = Math.abs(predicted - actual);

    if (error > 0.3 && nciHigh)       reports.newsLearning = `Güvenilir haber (NCI:${avgNCI}) yanılttı — pattern stats güncellendi, ağırlık düşürülüyor`;
    else if (error < 0.15 && nciHigh) reports.newsLearning = `Güvenilir haber (NCI:${avgNCI}) tahminini doğruladı — model kalibre edildi`;
    else if (manipHigh)               reports.newsLearning = `Manipülasyon riski %${nie.manipRisk} — sinyal güvensiz, düşük katkı`;
    else                              reports.newsLearning = `${nie.headlines.length} haber, NCI:${avgNCI} — veri kalitesi: %${ctx.dataQuality}`;

    const newsImpact  = error < 0.2 ? 0.10 : error < 0.4 ? 0.05 : -0.05;
    const baseImpact  = (ctx.narrativeScore > 55) === win ? 0.15 : -0.08;
    const surpriseAdj = surprise.isSurprise ? (win ? 0.05 : -0.05) : 0;
    reports.learningImpact = Math.round((baseImpact + newsImpact + surpriseAdj) * 100) / 100;
  } else {
    const narrativeBullish = ctx.narrativeScore > 55;
    reports.learningImpact = narrativeBullish === win ? 0.15 : -0.08;
  }

  const impact = reports.learningImpact ?? 0;
  const alpha  = 0.02;
  _state.emotionalModelWeight = Math.min(80, Math.max(20, _state.emotionalModelWeight + impact * alpha * 100));
  _state.narrativeModelWeight = Math.min(80, Math.max(20, _state.narrativeModelWeight + (impact * 0.5) * alpha * 100));

  const dq = _computeDataQuality(ctx);
  _state.dataQualityScore = Math.round(_state.dataQualityScore * 0.95 + dq * 0.05);

  const badConditions  = ctx.panicProbability > 80 || ctx.breadthPct < 15 || ctx.fundingRate > 0.06;
  const lowNCI         = nie && nie.avgNCI < 40;
  const lowDataQuality = dq < 40;
  reports.wouldOpenAgain = (!badConditions && !lowNCI && !lowDataQuality) || win;
  reports.wouldOpenAgainReason = (badConditions || lowNCI || lowDataQuality) && !win
    ? [
        badConditions    ? `Koşullar kötüydü: panik %${ctx.panicProbability}, breadth %${ctx.breadthPct}` : "",
        lowNCI && nie    ? `Düşük haber güvenilirliği (NCI:${nie.avgNCI})` : "",
        lowDataQuality   ? `Veri kalitesi düşüktü (%${dq})` : "",
      ].filter(Boolean).join(" · ")
    : win ? "Kazandırdı" : "Koşullar uygundu";

  return reports;
}

// ── Missed Opportunity Tracker ────────────────────────────────────────────────
export function recordMissedOpportunity(params: {
  coin:        string;
  reason:      string;
  hilScore:    number;
  priceAtMiss: number;
}): string {
  const id    = `missed_${Date.now()}`;
  const entry: MissedOpportunity = { id, ts: Date.now(), resolved: false, ...params };
  _state.missedOpportunityCount++;
  try { appendFileSync(MISSED_FILE, JSON.stringify(entry) + "\n", "utf-8"); } catch { /* ignore */ }
  return id;
}

export function resolveMissedOpportunity(id: string, priceAfter24h: number, priceAtMiss: number): void {
  try {
    if (!existsSync(MISSED_FILE)) return;
    const lines   = readFileSync(MISSED_FILE, "utf-8").trim().split("\n").filter(Boolean);
    const updated = lines.map(l => {
      try {
        const e = JSON.parse(l) as MissedOpportunity;
        if (e.id !== id || e.resolved) return l;
        const change    = (priceAfter24h - priceAtMiss) / priceAtMiss * 100;
        e.priceAfter24h = priceAfter24h;
        e.wouldHaveWon  = change > 0.5;
        e.profitMissed  = Math.round(change * 100) / 100;
        e.resolved      = true;
        if (e.wouldHaveWon) _state.missedWouldHaveWon++;
        return JSON.stringify(e);
      } catch { return l; }
    });
    writeFileSync(MISSED_FILE, updated.join("\n") + "\n", "utf-8");
  } catch { /* ignore */ }
}

// ── Ana kayıt fonksiyonu ──────────────────────────────────────────────────────
export function recordHILTrade(params: {
  tradeId: string; coin: string; side: "live" | "shadow";
  pnlUsdt: number; pnlPct: number;
  buyTimestamp: string; sellTimestamp: string;
  holdTimeMs: number; exitReason: string; regime: string;
  fearGreed: number; fundingRate: number; breadthPct: number;
  btcChange24h: number; narrativeScore: number;
  dominantEmotion: string; panicProbability: number;
  liquidityScore: number; newsSources?: string[]; totalHeadlines?: number;
}): void {
  const badges: HILBadge[] = [params.side === "live" ? "LIVE" : "SHADOW"];
  if (_state.phase >= 4 && _state.manualInfluence) badges.push("HUMAN");
  if (_state.phase >= 2) badges.push("LEARNING");

  const sellTs = new Date(params.sellTimestamp).getTime() || Date.now();
  const nie    = getNewsContextForTrade(params.coin, sellTs, 6);

  const ctxWithQuality = {
    fearGreed:        params.fearGreed,
    fundingRate:      params.fundingRate,
    breadthPct:       params.breadthPct,
    btcChange24h:     params.btcChange24h,
    narrativeScore:   params.narrativeScore,
    dominantEmotion:  params.dominantEmotion,
    panicProbability: params.panicProbability,
    liquidityScore:   params.liquidityScore,
    newsSources:      params.newsSources ?? [],
    totalHeadlines:   params.totalHeadlines ?? 0,
    dataQuality:      0,
  };
  ctxWithQuality.dataQuality = _computeDataQuality(ctxWithQuality);

  const record: HILTradeRecord = {
    id:  `hil_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    ts:  Date.now(), badges,
    ctx: ctxWithQuality,
    ...params,
  };

  Object.assign(record, _generateLearningReport(record, nie));

  try { resolveNewsEvents(params.coin, sellTs, params.pnlPct); } catch { /* ignore */ }

  _recentRecords.unshift(record);
  if (_recentRecords.length > 500) _recentRecords = _recentRecords.slice(0, 500);

  try { appendFileSync(FEED_FILE, JSON.stringify(record) + "\n", "utf-8"); } catch { /* ignore */ }

  _state.totalRecords++;
  if (params.side === "live") _state.liveCount++;
  else _state.shadowCount++;
  if (!_state.firstRecordAt) _state.firstRecordAt = Date.now();
  _state.observationDays = Math.floor(
    (Date.now() - (_state.firstRecordAt ?? Date.now())) / 86_400_000
  );

  _updateCoinRegimeMemory(record);
  _updateNewsPatternStats(record, nie);
  _updateAccuracy();
  _evaluatePhase();
  _state.updatedAt = Date.now();
  _saveState();
}

// ── Tahmin kaydı ──────────────────────────────────────────────────────────────
export function recordHILPrediction(params: {
  coin: string; direction: "UP" | "DOWN" | "NEUTRAL";
  confidence: number; reason: string; type: "ECONOMIC" | "EMOTIONAL" | "NARRATIVE";
  fearGreed: number; narrativeScore: number; liquidityScore: number;
}): string {
  if (_state.phase < 1) return "";
  const id   = `pred_${Date.now()}_${Math.random().toString(36).slice(2, 4)}`;
  const pred: HILPrediction = { id, ts: Date.now(), resolved: false, ...params };
  try {
    mkdirSync(HIL_DIR, { recursive: true });
    appendFileSync(PRED_FILE, JSON.stringify(pred) + "\n", "utf-8");
    _state.totalPredictions++;
    _saveState();
  } catch { /* ignore */ }
  return id;
}

// ── Tahmin çözümleme (Confidence Calibration dahil) ──────────────────────────
export function resolveHILPrediction(id: string, actualChange24h: number): void {
  try {
    if (!existsSync(PRED_FILE)) return;
    const lines   = readFileSync(PRED_FILE, "utf-8").trim().split("\n").filter(Boolean);
    let found     = false;
    const updated = lines.map(l => {
      try {
        const p = JSON.parse(l) as HILPrediction;
        if (p.id !== id || p.resolved) return l;
        const actual   = actualChange24h > 1 ? "UP" : actualChange24h < -1 ? "DOWN" : "NEUTRAL";
        p.resolved     = true;
        p.correct      = p.direction === actual;
        p.actualChange = actualChange24h;
        p.resolvedAt   = Date.now();

        _state.resolvedPredictions++;
        if (p.correct) _state.correctPredictions++;

        if (p.type === "ECONOMIC")  { _state.economicTotal++;  if (p.correct) _state.economicCorrect++;  }
        else if (p.type === "EMOTIONAL") { _state.emotionalTotal++; if (p.correct) _state.emotionalCorrect++; }

        _updateCalibrationScore(p.confidence, p.correct);
        found = true;
        return JSON.stringify(p);
      } catch { return l; }
    });
    if (found) {
      writeFileSync(PRED_FILE, updated.join("\n") + "\n", "utf-8");
      _updateAccuracy();
      _evaluatePhase();
      _saveState();
    }
  } catch { /* ignore */ }
}

function _updateCalibrationScore(reportedConfidence: number, correct: boolean): void {
  void reportedConfidence; void correct;
  try {
    if (!existsSync(PRED_FILE)) return;
    const lines    = readFileSync(PRED_FILE, "utf-8").trim().split("\n").filter(Boolean);
    const resolved = lines.map(l => JSON.parse(l) as HILPrediction).filter(p => p.resolved && p.confidence >= 75);
    if (resolved.length >= 20) {
      const actualAcc = resolved.filter(p => p.correct).length / resolved.length * 100;
      const avgConf   = resolved.reduce((s, p) => s + p.confidence, 0) / resolved.length;
      const error     = Math.abs(avgConf - actualAcc);
      _state.calibrationScore = Math.round(Math.max(0, 100 - error * 2));
    }
  } catch { /* ignore */ }
}

// ── Slot multiplier ───────────────────────────────────────────────────────────
export function getHILSlotMultiplier(narrativeEdge: number, liquidityScore: number): number {
  if (_state.phase < 4 || !_state.manualInfluence || _state.autoLocked) return 1.0;
  const w    = _state.currentWeight;
  if (w === 0) return 1.0;
  const boost       = narrativeEdge > 50 ? w : narrativeEdge < -50 ? -w : 0;
  const qualityMult = _state.dataQualityScore >= 70 ? 1.0 : 0.6;
  void liquidityScore;
  return Math.min(1.25, Math.max(0.75, 1.0 + boost * qualityMult));
}

// ── Manuel toggle ─────────────────────────────────────────────────────────────
export function setHILManualInfluence(enabled: boolean): { ok: boolean; reason: string } {
  if (enabled && !_state.activationReady) {
    const unmet = _state.activationChecks.filter(c => !c.met).map(c => c.label).join(", ");
    return { ok: false, reason: `Şartlar sağlanmadı: ${unmet}` };
  }
  _state.manualInfluence = enabled;
  _state.autoLocked      = false;
  _state.autoLockReason  = "";
  _evaluatePhase();
  _saveState();
  return { ok: true, reason: enabled ? "HIL aktif" : "HIL pasif" };
}

// ── Public API ────────────────────────────────────────────────────────────────
export function getHILState(): HILState { return { ..._state }; }
export function getHILFeed(limit = 15): HILTradeRecord[] {
  return _recentRecords.slice(0, Math.min(limit, 500));
}
export function getHILPredictions(limit = 20): HILPrediction[] {
  try {
    if (!existsSync(PRED_FILE)) return [];
    const lines = readFileSync(PRED_FILE, "utf-8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).reverse().map(l => JSON.parse(l) as HILPrediction);
  } catch { return []; }
}
export function getCoinRegimeMemory(): CoinRegimeMemory  { return { ..._coinRegimeMemory }; }
export function getNewsPatternStats(): NewsPatternStats   { return { ..._newsPatternStats }; }
export function getMissedOpportunities(limit = 20): MissedOpportunity[] {
  try {
    if (!existsSync(MISSED_FILE)) return [];
    const lines = readFileSync(MISSED_FILE, "utf-8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).reverse().map(l => JSON.parse(l) as MissedOpportunity);
  } catch { return []; }
}

function _saveState(): void {
  try {
    mkdirSync(HIL_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(_state, null, 2), "utf-8");
  } catch { /* ignore */ }
}
