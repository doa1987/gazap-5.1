// ── Strateji Seçici ───────────────────────────────────────────────────────────
// Pure fonksiyonlar — API çağrısı yok, circular import riski yok.
// Piyasa bağlamına göre: hangi mod, hangi kalite eşiği, kaç RS adayı.

import type { MarketContext } from "./market-context.js";
import type { StrategyModeName } from "./strategy-mode.js";

/**
 * OTOMATIK mod seçimi: piyasa bağlamına göre en uygun strateji modunu döndürür.
 * Kullanıcı OTOMATIK dışı bir mod seçmişse onu korur.
 */
export function selectStrategy(ctx: MarketContext, userMode: string): StrategyModeName {
  if (userMode !== "OTOMATIK") return userMode as StrategyModeName;

  switch (ctx.regime) {
    case "CHAOS":
      // Uzun CHAOS: güvenli moda çekil; kısa CHAOS: mean reversion fırsatı var
      return ctx.chaosDurationMs < 2 * 60 * 60_000 ? "MEAN_REVERSION" : "GUVENLI";
    case "BEAR":
      return "MEAN_REVERSION";
    case "BULL":
      return ctx.adx > 25 ? "MOMENTUM_RIDE" : "SCALP";
    case "SIDEWAYS":
      return ctx.volatility < 1.5 ? "MEAN_REVERSION" : "SCALP";
    case "CAUTION":
    default:
      return "GUVENLI";
  }
}

/**
 * Kalite eşiği: hangi minimum kalite skorunu geçen sinyaller işleme alınsın?
 * Güçlü piyasada daha seçici (yüksek), zayıf piyasada daha esnek (düşük).
 */
export function getMinQuality(ctx: MarketContext, mode: StrategyModeName): number {
  const BASE: Partial<Record<StrategyModeName, number>> = {
    MOMENTUM_RIDE:  65,
    AGRESIF:        55,
    SCALP:          58,
    DINAMIK:        55,
    VOLATILITE:     55,
    GUVENLI:        60,
    MEAN_REVERSION: 50,
    OTOMATIK:       55,
  };
  let q = BASE[mode] ?? 55;

  if (ctx.regime === "CHAOS") q = Math.max(q - 10, 35);
  else if (ctx.regime === "BEAR") q = Math.max(q - 5, 40);
  else if (ctx.regime === "BULL" && ctx.adx > 30) q = Math.min(q + 5, 75);
  else if (ctx.regime === "SIDEWAYS" && ctx.volatility < 1.0) q = Math.max(q - 3, 40);

  return Math.round(Math.max(30, Math.min(80, q)));
}

/**
 * RS (Relative Strength) adayı sayısı: scan'daki max slot kapasitesine göre dinamik.
 * BULL'da geniş seçim, CHAOS/BEAR'da daha kısıtlı.
 */
export function getRsTopN(maxSlots: number, regime: string): number {
  const base = Math.max(2, Math.round(maxSlots * 0.6));
  if (regime === "CHAOS") return Math.min(base, 2);
  if (regime === "BULL")  return Math.min(base + 2, maxSlots);
  if (regime === "BEAR")  return Math.min(base, 3);
  return base;
}
