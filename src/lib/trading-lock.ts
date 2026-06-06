/**
 * TradingLock — Global alım kilidi (tek doğruluk noktası)
 *
 * Katman mimarisi:
 *   1. Orchestrator → setTradingLock(allowNewEntries) çağırır
 *   2. simple-bot.executeBuy → isBuyAllowed(coin) kontrol eder
 *   3. autotrade-engine.executeBuy → isBuyAllowed(base) kontrol eder
 *   4. DCA buy path → isBuyAllowed("BTC") kontrol eder
 *
 * Startup davranışı:
 *   buyEnabled başlangıçta FALSE — orchestrator ilk kararını verene kadar alım yok.
 *   Bu, PM2 restart → 10sn gap sorununu kapatır.
 */

import { logger } from "./logger.js";

// ── Global alım kilidi ────────────────────────────────────────────────────────

interface TradingLockState {
  buyEnabled: boolean;
  reason: string;
  updatedAt: string | null;
  firstDecisionAt: string | null;
}

const _lock: TradingLockState = {
  buyEnabled:       false,           // STARTUP LOCKED — orchestrator'ı bekle
  reason:           "Başlangıç kilidi — orchestrator ilk kararını bekliyor",
  updatedAt:        null,
  firstDecisionAt:  null,
};

// ── Coin başına alım mutex ────────────────────────────────────────────────────
// Aynı coin için eşzamanlı iki tick'in alım başlatmasını önler (race condition)

const _coinMutex = new Set<string>();

// ── Public API ────────────────────────────────────────────────────────────────

/** Orchestrator her kararında bu fonksiyonu çağırır */
export function setTradingLock(allowed: boolean, reason = ""): void {
  const wasEnabled = _lock.buyEnabled;
  _lock.buyEnabled = allowed;
  _lock.reason     = reason || (allowed ? "Orchestrator: alım açık" : "Orchestrator: alım kilitli");
  _lock.updatedAt  = new Date().toISOString();

  if (_lock.firstDecisionAt === null) {
    _lock.firstDecisionAt = _lock.updatedAt;
    logger.info({ allowed, reason: _lock.reason }, "TradingLock: ilk orchestrator kararı alındı — startup kilidi kalktı");
  }

  if (wasEnabled !== allowed) {
    if (allowed) {
      logger.info({ reason: _lock.reason }, "TradingLock: alım AÇILDI ✅");
    } else {
      logger.warn({ reason: _lock.reason }, "TradingLock: alım KİLİTLENDİ 🔒");
    }
  }
}

/**
 * Bir coin için alım yapılabilir mi?
 * 1. Global kilit kapalıysa → false
 * 2. Bu coin için başka alım devam ediyorsa → false (race condition önlemi)
 */
export function isBuyAllowed(coin: string): boolean {
  if (!_lock.buyEnabled) return false;
  if (_coinMutex.has(coin)) return false;
  return true;
}

/**
 * Coin mutex'i al — executeBuy başında çağır.
 * @returns Mutex alınabildiyse true, coin zaten işlemdeyse false
 */
export function acquireCoinMutex(coin: string): boolean {
  if (_coinMutex.has(coin)) return false;
  _coinMutex.add(coin);
  return true;
}

/** Coin mutex'i serbest bırak — executeBuy sonunda (finally bloğu) çağır */
export function releaseCoinMutex(coin: string): void {
  _coinMutex.delete(coin);
}

/** Dashboard / debug için mevcut durum */
export function getTradingLockState(): Readonly<TradingLockState & { lockedCoins: string[] }> {
  return {
    ..._lock,
    lockedCoins: Array.from(_coinMutex),
  };
}
