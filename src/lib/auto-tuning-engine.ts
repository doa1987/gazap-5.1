// ── Auto-Tuning Engine v2 ─────────────────────────────────────────────────────
// Analyzes recent loss patterns and applies conservative parameter adjustments.
// Runs every 24 hours. Every change records a before-snapshot; 7 days later the
// after-snapshot is taken automatically and impact (winRate Δ, expectancy Δ,
// verdict) is computed — turning "log exists" into "impact is verified".
//
// Adjustments:
//   VOLATILITY_SPIKE ≥ 35% of last 20 losses → dipPct       += 0.2  (max 4.0)
//   LATE_ENTRY       ≥ 30% of last 20 losses → cooldownMins += 5    (max 70)
//   Rate drops below revert threshold         → partial revert

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { logger } from "./logger";
import { getLossBreakdown, getAnalytics } from "./analytics-engine";
import { getDcaState, updateDcaConfig } from "./autotrade-engine";
import { getMovStats } from "./utilization-tracker";

const DATA_DIR        = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const TUNING_LOG_FILE = join(DATA_DIR, "tuning-log.json");

const DCA_DIP_DEFAULT      = 2.2;
const DCA_COOLDOWN_DEFAULT = 40;
const DCA_DIP_MAX          = 4.0;
const DCA_COOLDOWN_MAX     = 70;
const MIN_LOSSES_TO_TUNE   = 8;
const REVIEW_PERIOD_MS     = 7 * 24 * 60 * 60_000;   // 7 days

// ── Types ─────────────────────────────────────────────────────────────────────

export interface PerfSnapshot {
  takenAt:              string;
  tradeCount:           number;
  winRate:              number;   // 0-100
  expectancyUsdt:       number;
  avgLossPct:           number;
  dominantLossCategory: string;
}

export interface TuningImpact {
  winRateDelta:    number;   // positive = improved
  expectancyDelta: number;   // positive = improved
  avgLossDelta:    number;   // positive = losses shrank (improved)
  verdict:         "POSITIVE" | "NEGATIVE" | "NEUTRAL";
}

export interface TuningEntry {
  id:              string;
  timestamp:       string;
  param:           string;
  from:            number;
  to:              number;
  trigger:         string;
  reason:          string;
  beforeSnapshot:  PerfSnapshot;
  reviewAt:        string;          // timestamp when after-snapshot should be taken
  afterSnapshot?:  PerfSnapshot;    // filled automatically after reviewAt passes
  impact?:         TuningImpact;    // computed once afterSnapshot is ready
}

// ── Store ─────────────────────────────────────────────────────────────────────

let tuningLog: TuningEntry[] = [];

function loadLog() {
  try {
    tuningLog = JSON.parse(readFileSync(TUNING_LOG_FILE, "utf8")) as TuningEntry[];
  } catch { tuningLog = []; }
}

function saveLog() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(TUNING_LOG_FILE, JSON.stringify(tuningLog, null, 2));
  } catch (err) { logger.warn({ err }, "Could not save tuning log"); }
}

loadLog();

// ── Snapshot helper ───────────────────────────────────────────────────────────

function takeSnapshot(): PerfSnapshot {
  const a    = getAnalytics();
  const bd   = getLossBreakdown(20);
  const dom  = bd.length > 0 ? bd[0]!.category : "N/A";
  return {
    takenAt:              new Date().toISOString(),
    tradeCount:           a.totalTrades,
    winRate:              a.winRate,
    expectancyUsdt:       a.expectancyUsdt,
    avgLossPct:           a.avgLossPct,
    dominantLossCategory: dom,
  };
}

function computeImpact(before: PerfSnapshot, after: PerfSnapshot): TuningImpact {
  const winRateDelta    = after.winRate        - before.winRate;
  const expectancyDelta = after.expectancyUsdt - before.expectancyUsdt;
  // avgLossPct is negative; delta positive means losses got smaller (better)
  const avgLossDelta    = after.avgLossPct     - before.avgLossPct;

  let verdict: TuningImpact["verdict"] = "NEUTRAL";
  if (winRateDelta >= 3 && expectancyDelta >= 0) verdict = "POSITIVE";
  else if (winRateDelta <= -3 || expectancyDelta < -0.1)  verdict = "NEGATIVE";

  return {
    winRateDelta:    parseFloat(winRateDelta.toFixed(1)),
    expectancyDelta: parseFloat(expectancyDelta.toFixed(4)),
    avgLossDelta:    parseFloat(avgLossDelta.toFixed(2)),
    verdict,
  };
}

