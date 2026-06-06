// ── Execution Utilization Tracker v3 ─────────────────────────────────────────
//
// Tracks:
//  1. OPPORTUNITY EVENTS   — every qualifying signal the bot evaluated
//  2. MISSED OPPORTUNITIES — rejected signals resolved against live prices
//  3. GOOD / BAD MISS      — was the veto correct or over-conservative?
//  4. NET EDGE             = capturedWinPnl − badMissPnl
//  5. EFFICIENCY SCORE     = captured / (captured + badMiss) × 100
//
// GOOD MISS = correct veto → would have LOST, or was structural safety gate
// BAD  MISS = over-conservative → would have WON, high-quality signal
// NEUTRAL   = ambiguous (low score wins, capacity blocks, expired)
//
// FALSE OPTIMIZATION LOOP GUARD:
//   Auto-tuning MUST only respond to BAD MISS signals weighted by confidence.
//   Raw missedPnl alone must never drive parameter changes.
//   Risk flag fires when: badMissCount > goodMissCount AND badMissPnl > 30% of captured.

export type UtilEngine = "MAIN" | "DCA";

export type RejectReason =
  | "KILL_SWITCH" | "MAX_POSITIONS" | "CIRCUIT_BREAKER"
  | "DANGER_REGIME" | "EXPOSURE_CAP" | "CASCADE_PROTECT"
  | "COIN_COOLDOWN" | "RSI_FILTER" | "VOLUME_FILTER"
  | "QUALITY_LOW" | "CORRELATION" | "GROUP_BUDGET"
  | "SPREAD" | "STALE_SIGNAL"
  | "CDE_DO_NOT_ENTER"
  | "PROJECTED_EXPOSURE" | "COIN_BUDGET" | "INSUFFICIENT_BUDGET"
  | "CAUTION_PENDING" | "ORCHESTRATOR_CHAOS"
  | "DCA_OPEN_POSITION" | "DCA_DAILY_LIMIT" | "DCA_COOLDOWN" | "DCA_BALANCE";

// Always-correct structural safety gates — vetoes here are NEVER bad misses
const STRUCTURAL_GATES: RejectReason[] = [
  "KILL_SWITCH", "CIRCUIT_BREAKER", "DANGER_REGIME",
  "SPREAD", "STALE_SIGNAL",
];

// ── Types ─────────────────────────────────────────────────────────────────────

export interface OpportunityEvent {
  id:      number;
  ts:      string;
  engine:  UtilEngine;
  symbol:  string;
  outcome: "EXECUTED" | "REJECTED";
  reason?: RejectReason;
  score?:  number;
  detail?: string;
}

export type MissQuality = "GOOD_MISS" | "BAD_MISS" | "NEUTRAL";

export interface MissedOpportunity {
  id:           string;
  ts:           string;
  symbol:       string;
  engine:       UtilEngine;
  rejectReason: RejectReason;
  regimeMode?:  string;           // market regime at rejection (NORMAL/CAUTION/DANGER/RECOVERY)
  score?:       number;           // signal quality at rejection (0-100)
  confidenceWeight: number;       // 0-1; score/100 for quality gates, 0.5 for capacity gates
  entryPrice:   number;
  tpPct:        number;
  tpPrice:      number;
  slPct:        number;
  slPrice:      number;
  amountUsdt:   number;
  expiresAt:    string;
  resolved:     boolean;
  resolvedAt?:  string;
  outcome?:     "WIN" | "LOSS" | "EXPIRED";
  missQuality?: MissQuality;      // set on resolution
  pnlPct?:      number;
  pnlUsdt?:     number;           // weighted: pnlUsdt × confidenceWeight
  rawPnlUsdt?:  number;           // unweighted
}

export interface MovData {
  entryPrice:  number;
  tpPct:       number;
  slPct:       number;
  amountUsdt:  number;
}

// ── Classification logic ──────────────────────────────────────────────────────

