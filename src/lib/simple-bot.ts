/**
 * RMSE — Realized Micro Scalper Engine v2
 * Dinamik coin listesi: ayarlardan coin ekle/çıkar
 * Orchestrator: BTC -%2.5/1h → alımları durdur, 20dk stabil → devam
 */

import { logger } from "./logger";
import { manualOrder, setShadowSizeV23Mode } from "./autotrade-engine";
import { isBuyAllowed, acquireCoinMutex, releaseCoinMutex } from "./trading-lock.js";
import { recordBuy, recordSell, getStats } from "./trade-stats";
import { getLiveParams, getShadowParams, getEffectiveLiveMode, getEffectiveShadowMode, setStrategyMode, STRATEGY_MODES, StrategyModeName } from "./strategy-mode.js";
import { recordLiveTuneTrade, recordSignalSnapshot } from "./rmse-tune-engine.js";
import { recordStrategyTrade, applyAdaptation } from "./strategy-performance.js";
import { getOrchestratorState, getActiveMarketContext, getCachedBreadthPct } from "./orchestrator.js";
import { getCachedBtcChange24h, getCachedFearGreed, getCachedFundingRate } from "./market-overview.js";
import { getApexState } from "./apex-engine.js";
import {
  checkPortfolioCorrelation,
  evaluateUncertainty,
  computeSlotForCurrentPersonality,
  getActivePersonality,
  recordPersonalityTrade,
} from "./rmse-engine.js";
import { recordTrade as recordAnalyticsTrade, type ClosedTrade } from "./analytics-engine.js";
import { computeKellySize, recordKellyTrade } from "./dynamic-kelly.js";
import { detectSniperOpportunity, getSniperScore } from "./sniper-detector.js";
import { evaluateSniperTrade } from "./gazap-engine.js";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { updateBotHealth, type BotHealthCheck } from "./bot-health.js";
import { tryDynamicCoinExpansion } from "./dynamic-coin-scanner.js";
import { getCoinSentiment } from "./news-collector.js";

// ── Tipler ────────────────────────────────────────────────────────────────────
type Signal4h = "GREEN" | "AMBER" | "RED" | "UNKNOWN";

// Dinamik coin tanımı — artık sabit enum değil, runtime'da değişebilir
export interface CoinConfig {
  binanceSym:  string;   // "BTCUSDT"
  minNotional: number;   // Binance min emir $
  asset:       string;   // "BTC"
  minDustQty:  number;   // dust eşiği
  role:        "master" | "slave";
}

// Varsayılan coin listesi (diskten yüklenmezse bu kullanılır)
const DEFAULT_COINS: Record<string, CoinConfig> = {
  BTC:  { binanceSym: "BTCUSDT",  minNotional: 6, asset: "BTC",  minDustQty: 0.000002, role: "master" },
  XRP:  { binanceSym: "XRPUSDT",  minNotional: 6, asset: "XRP",  minDustQty: 0.5,      role: "master" },
  ETH:  { binanceSym: "ETHUSDT",  minNotional: 6, asset: "ETH",  minDustQty: 0.0003,   role: "master" },
  SOL:  { binanceSym: "SOLUSDT",  minNotional: 6, asset: "SOL",  minDustQty: 0.02,     role: "slave"  },
  BNB:  { binanceSym: "BNBUSDT",  minNotional: 6, asset: "BNB",  minDustQty: 0.002,    role: "master" },
  DOGE: { binanceSym: "DOGEUSDT", minNotional: 6, asset: "DOGE", minDustQty: 10,       role: "slave"  },
  LINK: { binanceSym: "LINKUSDT", minNotional: 6, asset: "LINK", minDustQty: 0.1,      role: "slave"  },
  NEAR: { binanceSym: "NEARUSDT", minNotional: 6, asset: "NEAR", minDustQty: 1,        role: "slave"  },
};

// Runtime coin haritası — dinamik
let COIN_CFG: Record<string, CoinConfig> = { ...DEFAULT_COINS };

/** MASTER coinler — sadece BNB — fee koruması için asla silinemez */
export const MASTER_COINS = ["BNB"] as const;
export type MasterCoin = typeof MASTER_COINS[number];
export function isMasterCoin(symbol: string): boolean {
  const base = symbol.replace(/\/USDT$/i, "").replace(/USDT$/i, "").toUpperCase();
  return (MASTER_COINS as readonly string[]).includes(base);
}
export const PROTECTED_COINS = new Set<string>(MASTER_COINS);

// Aktif coin listesi — tüm coinler eşit, ekleme sırasına göre
function getActiveCoins(): string[] {
  return Object.keys(COIN_CFG);
}

const BNB_RESERVE_USD    = 2.0;

// ── Dinamik slot hesabı ───────────────────────────────────────────────────────
function calcDynamicSlots(totalCapital: number): { maxSlots: number; slotUsdt: number } {
  if (totalCapital < 50)  return { maxSlots: 2,  slotUsdt: Math.max(6, totalCapital / 2) };
  if (totalCapital < 100) return { maxSlots: 3,  slotUsdt: Math.floor(totalCapital / 3) };
  if (totalCapital < 200) return { maxSlots: 5,  slotUsdt: Math.floor(totalCapital / 5) };
  if (totalCapital < 500) return { maxSlots: 8,  slotUsdt: Math.floor(totalCapital / 8) };
  return                         { maxSlots: 10, slotUsdt: Math.floor(totalCapital / 10) };
}

// ── Orchestrator state ────────────────────────────────────────────────────────
// BTC fiyat geçmişi (crash tespiti + stabil tespit)
const btcPriceHistory: Array<{ ts: number; price: number }> = [];
const ORCH_CRASH_THRESHOLD  = 1.5;   // %1.5 düşüş → alımları durdur
const ORCH_CRASH_WINDOW_MS  = 60 * 60_000; // 1 saat pencere
const ORCH_STABLE_WINDOW_MS = 20 * 60_000; // 20dk stabil → devam
const ORCH_STABLE_MAX_SWING = 1.0;   // %1 içinde kalırsa stabil sayılır

export interface OrchestratorStatus {
  mode:            "NORMAL" | "CAUTION" | "HALTED";
  reason:          string;
  haltedAt:        number | null;   // ms
  stableCheck:     string;          // "stabil bekleniyor" veya "normal"
  btcDrop1h:       number;          // son 1s BTC düşüş %
  resumeAt:        string | null;   // tahmini devam zamanı (ISO)
}

let orchStatus: OrchestratorStatus = {
  mode:        "NORMAL",
  reason:      "Normal çalışma",
  haltedAt:    null,
  stableCheck: "normal",
  btcDrop1h:   0,
  resumeAt:    null,
};

/** BTC fiyatına bakarak orchestrator kararı ver.
 *  NORMAL → HALTED: -%2.5/1h
 *  HALTED → NORMAL: 20dk içinde %1 içinde salınım
 *  Returns true if buys should be blocked. */
function updateOrchestrator(btcPrice: number): boolean {
  const now = Date.now();

  // Geçmişe ekle, 70dk+ eski kayıtları temizle
  btcPriceHistory.push({ ts: now, price: btcPrice });
  const cutoff = now - ORCH_CRASH_WINDOW_MS - 10 * 60_000;
  while (btcPriceHistory.length > 0 && btcPriceHistory[0]!.ts < cutoff) btcPriceHistory.shift();

  // ── HALTED modda stabil kontrolü ─────────────────────────────────────────
  if (orchStatus.mode === "HALTED" && orchStatus.haltedAt) {
    const stableWindow = btcPriceHistory.filter(p => p.ts >= now - ORCH_STABLE_WINDOW_MS);
    if (stableWindow.length >= 3) {
      const prices   = stableWindow.map(p => p.price);
      const maxPrice = Math.max(...prices);
      const minPrice = Math.min(...prices);
      const swing    = ((maxPrice - minPrice) / minPrice) * 100;
      if (swing <= ORCH_STABLE_MAX_SWING) {
        // Stabil — normale dön
        orchStatus.mode        = "NORMAL";
        orchStatus.reason      = `Piyasa stabilize oldu (${swing.toFixed(2)}% swing < %${ORCH_STABLE_MAX_SWING})`;
        orchStatus.haltedAt    = null;
        orchStatus.stableCheck = "normal";
        orchStatus.resumeAt    = null;
        orchStatus.btcDrop1h   = 0;
        logger.info({ swing }, "🟢 Orchestrator: HALTED → NORMAL (stabil tespit)");
        return false; // alımlara izin ver
      }
      orchStatus.stableCheck = `Stabil bekleniyor: swing %${swing.toFixed(2)} > %${ORCH_STABLE_MAX_SWING}`;
    }
    return true; // hâlâ durdurulmuş
  }

  // ── NORMAL modda crash kontrolü ──────────────────────────────────────────
  const oldest = btcPriceHistory[0];
  if (!oldest || (now - oldest.ts) < 30 * 60_000) return false; // veri yetersiz

  const dropPct = ((oldest.price - btcPrice) / oldest.price) * 100;
  orchStatus.btcDrop1h = Math.round(dropPct * 100) / 100;

  if (dropPct >= ORCH_CRASH_THRESHOLD) {
    orchStatus.mode     = "HALTED";
    orchStatus.reason   = `BTC -%${dropPct.toFixed(1)} (1s) — alımlar durduruldu, stabil bekleniyor`;
    orchStatus.haltedAt = now;
    orchStatus.resumeAt = new Date(now + ORCH_STABLE_WINDOW_MS).toISOString();
    logger.warn({ dropPct: dropPct.toFixed(2) }, "🟡 Orchestrator: NORMAL → HALTED (crash tespit)");
    return true; // alımları durdur
  }

  // CAUTION: %1.5-%2.5 arası düşüş — slot küçülsün ama devam et
  if (dropPct >= 1.5) {
    orchStatus.mode   = "CAUTION";
    orchStatus.reason = `BTC -%${dropPct.toFixed(1)} (1s) — dikkatli mod`;
    return false; // alımlara izin ver ama CAUTION modda
  }

  orchStatus.mode   = "NORMAL";
  orchStatus.reason = "Normal çalışma";
  return false;
}

export function getOrchestratorStatus(): OrchestratorStatus {
  return { ...orchStatus };
}

// ── Interfaces ────────────────────────────────────────────────────────────────
export interface PositionLot {
  qty:        number;
  entryPrice: number;
  ts:         number;
}

export interface CoinBotState {
  signal:            Signal4h;
  prevSignal:        Signal4h;
  rsi:               number;
  sma:               number;
  close:             number;
  lastBuyPrice:      number;
  lastSellAt:        number;
  lastEvent:         string;
  negTicks:          number;
  posTicks:          number;
  consecutiveLosses: number;
  coinPausedUntil:   number;
  holdLock:          boolean;
  holdLockAt:        number;
  holdLockPartialAt: number;
  qualityScore?:     number;
  position: {
    qty:        number;
    avgEntry:   number;
    totalCost:  number;
    buyCount:   number;
    lots:       PositionLot[];
  };
}

export interface CircuitBreakerCfg {
  enabled:         boolean;
  drawdownPct:     number;
  cooldownMinutes: number;
}

export interface SimpleBotConfig {
  tradeSlotUsdt:         number;
  stopLossPct:           number;
  holdThreshPct:         number;
  takeProfitPct:         number;
  autoProfitTarget:      boolean;
  pausedCoins:           string[];
  boostMode:             boolean;
  trendRotation:         boolean;
  cooldownSec:           number;
  circuitBreaker:        CircuitBreakerCfg;
  nightMode:             boolean;
  maxDailyTrades:        number;
  spreadCheckEnabled:    boolean;
  marketCrashProtection: boolean;
  coinTp1Enabled:        boolean;
  coinTp1:               Record<string, number>;
  coinMode:              Record<string, StrategyModeName>;
  lotMode:               "auto" | "manual";
  manualLotUsdt:         number;
  shadowSizeV23:         boolean;
  humanBehaviorEnabled:  boolean;
  humanConfidenceMin:    number;   // APEX güven bariyeri (default 65)
}

export interface DustQueueItem {
  coin:       string;  // örn. "XRP"
  topUpUsdt:  number;  // tamamlamak için gereken USDT
  dustQty:    number;  // silinecek zamandaki dust miktarı
  addedAt:    number;  // timestamp
}

export interface SimpleBotState {
  active:                boolean;
  tradeSlotUsdt:         number;
  stopLossPct:           number;
  holdThreshPct:         number;
  takeProfitPct:         number;
  autoProfitTarget:      boolean;
  pausedCoins:           string[];
  autoPausedCoins:       string[];
  dustQueue:             DustQueueItem[];
  boostMode:             boolean;
  trendRotation:         boolean;
  cooldownSec:           number;
  profitPool:            number;
  circuitBreaker:        CircuitBreakerCfg & { triggered: boolean; triggeredAt: string | null };
  coins:                 Record<string, CoinBotState>;
  lastCheckAt:           number;
  status:                string;
  lastError?:            string;
  nightMode:             boolean;
  maxDailyTrades:        number;
  coinTp1Enabled:        boolean;
  coinTp1:               Record<string, number>;
  coinMode:              Record<string, StrategyModeName>;
  spreadCheckEnabled:    boolean;
  marketCrashProtection: boolean;
  dailyBuyCount:         number;
  dailyBuyDate:          string;
  lotMode:               "auto" | "manual";
  manualLotUsdt:         number;
  // Yeni: dinamik coin listesi
  customCoins:           Record<string, CoinConfig>;
  deletedDefaultCoins:   string[];
  orchestrator:          OrchestratorStatus;
  lastDustConvertAt?:    number;
  shadowSizeV23:         boolean;
  effectiveSlotUsdt?:    number;
  // Dinamik slot sistemi
  dynamicSlotEnabled:    boolean;
  phasingOutCoins:       string[];        // pozisyon kapanmayı bekleyen çıkış listesi
  pendingSwapCoin:       string | null;   // phase-out tamamlanınca eklenecek coin
  // İnsan davranışı bariyeri
  humanBehaviorEnabled:  boolean;
  humanConfidenceMin:    number;
}

// ── Başlangıç durumu ──────────────────────────────────────────────────────────
const emptyPos  = () => ({ qty: 0, avgEntry: 0, totalCost: 0, buyCount: 0, lots: [] as PositionLot[] });
const emptyCoin = (): CoinBotState => ({
  signal: "UNKNOWN", prevSignal: "UNKNOWN",
  rsi: 0, sma: 0, close: 0, lastBuyPrice: 0, lastSellAt: 0,
  lastEvent: "STABLE", negTicks: 0, posTicks: 0,
  consecutiveLosses: 0, coinPausedUntil: 0,
  holdLock: false, holdLockAt: 0, holdLockPartialAt: 0,
  position: emptyPos(),
});

let state: SimpleBotState = {
  active: false, tradeSlotUsdt: 25, stopLossPct: 0, holdThreshPct: 0,
  takeProfitPct: 0, autoProfitTarget: false, pausedCoins: [], autoPausedCoins: [],
  dustQueue: [],
  boostMode: false, trendRotation: false, cooldownSec: 10, profitPool: 0,
  coinTp1Enabled: false, coinTp1: {}, coinMode: {}, lotMode: "auto", manualLotUsdt: 50, shadowSizeV23: false,
  circuitBreaker: { enabled: true, drawdownPct: 10, cooldownMinutes: 120, triggered: false, triggeredAt: null },
  coins: Object.fromEntries(Object.keys(DEFAULT_COINS).map(c => [c, emptyCoin()])),
  lastCheckAt: 0, status: "Bekleniyor",
  nightMode: true, maxDailyTrades: 50, spreadCheckEnabled: true, marketCrashProtection: true,
  dailyBuyCount: 0, dailyBuyDate: "",
  customCoins: {},
  deletedDefaultCoins: [],
  orchestrator: orchStatus,
  dynamicSlotEnabled: true,
  phasingOutCoins: [],
  pendingSwapCoin: null,
  humanBehaviorEnabled: true,
  humanConfidenceMin:   65,
};

let checkTimer: ReturnType<typeof setTimeout> | null = null;

// ── Fiyat geçmişi ─────────────────────────────────────────────────────────────
const priceHistory: Record<string, Array<{ ts: number; price: number }>> = {};
const HISTORY_MAX = 12;
const DUST_CONVERT_INTERVAL = 60 * 60_000; // 1 saat

function ensureCoinState(coin: string): void {
  if (!state.coins[coin]) state.coins[coin] = emptyCoin();
  if (!priceHistory[coin]) priceHistory[coin] = [];
}

function pushPrice(coin: string, price: number): void {
  if (!priceHistory[coin]) priceHistory[coin] = [];
  priceHistory[coin].push({ ts: Date.now(), price });
  if (priceHistory[coin].length > HISTORY_MAX) priceHistory[coin].shift();
}

function isUpMomentum(coin: string): boolean {
  const h = priceHistory[coin] ?? [];
  if (h.length < 3) return false;
  return h[h.length - 1]!.price > h[h.length - 2]!.price
      && h[h.length - 2]!.price > h[h.length - 3]!.price;
}

// ── Efektif eşikler (strateji modundan okunur) ────────────────────────────────
function _stratParams(coin?: string) {
  if (coin && state.coinMode?.[coin]) {
    return STRATEGY_MODES[state.coinMode[coin]!].params;
  }
  return state.active ? getLiveParams() : getShadowParams();
}
function tp1(coin?: string): number {
  if (coin && state.coinTp1Enabled) {
    const v = state.coinTp1[coin];
    if (v && v > 0) return v;
  }
  const sp = _stratParams(coin);
  return sp.tp1Pct > 0 ? sp.tp1Pct : (state.boostMode ? 0.45 : 0.40);
}
function tp2(coin?: string): number {
  const sp = _stratParams(coin);
  if (sp.tp2Pct === 0) return 9999; // trailing-only mod — TP2 asla tetiklenmez
  return sp.tp2Pct > 0 ? sp.tp2Pct : 0.40;
}
const MAX_MICRO_STOP_PCT = 1.5;
function microStop(coin?: string): number {
  const sp  = _stratParams(coin);
  const raw = sp.slPct > 0 ? sp.slPct : 0.40;
  return Math.min(raw, MAX_MICRO_STOP_PCT);
}

// ── Trailing-stop peak takibi (pozisyon kapatılınca sıfırlanır) ───────────────
const trailingPeaks: Record<string, number> = {};

// ── RMSE Kalite Skoru ─────────────────────────────────────────────────────────
// posTicks/negTicks oranından gerçek sinyal kalitesi hesaplar (30-90 arası)
function getRmseQualityScore(coin: string, _price: number): number {
  const cs = COIN_CFG[coin] ? state.coins[coin] : null;
  if (!cs) return 52;
  const posTicks = cs.posTicks ?? 0;
  const negTicks = cs.negTicks ?? 0;
  const total = posTicks + negTicks;
  if (total === 0) return 52;
  const ratio = posTicks / total;
  return Math.round(30 + ratio * 60); // 30=tüm negatif, 90=tüm pozitif
}

// ── RMSE Sinyal ───────────────────────────────────────────────────────────────
function rmseSignal(coin: string, price: number): Signal4h {
  const now = Date.now();
  const cs  = state.coins[coin];
  if (!cs) return "UNKNOWN";

  if (cs.lastSellAt > 0 && (now - cs.lastSellAt) < state.cooldownSec * 1_000) {
    if (!isUpMomentum(coin)) { cs.lastEvent = "COOLDOWN"; return "AMBER"; }
  }

  const h = priceHistory[coin] ?? [];

  if (h.length >= 2) {
    const rapidDrop = ((price - h[h.length - 2]!.price) / h[h.length - 2]!.price) * 100;
    if (rapidDrop < -1.5) { cs.lastEvent = "FLASH_CRASH"; return "RED"; }
  }
  if (h.length >= 6) {
    const trendPct = (price - h[h.length - 6]!.price) / h[h.length - 6]!.price * 100;
    if (trendPct < -0.55) { cs.lastEvent = "DOWNTREND"; return "RED"; }
  }
  if (h.length >= 4) {
    const trend4 = (price - h[h.length - 4]!.price) / h[h.length - 4]!.price * 100;
    if (trend4 < -0.35) { cs.lastEvent = "DOWNTREND"; return "RED"; }
  }
  if (h.length >= 4) {
    const last6 = h.slice(-6).map(p => p.price);
    const avg   = last6.reduce((a, b) => a + b, 0) / last6.length;
    cs.lastEvent = price <= avg * 0.9992 ? "DIP_EVENT" : price >= avg * 1.0008 ? "MOMENTUM_SPIKE" : "STABLE";
  }

  return "GREEN";
}

