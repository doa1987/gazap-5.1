// ── MarketContext ─────────────────────────────────────────────────────────────
// Piyasa durumunu özetleyen hafif veri yapısı.
// Orchestrator veya autotrade-engine bağımlılığı yok — circular import riski sıfır.

/** Orkestratör senaryo tipleri (orchestrator.ts ile senkron tutulmalı) */
export type ContextRegime = "BULL" | "SIDEWAYS" | "CAUTION" | "BEAR" | "CHAOS";

export interface MarketContext {
  regime:          ContextRegime;
  breadthPct:      number;          // 0–100
  volatility:      number;          // realizedVol24h %
  btcTrend:        "UP" | "DOWN" | "FLAT";
  adx:             number;          // ADX(14) 4h
  btcDrop4h:       number;          // % 4h price change (negatif = düşüş)
  chaosDurationMs: number;          // 0 if not in CHAOS
}

export function buildMarketContext(p: {
  scenario:        ContextRegime;
  breadthPct:      number;
  realizedVol24h:  number;
  adx4h:           number;
  btcDrop4h:       number;
  chaosDurationMs: number;
}): MarketContext {
  const btcTrend: "UP" | "DOWN" | "FLAT" =
    p.btcDrop4h > 0.5 ? "UP" : p.btcDrop4h < -0.5 ? "DOWN" : "FLAT";
  return {
    regime:          p.scenario,
    breadthPct:      p.breadthPct,
    volatility:      p.realizedVol24h,
    btcTrend,
    adx:             p.adx4h,
    btcDrop4h:       p.btcDrop4h,
    chaosDurationMs: p.chaosDurationMs,
  };
}
