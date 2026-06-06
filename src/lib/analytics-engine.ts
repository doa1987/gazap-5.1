// ── Analytics Engine v2 ──────────────────────────────────────────────────────
// Tracks every closed trade and calculates performance metrics:
// win rate, profit factor, Sharpe, drawdown, per-symbol + per-regime stats.
// v2 adds: loss classification (6 root-cause categories) + tuning recommendations.

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import { logger } from "./logger";

const DATA_DIR    = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const TRADES_FILE = join(DATA_DIR, "closed-trades.json");

// ── Types ─────────────────────────────────────────────────────────────────────

export type LossCategory =
  | "VOLATILITY_SPIKE"    // vol regime was HIGH/EXTREME at entry
  | "LATE_ENTRY"          // quality < 60 and hold < 45 min
  | "TREND_FALSE_START"   // reversal signal, reversed within 2h
  | "REGIME_MISMATCH"     // entered in CAUTION regime, reversed
  | "OVEREXPOSURE"        // exposure > 60% at entry
  | "NO_EDGE";            // catch-all noise trade

export interface ClosedTrade {
  id:            string;
  symbol:        string;
  buyPrice:      number;
  sellPrice:     number;
  amount:        number;
  costUsdt:      number;
  proceedsUsdt:  number;
  pnlUsdt:       number;
  pnlPct:        number;
  buyTimestamp:  string;
  sellTimestamp: string;
  holdTimeMs:    number;
  regime:        string;
  exitReason:    string;
  qualityScore:  number;
  // v2 diagnostic fields
  entryReason?:       string;
  volatilityAtEntry?: string;
  exposureAtEntry?:   number;
  lossCategory?:      LossCategory;
  // v3 generation tracking
  generation?:        number;
}

export interface LossBreakdown {
  category:   LossCategory;
  count:      number;
  sharePct:   number;
  avgLossPct: number;
}

export interface TuningRecommendation {
  module:     string;
  param:      string;
  reason:     string;
  suggestion: string;
  urgency:    "LOW" | "MEDIUM" | "HIGH";
}

export interface SymbolStats {
  symbol:    string;
  trades:    number;
  wins:      number;
  winRate:   number;
  totalPnl:  number;
  avgPnlPct: number;
}

export interface RegimeStats {
  regime:   string;
  trades:   number;
  wins:     number;
  winRate:  number;
  totalPnl: number;
}

export interface AnalyticsSummary {
  totalTrades:       number;
  winningTrades:     number;
  losingTrades:      number;
  winRate:           number;
  avgWinPct:         number;
  avgLossPct:        number;
  profitFactor:      number;
  expectancyUsdt:    number;
  totalPnlUsdt:      number;
  maxDrawdownPct:    number;
  sharpeRatio:       number;
  avgHoldTimeHours:  number;
  bySymbol:          SymbolStats[];
  byRegime:          RegimeStats[];
  recentTrades:      ClosedTrade[];
  lossBreakdown:     LossBreakdown[];
  recommendations:   TuningRecommendation[];
}

// ── Store ─────────────────────────────────────────────────────────────────────

let trades: ClosedTrade[] = [];

function loadTrades() {
  try {
    trades = JSON.parse(readFileSync(TRADES_FILE, "utf8")) as ClosedTrade[];
  } catch { trades = []; }
}

function saveTrades() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(TRADES_FILE, JSON.stringify(trades, null, 2));
  } catch (err) { logger.warn({ err }, "Could not save closed trades"); }
}

loadTrades();

// ── Loss Classifier ───────────────────────────────────────────────────────────