// ── TDE ───────────────────────────────────────────────────────────────────────
type TraceAction = "BUY" | "SELL" | "PARTIAL_SELL" | "HOLD" | "BLOCKED" | "SKIPPED";

export const TDE_REASONS = {
  CIRCUIT_BREAKER: "CIRCUIT_BREAKER", COIN_PAUSED: "COIN_PAUSED",
  HOLD_LOCK_WAITING: "HOLD_LOCK_WAITING", HOLD_LOCK_BEARISH: "HOLD_LOCK_BEARISH",
  HOLD_LOCK_NEUTRAL: "HOLD_LOCK_NEUTRAL", HOLD_LOCK_PHASE2B: "HOLD_LOCK_PHASE2B",
  HOLD_LOCK_PHASE2N: "HOLD_LOCK_PHASE2N", HOLD_LOCK_RECOVERED: "HOLD_LOCK_RECOVERED",
  HOLD_LOCK_FORCED: "HOLD_LOCK_FORCED", TAKE_PROFIT: "TAKE_PROFIT",
  SIGNAL_BUY: "SIGNAL_BUY", SIGNAL_DCA: "SIGNAL_DCA",
  MAX_SLOTS_WAIT: "MAX_SLOTS_WAIT", MAX_SLOTS_TP_SELL: "MAX_SLOTS_TP_SELL",
  INSUF_USDT: "INSUF_USDT", SELL_SIGNAL_PROFIT: "SELL_SIGNAL_PROFIT",
  HOLD_SIGNAL_LOSS: "HOLD_SIGNAL_LOSS", STOP_LOSS: "STOP_LOSS",
  NO_POSITION: "NO_POSITION", MICRO_STOP: "MICRO_STOP",
  TP1_PARTIAL: "TP1_PARTIAL", TP2_FULL: "TP2_FULL",
  FLASH_CRASH: "FLASH_CRASH", COOLDOWN: "COOLDOWN",
  NIGHT_MODE: "NIGHT_MODE", MAX_DAILY_TRADES: "MAX_DAILY_TRADES",
  SPREAD_TOO_WIDE: "SPREAD_TOO_WIDE", MARKET_CRASH: "MARKET_CRASH",
  BOOST_EXPOSURE_CAP: "BOOST_EXPOSURE_CAP",
  ORCHESTRATOR_HALTED: "ORCHESTRATOR_HALTED",
  LOW_CONFIDENCE:     "LOW_CONFIDENCE",   // İnsan bariyeri: APEX güven < eşik
  NEWS_NEGATIVE:      "NEWS_NEGATIVE",    // İnsan bariyeri: negatif haber duyarlılığı
} as const;
type ReasonCode = (typeof TDE_REASONS)[keyof typeof TDE_REASONS];

export interface CoinDecision {
  id: string; ts: number; coin: string; action: TraceAction;
  signal: string; reasons: ReasonCode[]; price?: number;
  profitPct?: number; holdLockRemainMin?: number; why: string; missed?: boolean;
}

export interface TDEHealth {
  ts: number;
  perCoin: Record<string, { signal: string; action: TraceAction; reasons: ReasonCode[]; why: string; missed?: boolean }>;
  stats: { executed: number; blocked: number; missed: number };
  idleReason: string | null;
  suggestions: string[];
}

const TDE_MAX = 200;
const tdeBuffer: CoinDecision[] = [];
const tdeStats  = { executed: 0, blocked: 0, missed: 0, blockedByReason: {} as Record<string, number> };
let   tdeHealth: TDEHealth | null = null;
let   _lastEffectiveSlot = 0;
let   _tdeId = 0;
const _tickDecs: Record<string, Omit<CoinDecision,"id">> = {};

function tdeRec(d: Omit<CoinDecision,"id">): void {
  _tickDecs[d.coin] = d;
  tdeBuffer.push({ id: String(++_tdeId), ...d });
  if (tdeBuffer.length > TDE_MAX) tdeBuffer.shift();
  if (d.action === "BUY" || d.action === "SELL" || d.action === "PARTIAL_SELL") tdeStats.executed++;
  else if (d.action === "BLOCKED" || d.action === "SKIPPED") {
    tdeStats.blocked++;
    for (const r of (d.reasons ?? [])) {
      tdeStats.blockedByReason[r] = (tdeStats.blockedByReason[r] ?? 0) + 1;
    }
  }
  if (d.missed) tdeStats.missed++;
}

function tdeFlushHealth(coins: string[], tickUsdt: number): void {
  const perCoin: TDEHealth["perCoin"] = {};
  for (const c of coins) {
    const d = _tickDecs[c];
    if (d) perCoin[c] = { signal: d.signal, action: d.action, reasons: d.reasons, why: d.why, missed: d.missed };
    delete _tickDecs[c];
  }
  const recentExec = tdeBuffer.slice(-20).filter(d => ["BUY","SELL","PARTIAL_SELL"].includes(d.action)).length;
  let idleReason: string | null = null;
  const suggestions: string[] = [];
  if (recentExec === 0) {
    const reasons = Object.values(perCoin).flatMap(p => p.reasons);
    if (reasons.includes(TDE_REASONS.ORCHESTRATOR_HALTED)) { idleReason = "Orchestrator: piyasa çöküş modu — alımlar durduruldu"; suggestions.push("BTC stabilize olunca otomatik devam eder"); }
    else if (reasons.includes(TDE_REASONS.CIRCUIT_BREAKER)) { idleReason = "Circuit Breaker aktif"; suggestions.push("Circuit Breaker'ı sıfırla"); }
    else if (reasons.includes(TDE_REASONS.INSUF_USDT)) { idleReason = `USDT yetersiz ($${tickUsdt.toFixed(2)})`; suggestions.push("USDT ekle"); }
    else { idleReason = "Açık pozisyon yok — fırsat bekleniyor"; }
  }
  tdeHealth = { ts: Date.now(), perCoin, stats: { ...tdeStats }, idleReason, suggestions };
}

export function getDecisionTrace() {
  return {
    buffer: [...tdeBuffer].reverse(),
    health: tdeHealth,
    stats: { ...tdeStats, blockedByReason: { ...tdeStats.blockedByReason } },
    effectiveSlotUsdt: _lastEffectiveSlot,
  };
}

// ── Disk kalıcılığı ───────────────────────────────────────────────────────────
const DATA_DIR        = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const SIMPLE_BOT_FILE = join(DATA_DIR, "simple-bot-state.json");

function persistSimpleBot(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const coins = Object.keys(COIN_CFG);
    writeFileSync(SIMPLE_BOT_FILE, JSON.stringify({
      active: state.active, tradeSlotUsdt: state.tradeSlotUsdt,
      stopLossPct: state.stopLossPct, holdThreshPct: state.holdThreshPct,
      takeProfitPct: state.takeProfitPct, autoProfitTarget: state.autoProfitTarget,
      pausedCoins: state.pausedCoins, autoPausedCoins: state.autoPausedCoins,
      boostMode: state.boostMode, cooldownSec: state.cooldownSec,
      profitPool: state.profitPool, circuitBreaker: state.circuitBreaker,
      nightMode: state.nightMode, maxDailyTrades: state.maxDailyTrades,
      spreadCheckEnabled: state.spreadCheckEnabled,
      marketCrashProtection: state.marketCrashProtection,
      dailyBuyCount: state.dailyBuyCount, dailyBuyDate: state.dailyBuyDate,
      lotMode: state.lotMode, manualLotUsdt: state.manualLotUsdt,
      coinTp1Enabled: state.coinTp1Enabled, coinTp1: state.coinTp1,
      coinMode: state.coinMode,
      customCoins: state.customCoins,
      deletedDefaultCoins: state.deletedDefaultCoins,
      lastDustConvertAt: state.lastDustConvertAt,
      dynamicSlotEnabled: state.dynamicSlotEnabled,
      phasingOutCoins: state.phasingOutCoins,
      pendingSwapCoin: state.pendingSwapCoin,
      humanBehaviorEnabled: state.humanBehaviorEnabled,
      humanConfidenceMin:   state.humanConfidenceMin,
      coins: Object.fromEntries(coins.map(c => [c, {
        lastBuyPrice: state.coins[c]?.lastBuyPrice ?? 0,
        lastSellAt:   state.coins[c]?.lastSellAt   ?? 0,
        position:     { ...(state.coins[c]?.position ?? emptyPos()) },
      }])),
    }, null, 2));
  } catch (err) {
    logger.warn({ err }, "RMSE: state diske yazılamadı");
  }
}

function loadSimpleBotState(): void {
  try {
    const raw = JSON.parse(readFileSync(SIMPLE_BOT_FILE, "utf8")) as Record<string, unknown>;
    const s   = state;
    if (raw["active"]           !== undefined) s.active           = raw["active"] as boolean;
    if (raw["tradeSlotUsdt"]    !== undefined) s.tradeSlotUsdt    = raw["tradeSlotUsdt"] as number;
    if (raw["stopLossPct"]      !== undefined) s.stopLossPct      = raw["stopLossPct"] as number;
    if (raw["holdThreshPct"]    !== undefined) s.holdThreshPct    = raw["holdThreshPct"] as number;
    if (raw["takeProfitPct"]    !== undefined) s.takeProfitPct    = raw["takeProfitPct"] as number;
    if (raw["autoProfitTarget"] !== undefined) s.autoProfitTarget = raw["autoProfitTarget"] as boolean;
    if (raw["pausedCoins"]      !== undefined) s.pausedCoins      = raw["pausedCoins"] as string[];
    if (raw["boostMode"]        !== undefined) s.boostMode        = raw["boostMode"] as boolean;
    if (raw["cooldownSec"]      !== undefined) s.cooldownSec      = raw["cooldownSec"] as number;
    if (raw["profitPool"]       !== undefined) s.profitPool       = raw["profitPool"] as number;
    if (raw["nightMode"]        !== undefined) s.nightMode        = raw["nightMode"] as boolean;
    if (raw["maxDailyTrades"]   !== undefined) s.maxDailyTrades   = raw["maxDailyTrades"] as number;
    if (raw["spreadCheckEnabled"]!== undefined) s.spreadCheckEnabled = raw["spreadCheckEnabled"] as boolean;
    if (raw["marketCrashProtection"] !== undefined) s.marketCrashProtection = raw["marketCrashProtection"] as boolean;
    if (raw["dailyBuyCount"]    !== undefined) s.dailyBuyCount    = raw["dailyBuyCount"] as number;
    if (raw["dailyBuyDate"]     !== undefined) s.dailyBuyDate     = raw["dailyBuyDate"] as string;
    if (raw["lotMode"]          !== undefined) s.lotMode          = raw["lotMode"] as "auto" | "manual";
    if (raw["manualLotUsdt"]    !== undefined) s.manualLotUsdt    = raw["manualLotUsdt"] as number;
    if (raw["shadowSizeV23"]    !== undefined) { s.shadowSizeV23 = raw["shadowSizeV23"] as boolean; setShadowSizeV23Mode(s.shadowSizeV23); }
    if (raw["coinTp1Enabled"]     !== undefined) s.coinTp1Enabled     = raw["coinTp1Enabled"] as boolean;
    if (raw["coinTp1"]            !== undefined) s.coinTp1            = raw["coinTp1"] as Record<string, number>;
    if (raw["coinMode"] && typeof raw["coinMode"] === "object") s.coinMode = raw["coinMode"] as Record<string, StrategyModeName>;
    if (raw["lastDustConvertAt"]  !== undefined) s.lastDustConvertAt  = raw["lastDustConvertAt"] as number;
    if (raw["circuitBreaker"])   Object.assign(s.circuitBreaker, raw["circuitBreaker"]);
    if (raw["dynamicSlotEnabled"] !== undefined) s.dynamicSlotEnabled = raw["dynamicSlotEnabled"] as boolean;
    if (Array.isArray(raw["phasingOutCoins"])) s.phasingOutCoins = raw["phasingOutCoins"] as string[];
    if (raw["pendingSwapCoin"] !== undefined) s.pendingSwapCoin = raw["pendingSwapCoin"] as string | null;
    if (raw["humanBehaviorEnabled"] !== undefined) s.humanBehaviorEnabled = raw["humanBehaviorEnabled"] as boolean;
    if (raw["humanConfidenceMin"]   !== undefined) s.humanConfidenceMin   = raw["humanConfidenceMin"] as number;

    // ── Dinamik coin listesi yükle ──────────────────────────────────────────
    if (raw["customCoins"] && typeof raw["customCoins"] === "object") {
      s.customCoins = raw["customCoins"] as Record<string, CoinConfig>;
    }
    if (Array.isArray(raw["deletedDefaultCoins"])) {
      s.deletedDefaultCoins = raw["deletedDefaultCoins"] as string[];
    }
    if (Array.isArray(raw["dustQueue"])) {
      s.dustQueue = raw["dustQueue"] as DustQueueItem[];
    }
    // COIN_CFG = varsayılan + özel − silinmiş
    COIN_CFG = { ...DEFAULT_COINS, ...s.customCoins };
    for (const coin of s.deletedDefaultCoins) {
      // MASTER coinler ve customCoins'da olanlar korunur (kullanıcı tekrar eklemişse silinmez)
      if (!PROTECTED_COINS.has(coin) && !s.customCoins[coin]) delete COIN_CFG[coin];
    }
    // Deploy koruması: MASTER coinler her zaman listede ve her zaman "master" rolünde olmalı
    for (const mc of MASTER_COINS) {
      if (!COIN_CFG[mc]) {
        COIN_CFG[mc] = DEFAULT_COINS[mc] ?? { binanceSym: `${mc}USDT`, minNotional: 6, asset: mc, minDustQty: 0.001, role: "master" as const };
        logger.info({ coin: mc }, "MASTER coin eksikti — otomatik eklendi");
      } else if (COIN_CFG[mc]!.role !== "master") {
        // customCoins'dan gelen "slave" rolünü zorla "master" yap ve persist için düzelt
        COIN_CFG[mc] = { ...COIN_CFG[mc]!, role: "master" };
        if (s.customCoins[mc]) s.customCoins[mc] = { ...s.customCoins[mc]!, role: "master" };
        logger.info({ coin: mc }, "MASTER coin role düzeltildi (slave → master)");
      }
    }
    // Yeni coinler için state init et
    for (const coin of Object.keys(COIN_CFG)) {
      if (!s.coins[coin]) s.coins[coin] = emptyCoin();
      if (!priceHistory[coin]) priceHistory[coin] = [];
    }

    // Coin pozisyonlarını yükle
    const savedCoins = raw["coins"] as Record<string, {
      lastBuyPrice: number; lastSellAt?: number;
      position: { qty: number; avgEntry: number; totalCost: number; buyCount: number; lots?: PositionLot[] };
    }>;
    for (const coin of Object.keys(COIN_CFG)) {
      if (!s.coins[coin]) s.coins[coin] = emptyCoin();
      const saved = savedCoins?.[coin];
      if (!saved) continue;
      s.coins[coin].lastBuyPrice = saved.lastBuyPrice ?? 0;
      s.coins[coin].lastSellAt   = saved.lastSellAt   ?? 0;
      if (saved.position?.qty > 0) {
        s.coins[coin].position = { ...saved.position, lots: saved.position.lots ?? [] };
      }
    }

    // Migration
    if (s.cooldownSec === 60 || s.cooldownSec === 20) s.cooldownSec = 10;
    if (s.holdThreshPct > 0 && s.holdThreshPct < 0.40) s.holdThreshPct = 0.40;
    // Komisyon matematiği: min stop = komisyon × 2 = %0.15 × 2 = %0.30 → %0.40 güvenli minimum
    if (s.stopLossPct > 0 && s.stopLossPct < 0.40) s.stopLossPct = 0.40;
    logger.info({ coins: Object.keys(COIN_CFG).length }, "RMSE: state diskten yüklendi");
  } catch {
    // Dosya yoksa varsayılan
  }
}

loadSimpleBotState();

if (state.active) {
  state.status = "Sunucu yeniden başladı — RMSE başlatılıyor…";
  setTimeout(() => {
    if (!state.active) return;
    void initLastBuyPrices().then(() => {
      if (!state.active) return;
      state.status = "RMSE aktif — piyasa taranıyor";
      void runCheck();
    });
  }, 5_000);
}

// ── Yardımcı fonksiyonlar ─────────────────────────────────────────────────────
function isNightHour(): boolean {
  const trHour = (new Date().getUTCHours() + 3) % 24;
  return trHour >= 0 && trHour < 6;
}
function todayTR(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}
function checkAndResetDailyCount(): void {
  const today = todayTR();
  if (state.dailyBuyDate !== today) { state.dailyBuyCount = 0; state.dailyBuyDate = today; }
}

async function fetchSpread(sym: string): Promise<number> {
  try {
    const r = await fetch(`https://api.binance.com/api/v3/ticker/bookTicker?symbol=${sym}`, { signal: AbortSignal.timeout(4_000) });
    if (!r.ok) return 0;
    const d = (await r.json()) as { bidPrice: string; askPrice: string };
    const bid = parseFloat(d.bidPrice), ask = parseFloat(d.askPrice);
    if (!bid || !ask) return 0;
    return ((ask - bid) / ask) * 100;
  } catch { return 0; }
}

async function getPrice(sym: string): Promise<number> {
  const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${sym}`, { signal: AbortSignal.timeout(5_000) });
  if (!r.ok) throw new Error(`price ${sym} ${r.status}`);
  return parseFloat(((await r.json()) as { price: string }).price);
}

async function getPriceWithHigh(sym: string): Promise<{ price: number; high1m: number }> {
  const [priceRes, klineRes] = await Promise.allSettled([
    fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${sym}`, { signal: AbortSignal.timeout(5_000) })
      .then(r => r.json() as Promise<{ price: string }>),
    fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1m&limit=1`, { signal: AbortSignal.timeout(5_000) })
      .then(r => r.json() as Promise<[string, string, string, string, string, ...unknown[]][]>),
  ]);
  if (priceRes.status === "rejected") throw new Error(`price ${sym} failed`);
  const price  = parseFloat(priceRes.value.price);
  const high1m = klineRes.status === "fulfilled" && klineRes.value[0]?.[2] ? parseFloat(klineRes.value[0][2]) : price;
  return { price, high1m: Math.max(price, high1m) };
}

async function getBinanceBalances(): Promise<Record<string, number>> {
  const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return {};
  const ts = Date.now(), qs = `timestamp=${ts}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");
  const r = await fetch(`https://api.binance.com/api/v3/account?${qs}&signature=${sig}`, { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) });
  if (!r.ok) return {};
  const d = (await r.json()) as { balances?: Array<{ asset: string; free: string }> };
  const out: Record<string, number> = {};
  for (const b of d.balances ?? []) out[b.asset] = parseFloat(b.free);
  return out;
}

async function getUsdtBalance(): Promise<number> {
  return (await getBinanceBalances())["USDT"] ?? 0;
}

async function enableBnbFeePayment(): Promise<void> {
  const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return;
  const ts = Date.now(), qs = `spotBNBBurn=true&timestamp=${ts}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");
  try {
    await fetch(`https://api.binance.com/sapi/v1/bnbBurn?${qs}&signature=${sig}`, { method: "POST", headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) });
  } catch (err) { logger.warn({ err }, "BNB fee payment aktivasyon hatası"); }
}