// ── Impact review: fill after-snapshots for matured entries ──────────────────

function reviewMatureEntries(): void {
  const now = Date.now();
  let changed = false;

  for (const entry of tuningLog) {
    if (entry.afterSnapshot) continue;               // already reviewed
    if (new Date(entry.reviewAt).getTime() > now) continue;  // not due yet

    entry.afterSnapshot = takeSnapshot();
    entry.impact        = computeImpact(entry.beforeSnapshot, entry.afterSnapshot);
    changed = true;

    logger.info(
      { param: entry.param, verdict: entry.impact.verdict,
        winRateDelta: entry.impact.winRateDelta,
        expectancyDelta: entry.impact.expectancyDelta },
      `Auto-tuning impact review: ${entry.param} → ${entry.impact.verdict}`,
    );
  }

  if (changed) saveLog();
}

// ── Core adjustment logic ─────────────────────────────────────────────────────

function applyChange(
  param: string,
  from: number,
  to: number,
  trigger: string,
  reason: string,
): void {
  const entry: TuningEntry = {
    id:              `${Date.now()}-${param}`,
    timestamp:       new Date().toISOString(),
    param,
    from,
    to,
    trigger,
    reason,
    beforeSnapshot:  takeSnapshot(),
    reviewAt:        new Date(Date.now() + REVIEW_PERIOD_MS).toISOString(),
  };
  tuningLog.push(entry);
  if (tuningLog.length > 200) tuningLog = tuningLog.slice(-200);
  saveLog();
  logger.info(entry, `Auto-tuning: ${param} ${from} → ${to}`);
}

// ── Main tuning run ───────────────────────────────────────────────────────────