function classifyLoss(trade: ClosedTrade): LossCategory {
  const holdMin = trade.holdTimeMs / 60_000;
  const vol     = trade.volatilityAtEntry ?? "";
  const isReversal = (trade.entryReason ?? "").includes("DÖNÜŞ") ||
                     (trade.entryReason ?? "").toLowerCase().includes("reversal");

  // P1: Market was already volatile — wrong time to enter
  if (vol === "high" || vol === "extreme") return "VOLATILITY_SPIKE";

  // P2: Over-allocated at entry time
  if ((trade.exposureAtEntry ?? 0) > 60) return "OVEREXPOSURE";

  // P3: CAUTION regime entry that reversed
  if (trade.regime === "CAUTION") return "REGIME_MISMATCH";

  // P4: Poor quality signal, closed quickly — chased the price
  if (trade.qualityScore < 50 && holdMin < 30) return "LATE_ENTRY";

  // P5: Reversal signal that reversed again within 2h
  if (isReversal && holdMin < 120) return "TREND_FALSE_START";

  // P6: No clear edge — noise trade
  return "NO_EDGE";
}

// ── Public API ────────────────────────────────────────────────────────────────

export function recordTrade(params: {
  symbol:        string;
  buyPrice:      number;
  sellPrice:     number;
  amount:        number;
  buyTimestamp:  string;
  regime:        string;
  exitReason:    string;
  qualityScore:  number;
  entryReason?:       string;
  volatilityAtEntry?: string;
  exposureAtEntry?:   number;
  generation?:        number;
}): void {
  const pnlUsdt = (params.sellPrice - params.buyPrice) * params.amount;
  const pnlPct  = ((params.sellPrice - params.buyPrice) / params.buyPrice) * 100;
  const holdTimeMs = Date.now() - new Date(params.buyTimestamp).getTime();

  const trade: ClosedTrade = {
    id:            randomUUID(),
    ...params,
    costUsdt:      params.buyPrice  * params.amount,
    proceedsUsdt:  params.sellPrice * params.amount,
    pnlUsdt,
    pnlPct,
    sellTimestamp: new Date().toISOString(),
    holdTimeMs,
  };

  // Classify loss root cause
  if (pnlUsdt < 0) {
    trade.lossCategory = classifyLoss(trade);
  }

  trades.push(trade);
  saveTrades();
  logger.info(
    { symbol: params.symbol, pnlPct: pnlPct.toFixed(2), regime: params.regime, lossCategory: trade.lossCategory },
    "Trade recorded to analytics",
  );
}

export function getRecentLosses(count = 20): ClosedTrade[] {
  return [...trades].reverse().filter(t => t.pnlUsdt < 0).slice(0, count);
}

export function getLossBreakdown(last = 30): LossBreakdown[] {
  const recentLosses = [...trades]
    .reverse()
    .slice(0, last)
    .filter(t => t.pnlUsdt < 0 && t.lossCategory);

  const categories: LossCategory[] = [
    "VOLATILITY_SPIKE", "LATE_ENTRY", "TREND_FALSE_START",
    "REGIME_MISMATCH", "OVEREXPOSURE", "NO_EDGE",
  ];

  return categories.map(category => {
    const catLosses = recentLosses.filter(t => t.lossCategory === category);
    return {
      category,
      count:      catLosses.length,
      sharePct:   recentLosses.length > 0 ? (catLosses.length / recentLosses.length) * 100 : 0,
      avgLossPct: catLosses.length > 0
        ? catLosses.reduce((s, t) => s + t.pnlPct, 0) / catLosses.length
        : 0,
    };
  }).sort((a, b) => b.count - a.count);
}