/** Anında dust → BNB dönüşümü tetikler (timer sıfırlar) */
export async function triggerDustConvertNow(): Promise<{ ok: boolean; message: string }> {
  state.lastDustConvertAt = undefined; // timer'ı sıfırla → hemen tetiklensin
  try {
    await convertDustToBnb();
    return { ok: true, message: state.status };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}

/** Manuel "BNB'ye Çevir" — detaylı sonuç döndürür */
export async function convertDustToBnbManual(): Promise<{ ok: boolean; converted: string[]; bnbReceived: number; message: string }> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET  ?? "";
  if (!key || !sec) return { ok: false, converted: [], bnbReceived: 0, message: "API anahtarları eksik" };

  try {
    const ts1 = Date.now(), qs1 = `timestamp=${ts1}`;
    const sig1 = createHmac("sha256", sec).update(qs1).digest("hex");
    const r1 = await fetch(
      `https://api.binance.com/api/v3/account?${qs1}&signature=${sig1}`,
      { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) }
    );
    if (!r1.ok) return { ok: false, converted: [], bnbReceived: 0, message: "Bakiye alınamadı" };

    const account = await r1.json() as { balances?: Array<{ asset: string; free: string }> };
    const botAssets = new Set([...getActiveCoins().map(c => COIN_CFG[c]?.asset), "USDT", "BNB"]);
    const balMap: Record<string, number> = {};
    for (const b of account.balances ?? []) balMap[b.asset] = parseFloat(b.free);

    // Bot takip etmediği, free > 0 olan coinleri bul
    const candidates = Object.entries(balMap)
      .filter(([asset, qty]) => qty > 0.00001 && !botAssets.has(asset))
      .map(([asset]) => asset);

    if (candidates.length === 0) return { ok: true, converted: [], bnbReceived: 0, message: "Dönüştürülecek dust yok" };

    // Toplu fiyat çek
    const priceMap: Record<string, number> = {};
    try {
      const symbols = JSON.stringify(candidates.map(a => `${a}USDT`));
      const prResp = await fetch(
        `https://api.binance.com/api/v3/ticker/price?symbols=${encodeURIComponent(symbols)}`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (prResp.ok) {
        const prices = await prResp.json() as Array<{ symbol: string; price: string }>;
        for (const p of prices) priceMap[p.symbol.replace("USDT", "")] = parseFloat(p.price);
      }
    } catch { /* fiyat çekilemezse devam */ }

    // $0.01–$5 arasındaki dust'lar (veya fiyatı bilinmeyenler)
    const dustAssets = candidates.filter(a => {
      const val = (priceMap[a] ?? 0) * (balMap[a] ?? 0);
      return val === 0 || (val >= 0.01 && val <= 5);
    });

    if (dustAssets.length === 0) return { ok: true, converted: [], bnbReceived: 0, message: "Dönüştürülecek dust yok ($0.01–$5 aralığında)" };

    // Binance dust convert
    const ts2 = Date.now();
    const assetParams = dustAssets.map(a => `asset=${encodeURIComponent(a)}`).join("&");
    const qs2 = `${assetParams}&timestamp=${ts2}`;
    const sig2 = createHmac("sha256", sec).update(qs2).digest("hex");
    const r2 = await fetch(
      `https://api.binance.com/sapi/v1/asset/dust?${qs2}&signature=${sig2}`,
      { method: "POST", headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(10_000) }
    );

    const result = await r2.json() as {
      totalTransferedAmount?: string;
      transferResult?: Array<{ fromAsset: string }>;
    };

    if (!r2.ok) {
      logger.warn({ status: r2.status, result }, "convertDustManual: API hata");
      return { ok: false, converted: [], bnbReceived: 0, message: `Binance hatası: ${r2.status}` };
    }

    const bnbReceived = parseFloat(result.totalTransferedAmount ?? "0");
    const converted   = (result.transferResult ?? []).map(t => t.fromAsset);
    state.lastDustConvertAt = Date.now();
    persistSimpleBot();
    logger.info({ converted, bnbReceived }, "convertDustManual: tamamlandı");
    return { ok: true, converted, bnbReceived, message: `♻️ ${converted.join(", ")} → +${bnbReceived.toFixed(5)} BNB` };
  } catch (err) {
    return { ok: false, converted: [], bnbReceived: 0, message: String(err) };
  }
}

// ── Dust → BNB otomatik dönüşüm (saatlik) ────────────────────────────────────
async function convertDustToBnb(): Promise<void> {
  const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return;

  // 1. Tüm bakiyeleri al
  const ts1 = Date.now(), qs1 = `timestamp=${ts1}`;
  const sig1 = createHmac("sha256", sec).update(qs1).digest("hex");
  const accResp = await fetch(
    `https://api.binance.com/api/v3/account?${qs1}&signature=${sig1}`,
    { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(10_000) }
  );
  if (!accResp.ok) { logger.warn({ status: accResp.status }, "dust convert: account fetch hata"); return; }
  const acc = await accResp.json() as { balances: Array<{ asset: string; free: string; locked: string }> };

  // Bot tarafından takip edilen asset'ler
  const trackedAssets = new Set(
    Object.values(COIN_CFG).map(c => c.asset).concat(["USDT", "BNB"])
  );

  // Track edilmeyen ve free bakiyesi > 0 olan coinler
  const balMap: Record<string, number> = {};
  for (const b of acc.balances) balMap[b.asset] = parseFloat(b.free);

  const candidates = acc.balances
    .filter(b => parseFloat(b.free) > 0 && !trackedAssets.has(b.asset))
    .map(b => b.asset);

  if (candidates.length === 0) {
    state.lastDustConvertAt = Date.now();
    persistSimpleBot();
    return;
  }

  // 2. USDT fiyatlarını toplu çek (public API — imza gereksiz)
  let priceMap: Record<string, number> = {};
  try {
    const symbols = JSON.stringify(candidates.map(a => `${a}USDT`));
    const prResp = await fetch(
      `https://api.binance.com/api/v3/ticker/price?symbols=${encodeURIComponent(symbols)}`,
      { signal: AbortSignal.timeout(8_000) }
    );
    if (prResp.ok) {
      const prices = await prResp.json() as Array<{ symbol: string; price: string }>;
      for (const p of prices) priceMap[p.symbol.replace("USDT", "")] = parseFloat(p.price);
    }
  } catch { /* fiyat çekilemezse devam */ }

  // 3. $0.01–$6 arasındaki coinleri filtrele (fiyatı bilinmeyenler de dahil)
  const dustAssets = candidates.filter(a => {
    const qty = balMap[a] ?? 0;
    const price = priceMap[a] ?? 0;
    const value = price * qty;
    return value === 0 || (value >= 0.01 && value <= 6);
  });

  if (dustAssets.length === 0) {
    state.lastDustConvertAt = Date.now();
    persistSimpleBot();
    return;
  }

  logger.info({ dustAssets }, "dust → BNB dönüşümü başlıyor");

  // 4. Binance dust convert endpoint'i çağır
  const ts2 = Date.now();
  const assetParams = dustAssets.map(a => `asset=${encodeURIComponent(a)}`).join("&");
  const qs2 = `${assetParams}&timestamp=${ts2}`;
  const sig2 = createHmac("sha256", sec).update(qs2).digest("hex");
  const dustResp = await fetch(
    `https://api.binance.com/sapi/v1/asset/dust?${qs2}&signature=${sig2}`,
    { method: "POST", headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(10_000) }
  );

  state.lastDustConvertAt = Date.now();
  persistSimpleBot();

  if (!dustResp.ok) {
    const body = await dustResp.text().catch(() => "?");
    logger.warn({ status: dustResp.status, body, dustAssets }, "dust convert API hata");
    return;
  }

  const result = await dustResp.json() as {
    totalTransfered?: string;
    transferResult?: Array<{ fromAsset: string; transferedAmount: string }>;
  };
  const bnbGained = parseFloat(result.totalTransfered ?? "0");
  const converted = (result.transferResult ?? []).map(r => r.fromAsset).join(", ");
  logger.info({ bnbGained, converted }, "dust → BNB dönüşümü tamamlandı");
  if (bnbGained > 0) {
    state.status = `♻️ Dust→BNB: +${bnbGained.toFixed(5)} BNB (${converted})`;
  }
}

async function initLastBuyPrices(): Promise<void> {
  const coins = Object.keys(COIN_CFG);
  await Promise.allSettled(coins.map(async coin => {
    try {
      const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
      if (!key || !sec) return;
      const ts = Date.now(), qs = `symbol=${COIN_CFG[coin].binanceSym}&limit=30&timestamp=${ts}`;
      const sig = createHmac("sha256", sec).update(qs).digest("hex");
      const r = await fetch(`https://api.binance.com/api/v3/myTrades?${qs}&signature=${sig}`, { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) });
      if (!r.ok) return;
      const raw = (await r.json()) as Array<{ isBuyer: boolean; price: string; time: number }>;
      const buys = raw.filter(t => t.isBuyer).sort((a, b) => b.time - a.time);
      if (buys.length > 0 && state.coins[coin]?.lastBuyPrice === 0) {
        state.coins[coin].lastBuyPrice = parseFloat(buys[0].price);
      }
    } catch (err) { logger.warn({ coin, err }, "initLastBuyPrice başarısız"); }
  }));
}

// ── Trade execution ───────────────────────────────────────────────────────────
// ── Coin kara/beyaz liste kontrolü ───────────────────────────────────────────
const COIN_LISTS_FILE = join(DATA_DIR, "apex-coin-lists.json");

interface CoinListsFile {
  whitelist:     string[];
  blacklist:     string[];
  autoBlacklist?: string[];
}

let _coinListsCache: CoinListsFile | null = null;
let _coinListsMtime = 0;

function readCoinLists(): CoinListsFile | null {
  try {
    const { mtimeMs } = statSync(COIN_LISTS_FILE);
    if (!_coinListsCache || mtimeMs !== _coinListsMtime) {
      _coinListsCache = JSON.parse(readFileSync(COIN_LISTS_FILE, "utf-8")) as CoinListsFile;
      _coinListsMtime = mtimeMs as number;
    }
    return _coinListsCache;
  } catch { return null; }
}

function writeCoinLists(lists: CoinListsFile): void {
  try { writeFileSync(COIN_LISTS_FILE, JSON.stringify(lists, null, 2), "utf-8"); } catch { /* sessiz */ }
  _coinListsCache = null;
}

function autoAddToBlacklist(coin: string): void {
  try {
    const lists = readCoinLists() ?? { whitelist: [], blacklist: [], autoBlacklist: [] };
    const auto = lists.autoBlacklist ?? [];
    if (!auto.includes(coin)) {
      lists.autoBlacklist = [...auto, coin];
      writeCoinLists(lists);
      logger.info({ coin }, "GAZAP: coin otomatik kara listeye alındı (soft block — sinyal çok güçlüyse alım açık)");
    }
  } catch (err) { logger.warn({ err, coin }, "GAZAP: auto-blacklist yazılamadı"); }
}

function autoRemoveFromBlacklist(coin: string): void {
  try {
    const lists = readCoinLists();
    if (!lists) return;
    const auto = lists.autoBlacklist ?? [];
    if (auto.includes(coin)) {
      lists.autoBlacklist = auto.filter(c => c !== coin);
      writeCoinLists(lists);
      logger.info({ coin }, "GAZAP: coin otomatik kara listeden çıkarıldı (toparlandı)");
    }
  } catch { /* sessiz */ }
}

function isCoinAllowedByList(coin: string): boolean {
  const lists = readCoinLists();
  if (!lists) return true;
  const { whitelist, blacklist, autoBlacklist = [] } = lists;
  // Kullanıcı kara listesi — hard block
  if (blacklist.includes(coin)) return false;
  // Otomatik kara listesi (GAZAP) — soft block: sadece pause süresi aktifken engelle
  if (autoBlacklist.includes(coin)) {
    const cs = state.coins[coin];
    const now = Date.now();
    if (cs && cs.coinPausedUntil > now) return false; // hâlâ duraklatılmış
    // Pause bitti ve ardışık zarar sıfırlandıysa → auto-kara listeden çıkar
    if (!cs || cs.consecutiveLosses === 0) autoRemoveFromBlacklist(coin);
    // Toparlandı — alıma izin ver
  }
  if (whitelist.length > 0 && !whitelist.includes(coin)) return false;
  return true;
}

async function executeBuy(coin: string, amountUsdt: number): Promise<void> {
  // ── Katman 2: TradingLock + coin mutex ────────────────────────────────────
  // Katman 1 (orchestrator) TradingLock'u zaten güncelledi.
  // Burada hem global kilit hem race condition (aynı coin çift tick) kontrol edilir.
  if (!isBuyAllowed(coin)) {
    logger.warn({ coin }, "RMSE executeBuy: TradingLock — alım iptal (kilitli veya coin işlemde)");
    return;
  }

  // ── Kara/Beyaz liste kontrolü ─────────────────────────────────────────────
  if (!isCoinAllowedByList(coin)) {
    logger.warn({ coin }, "RMSE executeBuy: coin kara/beyaz listesi — alım engellendi");
    return;
  }
  // ── RMSE 3.0 Katman 9: Portföy Komutanı (korelasyon) ────────────────────────
  {
    const openCoins = Object.keys(COIN_CFG).filter(c =>
      (state.coins[c]?.position.qty ?? 0) > (COIN_CFG[c]?.minDustQty ?? 0)
    );
    const corr = checkPortfolioCorrelation(coin, openCoins);
    if (!corr.allowed) {
      logger.warn({ coin, reason: corr.reason }, "RMSE3 Portföy Komutanı: alım engellendi");
      return;
    }
  }

  // ── RMSE 3.0 Katman 4: Belirsizlik Motoru ────────────────────────────────────
  {
    const currentRegime = getOrchestratorState().lastDecision?.scenario ?? "SIDEWAYS";
    const apexConf      = getApexState().lastDecision?.confidence ?? 55;
    const mktCtx        = getActiveMarketContext();
    const unc = evaluateUncertainty(
      currentRegime,
      apexConf,
      mktCtx?.volatility ?? 1.5,
      mktCtx?.breadthPct ?? 50,
      0,
    );
    if (!unc.shouldTrade) {
      logger.warn({ coin, reason: unc.reason }, "RMSE3 Belirsizlik: alım engellendi");
      return;
    }
  }

  // ── RMSE 3.0 Katman 3: Dinamik slot + Dynamic Kelly ──────────────────────────
  let effectiveUsdt = amountUsdt;
  try {
    const apexConf     = getApexState().lastDecision?.confidence ?? 55;
    const totalUsdt    = await getUsdtBalance();
    const slotDecision = computeSlotForCurrentPersonality(amountUsdt, apexConf, totalUsdt);
    effectiveUsdt      = slotDecision.finalSlot;
    logger.info(
      { coin, baseSlot: amountUsdt, finalSlot: effectiveUsdt, personality: getActivePersonality().label },
      "RMSE3 dinamik slot",
    );

    // Dynamic Kelly ile pozisyon boyutunu optimize et
    try {
      const mktCtx   = getActiveMarketContext();
      const sniperSc = getSniperScore(coin);
      const openExp  = Object.values(state.coins).reduce((s, cs) => {
        if (!cs) return s;
        const pos = cs.position;
        return s + (pos.qty > 0.000001 ? pos.qty * (cs.close > 0 ? cs.close : pos.avgEntry) : 0);
      }, 0);
      const kellyDec = computeKellySize({
        portfolioUsdt:   totalUsdt,
        openExposure:    openExp,
        regime:          getOrchestratorState().lastDecision?.scenario ?? "SIDEWAYS",
        volatilitySigma: mktCtx?.volatility ?? 1.5,
        breadthPct:      mktCtx?.breadthPct ?? 50,
        apexConfidence:  apexConf,
        qualityScore:    state.coins[coin]?.qualityScore ?? 52,
        strategyMode:    getEffectiveLiveMode(),
        sniperScore:     sniperSc,
        side:            "live",
      });
      // Kelly daha büyük slot önerdiyse kullan, daha küçükse küçültme
      if (kellyDec.finalUsdt > effectiveUsdt * 0.5) {
        effectiveUsdt = Math.min(kellyDec.finalUsdt, effectiveUsdt * 3.5);
      }
      logger.info({ coin, kelly: kellyDec.reason }, "Kelly position sizing applied");
    } catch { /* non-critical */ }
  } catch { effectiveUsdt = amountUsdt; }

  if (!acquireCoinMutex(coin)) {
    logger.warn({ coin }, "RMSE executeBuy: coin mutex — ikinci eşzamanlı alım engellendi");
    return;
  }
  try {
    const cfg = COIN_CFG[coin];
    if (!cfg) throw new Error(`Bilinmeyen coin: ${coin}`);
    const res = await manualOrder({ side: "BUY", symbol: `${coin}/USDT`, amountUsdt: effectiveUsdt });
    if (!res.ok) throw new Error(res.message);
    const qty = res.filled ?? 0, price = res.price ?? 0, cost = res.cost ?? amountUsdt;
    const cs = state.coins[coin], pos = cs.position;
    const newCost = pos.totalCost + cost, newQty = pos.qty + qty;
    pos.avgEntry  = newQty > 0 ? newCost / newQty : price;
    pos.qty = newQty; pos.totalCost = newCost; pos.buyCount++;
    if (!pos.lots) pos.lots = [];
    pos.lots.push({ qty, entryPrice: price, ts: Date.now() });
    cs.lastBuyPrice = price; cs.holdLock = false; cs.qualityScore = getRmseQualityScore(coin, price);
    state.status = `✅ ${coin} alındı ${qty.toFixed(6)} @ $${price.toFixed(4)} · #${pos.buyCount}`;
    recordBuy(coin, price, qty, cost);
    checkAndResetDailyCount(); state.dailyBuyCount++;
    persistSimpleBot();
  } finally {
    releaseCoinMutex(coin);   // Katman 2: her durumda mutex'i serbest bırak
  }
}

