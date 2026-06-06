// Portfolio Correlation Engine
// Groups coins by asset class; prevents overexposure within the same group

export type CoinGroup = "meme" | "layer1" | "major" | "defi";

export interface CorrelationResult {
  allowed:        boolean;
  reason:         string | null;
  riskMultiplier: number;  // >1 = reduce position size proportionally
}

// Asset-class classification for supported coins
const COIN_GROUPS: Record<string, CoinGroup> = {
  "DOGE/USDT":  "meme",
  "XRP/USDT":   "layer1",
  "ADA/USDT":   "layer1",
  "SOL/USDT":   "layer1",
  "BNB/USDT":   "layer1",
  "DOT/USDT":   "layer1",
  "AVAX/USDT":  "layer1",
  "ATOM/USDT":  "layer1",
  "MATIC/USDT": "layer1",
  "LINK/USDT":  "defi",
  "LTC/USDT":   "major",
  "ETH/USDT":   "major",
  "BTC/USDT":   "major",
};

// Max simultaneous positions per asset class
const MAX_PER_GROUP: Record<CoinGroup, number> = {
  meme:   1,
  layer1: 3,
  major:  2,
  defi:   2,
};

// Max portfolio value exposure (%) per asset class
const GROUP_MAX_EXPOSURE_PCT: Record<CoinGroup, number> = {
  meme:   15,
  layer1: 40,
  major:  50,
  defi:   30,
};

// Risk multiplier when partially exposed to the same group
// (position size = baseSize / riskMultiplier → smaller bet when correlated)
const GROUP_RISK_MULTIPLIER: Record<CoinGroup, number> = {
  meme:   1.8,  // meme coins: strongly correlated, heavy penalty
  layer1: 1.35,
  major:  1.25,
  defi:   1.35,
};

// User-readable group labels in Turkish
const GROUP_LABELS: Record<CoinGroup, string> = {
  meme:   "Meme coin",
  layer1: "Layer-1",
  major:  "Major",
  defi:   "DeFi",
};

export function checkCorrelation(symbol: string, openPositions: Record<string, unknown>): CorrelationResult {
  const group = COIN_GROUPS[symbol];
  if (!group) return { allowed: true, reason: null, riskMultiplier: 1.0 };

  const openSymbols    = Object.keys(openPositions);
  const sameGroupOpen  = openSymbols.filter(s => COIN_GROUPS[s] === group && s !== symbol);
  const maxAllowed     = MAX_PER_GROUP[group];

  if (sameGroupOpen.length >= maxAllowed) {
    return {
      allowed:        false,
      reason:         `${GROUP_LABELS[group]} grubu sınırı (max ${maxAllowed}): ${sameGroupOpen.join(", ")} açık`,
      riskMultiplier: GROUP_RISK_MULTIPLIER[group],
    };
  }

  if (sameGroupOpen.length > 0) {
    // Allow but scale down position size
    return {
      allowed:        true,
      reason:         null,
      riskMultiplier: GROUP_RISK_MULTIPLIER[group],
    };
  }

  return { allowed: true, reason: null, riskMultiplier: 1.0 };
}

export function getCoinGroup(symbol: string): CoinGroup | null {
  return COIN_GROUPS[symbol] ?? null;
}

// ── Group value-exposure limiter ──────────────────────────────────────────────
// Checks whether adding `amountUsdt` to `symbol`'s group would push the group's
// total portfolio exposure beyond GROUP_MAX_EXPOSURE_PCT.

export function checkGroupExposure(
  symbol:             string,
  amountUsdt:         number,
  openPositions:      Record<string, { amount: number; lastKnownPrice: number }>,
  totalPortfolioUsdt: number,
): { allowed: boolean; reason: string | null } {
  const group = COIN_GROUPS[symbol];
  if (!group || totalPortfolioUsdt <= 0) return { allowed: true, reason: null };

  let groupValueUsdt = 0;
  for (const [sym, pos] of Object.entries(openPositions)) {
    if (COIN_GROUPS[sym] === group) {
      groupValueUsdt += pos.amount * pos.lastKnownPrice;
    }
  }

  const maxPct       = GROUP_MAX_EXPOSURE_PCT[group];
  const currentPct   = (groupValueUsdt / totalPortfolioUsdt) * 100;
  const projectedPct = ((groupValueUsdt + amountUsdt) / totalPortfolioUsdt) * 100;

  if (projectedPct > maxPct) {
    return {
      allowed: false,
      reason:  `${GROUP_LABELS[group]} grup maruziyeti %${currentPct.toFixed(0)} → %${projectedPct.toFixed(0)} (limit: %${maxPct})`,
    };
  }
  return { allowed: true, reason: null };
}