export function getTuningRecommendations(): TuningRecommendation[] {
  const breakdown  = getLossBreakdown(30);
  const totalLoss  = breakdown.reduce((s, b) => s + b.count, 0);
  if (totalLoss < 5) return [];  // need minimum data

  const recs: TuningRecommendation[] = [];

  const volSpike  = breakdown.find(b => b.category === "VOLATILITY_SPIKE");
  const lateEntry = breakdown.find(b => b.category === "LATE_ENTRY");
  const noEdge    = breakdown.find(b => b.category === "NO_EDGE");
  const falseStart = breakdown.find(b => b.category === "TREND_FALSE_START");
  const overExp   = breakdown.find(b => b.category === "OVEREXPOSURE");
  const regMismatch = breakdown.find(b => b.category === "REGIME_MISMATCH");

  if ((volSpike?.sharePct ?? 0) >= 30) {
    recs.push({
      module:    "DCA Scalp",
      param:     "dipPct",
      reason:    `Son kayıpların %${volSpike!.sharePct.toFixed(0)}'i VOLATİLİTE_SPIKE — yüksek volatilitede giriş fazla`,
      suggestion: "dipPct +0.2% artır (daha derin dip bekle)",
      urgency:   (volSpike!.sharePct >= 45) ? "HIGH" : "MEDIUM",
    });
  }

  if ((lateEntry?.sharePct ?? 0) >= 25) {
    recs.push({
      module:    "DCA Scalp",
      param:     "cooldownMinutes",
      reason:    `Son kayıpların %${lateEntry!.sharePct.toFixed(0)}'i LATE_ENTRY — geç giriş, düşük kalite`,
      suggestion: "cooldown +5dk artır",
      urgency:   "MEDIUM",
    });
  }

  if ((noEdge?.sharePct ?? 0) >= 40) {
    recs.push({
      module:    "Main Strategy",
      param:     "qualityScore threshold",
      reason:    `Son kayıpların %${noEdge!.sharePct.toFixed(0)}'i NO_EDGE — sinyaller çok geniş`,
      suggestion: "Minimum kalite skoru 55→60 çek",
      urgency:   "HIGH",
    });
  }

  if ((falseStart?.sharePct ?? 0) >= 20) {
    recs.push({
      module:    "Main Strategy",
      param:     "Reversal signal",
      reason:    `Son kayıpların %${falseStart!.sharePct.toFixed(0)}'i TREND_FALSE_START`,
      suggestion: "Reversal giriş için 3/3 confluence gereksinimi ekle",
      urgency:   "MEDIUM",
    });
  }

  if ((overExp?.sharePct ?? 0) >= 20) {
    recs.push({
      module:    "Risk Engine",
      param:     "exposureCap",
      reason:    `Son kayıpların %${overExp!.sharePct.toFixed(0)}'i OVEREXPOSURE`,
      suggestion: "Exposure cap %75→%65'e çek",
      urgency:   "HIGH",
    });
  }

  if ((regMismatch?.sharePct ?? 0) >= 20) {
    recs.push({
      module:    "Regime Engine",
      param:     "CAUTION buys",
      reason:    `Son kayıpların %${regMismatch!.sharePct.toFixed(0)}'i REGIME_MISMATCH`,
      suggestion: "CAUTION modda RSI threshold < 20'ye düşür",
      urgency:   "MEDIUM",
    });
  }

  return recs;
}