async function executeSell(coin: string, reason: string): Promise<void> {
  const cfg = COIN_CFG[coin];
  if (!cfg) { logger.warn({ coin }, "executeSell: bilinmeyen coin"); return; }
  const cs = state.coins[coin], pos = cs.position;
  if (!cs || pos.qty < 0.00001) { if (cs) cs.position = emptyPos(); return; }

  let sellQty = pos.qty;
  try {
    const balances = await getBinanceBalances();
    const realFree = balances[coin] ?? 0;
    if (realFree < 0.00001) {
      cs.position = emptyPos(); persistSimpleBot(); return;
    }
    if (realFree < pos.qty * 0.999) { sellQty = realFree; pos.qty = realFree; }
    if (coin === "BNB" && cs.close > 0) {
      const reserveQty = BNB_RESERVE_USD / cs.close;
      if (sellQty > reserveQty) { sellQty = Math.floor((sellQty - reserveQty) * 1e6) / 1e6; }
      else { cs.position = emptyPos(); persistSimpleBot(); return; }
    }
  } catch (balErr) { logger.warn({ coin, err: String(balErr) }, "Binance bakiye sorgulanamadı"); }

  const estValue = sellQty * (cs.close > 0 ? cs.close : pos.avgEntry);
  // Gerçekten çok küçükse ($1'ın altı) → sadece o zaman sıfırla, satmaya çalışma
  // $1–$6 arası → satışı dene, MIN_NOTIONAL gelirse executeSell içinde yakalanır
  if (estValue < 1.0) { cs.position = emptyPos(); persistSimpleBot(); return; }

  const res = await manualOrder({ side: "SELL", symbol: `${coin}/USDT`, amountBase: sellQty });
  if (!res.ok) {
    if (res.message.includes("-2010") || res.message.includes("insufficient") ||
        res.message.includes("-1013") || res.message.includes("MIN_NOTIONAL")) {
      cs.position = emptyPos(); persistSimpleBot(); return;
    }
    throw new Error(res.message);
  }

  const qty = res.filled ?? pos.qty;
  const price = res.price ?? 0;
  const proceeds = res.cost ?? (qty * price);
  const pnl = proceeds - pos.totalCost, pnlPct = pos.totalCost > 0 ? (pnl / pos.totalCost) * 100 : 0;

  // Performans logu için kapanış öncesi verileri yakala
  const entryTs    = pos.lots?.[0]?.ts ?? Date.now();
  const durationMs = Date.now() - entryTs;
  const side: "live" | "shadow" = state.active ? "live" : "shadow";
  const mode       = state.active ? getEffectiveLiveMode() : getEffectiveShadowMode();
  const regime     = getOrchestratorState().lastDecision?.scenario
                   ?? (state.orchestrator?.mode === "HALTED"  ? "CHAOS"
                   : state.orchestrator?.mode === "CAUTION" ? "CAUTION"
                   : "SIDEWAYS");
  const hour       = new Date().getHours();

  state.profitPool = Math.round((state.profitPool + pnl) * 100) / 100;
  if (pnl > 0 && state.boostMode) state.tradeSlotUsdt = Math.min(Math.round((state.tradeSlotUsdt + pnl * 0.5) * 100) / 100, 500);
  state.status = `💰 ${coin} satıldı @ $${price.toFixed(4)} · PnL: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}$`;
  cs.position = emptyPos(); cs.lastBuyPrice = 0; cs.holdLock = false; cs.lastSellAt = Date.now();
  recordSell(coin, price, qty, proceeds, pnl, pnlPct, reason);
  try { recordLiveTuneTrade({ coin, pnl, pnlPct, reason, regime }); } catch { /* non-critical */ }

  // ── RMSE 3.0 Katman 1: Kişilik istatistiği güncelle ─────────────────────────
  try {
    recordPersonalityTrade(getActivePersonality().key, pnl, side);
  } catch { /* non-critical */ }

  // GAZAP analytics: zarar sebebi sınıflandırması için kayıt
  try {
    recordAnalyticsTrade({
      symbol:       `${coin}USDT`,
      buyPrice:     pos.avgEntry,
      sellPrice:    price,
      amount:       qty,
      buyTimestamp: new Date(entryTs).toISOString(),
      regime,
      exitReason:   reason,
      qualityScore: cs.qualityScore ?? 52,
      entryReason:  `RMSE GREEN: ${coin}`,
    });
  } catch { /* non-critical */ }

  // Strateji performans kaydı ve adaptasyon değerlendirmesi
  try {
    recordStrategyTrade({ mode, side, coin, pnl, pnlPct, durationMs, regime, hour, reason });
    void applyAdaptation(side, regime);
  } catch (perfErr) { logger.warn({ perfErr }, "strategy-performance: kayıt hatası"); }

  // Dynamic Kelly öğrenmesi
  try {
    const totalUsdtNow = await getUsdtBalance().catch(() => 0);
    recordKellyTrade({
      mode,
      pnlUsdt:       pnl ?? 0,
      pnlPct:        pnlPct ?? 0,
      portfolioUsdt: totalUsdtNow,
      sniperScore:   getSniperScore(coin),
      confidence:    getApexState().lastDecision?.confidence ?? 55,
    });
  } catch { /* non-critical */ }

  // SNIPER işlem değerlendirmesi
  try {
    if (getEffectiveLiveMode() === "SNIPER") {
      const apexConf = getApexState().lastDecision?.confidence ?? 55;
      evaluateSniperTrade(pnl ?? 0, 1.0, apexConf);
    }
  } catch { /* non-critical */ }

  // HIL kaydı
  try {
    const { recordHILTrade }       = await import("./hil-engine.js");
    const { getCoinSentiment }     = await import("./news-collector.js");
    const { computeHumanBehavior } = await import("./narrative-engine.js");
    const mkt         = getActiveMarketContext();
    const sentiment   = getCoinSentiment(coin);
    const behavior    = computeHumanBehavior(
      sentiment.positive, sentiment.negative, sentiment.total, mkt?.btcDrop4h ?? 0
    );
    const fundingRate = await getCachedFundingRate();
    recordHILTrade({
      tradeId:          `live_${coin}_${entryTs}`,
      coin, side: "live",
      pnlUsdt:          pnl ?? 0,
      pnlPct:           pnlPct ?? 0,
      buyTimestamp:     new Date(entryTs).toISOString(),
      sellTimestamp:    new Date().toISOString(),
      holdTimeMs:       durationMs,
      exitReason:       reason ?? "UNKNOWN",
      regime:           getOrchestratorState().lastDecision?.scenario ?? "SIDEWAYS",
      fearGreed:        getCachedFearGreed(),
      fundingRate,
      breadthPct:       mkt?.breadthPct != null ? Math.round(mkt.breadthPct) : getCachedBreadthPct(),
      btcChange24h:     getCachedBtcChange24h(),
      narrativeScore:   sentiment.sentimentScore,
      dominantEmotion:  behavior.dominantEmotion,
      panicProbability: behavior.panicProbability,
      liquidityScore:   50,
      newsSources:      sentiment.sources ?? [],
      totalHeadlines:   sentiment.total,
    });
  } catch { /* non-critical */ }

  if (pnl < 0) {
    cs.consecutiveLosses = (cs.consecutiveLosses ?? 0) + 1;
    if (cs.consecutiveLosses >= 3 && state.circuitBreaker.enabled) {
      cs.coinPausedUntil = Date.now() + state.circuitBreaker.cooldownMinutes * 60_000;
    }
    // GAZAP auto-blacklist: 3+ ardışık zarar → soft kara liste (güçlü sinyalde alım açık)
    if (cs.consecutiveLosses >= 3 && !isMasterCoin(coin)) {
      autoAddToBlacklist(coin);
      // Dynamic slot: zararda coin kara listeye girince takas tetikle
      if (state.dynamicSlotEnabled) {
        setImmediate(() => {
          void import("./shadow-coin-advisor.js").then(({ getAdvisorState }) => {
            const adv = getAdvisorState();
            const top = adv.suggestions?.[0]?.coin ?? null;
            if (top) void checkDynamicSlotSwap(top);
          });
        });
      }
    }
    // BNB (master coin): 2+ ardışık zarar → piyasa düzelene kadar uzun pause
    if (isMasterCoin(coin) && cs.consecutiveLosses >= 2) {
      const pauseMs = Math.max(state.circuitBreaker.cooldownMinutes, 60) * 4 * 60_000;
      cs.coinPausedUntil = Math.max(cs.coinPausedUntil ?? 0, Date.now() + pauseMs);
      logger.info({ coin, consecutiveLosses: cs.consecutiveLosses }, "GAZAP: master coin zarar — uzun pause başlatıldı");
    }
  } else { cs.consecutiveLosses = 0; }

  if (state.circuitBreaker.enabled && !state.circuitBreaker.triggered) {
    const openCount = Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > (COIN_CFG[c]?.minDustQty ?? 0)).length;
    const stats = getStats(openCount);
    if (stats.daily.netPnl <= -(state.circuitBreaker.drawdownPct / 100) * state.tradeSlotUsdt * 3) {
      state.circuitBreaker.triggered = true;
      state.circuitBreaker.triggeredAt = new Date().toISOString();
    }
  }
  // Phasing-out coin: ilk satıştan sonra anında swap tetikle
  if ((state.phasingOutCoins ?? []).includes(coin) && state.pendingSwapCoin) {
    const swapToC = state.pendingSwapCoin;
    logger.info({ coin, swapToC }, "Dynamic slot: satış → anında swap tetikleniyor");
    setTimeout(() => { void executeSwap(coin, swapToC); }, 500);
  }
  persistSimpleBot();
}

async function executePartialSell(coin: string, fraction: number, reason: string): Promise<void> {
  const cs = state.coins[coin], pos = cs.position;
  if (!cs || pos.qty < 0.00001) return;
  let sellQty = Math.floor(pos.qty * fraction * 1e8) / 1e8;
  if (sellQty < 0.00001) return;
  const currentPrice = cs.close > 0 ? cs.close : pos.avgEntry;
  const partialValue = sellQty * currentPrice, remainValue = (pos.qty - sellQty) * currentPrice;
  if (partialValue < 6.0 || remainValue < 6.0) { sellQty = pos.qty; fraction = 1; }
  if (sellQty * currentPrice < 5.5) { cs.position = emptyPos(); cs.lastBuyPrice = 0; cs.holdLock = false; cs.lastSellAt = Date.now(); persistSimpleBot(); return; }

  const res = await manualOrder({ side: "SELL", symbol: `${coin}/USDT`, amountBase: sellQty });
  if (!res.ok) {
    if (res.message?.includes("MIN_NOTIONAL") || res.message?.includes("-1013")) {
      // Pozisyon çok küçük satılamıyor — temizle
      cs.position = emptyPos(); cs.lastBuyPrice = 0; cs.holdLock = false; cs.lastSellAt = Date.now();
      logger.warn({ coin, sellQty, currentPrice }, "executePartialSell: MIN_NOTIONAL — pozisyon temizlendi");
      persistSimpleBot(); return;
    }
    throw new Error(res.message);
  }
  const filledQty = res.filled ?? sellQty;
  const price = res.price ?? 0;
  const proceeds = res.cost ?? (filledQty * price);
  const costBasis = pos.totalCost * fraction, pnl = proceeds - costBasis;
  state.profitPool = Math.round((state.profitPool + pnl) * 100) / 100;
  const remainQty = pos.qty - filledQty;
  if (remainQty < 0.00001) { cs.position = emptyPos(); cs.lastBuyPrice = 0; cs.holdLock = false; cs.lastSellAt = Date.now(); }
  else {
    pos.qty = remainQty; pos.totalCost = pos.totalCost * (1 - fraction);
    if (pos.lots?.length > 0) pos.lots = pos.lots.map(l => ({ ...l, qty: l.qty * (1 - fraction) })).filter(l => l.qty > 0.000001);
  }
  state.status = `🔄 ${coin} %${Math.round(fraction * 100)} satıldı @ $${price.toFixed(4)} · PnL: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}$`;
  const partialPnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
  recordSell(coin, price, filledQty, proceeds, pnl, partialPnlPct, reason);
  try {
    const r = getOrchestratorState().lastDecision?.scenario
            ?? (state.orchestrator?.mode === "HALTED" ? "CHAOS" : state.orchestrator?.mode === "CAUTION" ? "CAUTION" : "SIDEWAYS");
    recordLiveTuneTrade({ coin, pnl, pnlPct: partialPnlPct, reason, regime: r });
  } catch { /* non-critical */ }
  // Phasing-out coin kısmi satışı: kalan pozisyonu kapat ve swap başlat
  if ((state.phasingOutCoins ?? []).includes(coin) && state.pendingSwapCoin) {
    const swapToC = state.pendingSwapCoin;
    logger.info({ coin, swapToC }, "Dynamic slot: kısmi satış → kalan kapatılıyor, swap başlatılıyor");
    setTimeout(async () => {
      try {
        if ((state.coins[coin]?.position.qty ?? 0) > 0.00001) {
          await executeSell(coin, "🔄 Coin değişimi: kalan pozisyon kapatılıyor");
        }
      } catch { /* sessiz */ }
      void executeSwap(coin, swapToC);
    }, 500);
  }
  persistSimpleBot();
}

async function liquidateForUsdt(targetCoin: string, needed: number): Promise<number> {
  const coins = Object.keys(COIN_CFG).filter(c => c !== targetCoin);
  let generated = 0;

  const candidates = coins.map(c => {
    const cs = state.coins[c], pos = cs?.position;
    if (!pos || pos.qty < 0.00001 || pos.avgEntry <= 0) return null;
    const livePrice = cs.close > 0 ? cs.close : pos.avgEntry;
    const pnlPct = ((livePrice - pos.avgEntry) / pos.avgEntry) * 100;

    // KURAL 1: En az %1.5 kârda olmalı
    if (pnlPct < 1.5) return null;

    // KURAL 2: Satış sonrası kalan değer min $15 üstünde olmalı
    const estValue = pos.qty * livePrice;
    const remainAfterSell = estValue - needed;
    if (remainAfterSell < 15) return null;

    // KURAL 3: Son 10 dakikada bu coin için likidite yapılmamış olmalı
    const lastSell = cs.lastSellAt ?? 0;
    if (Date.now() - lastSell < 10 * 60_000) return null;

    return { coin: c, pnlPct, estValue };
  }).filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.pnlPct - a.pnlPct);

  for (const cand of candidates) {
    if (generated >= needed) break;
    try {
      await executePartialSell(cand.coin, needed / cand.estValue, `💧 Destek: ${targetCoin} için`);
      generated += needed;
    } catch (err) {
      logger.warn({ err, coin: cand.coin }, "Likidite satışı başarısız");
    }
  }
  return generated;
}

// ── Ana döngü ─────────────────────────────────────────────────────────────────
let checkInProgress = false;

