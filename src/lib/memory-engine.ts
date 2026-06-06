// ── Memory Engine — Unutma Motoru ─────────────────────────────────────────────
// Son 30 gün = %100, 90 gün = %22, 180 gün = %5

const HALF_LIFE_DAYS = 60;

export function getTimeWeight(tradeTs: number): number {
  const ageMs   = Date.now() - tradeTs;
  const ageDays = ageMs / (24 * 60 * 60_000);
  const weight  = Math.exp(-ageDays / HALF_LIFE_DAYS);
  return Math.max(0.01, weight);
}

export function getWeightedWinRate(
  trades: { ts: number; pnlUsdt: number; generation: number }[],
  generationWeights: (gen: number) => number,
): number {
  if (trades.length === 0) return 0.5;

  let weightedWins  = 0;
  let totalWeight   = 0;

  for (const t of trades) {
    const timeW = getTimeWeight(t.ts);
    const genW  = generationWeights(t.generation);
    const w     = timeW * genW;
    totalWeight   += w;
    if (t.pnlUsdt > 0) weightedWins += w;
  }

  return totalWeight > 0 ? weightedWins / totalWeight : 0.5;
}

export function getWeightedAvgPnl(
  trades: { ts: number; pnlUsdt: number; generation: number }[],
  generationWeights: (gen: number) => number,
): number {
  if (trades.length === 0) return 0;

  let weightedPnl = 0;
  let totalWeight = 0;

  for (const t of trades) {
    const timeW = getTimeWeight(t.ts);
    const genW  = generationWeights(t.generation);
    const w     = timeW * genW;
    weightedPnl += t.pnlUsdt * w;
    totalWeight += w;
  }

  return totalWeight > 0 ? weightedPnl / totalWeight : 0;
}

export function computeDataReliability(
  trades: { ts: number; generation: number }[],
  currentGeneration: number,
): number {
  if (trades.length === 0) return 0;

  let reliableWeight = 0;
  let totalWeight    = 0;

  for (const t of trades) {
    const timeW    = getTimeWeight(t.ts);
    const genDiff  = currentGeneration - t.generation;
    const genW     = Math.pow(0.5, genDiff);
    const w        = timeW * genW;
    totalWeight    += w;
    reliableWeight += w;
  }

  const recentTrades = trades.filter(t => {
    const ageDays = (Date.now() - t.ts) / (24 * 60 * 60_000);
    return ageDays < 30 && t.generation === currentGeneration;
  });

  const recencyBonus = Math.min(30, recentTrades.length / 5);
  const baseScore    = Math.min(70, (reliableWeight / Math.max(totalWeight, 1)) * 100);

  return Math.round(Math.min(100, baseScore + recencyBonus));
}
