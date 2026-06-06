/**
 * shadow-bot.ts — Public API köprüsü
 * Tüm state yönetimi shadow-engine.ts'e delege edildi.
 * routes/simple-bot.ts bu fonksiyonları çağırır — imza değişmedi.
 */
import {
  startShadowEngine,
  stopShadowEngine,
  resetShadowEngine,
  getShadowEngineRawState,
  getShadowEngineStats,
  type ShadowEngineTrade,
} from "./shadow-engine.js";

export type ShadowTrade = ShadowEngineTrade;
export type { ShadowEngineTrade };

// routes/simple-bot.ts bu şekilde çağırır:
//   setShadowInitialBalance(n) → startShadowBot()
// setShadowInitialBalance zaten motoru başlatıyor; startShadowBot no-op.
export function setShadowInitialBalance(usdt: number): void {
  startShadowEngine(usdt);
}
export function startShadowBot(): void { /* startShadowEngine zaten setShadowInitialBalance'da çağrıldı */ }
export function stopShadowBot():  void { stopShadowEngine(); }
export function resetShadowBot(): void { resetShadowEngine(); }

export function getShadowBotState() { return getShadowEngineRawState(); }
export function getShadowTrades():   ShadowEngineTrade[] { return getShadowEngineRawState().shadowTrades; }
export function getShadowStats()     { return getShadowEngineStats(); }

// ShadowBotState tipini dışa aktar (routes için)
export type ShadowBotState = ReturnType<typeof getShadowBotState>;