async function runCheck(): Promise<void> {
  if (!state.active) return;
  if (checkInProgress) { logger.warn("RMSE: önceki döngü bitmedi, atlandı"); return; }
  checkInProgress = true;
  const coins = getActiveCoins();
  const now   = Date.now();

  try {
    const priceResults = await Promise.allSettled(coins.map(c => getPriceWithHigh(COIN_CFG[c].binanceSym)));
    let usdt = await getUsdtBalance();

    // Toplam sermaye: USDT + açık pozisyonların anlık değeri
    const openValue = Object.keys(COIN_CFG).reduce((sum, c) => {
      const pos   = state.coins[c]?.position;
      const price = state.coins[c]?.close ?? 0;
      if (!pos || pos.qty < 0.000001) return sum;
      return sum + (pos.qty * price);
    }, 0);
    const totalCapital = usdt + openValue;
    const { maxSlots, slotUsdt: dynSlotBase } = calcDynamicSlots(totalCapital);
    _lastEffectiveSlot = dynSlotBase;

    // Circuit Breaker
    const cb = state.circuitBreaker;
    if (cb.triggered && cb.triggeredAt) {
      const elapsed = (now - new Date(cb.triggeredAt).getTime()) / 60_000;
      if (elapsed < cb.cooldownMinutes) {
        const remaining = Math.ceil(cb.cooldownMinutes - elapsed);
        state.status = `🔴 Circuit Breaker aktif — ${remaining}dk kaldı`;
        for (const c of coins) tdeRec({ ts: now, coin: c, action: "BLOCKED", signal: "RED", reasons: [TDE_REASONS.CIRCUIT_BREAKER], why: "Circuit Breaker" });
        tdeFlushHealth(coins, usdt); scheduleNext(); return;
      }
      cb.triggered = false; cb.triggeredAt = null; persistSimpleBot();
    }

    state.lastCheckAt = now; state.lastError = undefined;

    // Dust → BNB dönüşümü (haftada 1, sessiz çalışır)
    if (!state.lastDustConvertAt || now - state.lastDustConvertAt > DUST_CONVERT_INTERVAL) {
      void convertDustToBnb().catch(err => logger.warn({ err }, "dust convert hatası"));
    }

    // Phase-out tamamlama kontrolü (her döngüde)
    await checkPhasingOutComplete();

    // ── Dust kuyruğu: öncelikli temizleme (USDT gelince ilk bu işlenir) ────────
    if (state.dustQueue.length > 0) {
      await processDustQueue();
      // Dust işlemi USDT harcamış olabilir — güncel bakiyeyi yenile
      usdt = await getUsdtBalance().catch(() => usdt);
    }

    // BTC crash kontrolü (market crash protection — tam kapat)
    const btcResult = priceResults[0];
    if (btcResult?.status === "fulfilled" && state.marketCrashProtection) {
      const btcPrice = btcResult.value.price;
      btcPriceHistory.push({ ts: now, price: btcPrice });
      const cutoff = now - ORCH_CRASH_WINDOW_MS - 10 * 60_000;
      while (btcPriceHistory.length > 0 && btcPriceHistory[0]!.ts < cutoff) btcPriceHistory.shift();
      const oldest = btcPriceHistory[0];
      if (oldest && (now - oldest.ts) >= 30 * 60_000) {
        const dropPct = ((oldest.price - btcPrice) / oldest.price) * 100;
        if (dropPct >= 5) {
          // HARD CRASH: %5+ → tümünü kapat, durdur
          state.status = `🚨 MARKET CRASH: BTC -%${dropPct.toFixed(1)} — tüm pozisyonlar kapatılıyor`;
          for (const coin of coins) {
            if ((state.coins[coin]?.position.qty ?? 0) > 0.00001) {
              try { await executeSell(coin, `🚨 MarketCrash -%${dropPct.toFixed(1)}`); } catch { /* devam */ }
            }
          }
          state.active = false;
          if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
          state.status = `🚨 MARKET CRASH ile durduruldu — manuel yeniden başlat`;
          persistSimpleBot(); return;
        }
      }
    }

    // Orchestrator kontrolü — BTC -%2.5/1h → alımları durdur
    const orchBlocked = btcResult?.status === "fulfilled"
      ? updateOrchestrator(btcResult.value.price)
      : orchStatus.mode === "HALTED";
    state.orchestrator = getOrchestratorStatus();

    // Her coin için karar
    for (let i = 0; i < coins.length; i++) {
      const coin = coins[i]!;
      ensureCoinState(coin);
      const pr = priceResults[i]!;
      if (pr.status === "rejected") { logger.warn({ coin, err: pr.reason }, "fiyat alınamadı"); continue; }

      const price = pr.value.price, high1m = pr.value.high1m;
      pushPrice(coin, price);
      const cs = state.coins[coin], pos = cs.position;
      const hasPos = pos.qty > 0.00001;
      cs.close = price; cs.prevSignal = cs.signal;

      const isPaused = state.pausedCoins.includes(coin);
      if (isPaused && !hasPos) { tdeRec({ ts: now, coin, action: "SKIPPED", signal: "AMBER", reasons: [TDE_REASONS.COIN_PAUSED], why: `${coin} duraklatıldı` }); cs.signal = "AMBER"; continue; }

      cs.consecutiveLosses = cs.consecutiveLosses ?? 0;
      cs.coinPausedUntil   = cs.coinPausedUntil   ?? 0;
      if (cs.coinPausedUntil > now && !hasPos) {
        const remainMin = Math.ceil((cs.coinPausedUntil - now) / 60_000);
        tdeRec({ ts: now, coin, action: "SKIPPED", signal: "RED", reasons: [TDE_REASONS.COIN_PAUSED], why: `${coin} ard arda zarar — ${remainMin}dk bekle` });
        cs.signal = "RED"; continue;
      } else if (cs.coinPausedUntil > 0 && cs.coinPausedUntil <= now) {
        cs.coinPausedUntil = 0; cs.consecutiveLosses = 0;
      }

      // ── ÇIKIŞ ────────────────────────────────────────────────────────────
      if (hasPos && pos.avgEntry > 0) {
        const pnlPct = ((price - pos.avgEntry) / pos.avgEntry) * 100;
        const pnlPctHigh = ((high1m - pos.avgEntry) / pos.avgEntry) * 100;
        const t1 = tp1(coin), t2 = tp2(coin), mStop = microStop(coin);
        const sp = _stratParams();
        cs.signal = price >= pos.avgEntry ? "GREEN" : "AMBER";

        // 1️⃣ Micro Stop (en yüksek öncelik)
        if (pnlPct <= -mStop) {
          delete trailingPeaks[coin];
          try {
            await executeSell(coin, `🛑 Micro Stop -%${mStop} (${pnlPct.toFixed(2)}%)`);
            tdeRec({ ts: now, coin, action: "SELL", signal: cs.signal, reasons: [TDE_REASONS.MICRO_STOP], price, profitPct: pnlPct, why: `${coin} micro stop` });
          } catch (err) { logger.warn({ coin, err }, "micro stop satış hatası"); }
          continue;
        }

        // 2️⃣ Breakeven stop — kâr eşiği geçildi, sonra fiyat maliyete döndü
        if (sp.breakevenActivatePct > 0 && pnlPctHigh >= sp.breakevenActivatePct && pnlPct <= 0) {
          delete trailingPeaks[coin];
          try {
            await executeSell(coin, `🛡 Breakeven stop (peak +%${pnlPctHigh.toFixed(2)} → maliyet)`);
            tdeRec({ ts: now, coin, action: "SELL", signal: cs.signal, reasons: [TDE_REASONS.STOP_LOSS], price, profitPct: pnlPct, why: `${coin} breakeven stop` });
          } catch (err) { logger.warn({ coin, err }, "breakeven stop satış hatası"); }
          continue;
        }

        // 3️⃣ Trailing stop — en yüksek noktadan mesafe kadar düşünce sat
        if (sp.trailingActivatePct > 0 && sp.trailingPct > 0 && pnlPctHigh >= sp.trailingActivatePct) {
          const peak = trailingPeaks[coin] ?? pnlPct;
          if (pnlPct > peak) trailingPeaks[coin] = pnlPct;
          const effectivePeak = trailingPeaks[coin] ?? pnlPct;
          const trailingStopLevel = effectivePeak - sp.trailingPct;
          if (pnlPct <= trailingStopLevel) {
            delete trailingPeaks[coin];
            try {
              await executeSell(coin, `📉 Trailing stop (peak +%${effectivePeak.toFixed(2)} → +%${pnlPct.toFixed(2)})`);
              tdeRec({ ts: now, coin, action: "SELL", signal: cs.signal, reasons: [TDE_REASONS.TAKE_PROFIT], price, profitPct: pnlPct, why: `${coin} trailing stop` });
            } catch (err) { logger.warn({ coin, err }, "trailing stop satış hatası"); }
            continue;
          }
        } else if (sp.trailingActivatePct > 0 && pnlPct > (trailingPeaks[coin] ?? -Infinity)) {
          trailingPeaks[coin] = pnlPct;
        }

        // 4️⃣ TP2 (tam çıkış)
        if (t2 < 9999 && pnlPctHigh >= t2) {
          delete trailingPeaks[coin];
          try {
            await executeSell(coin, `🎯 TP2 +%${t2} (${pnlPctHigh.toFixed(2)}%)`);
            tdeRec({ ts: now, coin, action: "SELL", signal: cs.signal, reasons: [TDE_REASONS.TP2_FULL], price, profitPct: pnlPctHigh, why: `${coin} TP2` });
          } catch (err) { logger.warn({ coin, err }, "TP2 satış hatası"); }
          continue;
        }

        // 5️⃣ TP1 (kısmi çıkış)
        if (pnlPctHigh >= t1) {
          const expectedFullQty = pos.totalCost / pos.avgEntry;
          if (pos.qty >= expectedFullQty * 0.6) {
            try {
              await executePartialSell(coin, sp.tp1SellRatio > 0 ? sp.tp1SellRatio : 0.5, `🎯 TP1 +%${t1} (${pnlPctHigh.toFixed(2)}%)`);
              tdeRec({ ts: now, coin, action: "PARTIAL_SELL", signal: cs.signal, reasons: [TDE_REASONS.TP1_PARTIAL], price, profitPct: pnlPctHigh, why: `${coin} TP1` });
            } catch (err) { logger.warn({ coin, err }, "TP1 satış hatası"); }
            cs.signal = "GREEN"; cs.posTicks++; continue;
          }
        }

        if (price >= pos.avgEntry) { cs.posTicks++; cs.negTicks = 0; cs.signal = "GREEN"; }
        else { cs.negTicks++; cs.posTicks = 0; cs.signal = "AMBER"; }
        tdeRec({ ts: now, coin, action: "HOLD", signal: cs.signal, reasons: [], price, profitPct: pnlPct, why: `${coin} bekliyor ${pnlPct.toFixed(2)}%` });
        continue;
      }

      // ── GİRİŞ ────────────────────────────────────────────────────────────
      cs.negTicks = 0; cs.posTicks = 0;
      const sig = rmseSignal(coin, price);
      cs.signal = sig;

      if (isPaused) { tdeRec({ ts: now, coin, action: "SKIPPED", signal: sig, reasons: [TDE_REASONS.COIN_PAUSED], why: `${coin} duraklatıldı` }); continue; }
      if (sig === "RED")   { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.FLASH_CRASH], why: `${coin} flash crash` }); continue; }
      if (sig === "AMBER") { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.COOLDOWN], why: `${coin} cooldown` }); continue; }

      // Orchestrator: HALTED → alım engelle (satışa dokunma)
      if (orchBlocked) {
        tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.ORCHESTRATOR_HALTED], why: `${coin} orchestrator: ${orchStatus.reason}`, missed: true });
        continue;
      }

      // Gece modu
      if (state.nightMode && isNightHour()) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.NIGHT_MODE], why: `${coin} gece modu` }); continue; }

      // Günlük limit
      checkAndResetDailyCount();
      if (state.maxDailyTrades > 0 && state.dailyBuyCount >= state.maxDailyTrades) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.MAX_DAILY_TRADES], why: `${coin} günlük limit` }); continue; }

      // Max pozisyon — dinamik
      const openCount = Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > (COIN_CFG[c]?.minDustQty ?? 0)).length;
      if (openCount >= maxSlots) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.BOOST_EXPOSURE_CAP], why: `${coin} max slot dolu (${openCount}/${maxSlots}, sermaye $${totalCapital.toFixed(0)})` }); continue; }

      // Spread
      if (state.spreadCheckEnabled) {
        const spread = await fetchSpread(COIN_CFG[coin].binanceSym);
        if (spread > 0.15) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.SPREAD_TOO_WIDE], why: `${coin} spread %${spread.toFixed(2)}` }); continue; }
      }

      // Boost max 2 alım
      if (state.boostMode && pos.buyCount >= 2) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.MAX_SLOTS_WAIT], why: `${coin} boost max 2` }); continue; }

      // ── İnsan Davranışı Bariyeri ─────────────────────────────────────────────
      let newsSlotMult = 1.0;
      if (state.humanBehaviorEnabled) {
        // 1) APEX güven bariyeri
        const apexConf_hb = getApexState().lastDecision?.confidence ?? 55;
        if (apexConf_hb < state.humanConfidenceMin) {
          tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.LOW_CONFIDENCE], why: `${coin} güven bariyeri: %${apexConf_hb} < %${state.humanConfidenceMin}`, missed: true });
          continue;
        }
        // 2) Haber duyarlılığı
        const news_hb = getCoinSentiment(coin);
        if (news_hb.total >= 3) {
          if (news_hb.sentimentScore < 35) {
            tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.NEWS_NEGATIVE], why: `${coin} negatif haber skoru: ${news_hb.sentimentScore}/100`, missed: true });
            continue;
          }
          if (news_hb.sentimentScore < 50) {
            newsSlotMult = 0.75; // ihtiyatlı — slot %75'e düş
            logger.debug({ coin, score: news_hb.sentimentScore }, "human-barrier: haber nötr — slot küçüldü");
          }
        }
      }

      // Orchestrator CAUTION: slot yarıya indir
      const cautionMult = orchStatus.mode === "CAUTION" ? 0.5 : 1.0;
      const min  = COIN_CFG[coin].minNotional;
      // ETH için minimum $20 slot (yüksek fiyat nedeniyle küçük işlem komisyon yiyor)
      const dynSlot = coin === "ETH" ? Math.max(20, dynSlotBase) : dynSlotBase;
      const rawSlot = state.boostMode
        ? Math.max(min + 0.01, usdt * 0.20)
        : state.lotMode === "manual"
          ? Math.max(min + 0.01, Math.min(state.manualLotUsdt, usdt))
          : Math.max(min + 0.01, Math.min(dynSlot, usdt));
      const slot = rawSlot * cautionMult * newsSlotMult;

      if (usdt < min + 0.01) {
        const generated = await liquidateForUsdt(coin, min + 0.01 - usdt);
        if (generated > 0) usdt = await getUsdtBalance();
        if (usdt < min + 0.01) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.INSUF_USDT], why: `${coin} USDT yetersiz`, missed: true }); continue; }
      }

      const buyAmt = Math.min(slot, usdt - 0.01);
      if (buyAmt < min) { tdeRec({ ts: now, coin, action: "BLOCKED", signal: sig, reasons: [TDE_REASONS.INSUF_USDT], why: `${coin} slot min altında`, missed: true }); continue; }

      // SNIPER fırsatı kontrolü — alımdan önce mod geçici değiştir
      {
        const mktCtx_   = getActiveMarketContext();
        const breadth_  = mktCtx_?.breadthPct ?? 0;
        const apexConf_ = getApexState().lastDecision?.confidence ?? 55;
        const cs_       = state.coins[coin];
        // qualityScore yüksekse hacim proxy olarak kullan
        const volProxy  = (cs_?.qualityScore ?? 52) >= 80 ? 3.0 : 1.5;
        const priceChg  = 0; // 1h fiyat değişimi — şimdilik bilinmiyor
        const sniperOpp = detectSniperOpportunity(coin, `${coin}/USDT`, volProxy, priceChg);
        if (sniperOpp && sniperOpp.score >= 60 && apexConf_ >= 82 && breadth_ >= 55) {
          const prevMode_ = getEffectiveLiveMode();
          void setStrategyMode("live", "SNIPER");
          logger.info({ coin, trigger: sniperOpp.trigger, score: sniperOpp.score }, "🎯 SNIPER tetiklendi");
          setTimeout(() => { void setStrategyMode("live", prevMode_); }, 5000);
        }
      }

      await executeBuy(coin, buyAmt);
      usdt -= buyAmt;
      tdeRec({ ts: now, coin, action: "BUY", signal: sig, reasons: [TDE_REASONS.SIGNAL_BUY], price, why: `${coin} alım $${buyAmt.toFixed(2)}${cautionMult < 1 ? " [CAUTION]" : ""}` });
    }

    // Dust kurtarma: USDT varsa sıkışmış pozisyonları tamamla
    if (usdt >= 7) {
      for (const coin of coins) {
        const cs = state.coins[coin], pos = cs?.position;
        if (!pos || pos.qty < 0.000001 || pos.avgEntry <= 0) continue;
        const livePrice = cs.close > 0 ? cs.close : pos.avgEntry;
        const estValue  = pos.qty * livePrice;
        const minNot    = COIN_CFG[coin]?.minNotional ?? 6;
        if (estValue > 0.01 && estValue < minNot && usdt >= minNot + 1) {
          try {
            const topUp = minNot + 0.5;
            logger.info({ coin, estValue, topUp }, "RMSE: dust kurtarma alımı");
            await executeBuy(coin, topUp);
            usdt -= topUp;
            state.status = `💧 ${coin} dust kurtarma +$${topUp.toFixed(1)}`;
          } catch (err) {
            logger.warn({ coin, err }, "dust kurtarma alım hatası");
          }
          break;
        }
      }
    }

    // ── Bot Health Status güncelle ────────────────────────────────────────
    {
      const orchDecision  = getOrchestratorState().lastDecision;
      const apexSt        = getApexState();
      const greenCount    = coins.filter(c => state.coins[c]?.signal === "GREEN").length;
      const openPositions = Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > 0.000001).length;
      const breadthPct    = getCachedBreadthPct();

      const liveChecks: BotHealthCheck[] = [
        {
          name:   "Bot Durumu",
          status: state.active ? "ok" : "blocking",
          reason: state.active ? "Bot çalışıyor" : "Bot durdurulmuş",
          value:  state.active ? "Aktif" : "Durduruldu",
        },
        {
          name:   "Orkestratör",
          status: !orchBlocked ? "ok" : "blocking",
          reason: !orchBlocked
            ? `${orchDecision?.scenario ?? orchStatus.mode} — alım açık`
            : `${orchDecision?.scenario ?? orchStatus.mode} — alım engellendi`,
          value:  orchDecision?.scenario ?? orchStatus.mode,
          eta:    orchBlocked && orchDecision?.scenario === "CHAOS" ? "Breadth %30+ bekliyor" : undefined,
        },
        {
          name:   "Piyasa Genişliği",
          status: breadthPct >= 25 ? "ok" : "blocking",
          reason: `Breadth %${breadthPct.toFixed(0)} ${breadthPct >= 25 ? "— yeterli" : "— çok zayıf (min %25)"}`,
          value:  `%${breadthPct.toFixed(0)}`,
          eta:    breadthPct < 25 ? "Piyasa toparlanması bekleniyor" : undefined,
        },
        {
          name:   "Sinyal Kalitesi",
          status: greenCount > 0 ? "ok" : "waiting",
          reason: greenCount > 0 ? `${greenCount} GREEN sinyal` : "0 GREEN sinyal — piyasa zayıf",
          value:  `${greenCount} GREEN`,
          eta:    greenCount === 0 ? "Bir sonraki scan'de tekrar" : undefined,
        },
        {
          name:   "Açık Pozisyonlar",
          status: openPositions < maxSlots ? "ok" : "blocking",
          reason: `${openPositions}/${maxSlots} pozisyon`,
          value:  `${openPositions}/${maxSlots}`,
        },
        {
          name:   "APEX v2",
          status: apexSt.active ? "ok" : "warning",
          reason: apexSt.active
            ? `${apexSt.lastDecision?.selectedMode ?? "?"} modu`
            : "APEX pasif — kural bazlı mod",
          value:  apexSt.lastDecision?.selectedMode ?? "—",
        },
      ];
      updateBotHealth("live", liveChecks);

      const orchSt = getOrchestratorState();
      const shadowBlocked = orchSt.shadowEnabled && orchDecision?.scenario === "CHAOS";
      const shadowChecks: BotHealthCheck[] = [
        {
          name:   "Shadow Orkestratör",
          status: shadowBlocked ? "blocking" : "ok",
          reason: shadowBlocked
            ? "CHAOS — shadow alım engellendi"
            : `${orchDecision?.scenario ?? "?"} — shadow alım açık`,
          value:  orchDecision?.scenario ?? "?",
        },
        {
          name:   "Piyasa Genişliği",
          status: breadthPct >= 25 ? "ok" : "waiting",
          reason: `Breadth %${breadthPct.toFixed(0)} — ${breadthPct >= 25 ? "işlem açık" : "zayıf, bekliyor"}`,
          value:  `%${breadthPct.toFixed(0)}`,
          eta:    breadthPct < 25 ? "Piyasa toparlanması bekleniyor" : undefined,
        },
        {
          name:   "Sinyal Kalitesi",
          status: greenCount > 0 ? "ok" : "waiting",
          reason: greenCount > 0 ? `${greenCount} GREEN sinyal mevcut` : "0 GREEN sinyal — bekleniyor",
          value:  `${greenCount} GREEN`,
          eta:    greenCount === 0 ? "Piyasanın toparlanması bekleniyor" : undefined,
        },
      ];
      updateBotHealth("shadow", shadowChecks);

      // 0 sinyal → dinamik coin taraması
      if (greenCount === 0 && state.active) {
        void tryDynamicCoinExpansion(
          () => getActiveCoins().length,
          (coin: string) => addCoin(coin, "slave")
        );
      }
    }

    tdeFlushHealth(coins, usdt);
    const isTradeMsg = ["✅","💰","🔒","⏳","📈","⚠️","🔄","🎯","🛑","🚨"].some(e => state.status.startsWith(e));
    if (!isTradeMsg) {
      const orchTag = orchStatus.mode !== "NORMAL" ? ` [ORCH:${orchStatus.mode}]` : "";
      const parts = coins.slice(0, 6).map(c => {
        const cs = state.coins[c], pos = cs?.position;
        if (pos && pos.qty > 0.00001 && pos.avgEntry > 0) {
          const pnlPct = ((cs.close - pos.avgEntry) / pos.avgEntry) * 100;
          return `${c}:${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%`;
        }
        return `${c}:${(cs?.signal ?? "?")[0]}`;
      });
      state.status = `${parts.join(" ")} · $${usdt.toFixed(1)}${orchTag}`;
    }
    // Sinyal snapshot — auto-tune micro-adjust için
    try {
      const coinSignals: Record<string, string> = {};
      for (const c of Object.keys(COIN_CFG)) { coinSignals[c] = state.coins[c]?.signal ?? "UNKNOWN"; }
      const orchRegime = getOrchestratorState().lastDecision?.scenario
                       ?? (state.orchestrator?.mode === "HALTED" ? "CHAOS"
                       : state.orchestrator?.mode === "CAUTION" ? "CAUTION" : "SIDEWAYS");
      recordSignalSnapshot(coinSignals, orchRegime);
    } catch { /* non-critical */ }
  } catch (err) {
    state.lastError = String(err);
    state.status    = `Hata: ${String(err).slice(0, 100)}`;
    logger.error({ err }, "RMSE: check hatası");
  } finally { checkInProgress = false; }

  scheduleNext();
}

function scheduleNext(): void {
  if (!state.active) return;
  if (checkTimer) clearTimeout(checkTimer);
  checkTimer = setTimeout(() => void runCheck(), 10_000);
}

// ── Coin Yönetimi — Dinamik Ekle/Çıkar ───────────────────────────────────────

/** Binance'da sembol var mı kontrol et, varsa minNotional bul */
async function validateBinanceSymbol(symbol: string): Promise<{ valid: boolean; minNotional: number; error?: string }> {
  try {
    const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) return { valid: false, minNotional: 5, error: `Binance'da bulunamadı (${r.status})` };
    await r.json(); // fiyat geliyorsa sembol geçerli
    return { valid: true, minNotional: 5 };
  } catch (err) {
    return { valid: false, minNotional: 5, error: String(err) };
  }
}

export async function addCoin(
  ticker: string,
  role: "master" | "slave" = "slave",
): Promise<{ ok: boolean; message: string; coin?: string }> {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  const binanceSym = `${coin}USDT`;

  if (COIN_CFG[coin]) return { ok: false, message: `${coin} zaten listede` };

  // Binance'da var mı kontrol et
  const check = await validateBinanceSymbol(binanceSym);
  if (!check.valid) return { ok: false, message: check.error ?? "Geçersiz sembol" };

  // minDustQty: fiyata göre otomatik hesapla
  let livePrice = 0;
  try { livePrice = await getPrice(binanceSym); } catch { /* fallback */ }
  const minDustQty = livePrice > 10000 ? 0.000001 : livePrice > 100 ? 0.001 : livePrice > 1 ? 0.5 : 10;

  const cfg: CoinConfig = { binanceSym, minNotional: 5, asset: coin, minDustQty, role };

  // Runtime'a ekle
  COIN_CFG[coin] = cfg;
  state.customCoins[coin] = cfg;
  // Daha önce silinmiş default coin yeniden ekleniyorsa silinmiş listesinden çıkar
  state.deletedDefaultCoins = state.deletedDefaultCoins.filter(c => c !== coin);

  // Daha önce listede bulunan veya ilk kez eklenen coin için durumu sıfırla.
  // Özellikle hakim tarafından eklendiğinde stale locklar ticareti engelleyebilir.
  const prevState = state.coins[coin];
  state.coins[coin] = {
    ...(prevState ?? emptyCoin()),
    // Ticaret kilitlerini temizle — yeni başlangıç
    coinPausedUntil:   0,
    consecutiveLosses: 0,
    holdLock:          false,
    holdLockAt:        0,
    holdLockPartialAt: 0,
    lastSellAt:        0,
    // Pozisyonu koru (cüzdanda bakiye varsa syncPositions düzeltir)
  };

  // Fiyat geçmişini sıfırla — eskisi artık geçersiz
  priceHistory[coin] = [];

  // Duraklama listesinden çıkar (eğer önceden duraksatılmışsa)
  state.pausedCoins = state.pausedCoins.filter(c => c !== coin);

  persistSimpleBot();
  logger.info({ coin, binanceSym, role }, "RMSE: yeni coin eklendi");

  // Cüzdan senkronizasyonu: Binance'daki mevcut bakiyeyi hemen yansıt
  if (state.active) {
    void syncPositionsFromWallet()
      .then(r => logger.info({ coin, sync: r[coin] }, "addCoin: wallet sync tamamlandı"))
      .catch(err => logger.warn({ err, coin }, "addCoin: wallet sync hatası"));
  }

  return { ok: true, message: `${coin} eklendi (${role})`, coin };
}

// ── Dust topla + sat + çıkar sistemi ──────────────────────────────────────────

/** Coin'in dust miktarını alım yaparak min notional'a tamamla */
async function executeDustTopUp(coin: string, amountUsdt: number): Promise<void> {
  const cfg = COIN_CFG[coin];
  if (!cfg) throw new Error(`executeDustTopUp: bilinmeyen coin ${coin}`);
  ensureCoinState(coin);
  const res = await manualOrder({ side: "BUY", symbol: `${coin}/USDT`, amountUsdt });
  if (!res.ok) throw new Error(`dust top-up hatası: ${res.message}`);
  const qty = res.filled ?? 0, price = res.price ?? 0, cost = res.cost ?? amountUsdt;
  const cs = state.coins[coin], pos = cs.position;
  const newCost = pos.totalCost + cost, newQty = pos.qty + qty;
  pos.avgEntry = newQty > 0 ? newCost / newQty : price;
  pos.qty = newQty; pos.totalCost = newCost; pos.buyCount++;
  if (!pos.lots) pos.lots = [];
  pos.lots.push({ qty, entryPrice: price, ts: Date.now() });
  cs.lastBuyPrice = price;
  recordBuy(coin, price, qty, cost);
  persistSimpleBot();
  logger.info({ coin, qty, price, cost }, "RMSE: dust top-up alım yapıldı");
}

/** Dust kuyruğunu işle — USDT gelince öncelikli olarak satar */
async function processDustQueue(): Promise<void> {
  if (state.dustQueue.length === 0) return;
  let usdtBal = 0;
  try { usdtBal = await getUsdtBalance(); } catch { return; }

  for (const item of [...state.dustQueue]) {
    if (!COIN_CFG[item.coin]) {
      state.dustQueue = state.dustQueue.filter(q => q.coin !== item.coin);
      persistSimpleBot();
      continue;
    }
    if (usdtBal < item.topUpUsdt + 1) {
      logger.info({ coin: item.coin, topUpUsdt: item.topUpUsdt, usdtBal }, "dustQueue: USDT yetersiz, bekleniyor");
      continue;
    }
    logger.info({ coin: item.coin, topUpUsdt: item.topUpUsdt }, "dustQueue: öncelikli dust temizleme başlıyor");
    try {
      const bals = await getBinanceBalances();
      const actualDust = bals[COIN_CFG[item.coin].asset] ?? 0;
      ensureCoinState(item.coin);
      const cs = state.coins[item.coin];

      if (actualDust <= COIN_CFG[item.coin].minDustQty) {
        // Dust zaten gitmiş
        state.dustQueue = state.dustQueue.filter(q => q.coin !== item.coin);
        state.pausedCoins = state.pausedCoins.filter(c => c !== item.coin);
        await removeCoin(item.coin);
        break;
      }

      // Bot pozisyonunu gerçek bakiyeyle sync et
      const livePrice = state.coins[item.coin]?.close ?? 0;
      if (cs.position.qty < actualDust * 0.9 && livePrice > 0) {
        cs.position.qty = actualDust;
        cs.position.avgEntry = livePrice;
        cs.position.totalCost = actualDust * livePrice;
        if (!cs.position.lots || cs.position.lots.length === 0) {
          cs.position.lots = [{ qty: actualDust, entryPrice: livePrice, ts: Date.now() }];
        }
      }

      if (item.topUpUsdt > 0.5) {
        await executeDustTopUp(item.coin, item.topUpUsdt);
      }
      await executeSell(item.coin, "dust-temizleme");
      state.dustQueue = state.dustQueue.filter(q => q.coin !== item.coin);
      state.pausedCoins = state.pausedCoins.filter(c => c !== item.coin);
      await removeCoin(item.coin);
      state.status = `🧹 ${item.coin} dust temizlendi ve listeden çıkarıldı`;
      persistSimpleBot();
      logger.info({ coin: item.coin }, "dustQueue: temizleme tamamlandı");
    } catch (err) {
      logger.error({ coin: item.coin, err: String(err) }, "dustQueue: temizleme hatası, tekrar denenecek");
    }
    break; // Bir seferde bir tane işle
  }
}