function classifyMiss(entry: MissedOpportunity): MissQuality {
  const { rejectReason, outcome, score } = entry;

  // Structural safety gates → always correct
  if (STRUCTURAL_GATES.includes(rejectReason)) return "GOOD_MISS";

  if (outcome === "LOSS")    return "GOOD_MISS";   // dodged a bullet
  if (outcome === "EXPIRED") return "NEUTRAL";     // no edge, probably noise

  if (outcome === "WIN") {
    // High-quality signal that would have won = BAD MISS (over-conservative)
    // Threshold: score ≥ 60. Below that, winning was lucky not edge.
    if ((score ?? 0) >= 60) return "BAD_MISS";
    // Low-score win = lucky; capacity block = structural limit, not filter error
    return "NEUTRAL";
  }

  return "NEUTRAL";
}

// ── Ring buffers ──────────────────────────────────────────────────────────────

const RING_SIZE = 500;
const MOV_SIZE  = 200;

const ring: OpportunityEvent[] = [];
const mov:  MissedOpportunity[] = [];
let   seq = 0;

let capturedWinPnlUsdt = 0;
const capturedWinByRegime: Record<string, number> = {};

// ── Edge Consistency snapshot buffer ─────────────────────────────────────────
// Hourly NetEdge snapshots → 7 days × 24 = 168 max entries
const EDGE_SNAP_MAX       = 168;
const EDGE_SNAP_INTERVAL  = 60 * 60_000;  // 1 hour

interface EdgeSnapshot { ts: number; netEdge: number; }
const edgeSnapshots: EdgeSnapshot[] = [];
let lastEdgeSnapAt = 0;

function recordEdgeSnapshot(netEdge: number) {
  const now = Date.now();
  if (now - lastEdgeSnapAt < EDGE_SNAP_INTERVAL) return;
  edgeSnapshots.push({ ts: now, netEdge });
  if (edgeSnapshots.length > EDGE_SNAP_MAX) edgeSnapshots.shift();
  lastEdgeSnapAt = now;
}

function pushEvent(e: Omit<OpportunityEvent, "id" | "ts">) {
  const event: OpportunityEvent = { id: ++seq, ts: new Date().toISOString(), ...e };
  ring.push(event);
  if (ring.length > RING_SIZE) ring.shift();
}

