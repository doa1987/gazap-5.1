/**
 * Adaptive Filter Engine (AFE)
 *
 * Problem: Execution gap — bot sees opportunities but produces 0 trades.
 * Solution: Monitor dailySignals vs dailyFills. If gap grows, gradually soften filters.
 *
 * Safety rules (NEVER bypassed):
 *   - DANGER regime → always blocks
 *   - Kill switch   → always blocks
 *   - Hard numeric floors on each multiplier
 *
 * Modes (updated every 10 min):
 *   NORMAL   gap ≤ 10 : no change
 *   LOW      gap ≤ 25 : cooldown −10%, dip relax −0.05pp
 *   UNDER    gap ≤ 45 : cooldown −25%, dip relax −0.15pp
 *   STUCK    gap > 45 : cooldown −50%, dip relax −0.25pp
 */

export type AdaptiveMode = "NORMAL" | "LOW" | "UNDER" | "STUCK";

export interface AdaptiveFilterState {
  mode:                AdaptiveMode;
  executionGap:        number;   // opportunities - entries (today)
  windowOpportunities: number;   // dailySignals snapshot
  windowEntries:       number;   // dailyFillsBuy snapshot
  cooldownMult:        number;   // multiply effective cooldown minutes (0.5–1.0)
  dipRelaxPct:         number;   // subtract from effective dip threshold (percentage points)
  regimeWeight:        number;   // future use: soften regime sensitivity (0.65–1.0)
  lastAdjustAt:        number;   // epoch ms of last update
}

/** Hard limits — adaptive engine never crosses these */
export const ADAPTIVE_LIMITS = {
  minCooldownMult:  0.50,   // cooldown never less than 50% of configured value
  maxDipRelaxPct:   0.25,   // dip threshold never relaxed more than 0.25 percentage points
  minRegimeWeight:  0.65,
  minDipAbsolute:   0.50,   // absolute floor on adjusted dip threshold (%)
} as const;

const THRESHOLDS = { LOW: 10, UNDER: 25, STUCK: 45 } as const;

function modeFromGap(gap: number): AdaptiveMode {
  if (gap <= THRESHOLDS.LOW)   return "NORMAL";
  if (gap <= THRESHOLDS.UNDER) return "LOW";
  if (gap <= THRESHOLDS.STUCK) return "UNDER";
  return "STUCK";
}

interface FilterParams { cooldownMult: number; dipRelaxPct: number; regimeWeight: number }

function paramsForMode(mode: AdaptiveMode): FilterParams {
  switch (mode) {
    case "NORMAL": return { cooldownMult: 1.00, dipRelaxPct: 0.00, regimeWeight: 1.00 };
    case "LOW":    return { cooldownMult: 0.90, dipRelaxPct: 0.05, regimeWeight: 0.95 };
    case "UNDER":  return { cooldownMult: 0.75, dipRelaxPct: 0.15, regimeWeight: 0.85 };
    case "STUCK":  return { cooldownMult: 0.50, dipRelaxPct: 0.25, regimeWeight: 0.70 };
  }
}

const INITIAL: AdaptiveFilterState = {
  mode:                "NORMAL",
  executionGap:        0,
  windowOpportunities: 0,
  windowEntries:       0,
  cooldownMult:        1.00,
  dipRelaxPct:         0.00,
  regimeWeight:        1.00,
  lastAdjustAt:        0,
};

let _state: AdaptiveFilterState = { ...INITIAL };

/**
 * Recalculate mode and filter multipliers from current day counters.
 * Called every 10 min by the engine and after each buy fill.
 */
export function updateAdaptiveEngine(opportunities: number, entries: number): AdaptiveFilterState {
  const gap  = Math.max(0, opportunities - entries);
  const mode = modeFromGap(gap);
  const p    = paramsForMode(mode);
  _state = {
    mode,
    executionGap:        gap,
    windowOpportunities: opportunities,
    windowEntries:       entries,
    cooldownMult:        Math.max(ADAPTIVE_LIMITS.minCooldownMult, p.cooldownMult),
    dipRelaxPct:         Math.min(ADAPTIVE_LIMITS.maxDipRelaxPct,  p.dipRelaxPct),
    regimeWeight:        Math.max(ADAPTIVE_LIMITS.minRegimeWeight,  p.regimeWeight),
    lastAdjustAt:        Date.now(),
  };
  return { ..._state };
}

/** Get current state without recalculating. */
export function getAdaptiveState(): AdaptiveFilterState { return { ..._state }; }

/** Reset to NORMAL — called on daily counter reset. */
export function resetAdaptiveEngine(): void { _state = { ...INITIAL }; }