/**
 * Akıllı coin silme:
 * 1. Koruma altındaki coinler (BTC/XRP/ETH/BNB) → reddedilir
 * 2. Açık pozisyon varsa → piyasadan sat (kapat)
 * 3. Cüzdanda dust kaldıysa → Binance dust→BNB'ye çevir
 * 4. Listeden çıkar
 */
export async function smartRemoveCoin(ticker: string): Promise<{ ok: boolean; message: string; queued?: boolean }> {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  if (!COIN_CFG[coin]) return { ok: false, message: `${coin} listede yok` };

  // Koruma altındaki coinler silinemez
  if (PROTECTED_COINS.has(coin)) {
    return { ok: false, message: `${coin} koruma altında — silinemez (sadece duraklatılabilir)` };
  }

  // 1. Açık bot pozisyonu varsa önce kapat
  const pos = state.coins[coin]?.position;
  if ((pos?.qty ?? 0) > 0.00001) {
    logger.info({ coin, qty: pos!.qty }, "smartRemoveCoin: açık pozisyon kapatılıyor");
    try {
      await executeSell(coin, "coin-çıkarma");
      logger.info({ coin }, "smartRemoveCoin: pozisyon kapatıldı");
    } catch (err) {
      logger.warn({ coin, err }, "smartRemoveCoin: pozisyon kapatma hatası, dust temizlemeye devam");
    }
  }

  // 2. Cüzdandaki dust'u BNB'ye çevir
  try {
    const bals = await getBinanceBalances();
    const cfg  = COIN_CFG[coin];
    if (cfg) {
      const dustQty = bals[cfg.asset] ?? 0;
      if (dustQty > cfg.minDustQty) {
        logger.info({ coin, dustQty }, "smartRemoveCoin: dust BNB'ye çevriliyor");
        await convertDustToBnb();
      }
    }
  } catch (err) {
    logger.warn({ coin, err }, "smartRemoveCoin: dust→BNB hatası, yine de siliniyor");
  }

  // 3. Listeden çıkar
  return removeCoin(coin);
}

/** Dust kuyruğunu döner (UI için) */
export function getDustQueue(): DustQueueItem[] {
  return [...state.dustQueue];
}

// ── Dinamik Slot Sistemi (Max 12 Coin Auto-Swap) ───────────────────────────────

export const MAX_COIN_SLOTS = 12;

// ── İnsan Davranışı Bariyeri ──────────────────────────────────────────────────

export function getHumanBehaviorState() {
  return {
    enabled:       state.humanBehaviorEnabled,
    confidenceMin: state.humanConfidenceMin,
  };
}

export function setHumanBehavior(enabled: boolean, confidenceMin?: number): void {
  state.humanBehaviorEnabled = enabled;
  if (confidenceMin !== undefined) state.humanConfidenceMin = Math.max(50, Math.min(90, confidenceMin));
  persistSimpleBot();
  logger.info({ enabled, confidenceMin: state.humanConfidenceMin }, "human-barrier: güncellendi");
}

export function getDynamicSlotState() {
  return {
    enabled:        state.dynamicSlotEnabled ?? false,
    phasingOut:     state.phasingOutCoins ?? [],
    pendingSwapCoin: state.pendingSwapCoin ?? null,
    maxSlots:       MAX_COIN_SLOTS,
    currentCount:   Object.keys(COIN_CFG).length,
  };
}

export function setDynamicSlotEnabled(enabled: boolean): void {
  state.dynamicSlotEnabled = enabled;
  if (!enabled) {
    // Phase-out coinlerin duraklamasını kaldır
    for (const coin of (state.phasingOutCoins ?? [])) {
      state.pausedCoins = state.pausedCoins.filter(c => c !== coin);
    }
    state.phasingOutCoins = [];
    state.pendingSwapCoin = null;
  }
  persistSimpleBot();
  logger.info({ enabled }, "Dynamic slot: durum değişti");
}

/** En kötü performanslı master-dışı, phase-out olmayan coini bul */
function findWorstCoin(): string | null {
  const now = Date.now();
  const candidates = Object.keys(COIN_CFG).filter(
    c => !isMasterCoin(c) && !(state.phasingOutCoins ?? []).includes(c),
  );
  if (candidates.length === 0) return null;

  const scored = candidates.map(coin => {
    const cs = state.coins[coin];
    if (!cs) return { coin, badness: 0 };
    const losses  = cs.consecutiveLosses ?? 0;
    const paused  = cs.coinPausedUntil > now ? 4 : 0;
    const noTrade = cs.lastBuyPrice === 0 ? 2 : 0;
    const inLoss  = cs.position.qty > 0 && cs.position.avgEntry > 0 && cs.close > 0 &&
                    cs.close < cs.position.avgEntry * 0.997 ? 1 : 0;
    return { coin, badness: losses * 3 + paused + noTrade + inLoss };
  });

  scored.sort((a, b) => b.badness - a.badness);
  return scored[0]?.coin ?? null;
}

/** Swap gerçekleştir: eski coini kaldır, yenisini ekle */
async function executeSwap(oldCoin: string, newCoin: string): Promise<void> {
  try {
    logger.info({ oldCoin, newCoin }, "Dynamic slot: swap başlıyor");
    // Phase-out ve paused listelerinden çıkar
    state.phasingOutCoins = (state.phasingOutCoins ?? []).filter(c => c !== oldCoin);
    state.pausedCoins     = state.pausedCoins.filter(c => c !== oldCoin);
    state.pendingSwapCoin = null;
    persistSimpleBot();

    // Eski coini kaldır (dust kontrolü atla — kapatılmış pozisyon)
    await removeCoin(oldCoin, { checkDust: false });

    // Kalan dust'ı BNB'ye çevir
    try { await convertDustToBnb(); } catch { /* sessiz */ }

    // Yeni coini ekle
    await addCoin(newCoin, "slave");
    logger.info({ oldCoin, newCoin }, "Dynamic slot: swap tamamlandı ✓");
  } catch (err) {
    logger.error({ err, oldCoin, newCoin }, "Dynamic slot: swap hatası");
    state.pendingSwapCoin = newCoin;
    persistSimpleBot();
  }
}

/**
 * Shadow advisor sonrası çağrılır. En iyi öneri gelince:
 * - Slot boşsa → doğrudan ekle
 * - MAX_COIN_SLOTS doluysa → en kötü coini phase-out yap veya swap et
 */
export async function checkDynamicSlotSwap(topSuggestion: string | null): Promise<void> {
  if (!state.dynamicSlotEnabled || !topSuggestion) return;
  if (COIN_CFG[topSuggestion]) return; // Zaten listede

  const currentCount = Object.keys(COIN_CFG).length;

  if (currentCount < MAX_COIN_SLOTS) {
    logger.info({ coin: topSuggestion, currentCount }, "Dynamic slot: boş slot, ekleniyor");
    await addCoin(topSuggestion, "slave");
    return;
  }

  // Maksimuma ulaşıldı — en kötü coini bul
  const worstCoin = findWorstCoin();
  if (!worstCoin) {
    logger.warn({ topSuggestion }, "Dynamic slot: swap için uygun coin yok (tümü master)");
    return;
  }

  const pos = state.coins[worstCoin]?.position;
  if (pos && pos.qty > 0) {
    // Açık pozisyon var — sıfır zarar koruması: phase-out, alım durdur
    if (!(state.phasingOutCoins ?? []).includes(worstCoin)) {
      state.phasingOutCoins = [...(state.phasingOutCoins ?? []), worstCoin];
      state.pendingSwapCoin = topSuggestion;
      if (!state.pausedCoins.includes(worstCoin)) state.pausedCoins.push(worstCoin);
      persistSimpleBot();
      logger.info({ worstCoin, pendingSwapCoin: topSuggestion }, "Dynamic slot: phase-out başlatıldı (açık pozisyon bekleniyor)");
    }
  } else {
    // Açık pozisyon yok — anında swap
    await executeSwap(worstCoin, topSuggestion);
  }
}

/** runCheck içinde her döngüde çağrılır: phase-out coin pozisyonu kapandıysa swap tamamla */
export async function checkPhasingOutComplete(): Promise<void> {
  if (!state.dynamicSlotEnabled) return;
  const phasing = state.phasingOutCoins ?? [];
  if (phasing.length === 0 || !state.pendingSwapCoin) return;

  for (const coin of [...phasing]) {
    const pos = state.coins[coin]?.position;
    if (!pos || pos.qty <= 0.000001) {
      // Pozisyon kapandı — swap yap
      await executeSwap(coin, state.pendingSwapCoin!);
      return;
    }
  }
}

export async function removeCoin(
  ticker: string,
  opts: { checkDust?: boolean } = {},
): Promise<{ ok: boolean; message: string }> {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");

  if (!COIN_CFG[coin]) return { ok: false, message: `${coin} listede yok` };

  // Koruma altındaki coinler silinemez
  if (PROTECTED_COINS.has(coin)) {
    return { ok: false, message: `${coin} koruma altında — silinemez (sadece duraklatılabilir)` };
  }

  // Açık pozisyon varsa engelle
  if ((state.coins[coin]?.position.qty ?? 0) > 0.00001) {
    return { ok: false, message: `${coin} açık pozisyon var — önce sat` };
  }

  // Dust kontrolü: Binance cüzdanında bakiye varsa silmeyi engelle
  if (opts.checkDust) {
    try {
      const balances = await getBinanceBalances();
      const assetBalance = balances[COIN_CFG[coin].asset] ?? 0;
      const minDust = COIN_CFG[coin].minDustQty;
      if (assetBalance > minDust * 2) {
        return {
          ok: false,
          message: `${coin} cüzdanda ${assetBalance.toFixed(6)} ${COIN_CFG[coin].asset} var — önce dust temizle veya sat`,
        };
      }
    } catch { /* API erişilemezse dust kontrolü atla */ }
  }

  delete COIN_CFG[coin];
  delete state.customCoins[coin];
  // Varsayılan coin ise restart'ta geri gelmemesi için silinmiş listesine ekle
  if (DEFAULT_COINS[coin] && !state.deletedDefaultCoins.includes(coin)) {
    state.deletedDefaultCoins.push(coin);
  }
  // state.coins'den silme — geçmiş pozisyon verisi korunsun

  persistSimpleBot();
  logger.info({ coin }, "RMSE: coin listeden çıkarıldı");
  return { ok: true, message: `${coin} listeden çıkarıldı` };
}

// ── Rol yönetimi ───────────────────────────────────────────────────────────────

export function changeRole(ticker: string, role: "master" | "slave"): { ok: boolean; message: string } {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  if (!COIN_CFG[coin]) return { ok: false, message: `${coin} listede yok` };
  COIN_CFG[coin] = { ...COIN_CFG[coin], role };
  // Custom coin ise state'deki kaydı da güncelle
  if (state.customCoins[coin]) {
    state.customCoins[coin] = { ...state.customCoins[coin], role };
  } else if (DEFAULT_COINS[coin]) {
    // Default coin'in rolü değişiyorsa custom'a yaz (restart'ta kaybolmasın)
    state.customCoins[coin] = { ...COIN_CFG[coin], role };
  }
  persistSimpleBot();
  logger.info({ coin, role }, "RMSE: coin rolü değiştirildi");
  return { ok: true, message: `${coin} rolü ${role} olarak güncellendi` };
}

export function getCoinRole(ticker: string): "master" | "slave" | null {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  return COIN_CFG[coin]?.role ?? null;
}

/** Hakimi tarafından coin'i duraklat (silmek yerine) */
export function pauseCoinByGovernor(ticker: string): { ok: boolean; message: string } {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  if (!COIN_CFG[coin]) return { ok: false, message: `${coin} listede yok` };
  if (!state.pausedCoins.includes(coin)) state.pausedCoins.push(coin);
  persistSimpleBot();
  logger.info({ coin }, "RMSE: coin hakimi tarafından duraklatıldı");
  return { ok: true, message: `${coin} duraklatıldı (governor)` };
}

/** Hakimi tarafından durdurulan coin'i sürdür */
export function resumeCoinByGovernor(ticker: string): { ok: boolean; message: string } {
  const coin = ticker.toUpperCase().replace(/USDT$/i, "");
  state.pausedCoins = state.pausedCoins.filter(c => c !== coin);
  persistSimpleBot();
  logger.info({ coin }, "RMSE: coin hakimi tarafından sürdürüldü");
  return { ok: true, message: `${coin} sürdürüldü (governor)` };
}

export function listCoins(): Array<{ coin: string; binanceSym: string; role: string; isDefault: boolean; hasPosition: boolean; livePrice: number; isPaused: boolean; isProtected: boolean }> {
  return Object.keys(COIN_CFG).map(coin => ({
    coin,
    binanceSym:  COIN_CFG[coin].binanceSym,
    role:        COIN_CFG[coin].role,
    isDefault:   !!DEFAULT_COINS[coin],
    hasPosition: (state.coins[coin]?.position.qty ?? 0) > 0.00001,
    livePrice:   state.coins[coin]?.close ?? 0,
    isPaused:    state.pausedCoins.includes(coin),
    isProtected: PROTECTED_COINS.has(coin),
  }));
}

// ── Public API ────────────────────────────────────────────────────────────────
export function getSimpleBotState(): SimpleBotState {
  return {
    ...state,
    coins: Object.fromEntries(Object.keys(COIN_CFG).map(c => [c, { ...state.coins[c], position: { ...(state.coins[c]?.position ?? emptyPos()) } }])),
    orchestrator: getOrchestratorStatus(),
    effectiveSlotUsdt: _lastEffectiveSlot || undefined,
  };
}

export function startSimpleBot(): void {
  if (state.active) return;
  state.active = true;
  state.status = "RMSE başlatıldı — cüzdan senkronizasyonu…";
  void enableBnbFeePayment();
  // Startup priceHistory warmup: bot kapalıyken history stale olabilir.
  // İlk runCheck() öncesinde fresh fiyat + sinyal verisi sağlar.
  void runRmseSignalScan().catch(err => logger.warn({ err }, "startup signal warmup hatası"));
  void syncPositionsFromWallet()
    .then(r => logger.info(r, "startup sync tamamlandı"))
    .catch(err => logger.warn({ err }, "startup sync hatası"))
    .finally(() => {
      void initLastBuyPrices().then(() => {
        state.status = "RMSE aktif — piyasa taranıyor";
        void runCheck();
      });
    });
}

export function stopSimpleBot(): void {
  state.active = false;
  if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
  state.status = "Durduruldu";
}

// ── Bağımsız Health Snapshot ───────────────────────────────────────────────────
// Bot aktif olsun ya da olmasın her 30s çalışır
function refreshHealthSnapshot(): void {
  try {
    const orchDecision = getOrchestratorState().lastDecision;
    const apexSt       = getApexState();
    const orchSt       = getOrchestratorState();
    const breadthPct   = getCachedBreadthPct();
    const coins        = getActiveCoins();
    const greenCount   = coins.filter(c => state.coins[c]?.signal === "GREEN").length;
    const openPositions = Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > 0.000001).length;

    const liveChecks: BotHealthCheck[] = [
      {
        name:   "Bot Durumu",
        status: state.active ? "ok" : "blocking",
        reason: state.active ? "Bot çalışıyor" : "Bot durdurulmuş",
        value:  state.active ? "Aktif" : "Durduruldu",
      },
      {
        name:   "Orkestratör",
        status: orchDecision?.allowNewEntries !== false ? "ok" : "blocking",
        reason: orchDecision?.allowNewEntries !== false
          ? `${orchDecision?.scenario ?? "?"} — alım açık`
          : `${orchDecision?.scenario ?? "?"} — alım engellendi`,
        value:  orchDecision?.scenario ?? "?",
        eta:    orchDecision?.allowNewEntries === false && orchDecision?.scenario === "CHAOS"
          ? "Breadth %30+ bekliyor" : undefined,
      },
      {
        name:   "Piyasa Genişliği",
        status: breadthPct >= 25 ? "ok" : "blocking",
        reason: `Breadth %${breadthPct.toFixed(0)} ${breadthPct >= 25 ? "— yeterli" : "— çok zayıf (min %25)"}`,
        value:  `%${breadthPct.toFixed(0)}`,
        eta:    breadthPct < 25 ? "Piyasa toparlanması bekleniyor" : undefined,
      },
      {
        name:   "Sinyal Kalitesi",
        status: greenCount > 0 ? "ok" : "waiting",
        reason: greenCount > 0 ? `${greenCount} GREEN sinyal` : "0 GREEN sinyal — piyasa zayıf",
        value:  `${greenCount} GREEN`,
        eta:    greenCount === 0 ? "Bir sonraki scan'de tekrar" : undefined,
      },
      {
        name:   "Açık Pozisyonlar",
        status: openPositions < 4 ? "ok" : "blocking",
        reason: `${openPositions} pozisyon açık`,
        value:  `${openPositions} / 4`,
      },
      {
        name:   "APEX v2",
        status: apexSt.active ? "ok" : "warning",
        reason: apexSt.active
          ? `${apexSt.lastDecision?.selectedMode ?? "?"} modu`
          : "APEX pasif — kural bazlı mod",
        value:  apexSt.lastDecision?.selectedMode ?? "—",
      },
    ];
    updateBotHealth("live", liveChecks);

    const shadowBlocked = orchSt.shadowEnabled && orchDecision?.scenario === "CHAOS";
    const shadowChecks: BotHealthCheck[] = [
      {
        name:   "Shadow Orkestratör",
        status: shadowBlocked ? "blocking" : "ok",
        reason: shadowBlocked
          ? "CHAOS — shadow alım engellendi"
          : `${orchDecision?.scenario ?? "?"} — shadow alım açık`,
        value:  orchDecision?.scenario ?? "?",
      },
      {
        name:   "Piyasa Genişliği",
        status: breadthPct >= 25 ? "ok" : "waiting",
        reason: `Breadth %${breadthPct.toFixed(0)} — ${breadthPct >= 25 ? "işlem açık" : "zayıf, bekliyor"}`,
        value:  `%${breadthPct.toFixed(0)}`,
        eta:    breadthPct < 25 ? "Piyasa toparlanması bekleniyor" : undefined,
      },
      {
        name:   "Sinyal Kalitesi",
        status: greenCount > 0 ? "ok" : "waiting",
        reason: greenCount > 0 ? `${greenCount} GREEN sinyal mevcut` : "0 GREEN sinyal — bekleniyor",
        value:  `${greenCount} GREEN`,
        eta:    greenCount === 0 ? "Piyasanın toparlanması bekleniyor" : undefined,
      },
    ];
    updateBotHealth("shadow", shadowChecks);
  } catch { /* non-critical */ }
}

// İlk yükleme + 30s periyodik refresh
setTimeout(() => refreshHealthSnapshot(), 8_000);
setInterval(() => refreshHealthSnapshot(), 30_000);

export function forceCheck(): void {
  if (!state.active) { state.status = "Bot aktif değil"; return; }
  if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
  void runCheck();
}