function movId() {
  return `mov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// ── Public recording API ──────────────────────────────────────────────────────

export function recordExecuted(engine: UtilEngine, symbol: string, score?: number, detail?: string) {
  pushEvent({ engine, symbol, outcome: "EXECUTED", score, detail });
}

export function recordRejected(
  engine:      UtilEngine,
  symbol:      string,
  reason:      RejectReason,
  score?:      number,
  detail?:     string,
  movData?:    MovData,
  regimeMode?: string,
) {
  pushEvent({ engine, symbol, outcome: "REJECTED", reason, score, detail });

  if (movData && movData.entryPrice > 0 && movData.tpPct > 0 && movData.slPct > 0) {
    const qualityGates: RejectReason[] = [
      "CDE_DO_NOT_ENTER", "RSI_FILTER", "VOLUME_FILTER", "QUALITY_LOW",
    ];
    const confidenceWeight = qualityGates.includes(reason)
      ? Math.min(1, (score ?? 50) / 100)
      : 0.5;

    mov.push({
      id: movId(), ts: new Date().toISOString(),
      symbol, engine, rejectReason: reason, regimeMode, score, confidenceWeight,
      entryPrice:  movData.entryPrice,
      tpPct:       movData.tpPct,
      tpPrice:     movData.entryPrice * (1 + movData.tpPct  / 100),
      slPct:       movData.slPct,
      slPrice:     movData.entryPrice * (1 - movData.slPct  / 100),
      amountUsdt:  movData.amountUsdt,
      expiresAt:   new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      resolved:    false,
    });
    if (mov.length > MOV_SIZE) mov.shift();
  }
}

// ── MOV resolution ────────────────────────────────────────────────────────────

export function resolveMissedOpportunities(priceMap: Record<string, number>): void {
  const now = Date.now();

  for (const entry of mov) {
    if (entry.resolved) continue;

    const price   = priceMap[entry.symbol];
    const expired = new Date(entry.expiresAt).getTime() <= now;

    let resolved = false;

    if (price !== undefined) {
      if (price >= entry.tpPrice) {
        entry.outcome      = "WIN";
        entry.pnlPct       = entry.tpPct;
        entry.rawPnlUsdt   = entry.amountUsdt * (entry.tpPct / 100);
        entry.pnlUsdt      = entry.rawPnlUsdt * entry.confidenceWeight;
        resolved = true;
      } else if (price <= entry.slPrice) {
        entry.outcome      = "LOSS";
        entry.pnlPct       = -entry.slPct;
        entry.rawPnlUsdt   = -entry.amountUsdt * (entry.slPct / 100);
        entry.pnlUsdt      = entry.rawPnlUsdt * entry.confidenceWeight;
        resolved = true;
      }
    }

    if (!resolved && expired) {
      entry.outcome  = "EXPIRED";
      entry.pnlUsdt  = 0;
      resolved = true;
    }

    if (resolved) {
      entry.resolved   = true;
      entry.resolvedAt = new Date().toISOString();
      entry.missQuality = classifyMiss(entry);
    }
  }
}

// ── Efficiency Score injection ────────────────────────────────────────────────

/** @deprecated — sadık addCapturedWinPnl kullan (delta tabanlı, rejim destekli) */
export function setCapturedWinPnl(usdt: number) {
  capturedWinPnlUsdt = Math.max(0, usdt);
}

export function addCapturedWinPnl(delta: number, regime?: string) {
  if (delta <= 0) return;
  capturedWinPnlUsdt += delta;
  const key = regime ?? "UNKNOWN";
  capturedWinByRegime[key] = (capturedWinByRegime[key] ?? 0) + delta;
}

// ── Stats ─────────────────────────────────────────────────────────────────────

export interface UtilizationStats {
  totalOpportunities:  number;
  executed:            number;
  rejected:            number;
  utilizationPct:      number;
  assessment:          "OPTIMAL" | "TOO_LOW" | "TOO_HIGH";
  byEngine: {
    MAIN: { opportunities: number; executed: number; pct: number };
    DCA:  { opportunities: number; executed: number; pct: number };
  };
  rejectionBreakdown: { reason: RejectReason; count: number; pct: number }[];
  last24h: { opportunities: number; executed: number; pct: number };
  last7d:  { opportunities: number; executed: number; pct: number };
  recentEvents: OpportunityEvent[];
}

export interface EdgeConsistency {
  snapshotCount:    number;
  edgeTrend:        "IMPROVING" | "DEGRADING" | "STABLE" | "UNKNOWN";
  consistencyScore: number;        // 0-100: higher = more consistent
  consistencyGrade: "STABLE" | "VOLATILE" | "UNKNOWN";
  avgHourlyDelta:   number;        // avg hourly NetEdge change ($)
  recentVs7dRatio:  number | null; // last-3d avg / 7d avg — >1 = improving, <1 = degrading
  note:             string;
}

export interface MovStats {
  totalTracked:       number;
  resolved:           number;
  pending:            number;
  wouldHaveWon:       number;
  wouldHaveLost:      number;
  expired:            number;
  // Good / Bad / Neutral breakdown
  goodMissCount:      number;
  badMissCount:       number;
  neutralCount:       number;
  badMissPnlUsdt:     number;
  goodMissPnlSaved:   number;
  // Net Edge & Efficiency
  netEdgeUsdt:        number;
  efficiencyScore:    number | null;
  efficiencyAssessment: "EXCELLENT" | "GOOD" | "POOR" | "UNKNOWN";
  // False optimization loop guard
  falseLoopRisk:      boolean;
  falseLoopNote:      string;
  // ── Good Miss Inflation Guard ────────────────────────────────────────────────
  // Risk: system over-classifies misses as "good" → misses real opportunities.
  // Structural gates (KILL_SWITCH etc.) are always GOOD by assumption — if they
  // dominate without outcome-validated backing, inflation risk rises.
  goodMissValidatedCount:    number;   // good misses with confirmed LOSS outcome
  goodMissStructuralCount:   number;   // good misses from structural safety gates (unverifiable)
  goodMissValidatedRate:     number;   // validatedCount / goodMissCount (0-1)
  goodMissAvgLossPctAvoided: number;   // avg loss% dodged on validated good misses
  goodMissInflationRisk:     boolean;  // true when structural >> validated AND goodMiss > 5
  goodMissInflationNote:     string;
  // ── Edge Consistency ─────────────────────────────────────────────────────────
  edgeConsistency:    EdgeConsistency;
  // ── Per-regime breakdown ─────────────────────────────────────────────────────
  // Edge(NORMAL) ≠ Edge(CAUTION) ≠ Edge(DANGER) — each regime has its own profile
  netEdgeByRegime: Record<string, {
    capturedUsdt:  number;   // wins captured in this regime
    badMissUsdt:   number;   // over-conservative cost in this regime
    netEdge:       number;   // capturedUsdt - badMissUsdt
    badMissCount:  number;
    goodMissCount: number;
    assessment:    "GOOD" | "OVER_CONSERVATIVE" | "UNDER_PERFORMING" | "UNKNOWN";
  }>;
  // Detail
  topBadMissByReason: { reason: RejectReason; count: number; badMissPnlUsdt: number }[];
  recentMissed:       MissedOpportunity[];
}

function windowStats(since: number) {
  const slice    = ring.filter(e => new Date(e.ts).getTime() >= since);
  const executed = slice.filter(e => e.outcome === "EXECUTED").length;
  return {
    opportunities: slice.length,
    executed,
    pct: slice.length > 0 ? parseFloat(((executed / slice.length) * 100).toFixed(1)) : 0,
  };
}

export function getUtilizationStats(): UtilizationStats {
  const total    = ring.length;
  const executed = ring.filter(e => e.outcome === "EXECUTED").length;
  const rejected = total - executed;
  const pct      = total > 0 ? parseFloat(((executed / total) * 100).toFixed(1)) : 0;

  const assessment: UtilizationStats["assessment"] =
    pct < 10 ? "TOO_LOW" : pct > 55 ? "TOO_HIGH" : "OPTIMAL";

  const mainSlice = ring.filter(e => e.engine === "MAIN");
  const dcaSlice  = ring.filter(e => e.engine === "DCA");
  const mainExec  = mainSlice.filter(e => e.outcome === "EXECUTED").length;
  const dcaExec   = dcaSlice .filter(e => e.outcome === "EXECUTED").length;

  const rejections = ring.filter(e => e.outcome === "REJECTED");
  const counts: Partial<Record<RejectReason, number>> = {};
  for (const e of rejections) {
    if (e.reason) counts[e.reason] = (counts[e.reason] ?? 0) + 1;
  }
  const rejectionBreakdown = (Object.entries(counts) as [RejectReason, number][])
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({
      reason,
      count,
      pct: rejected > 0 ? parseFloat(((count / rejected) * 100).toFixed(1)) : 0,
    }));

  const now = Date.now();
  return {
    totalOpportunities: total,
    executed,
    rejected,
    utilizationPct: pct,
    assessment,
    byEngine: {
      MAIN: {
        opportunities: mainSlice.length,
        executed: mainExec,
        pct: mainSlice.length > 0 ? parseFloat(((mainExec / mainSlice.length) * 100).toFixed(1)) : 0,
      },
      DCA: {
        opportunities: dcaSlice.length,
        executed: dcaExec,
        pct: dcaSlice.length > 0 ? parseFloat(((dcaExec / dcaSlice.length) * 100).toFixed(1)) : 0,
      },
    },
    rejectionBreakdown,
    last24h: windowStats(now - 24 * 60 * 60_000),
    last7d:  windowStats(now - 7  * 24 * 60 * 60_000),
    recentEvents: [...ring].reverse().slice(0, 20),
  };
}

export function getMovStats(): MovStats {
  const resolved = mov.filter(m => m.resolved);
  const pending  = mov.filter(m => !m.resolved);

  const wins    = resolved.filter(m => m.outcome === "WIN");
  const losses  = resolved.filter(m => m.outcome === "LOSS");
  const expired = resolved.filter(m => m.outcome === "EXPIRED");

  const goodMisses   = resolved.filter(m => m.missQuality === "GOOD_MISS");
  const badMisses    = resolved.filter(m => m.missQuality === "BAD_MISS");
  const neutralMisses = resolved.filter(m => m.missQuality === "NEUTRAL");

  const badMissPnl    = badMisses.reduce((s, m) => s + (m.pnlUsdt ?? 0), 0);
  const goodMissSaved = losses
    .filter(m => m.missQuality === "GOOD_MISS")
    .reduce((s, m) => s + Math.abs(m.pnlUsdt ?? 0), 0);

  // Net Edge: how much real value the bot creates vs leaves on table (bad misses)
  const netEdge = capturedWinPnlUsdt - badMissPnl;

  // Efficiency Score: captured / (captured + bad miss) — NOT total missed
  // This prevents raw-missed from inflating the denominator with correct vetoes
  let efficiencyScore: number | null = null;
  let efficiencyAssessment: MovStats["efficiencyAssessment"] = "UNKNOWN";
  const denominator = capturedWinPnlUsdt + badMissPnl;
  if (denominator > 0) {
    efficiencyScore = parseFloat(((capturedWinPnlUsdt / denominator) * 100).toFixed(1));
    efficiencyAssessment =
      efficiencyScore >= 70 ? "EXCELLENT" :
      efficiencyScore >= 45 ? "GOOD"      : "POOR";
  }

  // False optimization loop risk
  const falseLoopRisk =
    badMisses.length > goodMisses.length &&
    capturedWinPnlUsdt > 0 &&
    badMissPnl > capturedWinPnlUsdt * 0.30;

  const falseLoopNote = falseLoopRisk
    ? `⚠️ UYARI: Bad miss sayısı (${badMisses.length}) good miss'i (${goodMisses.length}) geçti ve ` +
      `bad miss PnL ($${badMissPnl.toFixed(3)}) captured'ın %${((badMissPnl / capturedWinPnlUsdt) * 100).toFixed(0)}'ı. ` +
      `Auto-tuning'i RAW missedPnl'e değil, sadece BAD MISS oranına göre ayarlayın.`
    : `✅ Sağlıklı: good miss (${goodMisses.length}) ≥ bad miss (${badMisses.length}) — false loop riski yok.`;

  // Top bad misses by rejection reason (where money is being left on table)
  const byReason: Record<string, { count: number; usdt: number }> = {};
  for (const m of badMisses) {
    const key = m.rejectReason;
    if (!byReason[key]) byReason[key] = { count: 0, usdt: 0 };
    byReason[key]!.count++;
    byReason[key]!.usdt += m.pnlUsdt ?? 0;
  }
  const topBadMissByReason = (Object.entries(byReason) as [RejectReason, { count: number; usdt: number }][])
    .sort((a, b) => b[1].usdt - a[1].usdt)
    .slice(0, 5)
    .map(([reason, v]) => ({
      reason,
      count:          v.count,
      badMissPnlUsdt: parseFloat(v.usdt.toFixed(4)),
    }));

  // ── Good Miss Inflation Guard ───────────────────────────────────────────────
  // Structural gate good misses are "good by assumption" — outcome is not verified
  // because the trade was never taken. If these dominate, we can't tell if the
  // system is genuinely correct or just hiding behind safety gates.
  const goodMissValidated  = goodMisses.filter(m => m.outcome === "LOSS");   // confirmed correct
  const goodMissStructural = goodMisses.filter(m => STRUCTURAL_GATES.includes(m.rejectReason));
  const goodMissValidatedRate =
    goodMisses.length > 0 ? goodMissValidated.length / goodMisses.length : 1;

  const goodMissAvgLossPctAvoided =
    goodMissValidated.length > 0
      ? goodMissValidated.reduce((s, m) => s + Math.abs(m.pnlPct ?? 0), 0) / goodMissValidated.length
      : 0;

  // Inflation risk: structural gates dominate (>60%) AND low outcome validation AND enough data
  const goodMissInflationRisk =
    goodMisses.length >= 5 &&
    goodMissStructural.length / goodMisses.length > 0.60 &&
    goodMissValidatedRate < 0.35;

  const goodMissInflationNote = goodMissInflationRisk
    ? `⚠️ GOOD MISS INFLATION: Yapısal gate'ler (${goodMissStructural.length}/${goodMisses.length}) ` +
      `domine ediyor — sadece %${(goodMissValidatedRate * 100).toFixed(0)}'i outcome ile doğrulandı. ` +
      `KILL_SWITCH/CIRCUIT_BREAKER eşiklerini gözden geçirin.`
    : goodMisses.length < 5
      ? `⏳ Yeterli veri yok (${goodMisses.length} good miss).`
      : `✅ Sağlıklı: %${(goodMissValidatedRate * 100).toFixed(0)} outcome-validated ` +
        `(ort. kaçınan zarar: %${goodMissAvgLossPctAvoided.toFixed(1)}).`;

  // ── Edge Consistency ────────────────────────────────────────────────────────
  recordEdgeSnapshot(netEdge);

  const now7d    = Date.now() - 7  * 24 * 60 * 60_000;
  const now3d    = Date.now() - 3  * 24 * 60 * 60_000;
  const snaps7d  = edgeSnapshots.filter(s => s.ts >= now7d);
  const snaps3d  = edgeSnapshots.filter(s => s.ts >= now3d);

  let edgeConsistency: EdgeConsistency;

  if (snaps7d.length < 4) {
    edgeConsistency = {
      snapshotCount:    snaps7d.length,
      edgeTrend:        "UNKNOWN",
      consistencyScore: 50,
      consistencyGrade: "UNKNOWN",
      avgHourlyDelta:   0,
      recentVs7dRatio:  null,
      note:             `⏳ Yeterli snapshot yok (${snaps7d.length}/4 min). 4 saat sonra değerlendirilebilir.`,
    };
  } else {
    // Hourly deltas
    const deltas7d = snaps7d.slice(1).map((s, i) => s.netEdge - snaps7d[i]!.netEdge);
    const mean7d   = deltas7d.reduce((a, b) => a + b, 0) / deltas7d.length;
    const variance = deltas7d.reduce((s, d) => s + (d - mean7d) ** 2, 0) / deltas7d.length;
    const stdDev   = Math.sqrt(variance);
    // Coefficient of variation (normalized by |mean| + small epsilon to avoid /0)
    const cv = stdDev / (Math.abs(mean7d) + 0.001);

    // Consistency score: lower CV = more consistent = higher score
    const consistencyScore =
      cv < 0.5  ? 90 :
      cv < 1.0  ? 75 :
      cv < 2.0  ? 55 :
      cv < 4.0  ? 35 : 20;
    const consistencyGrade: EdgeConsistency["consistencyGrade"] =
      consistencyScore >= 65 ? "STABLE" : consistencyScore >= 40 ? "VOLATILE" : "VOLATILE";

    // Trend: compare 3-day mean delta vs 7-day mean delta
    const deltas3d  = snaps3d.slice(1).map((s, i) => s.netEdge - snaps3d[i]!.netEdge);
    const mean3d    = deltas3d.length > 0
      ? deltas3d.reduce((a, b) => a + b, 0) / deltas3d.length
      : mean7d;
    const ratio     = Math.abs(mean7d) > 0.0001 ? mean3d / mean7d : null;

    const edgeTrend: EdgeConsistency["edgeTrend"] =
      ratio === null    ? "STABLE"    :
      ratio > 1.25      ? "IMPROVING" :
      ratio < 0.75      ? "DEGRADING" : "STABLE";

    edgeConsistency = {
      snapshotCount:    snaps7d.length,
      edgeTrend,
      consistencyScore,
      consistencyGrade,
      avgHourlyDelta:   parseFloat(mean7d.toFixed(5)),
      recentVs7dRatio:  ratio !== null ? parseFloat(ratio.toFixed(2)) : null,
      note:
        edgeTrend === "IMPROVING"
          ? `📈 Son 3 gün 7 günlük ortalamanın ×${ratio?.toFixed(2)} üstünde — edge büyüyor.`
        : edgeTrend === "DEGRADING"
          ? `📉 Son 3 gün 7 günlük ortalamanın ×${ratio?.toFixed(2)}'ü — edge zayıflıyor, parametreler gözden geçirilmeli.`
        : consistencyGrade === "VOLATILE"
          ? `⚡ Edge dalgalı (CV:${cv.toFixed(1)}) — streak şüpheli, volatilite yüksek.`
          : `✅ Edge tutarlı (CV:${cv.toFixed(1)}) — sistem kararlı çalışıyor.`,
    };
  }

  // ── Per-regime breakdown ──────────────────────────────────────────────────
  const allRegimes = new Set<string>([
    ...Object.keys(capturedWinByRegime),
    ...resolved.map(m => m.regimeMode ?? "UNKNOWN"),
  ]);

  const netEdgeByRegime: MovStats["netEdgeByRegime"] = {};
  for (const r of allRegimes) {
    const captured   = capturedWinByRegime[r] ?? 0;
    const rBadMisses = badMisses.filter(m => (m.regimeMode ?? "UNKNOWN") === r);
    const rGoodMisses= goodMisses.filter(m => (m.regimeMode ?? "UNKNOWN") === r);
    const badPnl     = rBadMisses.reduce((s, m) => s + (m.pnlUsdt ?? 0), 0);
    const edge       = captured - badPnl;

    let assessment: "GOOD" | "OVER_CONSERVATIVE" | "UNDER_PERFORMING" | "UNKNOWN" = "UNKNOWN";
    if (rBadMisses.length + rGoodMisses.length >= 3 || captured > 0) {
      if (edge > 0 && rBadMisses.length <= rGoodMisses.length) assessment = "GOOD";
      else if (rBadMisses.length > rGoodMisses.length)          assessment = "OVER_CONSERVATIVE";
      else if (edge < 0)                                         assessment = "UNDER_PERFORMING";
      else                                                       assessment = "GOOD";
    }

    netEdgeByRegime[r] = {
      capturedUsdt:  parseFloat(captured.toFixed(4)),
      badMissUsdt:   parseFloat(badPnl.toFixed(4)),
      netEdge:       parseFloat(edge.toFixed(4)),
      badMissCount:  rBadMisses.length,
      goodMissCount: rGoodMisses.length,
      assessment,
    };
  }

  return {
    totalTracked:       mov.length,
    resolved:           resolved.length,
    pending:            pending.length,
    wouldHaveWon:       wins.length,
    wouldHaveLost:      losses.length,
    expired:            expired.length,
    goodMissCount:      goodMisses.length,
    badMissCount:       badMisses.length,
    neutralCount:       neutralMisses.length,
    badMissPnlUsdt:     parseFloat(badMissPnl.toFixed(4)),
    goodMissPnlSaved:   parseFloat(goodMissSaved.toFixed(4)),
    netEdgeUsdt:        parseFloat(netEdge.toFixed(4)),
    efficiencyScore,
    efficiencyAssessment,
    falseLoopRisk,
    falseLoopNote,
    goodMissValidatedCount:    goodMissValidated.length,
    goodMissStructuralCount:   goodMissStructural.length,
    goodMissValidatedRate:     parseFloat(goodMissValidatedRate.toFixed(3)),
    goodMissAvgLossPctAvoided: parseFloat(goodMissAvgLossPctAvoided.toFixed(2)),
    goodMissInflationRisk,
    goodMissInflationNote,
    edgeConsistency,
    netEdgeByRegime,
    topBadMissByReason,
    recentMissed: [...mov].reverse().slice(0, 10),
  };
}

export function getRecentOpportunities(n = 50): OpportunityEvent[] {
  return [...ring].reverse().slice(0, n);
}