export function getAnalytics(): AnalyticsSummary {
  if (trades.length === 0) {
    return {
      totalTrades: 0, winningTrades: 0, losingTrades: 0, winRate: 0,
      avgWinPct: 0, avgLossPct: 0, profitFactor: 0, expectancyUsdt: 0,
      totalPnlUsdt: 0, maxDrawdownPct: 0, sharpeRatio: 0, avgHoldTimeHours: 0,
      bySymbol: [], byRegime: [], recentTrades: [],
      lossBreakdown: [], recommendations: [],
    };
  }

  const wins   = trades.filter(t => t.pnlUsdt > 0);
  const losses = trades.filter(t => t.pnlUsdt <= 0);

  const totalGross = wins.reduce((s, t)   => s + t.pnlUsdt, 0);
  const totalLoss  = Math.abs(losses.reduce((s, t) => s + t.pnlUsdt, 0));

  const avgWinPct  = wins.length   > 0 ? wins.reduce((s, t)   => s + t.pnlPct, 0) / wins.length   : 0;
  const avgLossPct = losses.length > 0 ? losses.reduce((s, t) => s + t.pnlPct, 0) / losses.length : 0;

  const profitFactor   = totalLoss > 0 ? totalGross / totalLoss : totalGross > 0 ? 99 : 0;
  const expectancyUsdt = trades.reduce((s, t) => s + t.pnlUsdt, 0) / trades.length;
  const totalPnlUsdt   = trades.reduce((s, t) => s + t.pnlUsdt, 0);
  const avgHoldTimeHours = trades.reduce((s, t) => s + t.holdTimeMs, 0) / trades.length / 3_600_000;

  // Max drawdown via running cumulative P&L
  let peak = 0, maxDD = 0, cumPnl = 0;
  for (const t of trades) {
    cumPnl += t.pnlUsdt;
    if (cumPnl > peak) peak = cumPnl;
    const dd = peak > 0 ? ((peak - cumPnl) / peak) * 100 : 0;
    if (dd > maxDD) maxDD = dd;
  }

  // Simplified Sharpe — ortalama elde tutma süresine göre annualize edilir
  // √252 iş günü scalping için anlamsız; trade başına ortalama saat kullanılır
  const pnlPcts  = trades.map(t => t.pnlPct);
  const mean     = pnlPcts.reduce((s, v) => s + v, 0) / pnlPcts.length;
  const variance = pnlPcts.reduce((s, v) => s + (v - mean) ** 2, 0) / pnlPcts.length;
  const stdDev   = Math.sqrt(variance);
  const tradesPerYear = avgHoldTimeHours > 0
    ? (365 * 24) / avgHoldTimeHours   // örn. 4 saatlik tutma → yılda 2190 trade
    : 252;                             // fallback: veri yoksa 252 kullan
  const sharpeRatio = stdDev > 0 ? (mean / stdDev) * Math.sqrt(tradesPerYear) : 0;

  // Per-symbol stats
  const symMap = new Map<string, { wins: number; trades: number; pnl: number; pcts: number[] }>();
  for (const t of trades) {
    const e = symMap.get(t.symbol) ?? { wins: 0, trades: 0, pnl: 0, pcts: [] };
    e.trades++;
    e.pnl += t.pnlUsdt;
    e.pcts.push(t.pnlPct);
    if (t.pnlUsdt > 0) e.wins++;
    symMap.set(t.symbol, e);
  }
  const bySymbol: SymbolStats[] = [...symMap.entries()]
    .map(([symbol, e]) => ({
      symbol,
      trades:    e.trades,
      wins:      e.wins,
      winRate:   (e.wins / e.trades) * 100,
      totalPnl:  e.pnl,
      avgPnlPct: e.pcts.reduce((s, v) => s + v, 0) / e.pcts.length,
    }))
    .sort((a, b) => b.totalPnl - a.totalPnl);

  // Per-regime stats
  const regMap = new Map<string, { wins: number; trades: number; pnl: number }>();
  for (const t of trades) {
    const e = regMap.get(t.regime) ?? { wins: 0, trades: 0, pnl: 0 };
    e.trades++;
    e.pnl += t.pnlUsdt;
    if (t.pnlUsdt > 0) e.wins++;
    regMap.set(t.regime, e);
  }
  const byRegime: RegimeStats[] = [...regMap.entries()]
    .map(([regime, e]) => ({
      regime,
      trades:  e.trades,
      wins:    e.wins,
      winRate: (e.wins / e.trades) * 100,
      totalPnl: e.pnl,
    }))
    .sort((a, b) => b.totalPnl - a.totalPnl);

  return {
    totalTrades:      trades.length,
    winningTrades:    wins.length,
    losingTrades:     losses.length,
    winRate:          (wins.length / trades.length) * 100,
    avgWinPct,
    avgLossPct,
    profitFactor,
    expectancyUsdt,
    totalPnlUsdt,
    maxDrawdownPct:   maxDD,
    sharpeRatio,
    avgHoldTimeHours,
    bySymbol,
    byRegime,
    recentTrades:     [...trades].reverse().slice(0, 20),
    lossBreakdown:    getLossBreakdown(30),
    recommendations:  getTuningRecommendations(),
  };
}