export function updateSimpleBotConfig(cfg: Partial<SimpleBotConfig>): void {
  if (cfg.tradeSlotUsdt    !== undefined) state.tradeSlotUsdt    = Math.max(5, Math.min(10_000, cfg.tradeSlotUsdt));
  if (cfg.stopLossPct      !== undefined) state.stopLossPct      = Math.max(0, Math.min(20,     cfg.stopLossPct));
  if (cfg.holdThreshPct    !== undefined) state.holdThreshPct    = Math.max(0, Math.min(20,     cfg.holdThreshPct));
  if (cfg.takeProfitPct    !== undefined) state.takeProfitPct    = Math.max(0, Math.min(50,     cfg.takeProfitPct));
  if (cfg.autoProfitTarget !== undefined) state.autoProfitTarget = cfg.autoProfitTarget;
  if (cfg.pausedCoins      !== undefined) state.pausedCoins      = cfg.pausedCoins;
  if (cfg.trendRotation    !== undefined) state.trendRotation    = cfg.trendRotation;
  if (cfg.cooldownSec      !== undefined) state.cooldownSec      = Math.max(10, Math.min(600, cfg.cooldownSec));
  if (cfg.boostMode        !== undefined) { state.boostMode = cfg.boostMode; if (state.active && checkTimer) { clearTimeout(checkTimer); void runCheck(); } }
  if (cfg.nightMode            !== undefined) state.nightMode            = cfg.nightMode;
  if (cfg.maxDailyTrades       !== undefined) state.maxDailyTrades       = Math.max(0, cfg.maxDailyTrades);
  if (cfg.spreadCheckEnabled   !== undefined) state.spreadCheckEnabled   = cfg.spreadCheckEnabled;
  if (cfg.marketCrashProtection!== undefined) state.marketCrashProtection= cfg.marketCrashProtection;
  if (cfg.coinTp1Enabled       !== undefined) state.coinTp1Enabled       = cfg.coinTp1Enabled;
  if (cfg.coinTp1              !== undefined) {
    for (const [c, v] of Object.entries(cfg.coinTp1)) {
      if (!v) { delete state.coinTp1[c]; continue; }
      state.coinTp1[c] = Math.max(0.01, Math.min(20, v));
    }
  }
  if (cfg.coinMode !== undefined) {
    for (const [c, m] of Object.entries(cfg.coinMode)) {
      if (!m) { delete state.coinMode[c]; continue; }
      state.coinMode[c] = m as StrategyModeName;
    }
  }
  if (cfg.lotMode       !== undefined) state.lotMode       = cfg.lotMode;
  if (cfg.manualLotUsdt !== undefined) state.manualLotUsdt = Math.max(5, Math.min(10_000, cfg.manualLotUsdt));
  if (cfg.shadowSizeV23 !== undefined) { state.shadowSizeV23 = cfg.shadowSizeV23; setShadowSizeV23Mode(cfg.shadowSizeV23); }
  if (cfg.circuitBreaker !== undefined) {
    state.circuitBreaker.enabled         = cfg.circuitBreaker.enabled         ?? state.circuitBreaker.enabled;
    state.circuitBreaker.drawdownPct     = Math.max(1, Math.min(50, cfg.circuitBreaker.drawdownPct ?? state.circuitBreaker.drawdownPct));
    state.circuitBreaker.cooldownMinutes = Math.max(5, Math.min(1440, cfg.circuitBreaker.cooldownMinutes ?? state.circuitBreaker.cooldownMinutes));
  }
  persistSimpleBot();
}

export function resetCoinPosition(coin: string | "ALL"): void {
  const reset = (c: string) => {
    if (state.coins[c]) { state.coins[c].position = emptyPos(); state.coins[c].lastBuyPrice = 0; state.coins[c].holdLock = false; }
  };
  if (coin === "ALL") { Object.keys(COIN_CFG).forEach(reset); state.status = "Tüm pozisyonlar sıfırlandı"; }
  else { reset(coin); state.status = `${coin} pozisyonu sıfırlandı`; }
  persistSimpleBot();
}

export function resetCircuitBreaker(): void {
  state.circuitBreaker.triggered = false; state.circuitBreaker.triggeredAt = null;
  state.autoPausedCoins = []; state.status = "🟢 Circuit Breaker sıfırlandı";
  persistSimpleBot();
}

export function resumeCoin(coin: string | "ALL"): void {
  const reset = (c: string) => { if (state.coins[c]) { state.coins[c].coinPausedUntil = 0; state.coins[c].consecutiveLosses = 0; } };
  if (coin === "ALL") { Object.keys(COIN_CFG).forEach(reset); state.pausedCoins = []; state.autoPausedCoins = []; state.status = "🟢 Tüm coinler serbest"; }
  else { reset(coin); state.pausedCoins = state.pausedCoins.filter(c => c !== coin); state.status = `🟢 ${coin} serbest`; }
  persistSimpleBot();
}

export function getSimpleBotStats() {
  const openPositions = Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > 0.00001).length;
  return getStats(openPositions);
}

export function getRmseOpenSymbols(): string[] {
  return Object.keys(COIN_CFG).filter(c => (state.coins[c]?.position.qty ?? 0) > (COIN_CFG[c]?.minDustQty ?? 0)).map(c => `${c}/USDT`);
}

export function getCoinCfgKeys(): string[] {
  return Object.keys(COIN_CFG);
}

/**
 * Shadow engine için RMSE sinyal formatı.
 * Live bot ile aynı momentum sinyallerini kullanır:
 *   GREEN  → buy  (qualityScore 52 — minQ 48'i geçer)
 *   RED    → sell (flash crash / downtrend)
 *   AMBER  → hold (cooldown)
 *   UNKNOWN→ hold (yetersiz veri)
 */
export interface RmseShadowSignal {
  symbol:        string;
  signal:        "buy" | "sell" | "hold";
  currentPrice:  number;
  qualityScore:  number;
  dynamicSlPct:  number;
  dynamicTpPct:  number;
  reason:        string;
}
export function getRmseShadowSignals(): RmseShadowSignal[] {
  const results: RmseShadowSignal[] = [];
  for (const [coin, cs] of Object.entries(state.coins)) {
    if (!cs) continue;
    const price = cs.close > 0 ? cs.close : 0;
    if (price <= 0) continue;
    let signal:      "buy" | "sell" | "hold" = "hold";
    let qualityScore = 30;
    let reason       = "";
    switch (cs.signal) {
      case "GREEN":
        signal       = "buy";
        qualityScore = 52; // minQ 48'in üstünde — GREEN sinyaller alıma geçer
        reason       = `RMSE GREEN: momentum pozitif (${cs.lastEvent ?? "stabil"})`;
        break;
      case "RED":
        signal       = "sell";
        qualityScore = 0;
        reason       = `RMSE RED: ${cs.lastEvent ?? "flash crash/downtrend"}`;
        break;
      case "AMBER":
        signal       = "hold";
        qualityScore = 30;
        reason       = `RMSE AMBER: cooldown (${cs.lastEvent ?? "bekleme"})`;
        break;
      default:
        signal       = "hold";
        qualityScore = 20;
        reason       = "RMSE UNKNOWN: yetersiz fiyat geçmişi";
    }
    // RMSE scalp parametreleri: kısa SL/TP — live bot ile uyumlu
    results.push({
      symbol: `${coin}/USDT`, signal, currentPrice: price, qualityScore,
      dynamicSlPct: state.stopLossPct   ?? 3.0,
      dynamicTpPct: state.takeProfitPct ?? 1.5,
      reason,
    });
  }
  return results;
}

/**
 * Bot durdurulduğunda da çalışabilen hafif sinyal tarama döngüsü.
 * Shadow engine'in güncel RMSE sinyallerine ihtiyacı var — runCheck()
 * state.active=false olduğunda çalışmaz, bu fonksiyon onun yerine geçer.
 */
export async function runRmseSignalScan(): Promise<void> {
  const coins = getActiveCoins();
  const now   = Date.now();
  const results = await Promise.allSettled(
    coins.map(c => getPriceWithHigh(COIN_CFG[c]!.binanceSym))
  );
  for (let i = 0; i < coins.length; i++) {
    const coin = coins[i]!;
    const r    = results[i];
    if (r?.status !== "fulfilled") continue;
    const { price } = r.value;
    if (price <= 0) continue;
    const cs = state.coins[coin];
    if (!cs) continue;
    cs.close = price;
    if (!priceHistory[coin]) priceHistory[coin] = [];
    priceHistory[coin]!.push({ ts: now, price });
    if (priceHistory[coin]!.length > 30) priceHistory[coin] = priceHistory[coin]!.slice(-30);
    cs.signal = rmseSignal(coin, price);
  }
}

/** myTrades'ten FIFO ağırlıklı ortalama alış fiyatı hesapla */
async function fetchAvgEntryFromTrades(
  symbol: string, currentQty: number, key: string, sec: string
): Promise<number> {
  try {
    const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60_000;
    const ts2 = Date.now();
    const qs2 = `symbol=${symbol}&limit=500&startTime=${ninetyDaysAgo}&timestamp=${ts2}`;
    const sig2 = createHmac("sha256", sec).update(qs2).digest("hex");
    const tr = await fetch(
      `https://api.binance.com/api/v3/myTrades?${qs2}&signature=${sig2}`,
      { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) }
    );
    if (!tr.ok) return 0;
    const trades = await tr.json() as Array<{
      isBuyer: boolean; price: string; qty: string; quoteQty: string; time: number;
    }>;

    // Kronolojik sırala, FIFO ile kalan pozisyona düşen ağırlıklı ort. hesapla
    const sorted = [...trades].sort((a, b) => a.time - b.time);
    let netQty = 0, totalCost = 0;
    for (const t of sorted) {
      const q = parseFloat(t.qty), qv = parseFloat(t.quoteQty);
      if (t.isBuyer) { netQty += q; totalCost += qv; }
      else           { const ratio = Math.min(q / (netQty || 1), 1); totalCost -= totalCost * ratio; netQty = Math.max(0, netQty - q); }
    }
    if (netQty > 0.000001 && totalCost > 0) {
      const avg = totalCost / netQty;
      logger.info({ symbol, netQty: netQty.toFixed(6), avg: avg.toFixed(6), currentQty }, "syncWallet: FIFO avgEntry");
      return avg;
    }
    // FIFO sonuç yoksa: en son alış fiyatını kullan
    const lastBuy = [...sorted].reverse().find(t => t.isBuyer);
    if (lastBuy) return parseFloat(lastBuy.price);
  } catch (err) {
    logger.warn({ err, symbol }, "syncWallet: myTrades çekilemedi");
  }
  return 0;
}

export async function syncPositionsFromWallet(): Promise<Record<string, { synced: boolean; qty: number; avgEntry: number }>> {
  const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) throw new Error("API anahtarları eksik");
  const ts = Date.now(), qs = `timestamp=${ts}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");
  const r = await fetch(`https://api.binance.com/api/v3/account?${qs}&signature=${sig}`, { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`Binance hesap hatası: ${r.status}`);
  const d = (await r.json()) as { balances?: Array<{ asset: string; free: string; locked: string }> };
  const bals = d.balances ?? [];
  const getAmt = (asset: string) => { const b = bals.find(x => x.asset === asset); return parseFloat(b?.free ?? "0") + parseFloat(b?.locked ?? "0"); };
  const result: Record<string, { synced: boolean; qty: number; avgEntry: number }> = {};

  for (const coin of Object.keys(COIN_CFG)) {
    const { asset, minDustQty, binanceSym } = COIN_CFG[coin];
    const qty = getAmt(asset);
    ensureCoinState(coin);
    const cs = state.coins[coin];

    // Sync koşulları:
    // 1. Cüzdanda bakiye var ama bot pozisyon görmüyor
    // 2. Cüzdanda bakiye var, bot biliyor ama avgEntry = 0 (maliyet bilinmiyor)
    const walletHasBalance = qty > minDustQty;
    const botMissing  = cs.position.qty < minDustQty;
    const missingCost = cs.position.qty >= minDustQty && cs.position.avgEntry === 0;

    if (walletHasBalance && (botMissing || missingCost)) {
      const livePrice = await getPrice(binanceSym);

      // Önce disk'teki lastBuyPrice, sonra myTrades FIFO, son çare livePrice
      let avgEntry = cs.lastBuyPrice > 0 ? cs.lastBuyPrice : 0;
      if (avgEntry === 0) avgEntry = await fetchAvgEntryFromTrades(binanceSym, qty, key, sec);
      if (avgEntry === 0) { avgEntry = livePrice; logger.warn({ coin, livePrice }, "syncWallet: avgEntry bulunamadı, anlık fiyat kullanıldı"); }

      cs.position = {
        qty,
        avgEntry,
        totalCost: qty * avgEntry,
        buyCount: Math.max(cs.position.buyCount, 1),
        lots: [{ qty, entryPrice: avgEntry, ts: Date.now() }],
      };
      cs.lastBuyPrice = avgEntry;
      result[coin] = { synced: true, qty, avgEntry };
      logger.info({ coin, qty, avgEntry, livePrice, reason: botMissing ? "missing" : "no-cost" }, "syncWallet: pozisyon güncellendi");
    } else {
      result[coin] = { synced: false, qty, avgEntry: cs.position.avgEntry };
    }
  }
  persistSimpleBot();
  return result;
}

export function setPosition(coin: string, qty: number, avgEntry: number): void {
  ensureCoinState(coin);
  const cs = state.coins[coin];
  cs.position = { qty, avgEntry, totalCost: qty * avgEntry, buyCount: Math.max(cs.position.buyCount, 1), lots: qty > 0.00001 ? [{ qty, entryPrice: avgEntry, ts: Date.now() }] : [] };
  if (avgEntry > 0) cs.lastBuyPrice = avgEntry;
  persistSimpleBot();
}

export async function forceSellCoin(coin: string): Promise<{ ok: boolean; message: string }> {
  if ((state.coins[coin]?.position.qty ?? 0) < 0.00001) return { ok: false, message: `${coin} pozisyonu yok` };
  try { await executeSell(coin, "Manuel satış"); return { ok: true, message: state.status }; }
  catch (err) { return { ok: false, message: String(err) }; }
}

export async function forceBuyCoin(coin: string): Promise<{ ok: boolean; message: string }> {
  if (!COIN_CFG[coin]) return { ok: false, message: `${coin} listede yok` };
  if (state.pausedCoins.includes(coin)) return { ok: false, message: `${coin} duraklatılmış` };
  try {
    const slotAmt = state.lotMode === "manual" ? state.manualLotUsdt : state.tradeSlotUsdt;
    await executeBuy(coin, slotAmt);
    return { ok: true, message: state.status };
  } catch (err) { return { ok: false, message: String(err) }; }
}

export function getCoinModeMap(): Record<string, StrategyModeName> {
  return { ...state.coinMode };
}

export async function walletSellCoin(coin: string): Promise<{ ok: boolean; message: string }> {
  const key = process.env.EXCHANGE_API_KEY ?? "", sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return { ok: false, message: "API anahtarları eksik" };
  const ts = Date.now(), qs = `timestamp=${ts}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");
  let qty = 0, lockedQty = 0;
  try {
    const r = await fetch(`https://api.binance.com/api/v3/account?${qs}&signature=${sig}`, { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) });
    if (!r.ok) return { ok: false, message: `Binance hesap hatası: ${r.status}` };
    const d = (await r.json()) as { balances?: Array<{ asset: string; free: string; locked: string }> };
    const asset = COIN_CFG[coin]?.asset ?? coin;
    const entry = (d.balances ?? []).find(x => x.asset === asset);
    qty       = parseFloat(entry?.free   ?? "0");
    lockedQty = parseFloat(entry?.locked ?? "0");
  } catch (err) { return { ok: false, message: String(err) }; }
  if (qty < 0.00001) {
    // Kilitli bakiye varsa — Earn/Staking/Locked
    if (lockedQty > 0.00001) {
      const livePrice = state.coins[coin]?.close ?? 0;
      const lockedVal = lockedQty * livePrice;
      return { ok: false, message: `${coin} Spot'ta yok; ${lockedQty.toFixed(6)} ${coin}${lockedVal > 0 ? ` (~$${lockedVal.toFixed(2)})` : ""} kilitli — Binance uygulamasında Earn/Staking → Spot transfer yapın` };
    }
    // Gerçekten bakiye yok → phantom pozisyonu temizle
    if (state.coins[coin]) {
      state.coins[coin].position = emptyPos();
      state.coins[coin].lastBuyPrice = 0;
      persistSimpleBot();
    }
    return { ok: false, message: `Binance'da ${coin} bakiyesi yok — pozisyon sıfırlandı` };
  }
  const res = await manualOrder({ side: "SELL", symbol: `${coin}/USDT`, amountBase: qty });
  if (!res.ok) return { ok: false, message: res.message };
  const price = res.price ?? 0;
  const proceeds = res.cost ?? (qty * price);
  const pnl = (state.coins[coin]?.position.totalCost ?? 0) > 0 ? proceeds - state.coins[coin].position.totalCost : 0;
  state.profitPool = Math.round((state.profitPool + pnl) * 100) / 100;
  state.status = `💰 ${coin} cüzdandan satıldı @ $${price.toFixed(4)}`;
  if (state.coins[coin]) { state.coins[coin].position = emptyPos(); state.coins[coin].lastBuyPrice = 0; state.coins[coin].lastSellAt = Date.now(); }
  persistSimpleBot();
  return { ok: true, message: state.status };
}

export async function emergencyCloseAllSimpleBot(): Promise<{ closed: string[]; skipped: string[]; errors: string[] }> {
  const coins = getActiveCoins();
  const closed: string[] = [], skipped: string[] = [], errors: string[] = [];
  for (const coin of coins) {
    if ((state.coins[coin]?.position.qty ?? 0) < 0.00001) { skipped.push(coin); continue; }
    try {
      const r = await forceSellCoin(coin);
      if (r.ok) { closed.push(coin); continue; }
      const wr = await walletSellCoin(coin);
      if (wr.ok) closed.push(coin);
      else errors.push(`${coin}: ${wr.message}`);
    } catch (err) { errors.push(`${coin}: ${String(err)}`); }
  }
  logger.warn({ closed, errors }, "RMSE: emergency close all");
  return { closed, skipped, errors };
}

export async function fixDustPositions(): Promise<{ fixed: string[]; failed: string[]; skipped: string[] }> {
  const coins   = getActiveCoins();
  const fixed:   string[] = [];
  const failed:  string[] = [];
  const skipped: string[] = [];

  let usdt = await getUsdtBalance();

  for (const coin of coins) {
    const cs  = state.coins[coin], pos = cs?.position;
    if (!pos || pos.qty < 0.000001 || pos.avgEntry <= 0) continue;

    const livePrice = cs.close > 0 ? cs.close : pos.avgEntry;
    const estValue  = pos.qty * livePrice;
    const minNot    = COIN_CFG[coin]?.minNotional ?? 6;

    if (estValue > 0.01 && estValue < minNot) {
      // Sadece farkı ekle — tüm pozisyonu değil
      const needed = minNot - estValue + 0.1; // $0.1 güvenlik payı

      if (usdt < needed) {
        skipped.push(`${coin} (USDT yetersiz: $${usdt.toFixed(2)} < $${needed.toFixed(2)})`);
        continue;
      }

      try {
        logger.info({ coin, estValue, needed }, "fixDust: minimum fark ekleniyor");
        await executeBuy(coin, needed);
        usdt -= needed;

        // 1sn bekle fiyat güncelle, hemen sat
        await new Promise(r => setTimeout(r, 1_000));
        await executeSell(coin, `🔧 Dust fix: ${coin}`);
        fixed.push(`${coin} +$${needed.toFixed(2)} → satıldı`);
      } catch (err) {
        failed.push(`${coin}: ${String(err).slice(0, 50)}`);
        logger.warn({ coin, err: String(err) }, "fixDust: buy/sell hatası");
      }
    }
  }

  return { fixed, failed, skipped };
}

export async function holdLockDiag(): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const coin of Object.keys(COIN_CFG)) {
    const cs = state.coins[coin], pos = cs?.position;
    let livePrice = cs?.close ?? 0;
    try { livePrice = await getPrice(COIN_CFG[coin].binanceSym); } catch { /* silent */ }
    results[coin] = { hasPosition: (pos?.qty ?? 0) > 0.00001, qty: pos?.qty ?? 0, avgEntry: pos?.avgEntry ?? 0, livePrice, lastEvent: cs?.lastEvent ?? "UNKNOWN", cooldownRemainSec: (cs?.lastSellAt ?? 0) > 0 ? Math.max(0, Math.ceil((state.cooldownSec * 1_000 - (Date.now() - cs.lastSellAt)) / 1_000)) : 0, holdLock: false, faz: "RMSE — Hold Lock yok" };
  }
  return { timestamp: new Date().toISOString(), botActive: state.active, engine: "RMSE v2", orchestrator: orchStatus, coins: results };
}