export function runAutoTuning(): void {
  // Step 1: fill any matured after-snapshots
  reviewMatureEntries();

  // Step 2: analyse current loss pattern and adjust
  const breakdown = getLossBreakdown(20);
  const totalLoss = breakdown.reduce((s, b) => s + b.count, 0);

  if (totalLoss < MIN_LOSSES_TO_TUNE) {
    logger.info({ totalLoss, required: MIN_LOSSES_TO_TUNE }, "Auto-tuning: not enough loss data yet");
    return;
  }

  const dca = getDcaState();
  const volSpikeShare  = breakdown.find(b => b.category === "VOLATILITY_SPIKE")?.sharePct ?? 0;
  const lateEntryShare = breakdown.find(b => b.category === "LATE_ENTRY")?.sharePct        ?? 0;

  // ── FALSE OPTIMIZATION LOOP GUARD ─────────────────────────────────────────
  // If bad misses (over-conservative) outnumber good misses AND we have enough
  // data, tightening filters further would make performance WORSE not better.
  // In this state: block any parameter increases, allow only reverts.
  const movStats = getMovStats();
  const MIN_MOV_RESOLVED = 5;
  const falseLoopActive =
    movStats.resolved >= MIN_MOV_RESOLVED &&
    movStats.badMissCount > movStats.goodMissCount;

  if (falseLoopActive) {
    logger.warn(
      { badMiss: movStats.badMissCount, goodMiss: movStats.goodMissCount, netEdge: movStats.netEdgeUsdt },
      "Auto-tuning: false loop guard ACTIVE — bad misses outnumber good misses; tightening blocked",
    );
  }

  // ── dipPct: too many vol-spike losses → wait for deeper dip ────────────────
  if (volSpikeShare >= 35 && dca.dipPct < DCA_DIP_MAX) {
    if (falseLoopActive) {
      logger.warn({ volSpikeShare }, "Auto-tuning: dipPct increase BLOCKED by false loop guard");
    } else {
      const from = dca.dipPct;
      const to   = parseFloat(Math.min(dca.dipPct + 0.2, DCA_DIP_MAX).toFixed(2));
      updateDcaConfig({ dipPct: to });
      applyChange("dipPct", from, to,
        `VOL_SPIKE_RATE ${volSpikeShare.toFixed(0)}% ≥ 35%`,
        `Son ${totalLoss} kayıptan %${volSpikeShare.toFixed(0)}'i yüksek volatilitede — dip eşiği derinleştirildi`,
      );
    }
  } else if (volSpikeShare < 15 && dca.dipPct > DCA_DIP_DEFAULT + 0.1) {
    const from = dca.dipPct;
    const to   = parseFloat(Math.max(dca.dipPct - 0.1, DCA_DIP_DEFAULT).toFixed(2));
    updateDcaConfig({ dipPct: to });
    applyChange("dipPct", from, to,
      `VOL_SPIKE_RATE ${volSpikeShare.toFixed(0)}% < 15% (iyileşti)`,
      "Volatilite riski azaldı — dip eşiği kısmen geri alındı",
    );
  }

  // ── cooldownMinutes: too many late entries → slow down ─────────────────────
  if (lateEntryShare >= 30 && dca.cooldownMinutes < DCA_COOLDOWN_MAX) {
    if (falseLoopActive) {
      logger.warn({ lateEntryShare }, "Auto-tuning: cooldownMinutes increase BLOCKED by false loop guard");
    } else {
      const from = dca.cooldownMinutes;
      const to   = Math.min(dca.cooldownMinutes + 5, DCA_COOLDOWN_MAX);
      updateDcaConfig({ cooldownMinutes: to });
      applyChange("cooldownMinutes", from, to,
        `LATE_ENTRY_RATE ${lateEntryShare.toFixed(0)}% ≥ 30%`,
        `Son ${totalLoss} kayıptan %${lateEntryShare.toFixed(0)}'i geç giriş — cooldown artırıldı`,
      );
    }
  } else if (lateEntryShare < 12 && dca.cooldownMinutes > DCA_COOLDOWN_DEFAULT + 2) {
    const from = dca.cooldownMinutes;
    const to   = Math.max(dca.cooldownMinutes - 3, DCA_COOLDOWN_DEFAULT);
    updateDcaConfig({ cooldownMinutes: to });
    applyChange("cooldownMinutes", from, to,
      `LATE_ENTRY_RATE ${lateEntryShare.toFixed(0)}% < 12% (iyileşti)`,
      "Geç giriş riski azaldı — cooldown kısmen geri alındı",
    );
  }
}

// ── Public helpers ────────────────────────────────────────────────────────────

export function getTuningLog(): TuningEntry[] {
  return [...tuningLog].reverse().slice(0, 50);
}

export function getTuningSummary(): {
  totalAdjustments:  number;
  positiveImpacts:   number;
  negativeImpacts:   number;
  pendingReview:     number;
  lastRunAt?:        string;
} {
  const reviewed  = tuningLog.filter(e => e.impact);
  const pending   = tuningLog.filter(e => !e.afterSnapshot && new Date(e.reviewAt).getTime() > Date.now());
  const last      = tuningLog.length > 0 ? tuningLog[tuningLog.length - 1]! : null;
  return {
    totalAdjustments: tuningLog.length,
    positiveImpacts:  reviewed.filter(e => e.impact?.verdict === "POSITIVE").length,
    negativeImpacts:  reviewed.filter(e => e.impact?.verdict === "NEGATIVE").length,
    pendingReview:    pending.length,
    lastRunAt:        last?.timestamp,
  };
}

// ── Self-scheduling ───────────────────────────────────────────────────────────

let tuningTimer: ReturnType<typeof setTimeout> | null = null;
const TUNING_INTERVAL_MS = 24 * 60 * 60_000;

export function startAutoTuning(): void {
  setTimeout(() => {
    try { runAutoTuning(); } catch (err) { logger.warn({ err }, "Auto-tuning startup run failed"); }
    tuningTimer = setInterval(() => {
      try { runAutoTuning(); } catch (err) { logger.warn({ err }, "Auto-tuning interval run failed"); }
    }, TUNING_INTERVAL_MS);
  }, 5 * 60_000);
}

export function stopAutoTuning(): void {
  if (tuningTimer) { clearInterval(tuningTimer); tuningTimer = null; }
}