function calcRsi(prices: number[], period = 14): number {
  if (prices.length < period + 1) return 50;
  const slice = prices.slice(-(period + 1));
  let gains = 0, losses = 0;
  for (let i = 1; i < slice.length; i++) {
    const diff = slice[i]! - slice[i - 1]!;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const avgG = gains / period, avgL = losses / period;
  if (avgL === 0) return 100;
  return Math.round(100 - (100 / (1 + avgG / avgL)));
}

function calcSma(prices: number[], period: number): number {
  if (prices.length < period) return 0;
  const s = prices.slice(-period);
  return s.reduce((a, b) => a + b, 0) / s.length;
}

export async function diagnose() {
  const now = Date.now(), allCoins = Object.keys(COIN_CFG);
  let usdt = 0;
  try { usdt = await getUsdtBalance(); } catch { /* silent */ }
  const cb = state.circuitBreaker;
  const cbBlocked = cb.triggered && cb.triggeredAt ? (now - new Date(cb.triggeredAt).getTime()) < cb.cooldownMinutes * 60_000 : false;
  const t2 = tp2(), mStop = microStop();
  const coinDiags = [];
  for (const coin of allCoins) {
    const t1 = tp1(coin), cs = state.coins[coin], pos = cs?.position;
    const hasPos = (pos?.qty ?? 0) > 0.00001;
    let livePrice = cs?.close ?? 0;
    try { livePrice = await getPrice(COIN_CFG[coin].binanceSym); } catch { /* silent */ }
    const profitPct = hasPos && (pos?.avgEntry ?? 0) > 0 ? ((livePrice - pos!.avgEntry) / pos!.avgEntry) * 100 : 0;
    const isManualPaused = state.pausedCoins.includes(coin);
    const cooldownRemain = (cs?.lastSellAt ?? 0) > 0 ? Math.max(0, Math.ceil((state.cooldownSec * 1_000 - (now - cs.lastSellAt)) / 1_000)) : 0;
    const prices = (priceHistory[coin] ?? []).map(p => p.price);
    const rsiVal    = calcRsi(prices, 14);
    const rsi15mVal = calcRsi(prices, 6);
    const sma20Val  = calcSma(prices, 20);
    const sma50Val  = calcSma(prices, 50);
    const sellBlockers: string[] = [];
    if (!hasPos) sellBlockers.push("Pozisyon yok");
    else if (profitPct < t1 && profitPct > -mStop) sellBlockers.push(`TP1 eşiği dolmadı (+%${t1} gerekli, şu an ${profitPct.toFixed(2)}%). Stop: -%${mStop}`);
    const buyBlockers: string[] = [];
    if (!state.active) buyBlockers.push("Bot aktif değil");
    if (cbBlocked) buyBlockers.push("Circuit Breaker");
    if (orchBlocked()) buyBlockers.push(`Orchestrator: ${orchStatus.mode}`);
    if (isManualPaused) buyBlockers.push("Duraklatıldı");
    if (hasPos) buyBlockers.push("Pozisyon açık");
    if (cooldownRemain > 0) buyBlockers.push(`Cooldown: ${cooldownRemain}s`);
    coinDiags.push({
      coin, ts: now, livePrice, avgEntry: pos?.avgEntry ?? 0, qty: pos?.qty ?? 0, buyCount: pos?.buyCount ?? 0,
      profitPct: Math.round(profitPct * 100) / 100, inProfit: hasPos && livePrice > (pos!.avgEntry ?? 0) * 1.002,
      signal: cs?.signal ?? "UNKNOWN", rsi: rsiVal, sma20: sma20Val, sma50: sma50Val, rsi15m: rsi15mVal,
      holdLock: false, holdLockPhase: null, holdLockRemainMin: 0,
      isManualPaused, isAutoPaused: false, cbBlocked, sellBlockers, buyBlockers,
      sellTriggerAt: hasPos && (pos?.avgEntry ?? 0) > 0 ? `$${(pos!.avgEntry * (1 + t1 / 100)).toFixed(4)} (TP1) / $${(pos!.avgEntry * (1 + t2 / 100)).toFixed(4)} (TP2)` : null,
      verdict: !hasPos ? (buyBlockers.length === 0 ? "✅ Alım yapılabilir" : `⛔ ${buyBlockers[0]}`) : sellBlockers.length === 0 ? "✅ TP bekleniyor" : `🚫 ${sellBlockers[0]}`,
      negTicks: cs?.negTicks ?? 0, posTicks: cs?.posTicks ?? 0, lastEvent: cs?.lastEvent ?? "UNKNOWN", cooldownRemainSec: cooldownRemain,
      raw: { livePrice, profitPct: `${profitPct.toFixed(3)}%`, signal: cs?.signal, priceHistory: (priceHistory[coin] ?? []).slice(-5) },
    });
  }
  const posCoins = coinDiags.filter(d => d.qty > 0.00001);
  const blockedSells = posCoins.filter(d => d.sellBlockers.length > 1 || (d.sellBlockers.length === 1 && !d.sellBlockers[0].startsWith("Pozisyon yok")));
  let systemVerdict = !state.active ? "⛔ Bot aktif değil" : cbBlocked ? "⛔ Circuit Breaker" : orchStatus.mode === "HALTED" ? `🟡 Orchestrator HALTED: ${orchStatus.reason}` : posCoins.length === 0 ? "💤 Fırsat bekleniyor" : blockedSells.length > 0 ? `🚫 ${blockedSells.length} coin satamıyor` : "✅ TP bekleniyor";
  return { ts: now, iso: new Date(now).toISOString(), active: state.active, usdt: Math.round(usdt * 100) / 100, boostMode: state.boostMode, takeProfitPct: state.takeProfitPct, autoProfitTarget: state.autoProfitTarget, stopLossPct: state.stopLossPct, holdThreshPct: state.holdThreshPct, tradeSlotUsdt: state.tradeSlotUsdt, trendRotation: state.trendRotation, cooldownSec: state.cooldownSec, pausedCoins: state.pausedCoins, autoPausedCoins: state.autoPausedCoins, lastCheckAt: state.lastCheckAt, circuitBreaker: { enabled: cb.enabled, triggered: cb.triggered, triggeredAt: cb.triggeredAt, drawdownPct: cb.drawdownPct, cooldownMinutes: cb.cooldownMinutes, blocked: cbBlocked }, coins: coinDiags, systemVerdict, engine: "RMSE v2", tp1Pct: tp1(), tp2Pct: t2, microStopPct: mStop, orchestrator: orchStatus };
}

function orchBlocked(): boolean { return orchStatus.mode === "HALTED"; }

// ── Binance Live Trade History ─────────────────────────────────────────────────
export interface BinanceLiveTrade {
  id:        string;
  coin:      string;
  symbol:    string;
  side:      "buy" | "sell";
  price:     number;
  qty:       number;
  cost:      number;
  timestamp: string;
}

export async function fetchBinanceLiveTrades(limit = 50): Promise<BinanceLiveTrade[]> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return [];

  const coins = Object.keys(COIN_CFG);

  const results = await Promise.allSettled(coins.map(async (coin) => {
    const symbol = COIN_CFG[coin].binanceSym;
    const ts = Date.now();
    const qs = `symbol=${symbol}&limit=50&timestamp=${ts}`;
    const sig = createHmac("sha256", sec).update(qs).digest("hex");
    const r = await fetch(`https://api.binance.com/api/v3/myTrades?${qs}&signature=${sig}`, {
      headers: { "X-MBX-APIKEY": key },
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) return [] as BinanceLiveTrade[];
    const data = (await r.json()) as Array<{
      id: number; symbol: string; isBuyer: boolean;
      price: string; qty: string; quoteQty: string; time: number;
    }>;
    return data.map(t => ({
      id:        `${coin}-${t.id}`,
      coin,
      symbol:    t.symbol,
      side:      (t.isBuyer ? "buy" : "sell") as "buy" | "sell",
      price:     parseFloat(t.price),
      qty:       parseFloat(t.qty),
      cost:      parseFloat(t.quoteQty),
      timestamp: new Date(t.time).toISOString(),
    }));
  }));

  const all: BinanceLiveTrade[] = results
    .filter(r => r.status === "fulfilled")
    .flatMap(r => (r as PromiseFulfilledResult<BinanceLiveTrade[]>).value);

  all.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return all.slice(0, limit);
}

// ── Binance myTrades — tek sembol, zaman aralıklı ─────────────────────────────
export async function fetchBinanceTradesBySymbol(
  symbol: string,
  startTime: number | null,
  endTime: number | null,
): Promise<Array<{
  id: number; symbol: string; orderId: number;
  price: string; qty: string; quoteQty: string;
  commission: string; commissionAsset: string;
  time: number; isBuyer: boolean;
}>> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return [];

  const ts = Date.now();
  let qs = `symbol=${symbol.toUpperCase()}&limit=500&timestamp=${ts}`;
  if (startTime) qs += `&startTime=${startTime}`;
  if (endTime)   qs += `&endTime=${endTime}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");

  const r = await fetch(`https://api.binance.com/api/v3/myTrades?${qs}&signature=${sig}`, {
    headers: { "X-MBX-APIKEY": key },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return [];
  return r.json() as Promise<Array<{
    id: number; symbol: string; orderId: number;
    price: string; qty: string; quoteQty: string;
    commission: string; commissionAsset: string;
    time: number; isBuyer: boolean;
  }>>;
}

// ── Dinamik Wallet Bakiye (tüm COIN_CFG coinleri) ─────────────────────────────
// ── Binance Gerçek PnL Audit (myTrades FIFO) ──────────────────────────────────
export interface BinanceCoinPnl {
  coin: string; realizedPnl: number;
  buyUsdt: number; sellUsdt: number;
  buyCount: number; sellCount: number;
}
export interface BinancePnlAudit {
  totalRealizedPnl: number;
  totalBuyUsdt: number;
  totalSellUsdt: number;
  totalBuyTrades: number;
  totalSellTrades: number;
  coins: BinanceCoinPnl[];
  periodDays: number;
  fromTs: number;
  toTs: number;
  lastTradeAt?: number;
}

export async function getBinancePnlAudit(days = 30): Promise<BinancePnlAudit> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET ?? "";
  const coins = Object.keys(COIN_CFG);
  const fromTs = Date.now() - days * 24 * 60 * 60_000;
  const toTs   = Date.now();

  const result: BinancePnlAudit = {
    totalRealizedPnl: 0, totalBuyUsdt: 0, totalSellUsdt: 0,
    totalBuyTrades: 0,   totalSellTrades: 0,
    coins: [], periodDays: days, fromTs, toTs,
  };
  if (!key || !sec) return result;

  let globalLastTradeAt = 0;

  const coinResults = await Promise.allSettled(coins.map(async (coin) => {
    const symbol = COIN_CFG[coin]!.binanceSym;
    const ts = Date.now();
    const qs = `symbol=${symbol}&limit=500&startTime=${fromTs}&timestamp=${ts}`;
    const sig = createHmac("sha256", sec).update(qs).digest("hex");
    const r = await fetch(`https://api.binance.com/api/v3/myTrades?${qs}&signature=${sig}`, {
      headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) return null;
    const trades = (await r.json()) as Array<{
      isBuyer: boolean; price: string; qty: string; quoteQty: string; time: number;
    }>;

    // FIFO PnL
    const buyQueue: Array<{ qty: number; price: number }> = [];
    let realizedPnl = 0, buyUsdt = 0, sellUsdt = 0, buyCount = 0, sellCount = 0;
    let coinLastTradeAt = 0;

    for (const t of [...trades].sort((a, b) => a.time - b.time)) {
      if (t.time > coinLastTradeAt) coinLastTradeAt = t.time;
      if (t.isBuyer) {
        buyQueue.push({ qty: parseFloat(t.qty), price: parseFloat(t.price) });
        buyUsdt += parseFloat(t.quoteQty); buyCount++;
      } else {
        let remaining = parseFloat(t.qty);
        const sellPrice = parseFloat(t.price);
        sellUsdt += parseFloat(t.quoteQty); sellCount++;
        while (remaining > 0.00000001 && buyQueue.length > 0) {
          const front = buyQueue[0]!;
          const matched = Math.min(remaining, front.qty);
          realizedPnl += matched * sellPrice - matched * front.price;
          remaining -= matched; front.qty -= matched;
          if (front.qty < 0.00000001) buyQueue.shift();
        }
      }
    }
    if (coinLastTradeAt > globalLastTradeAt) globalLastTradeAt = coinLastTradeAt;
    return {
      coin,
      realizedPnl: Math.round(realizedPnl * 100) / 100,
      buyUsdt:     Math.round(buyUsdt     * 100) / 100,
      sellUsdt:    Math.round(sellUsdt    * 100) / 100,
      buyCount, sellCount,
    };
  }));

  for (const r of coinResults) {
    if (r.status === "fulfilled" && r.value) {
      const c = r.value;
      result.coins.push(c);
      result.totalRealizedPnl += c.realizedPnl;
      result.totalBuyUsdt     += c.buyUsdt;
      result.totalSellUsdt    += c.sellUsdt;
      result.totalBuyTrades   += c.buyCount;
      result.totalSellTrades  += c.sellCount;
    }
  }

  result.totalRealizedPnl = Math.round(result.totalRealizedPnl * 100) / 100;
  result.totalBuyUsdt     = Math.round(result.totalBuyUsdt     * 100) / 100;
  result.totalSellUsdt    = Math.round(result.totalSellUsdt    * 100) / 100;
  result.coins.sort((a, b) => Math.abs(b.realizedPnl) - Math.abs(a.realizedPnl));
  if (globalLastTradeAt > 0) result.lastTradeAt = globalLastTradeAt;
  return result;
}

// ── Binance → ClosedTrade Import (ML eğitim verisi) ──────────────────────────

export interface BinanceImportResult {
  fetched: number;
  added:   number;
  skipped: number;
  total:   number;
  coins:   number;
  days:    number;
}

export async function importBinanceTradesAsClosedTrades(days = 90): Promise<BinanceImportResult> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET ?? "";
  if (!key || !sec) return { fetched: 0, added: 0, skipped: 0, total: 0, coins: 0, days };

  const coins  = Object.keys(COIN_CFG);
  const fromTs = Date.now() - days * 24 * 60 * 60_000;

  const allResults = await Promise.allSettled(coins.map(async (coin) => {
    const symbol = COIN_CFG[coin]!.binanceSym;
    const ts  = Date.now();
    const qs  = `symbol=${symbol}&limit=1000&startTime=${fromTs}&timestamp=${ts}`;
    const sig = createHmac("sha256", sec).update(qs).digest("hex");
    const r   = await fetch(`https://api.binance.com/api/v3/myTrades?${qs}&signature=${sig}`, {
      headers: { "X-MBX-APIKEY": key },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return [] as ClosedTrade[];

    const raw = (await r.json()) as Array<{
      id: number; orderId: number; symbol: string;
      isBuyer: boolean; price: string; qty: string; quoteQty: string; time: number;
    }>;

    const sorted = [...raw].sort((a, b) => a.time - b.time);
    const buyQueue: Array<{ qty: number; price: number; time: number; orderId: number }> = [];
    const closedTrades: ClosedTrade[] = [];

    for (const t of sorted) {
      const price = parseFloat(t.price);
      const qty   = parseFloat(t.qty);

      if (t.isBuyer) {
        buyQueue.push({ qty, price, time: t.time, orderId: t.orderId });
      } else {
        let remaining = qty;
        while (remaining > 0.000001 && buyQueue.length > 0) {
          const buy     = buyQueue[0]!;
          const matched = Math.min(remaining, buy.qty);
          const pnlUsdt = (price - buy.price) * matched;
          const pnlPct  = ((price - buy.price) / buy.price) * 100;

          closedTrades.push({
            id:            `binance-${symbol}-${buy.orderId}-${t.orderId}`,
            symbol,
            buyPrice:      buy.price,
            sellPrice:     price,
            amount:        matched,
            costUsdt:      buy.price * matched,
            proceedsUsdt:  price     * matched,
            pnlUsdt,
            pnlPct,
            buyTimestamp:  new Date(buy.time).toISOString(),
            sellTimestamp: new Date(t.time).toISOString(),
            holdTimeMs:    t.time - buy.time,
            regime:        "neutral",
            exitReason:    "binance-import",
            qualityScore:  50,
          });

          remaining -= matched;
          buy.qty   -= matched;
          if (buy.qty < 0.000001) buyQueue.shift();
        }
      }
    }
    return closedTrades;
  }));

  const newTrades: ClosedTrade[] = allResults
    .filter(r => r.status === "fulfilled")
    .flatMap(r => (r as PromiseFulfilledResult<ClosedTrade[]>).value);

  const TRADES_PATH = join(DATA_DIR, "closed-trades.json");
  let existing: ClosedTrade[] = [];
  try { existing = JSON.parse(readFileSync(TRADES_PATH, "utf-8")) as ClosedTrade[]; }
  catch { existing = []; }

  const existingIds = new Set(existing.map(t => t.id));
  const toAdd       = newTrades.filter(t => !existingIds.has(t.id));
  const merged      = [...existing, ...toAdd];

  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(TRADES_PATH, JSON.stringify(merged, null, 2));

  logger.info(
    { fetched: newTrades.length, added: toAdd.length, total: merged.length },
    "binance-import: closed-trades.json güncellendi",
  );

  return {
    fetched: newTrades.length,
    added:   toAdd.length,
    skipped: newTrades.length - toAdd.length,
    total:   merged.length,
    coins:   coins.length,
    days,
  };
}

export interface WalletCoin {
  coin: string; role: string;
  qty: number; price: number; valueUsdt: number;
  avgEntry: number; hasPosition: boolean;
}

export async function getWalletBalances(): Promise<WalletCoin[]> {
  const key   = process.env.EXCHANGE_API_KEY ?? "";
  const sec   = process.env.EXCHANGE_SECRET   ?? "";
  const coins = Object.keys(COIN_CFG);

  // Tek API çağrısıyla tüm bakiyeleri al (bot'un trade'de kullandığı aynı endpoint)
  let binBal: Record<string, number> = {};
  if (key && sec) {
    try {
      const ts  = Date.now(), qs = `timestamp=${ts}`;
      const sig = createHmac("sha256", sec).update(qs).digest("hex");
      const r   = await fetch(
        `https://api.binance.com/api/v3/account?${qs}&signature=${sig}`,
        { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) }
      );
      if (r.ok) {
        const d = (await r.json()) as { balances?: Array<{ asset: string; free: string; locked: string }> };
        for (const b of d.balances ?? []) binBal[b.asset] = parseFloat(b.free) + parseFloat(b.locked);
      }
    } catch { /* silent */ }
  }

  // BTC + tüm coin fiyatlarını paralel çek
  const allSymbols = ["BTCUSDT", ...coins.map(c => COIN_CFG[c]!.binanceSym)];
  const priceResults = await Promise.allSettled(
    allSymbols.map(sym => fetch(
      `https://api.binance.com/api/v3/ticker/price?symbol=${sym}`,
      { signal: AbortSignal.timeout(3_000) }
    ).then(r => r.json() as Promise<{ price: string }>))
  );

  const px = (i: number): number =>
    priceResults[i]?.status === "fulfilled"
      ? parseFloat((priceResults[i] as PromiseFulfilledResult<{ price: string }>).value.price || "0")
      : 0;

  const btcPrice = px(0);
  const usdtQty  = binBal["USDT"] ?? 0;
  const btcQty   = binBal["BTC"]  ?? 0;

  // USDT ve BTC her zaman ilk sırada döner
  const stables: WalletCoin[] = [
    { coin: "USDT", role: "stable", qty: usdtQty, price: 1,        valueUsdt: usdtQty,          avgEntry: 0, hasPosition: false },
    { coin: "BTC",  role: "master", qty: btcQty,  price: btcPrice, valueUsdt: btcQty * btcPrice, avgEntry: 0, hasPosition: false },
  ];

  const altCoins: WalletCoin[] = coins.map((coin, i) => {
    const qty   = binBal[coin] ?? 0;
    const price = px(i + 1); // 0 = BTC, +1 offset
    const pos   = state.coins[coin]?.position;
    return {
      coin, role: COIN_CFG[coin]!.role,
      qty, price, valueUsdt: qty * price,
      avgEntry:    pos?.avgEntry ?? 0,
      hasPosition: (pos?.qty ?? 0) > 0.00001,
    };
  });

  return [...stables, ...altCoins];
}
