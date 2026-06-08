import * as ccxt from "ccxt";
import { logger } from "./logger";
import { randomUUID, createHmac } from "crypto";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import {
  analyzeSymbol, scanAllMarkets, scanActiveMarkets, getBtcGlobalFilter,
  SUPPORTED_SYMBOLS, BINANCE_SYMBOLS,
  type MarketFilter,
} from "./strategy-engine";
import { recordTrade } from "./analytics-engine";
import { getMarketBreadth, type BreadthResult } from "./breadth-engine";
import { getMarketRegime, type RegimeResult } from "./market-regime-engine";
import { getVolatilityRegime, type VolatilityResult } from "./volatility-engine";
import { checkCorrelation, checkGroupExposure } from "./correlation-engine";
import { decide, computeVolatilityStress, computeRiskScore } from "./decision-engine";
import { sendAlert } from "./notifier";
import { updateAdaptiveEngine, getAdaptiveState, resetAdaptiveEngine } from "./adaptiveFilterEngine";
import {
  requestCautionApproval,
  hasPendingFor,
  popApproved,
} from "./caution-approval";
import { recordExecuted, recordRejected, resolveMissedOpportunities, addCapturedWinPnl, type MovData } from "./utilization-tracker";
import {
  shadowEngineBuy, shadowEngineSell, shadowEnginePartialSell,
  updateShadowEnginePrices, checkShadowEngineExits, isShadowEngineActive,
  shadowEngineEvaluate, getShadowEngineTotalValue, getShadowAvgEntry,
  startShadowEngine as startRealShadowEngine,
  stopShadowEngine  as stopRealShadowEngine,
  resetShadowEngine as resetRealShadowEngine,
  setShadowEngineRegime,
  applyShadowCoinList,
} from "./shadow-engine.js";
import { getRmseOpenSymbols, getCoinCfgKeys } from "./simple-bot";
import { getOrchestratorState, getChaosInfo, getShadowChaosAllow, getLiveChaosAllow, getActiveMarketContext } from "./orchestrator.js";
import { getRsTopN, getMinQuality } from "./strategy-selector.js";
import { getEffectiveLiveMode, getEffectiveShadowMode } from "./strategy-mode.js";
import { isBuyAllowed, acquireCoinMutex, releaseCoinMutex } from "./trading-lock.js";

const CHECK_INTERVAL_MS   = 2 * 60_000;
const THRESHOLD_INTERVAL_MS = 60_000;

// (capturedWinRunning replaced by addCapturedWinPnl — regime-aware delta tracking)

// ── Risk constants ─────────────────────────────────────────────────────────────
const FALLBACK_STOP_LOSS_PCT  = 4;    // used if ATR unavailable
const FALLBACK_TAKE_PROFIT_PCT = 8;
const COOLDOWN_MS             = 30 * 60_000;

// ── Dinamik Sepet Sistemi ──────────────────────────────────────────────────────
// Sermaye büyüklüğüne göre slot sayısı ve slot başına alım miktarı hesaplar.
// Live ve shadow ayrı sermaye üzerinden bağımsız olarak hesaplar.
//
//  < $50   → 2 slot,  sermaye / 2
//  $50-100 → 3 slot,  sermaye / 3
//  $100-200→ 5 slot,  sermaye / 5
//  $200-500→ 8 slot,  sermaye / 8
//  $500+   → 10 slot, sermaye / 10

export function computeDynamicSlots(capital: number): { slots: number; amountPerSlot: number } {
  const slots =
    capital <  100 ? 2  :
    capital <  200 ? 3  :
    capital <  500 ? 5  :
    capital < 1000 ? 8  : 10;
  // %20 rezerv düşülmüş sermaye üzerinden hesapla
  const available     = capital * 0.80;
  const amountPerSlot = available > 0 ? available / slots : 5;
  return { slots, amountPerSlot };
}

// ── Giriş Kalitesi: Relative Strength + Momentum Tamponu ─────────────────────
// runAutoStrategy() her ~2dk çalışır → her cycle'da fiyat kaydedilir.
// RS filtresi : son 7 kayıt (≈14dk) üzerinden en güçlü N coin alım yapabilir.
// Momentum    : son 3 tick ARTAN  VE  son 6 tick ARTAN → sinyal geçer.
//
// Startup grace: ilk 7 cycle dolana kadar RS filtresi atlanır (veri yok).
// Momentum için de 7 veri noktası beklenir; eksikse buy bloklanır (bekle).

const signalPriceBuffer: Record<string, number[]> = {};
const SIGNAL_BUF_MAX = 12;   // 12 × 2dk ≈ 24dk geçmiş
// RS_TOP_N artık dinamik — getRsTopN() ile her scan'de hesaplanır

// Scan özeti — son tarama sonuçları (API/panel için)
export interface CoinScanEntry {
  symbol:     string;
  signal:     "buy" | "hold" | "sell";
  qualScore:  number;
  rsOk:       boolean | null;    // null = buy adayı değil
  momOk:      boolean | null;
  mrOk:       boolean | null;
  filterPass: boolean;
  blocked:    string | null;     // "RS" | "Mom" | "MR" | null
}
let lastScanSummary: CoinScanEntry[] = [];
export function getLastScanSummary(): CoinScanEntry[] { return [...lastScanSummary]; }
export function getMonitoredCoinList(): CoinScanEntry[] {
  const scanMap = new Map(lastScanSummary.map(e => [e.symbol, e]));
  return SUPPORTED_SYMBOLS.map(sym => scanMap.get(sym) ?? {
    symbol: sym, signal: "hold" as const, qualScore: 0,
    rsOk: null, momOk: null, mrOk: null,
    filterPass: false, blocked: null,
  });
}

export function updateSignalBuffer(symbol: string, price: number): void {
  if (!signalPriceBuffer[symbol]) signalPriceBuffer[symbol] = [];
  signalPriceBuffer[symbol]!.push(price);
  if (signalPriceBuffer[symbol]!.length > SIGNAL_BUF_MAX) signalPriceBuffer[symbol]!.shift();
}

// Son 7 kayıt (~14dk) kümülatif değişim yüzdesi — RS filtresi için
export function getRS15m(symbol: string): number | null {
  const buf = signalPriceBuffer[symbol] ?? [];
  if (buf.length < 7) return null;
  const oldest  = buf[buf.length - 7]!;
  const current = buf[buf.length - 1]!;
  return oldest > 0 ? ((current - oldest) / oldest) * 100 : null;
}

// Son n ardışık adımın hepsinin artan olup olmadığı (momentum)
export function checkTickMomentum(symbol: string, n: number): boolean {
  const buf = signalPriceBuffer[symbol] ?? [];
  if (buf.length < n + 1) return false;
  const slice = buf.slice(-(n + 1));
  for (let i = 1; i < slice.length; i++) {
    if ((slice[i] ?? 0) <= (slice[i - 1] ?? 0)) return false;
  }
  return true;
}

// Bir symbol için her iki momentum koşulunu kontrol eder
export function passesMomentum(symbol: string): boolean {
  return checkTickMomentum(symbol, 3) && checkTickMomentum(symbol, 6);
}

// Kısa vadeli EMA hesabı — mean reversion sinyal için
function getPriceBufferEma(symbol: string, period: number): number | null {
  const buf = signalPriceBuffer[symbol] ?? [];
  if (buf.length < period) return null;
  const slice = buf.slice(-period);
  const k = 2 / (period + 1);
  let ema = slice[0]!;
  for (let i = 1; i < slice.length; i++) ema = slice[i]! * k + ema * (1 - k);
  return ema;
}

// Mean reversion giriş sinyali: fiyat kısa vadeli EMA'nın altında → dip bölgesi
// Yalnızca MEAN_REVERSION modu aktifken filtre olarak uygulanır.
export function meanReversionSignal(symbol: string): boolean {
  const buf = signalPriceBuffer[symbol] ?? [];
  if (buf.length < 8) return true;   // startup grace — yeterli veri yok
  const period = Math.min(10, buf.length);
  const ema = getPriceBufferEma(symbol, period);
  if (ema === null) return true;
  const current = buf[buf.length - 1]!;
  return current < ema * 0.998;      // fiyat EMA'nın en az %0.2 altında = oversold
}

// ── Per-Mod Parametre Varsayılanları (Ayarlar paneli) ─────────────────────────
export const MODE_PARAM_DEFAULTS: Record<string, { amountUsdt: number; dipPct: number; takeProfitPct: number; stopLossPct: number; cooldownMinutes: number; maxPerDay: number }> = {
  TURBO:        { amountUsdt: 5, dipPct: 1.0, takeProfitPct: 0.8, stopLossPct: 1.2, cooldownMinutes: 25, maxPerDay: 8  },
  CONSERVATIVE: { amountUsdt: 5, dipPct: 2.2, takeProfitPct: 1.3, stopLossPct: 1.8, cooldownMinutes: 40, maxPerDay: 5  },
  GROWTH:       { amountUsdt: 5, dipPct: 1.5, takeProfitPct: 1.0, stopLossPct: 0,   cooldownMinutes: 60, maxPerDay: 5  },
  FREKANS:      { amountUsdt: 5, dipPct: 0.5, takeProfitPct: 0.4, stopLossPct: 0.8, cooldownMinutes: 8,  maxPerDay: 99 },
  SAFE:         { amountUsdt: 5, dipPct: 3.0, takeProfitPct: 0.6, stopLossPct: 2.5, cooldownMinutes: 90, maxPerDay: 3  },
};

// ── Per-Mod Filtre Varsayılanları (Ayarlar paneli) ────────────────────────────
export const MODE_FILTER_DEFAULTS: Record<string, ShadowFilters> = {
  TURBO:        { regime:{enabled:true},  volatility:{enabled:false}, quality:{enabled:true,value:30},  cooldown:{enabled:true},  breadth:{enabled:false}, correlation:{enabled:false}, exposure:{enabled:true},  rsi:{enabled:false,value:70}, volume:{enabled:false}, maxPositions:{enabled:true,value:3}  },
  CONSERVATIVE: { regime:{enabled:true},  volatility:{enabled:true},  quality:{enabled:true,value:55},  cooldown:{enabled:true},  breadth:{enabled:true},  correlation:{enabled:true},  exposure:{enabled:true},  rsi:{enabled:true,value:60},  volume:{enabled:true},  maxPositions:{enabled:true,value:2}  },
  GROWTH:       { regime:{enabled:true},  volatility:{enabled:false}, quality:{enabled:true,value:40},  cooldown:{enabled:true},  breadth:{enabled:false}, correlation:{enabled:false}, exposure:{enabled:true},  rsi:{enabled:false,value:65}, volume:{enabled:false}, maxPositions:{enabled:true,value:3}  },
  FREKANS:      { regime:{enabled:true},  volatility:{enabled:false}, quality:{enabled:false,value:25}, cooldown:{enabled:false}, breadth:{enabled:false}, correlation:{enabled:false}, exposure:{enabled:true},  rsi:{enabled:false,value:75}, volume:{enabled:false}, maxPositions:{enabled:false,value:5} },
  SAFE:         { regime:{enabled:true},  volatility:{enabled:true},  quality:{enabled:true,value:65},  cooldown:{enabled:true},  breadth:{enabled:true},  correlation:{enabled:true},  exposure:{enabled:true},  rsi:{enabled:true,value:55},  volume:{enabled:true},  maxPositions:{enabled:true,value:1}  },
};

const MAX_OPEN_POSITIONS      = 3;    // max concurrent positions
// MİKRO-HESAP DÜZELTMESİ: $50 altı sermayede tek pozisyon bile portföyün büyük
// kısmını kullanır → %40 limiti her alımı bloklar. Gerçek koruma slot sistemi
// (max %15/trade) + decision-engine'de. Limit %90'a çekildi.
const MAX_WALLET_EXPOSURE_PCT = 90;   // max % of portfolio in open positions at once

// Kill switch thresholds
const KS_DAILY_LOSS_PCT       = 5;    // 24-hour pause if daily loss > 5%
const KS_WEEKLY_LOSS_PCT      = 10;   // safe mode if weekly DD > 10%
const KS_CONSECUTIVE_SL       = 3;    // cool-off after N consecutive stop-losses

// Max spread % allowed before skipping a trade (execution safety)
const MAX_SPREAD_PCT = 1.0;

// __dirname = dist/ — data/ her zaman dist/../data = api-server/data (process.cwd() güvenilmez)
const DATA_DIR       = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const STATE_FILE     = join(DATA_DIR, "autotrade-state.json");
const POSITIONS_FILE = join(DATA_DIR, "positions.json");
const DCA_FILE       = join(DATA_DIR, "dca-state.json");
const SHADOW_FILE    = join(DATA_DIR, "shadow-state.json");

// ── Types ─────────────────────────────────────────────────────────────────────

interface PersistedConfig {
  enabled: boolean;
  mode: string;
  buyBelowPrice: number | null;
  sellAbovePrice: number | null;
  buyAmountUsdt: number;
  riskPercent: number;
  totalAutoTrades?: number;
}

export interface Position {
  symbol:         string;
  amount:         number;
  buyPrice:       number;
  buyTimestamp:   string;
  peakPrice:      number;
  lastKnownPrice: number;
  lastPriceAt:    string;
  stopLossPct:    number;   // dynamic (ATR-based), persisted
  takeProfitPct:  number;   // dynamic (ATR-based), persisted
  atrAtEntry:       number;   // ATR at buy time — used for 3-phase trailing stop
  trailingMode:     "none" | "breakeven" | "trailing";
  qualityScore:     number;   // signal quality at entry (0-100)
  partialTakenAtr1: boolean;  // true after 30% sold at +1×ATR
  partialTakenAtr2: boolean;  // true after another 30% sold at +2×ATR
  partialTakenAtr3: boolean;  // true after 20% sold at +3×ATR (total 80% locked)
  // v2 diagnostic fields (used by analytics root-cause classifier)
  entryReason?:       string;
  volatilityAtEntry?: string;
  exposureAtEntry?:   number;
}

export interface OpenPosition extends Position {
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  stopLossPrice: number;
  takeProfitPrice: number;
}

export interface KillSwitchStatus {
  active: boolean;
  safeMode: boolean;
  reason: string | null;
  activeUntil: string | null;
  consecutiveSL: number;
  dailyLossPct: number;
}

export interface AutoTradeState {
  enabled: boolean;
  mode: string;
  buyBelowPrice: number | null;
  sellAbovePrice: number | null;
  buyAmountUsdt: number;
  riskPercent: number;
  lastChecked: string | null;
  lastAction: string | null;
  totalAutoTrades: number;
  maxPositions: number;
  openPositionCount: number;
  killSwitch: KillSwitchStatus;
  marketFilter: MarketFilter | null;
  shadowMode: boolean;   // paper trading — no real orders
  paperPnl:   number;    // cumulative simulated PnL (shadow mode)
}

// ── Shadow Mode Types ────────────────────────────────────────────────────────

export interface ShadowFilters {
  regime:      { enabled: boolean };
  volatility:  { enabled: boolean };
  quality:     { enabled: boolean; value: number };
  cooldown:    { enabled: boolean };
  breadth:     { enabled: boolean };
  correlation: { enabled: boolean };
  exposure:    { enabled: boolean };
  rsi:         { enabled: boolean; value: number };
  volume:      { enabled: boolean };
  maxPositions:{ enabled: boolean; value: number };
}

export interface ShadowTrade {
  id: string;
  symbol: string;
  buyPrice: number;
  sellPrice: number;
  amount: number;
  costUsdt: number;
  pnl: number;
  pnlPct: number;
  openedAt: string;
  closedAt: string;
  reason: string;
}

export interface ShadowState {
  active: boolean;
  filters: ShadowFilters;
  filterDefaults: ShadowFilters;
  config: {
    amountUsdt: number;
    dipPct: number;
    takeProfitPct: number;
    stopLossPct: number;
    cooldownMinutes: number;
    multiPosition: boolean;
    maxMultiBuy: number;
    startingBalanceUsdt: number;
  };
  configDefaults: {
    amountUsdt: number;
    dipPct: number;
    takeProfitPct: number;
    stopLossPct: number;
    cooldownMinutes: number;
    multiPosition: boolean;
    maxMultiBuy: number;
    startingBalanceUsdt: number;
  };
  positions: Record<string, Position>;
  tradeHistory: ShadowTrade[];
  totalPnl: number;
  totalTrades: number;
  winRate: number;
  virtualBalance: number;
  lastPrice: number;
  high24h: number;
  dipFromHigh: number;
  lastBlockReason: string | null;
}

export interface AutoTradeLogEntry {
  id: string;
  timestamp: string;
  action: string;
  price: number;
  amount?: number | null;
  cost?: number | null;
  message: string;
}

type CcxtBalance = { total: Record<string, number> };

// ── DCA Types ─────────────────────────────────────────────────────────────────

export interface DcaEntry {
  amount: number;   // BTC filled
  price:  number;   // fill price
  cost:   number;   // USDT spent
  at:     string;   // ISO timestamp
}

export interface DcaConfig {
  enabled:         boolean;
  amountUsdt:      number;   // $ per buy (each entry)
  dipPct:          number;   // % below 24h high to trigger first entry
  takeProfitPct:   number;   // % gain (from avg price) to close
  stopLossPct:     number;   // % loss (from avg price) to close
  cooldownMinutes: number;   // min minutes between cycles after close
  maxPerDay:       number;   // max complete cycles per day
  // ── Growth Mode ───────────────────────────────────────────────────────────
  dcaMode:    "CONSERVATIVE" | "GROWTH" | "TURBO" | "FREKANS" | "SAFE";  // CONSERVATIVE = 1 giriş | GROWTH = kademeli | TURBO = hızlandırılmış | FREKANS = sınırsız küçük | SAFE = minimal filtre
  maxEntries: number;                      // 1–3; only active in GROWTH mode
  // ── Portfolio Layer ────────────────────────────────────────────────────────
  // IGNORE: bot sadece kendi aldığını yönetir (signal-driven, saf state-machine)
  // MANAGED: hesapta BTC varsa → openPosition olarak alınır, TP/SL ile yönetilir
  // Karar verici: openPosition (bot state). Bakiye sadece MANAGED modda passive input.
  portfolioMode: "IGNORE" | "MANAGED";
  // TURBO modda paranın tamamını kullan (false = %50 / %100 bot karar verir)
  turboFullAmount?: boolean;
  // 0 = sabit amountUsdt; >0 = kullanılabilir USDT bakiyesinin %X'ini her alımda harca
  balancePct?: number;
  // true = bot portföy büyüklüğü + rejim + volatiliteye göre oranı kendisi belirler
  smartSizing?: boolean;
  // 0 = devre dışı; >0 = günlük maksimum zarar limiti ($) — aşılınca o gün alım durur
  maxDailyLossUsdt?: number;
  // ── Otomatik BTC→USDT (Auto-Convert) ─────────────────────────────────────
  // true ise: USDT < autoConvertMinUsdt olduğunda mevcut BTC bakiyesinin %X'ini market'e satar
  autoConvertEnabled?: boolean;
  autoConvertMinUsdt?: number;   // tetik eşiği ($) — default 5
  autoConvertPct?:     number;   // satılacak BTC oranı (%) — default 50
  // ── Frekans Çoklu Pozisyon (Averaging) ───────────────────────────────────
  // true ise: FREKANS modunda açık pozisyon varken de alım yapar (Growth-style averaging, kademe limiti yok)
  multiPositionEnabled?: boolean;
  // ── Zaman-Bazlı Çıkış ────────────────────────────────────────────────────
  // true ise: pozisyon X saatten uzun süre açık kalırsa otomatik market satışı (zararla bile)
  timeExitEnabled?: boolean;
  timeExitHours?:   number;   // saat — default 6
  // ── Hard Reality Mode (HRM) ───────────────────────────────────────────────
  // true ise: bot 60+ dk alım yapamadığında dip eşiğini ve cooldown'u kontrollü gevşetir
  // Aşama 1 (60dk): dip −%8, cooldown −%10
  // Aşama 2 (90dk): dip −%15, cooldown −%20
  // → Alım yapılınca normal eşiklere döner
  hardRealityMode?: boolean;
  // ── Adaptive Filter Engine (AFE) ──────────────────────────────────────────
  // true ise: execution gap (fırsat − gerçek giriş) izlenerek filtreler otomatik ayarlanır
  // NORMAL→STUCK arası 4 kademeli mod; DANGER/kill switch asla bypass edilmez
  adaptiveFilters?: boolean;
  // ── Canlı Filtreler (Ayarlar panelinden kullanıcı tarafından kontrol edilir) ──
  liveFilters?: ShadowFilters;
}

export interface DcaOpenPosition {
  amount:              number;   // total BTC (all entries combined)
  buyPrice:            number;   // weighted average buy price
  buyAt:               string;   // first entry timestamp
  tpPrice:             number;   // based on avg price
  slPrice:             number;   // based on avg price
  breakevenActivated:  boolean;
  entryMode?:          "CONSERVATIVE" | "GROWTH" | "TURBO" | "FREKANS" | "SAFE";  // mod kaydı — açılış modunu hatırla
  // Growth mode extras
  firstEntryPrice?:    number;   // original first entry (spacing reference)
  hardFloor?:          number;   // SL hard floor = firstEntryPrice × 0.98 — never slides below this
  entries?:            DcaEntry[];  // individual fills
  // 24-saat borç çıkışı
  highWatermark?:      number;   // pozisyon açıldığından bu yana görülen en yüksek fiyat
  debtExitArmed?:      boolean;  // 24s geçti ve fiyat hâlâ maliyetin altında → borç çıkışı bekliyor
  debtExitArmedAt?:    string;   // debtExitArmed zamanı (ek süre için referans)
  debtExitTarget?:     number;   // günlük yüksek × 0.995 — bu fiyata gelince sat
}

export interface DcaState extends DcaConfig {
  openPosition:   DcaOpenPosition | null;
  lastCloseAt:    string | null;
  todayCycles:              number;
  todayLossUsdt:            number;   // günlük gerçekleşen zarar toplamı (sıfır veya negatif)
  totalCycles:              number;
  totalProfit:              number;   // cumulative realized USDT profit
  totalBought:              number;   // total BTC ever bought via DCA
  turboAttempts:            number;   // TURBO dip eşiği geçme sayısı (bugün) — "market fırsat üretiyor mu?" baseline
  turboQualityRejections:   number;   // TURBO kalite kapısı redleri (bugün) — "sistem mi kaçırıyor?" tespiti
  // Borç sistemi
  debtUsdt:                 number;   // birikmiş borç (zarar kapanışlarından) — sistem kapatmaya çalışır
  debtRepaid:               number;   // şimdiye kadar ödenen borç toplamı
}

// ── State ──────────────────────────────────────────────────────────────────────

const state: Omit<AutoTradeState, "openPositionCount" | "killSwitch" | "marketFilter"> = {
  enabled: false,
  mode: "auto",
  buyBelowPrice: null,
  sellAbovePrice: null,
  buyAmountUsdt: 10,
  riskPercent: 30,
  lastChecked: null,
  shadowMode: false,
  paperPnl: 0,
  lastAction: null,
  totalAutoTrades: 0,
  maxPositions: MAX_OPEN_POSITIONS,
};

// Circuit breaker — temporary pause after 3 consecutive losses
const cb = {
  recentPnls: [] as number[],  // ring buffer of last 5 realized PnL values
  pauseUntil: 0,               // ms timestamp; 0 if inactive
};

// Kill switch runtime state
const ks = {
  active: false,
  safeMode: false,
  reason: null as string | null,
  activeUntil: null as number | null,
  consecutiveSL: 0,
  dailyStartEquity: 0,
  dailyRealizedPnl: 0,   // USD, can be negative
  dailyResetAt: startOfTodayMs(),
};

let lastMarketFilter:   MarketFilter    | null = null;
let lastRegimeResult:   RegimeResult    | null = null;
let lastVolatility:     VolatilityResult | null = null;
let lastBreadth:        BreadthResult   | null = null;

// Execution safety: track consecutive API failures
let consecutiveApiFailures = 0;
const MAX_API_FAILURES = 3;

// Buy lock — DCA ve Auto alımlarının eşzamanlı çalışmasını engeller
let buyInProgress = false;

// ── Execution Health Tracker ──────────────────────────────────────────────────
// Her order attempt, fill, reject ve state-drift olayını kaydeder.
// UI'da "bot gerçekten ne yapıyor?" sorusunu yanıtlar.
export interface ExecHealth {
  lastSignalAt:         string | null;   // dip eşiği geçti — alım sinyali
  lastOrderAttemptAt:   string | null;   // Binance'e emir gönderildi
  lastFilledBuyAt:      string | null;   // alım dolumu tamamlandı
  lastFilledBuyPrice:   number | null;
  lastFilledSellAt:     string | null;   // satım dolumu tamamlandı
  lastFilledSellPrice:  number | null;
  lastBinanceRejectAt:  string | null;   // Binance hata döndürdü
  lastBinanceRejectMsg: string | null;
  stateDriftAt:         string | null;   // STATE DRIFT algılandı
  stateDriftNote:       string | null;
  totalOrderAttempts:   number;
  totalBinanceRejects:  number;
  // Günlük pipeline sayaçları
  dailySignals:         number;          // dip eşiği geçme sayısı
  dailyOrdersSent:      number;          // gönderilen emir sayısı
  dailyFillsBuy:        number;          // gerçekleşen alım sayısı
  dailyFillsSell:       number;          // gerçekleşen satım sayısı
  dailyFilterRejects:   number;          // filtreler tarafından reddedilen sayısı
  dailyResetAt:         string;
  // ── Entry Blockers — "neden trade yapmıyor?" ──────────────────────────────
  // Her karar tiki'nde artar; gün sonu sıfırlanır.
  blockByDip:           number;          // fiyat dip eşiğine ulaşmadı
  blockByCooldown:      number;          // soğuma süresi dolmadı
  blockByRegime:        number;          // rejim bloğu (DANGER vb.)
  blockByQuality:       number;          // kalite filtresi (spread, range, RSI)
  blockByBalance:       number;          // bakiye yetersiz / günlük limit
  blockByKS:            number;          // kill switch
  // ── Inactivity tracking ───────────────────────────────────────────────────
  inactiveMinutes:      number | null;   // son alımdan bu yana geçen dakika
  lastIdleAlertAt:      string | null;   // son "pasif kaldı" Telegram uyarısı
  // ── Bot canlılık durumu ───────────────────────────────────────────────────
  // ACTIVE  = pozisyon açık veya son 30dk içinde alım yapıldı
  // WAITING = bilinçli bekliyor (cooldown / dip / rejim bloğu açıklanabiliyor)
  // BROKEN  = 90dk+ alım yok + açıklama yok → over-filtering veya bug
  botStatus:            "ACTIVE" | "WAITING" | "BROKEN";
  botStatusReason:      string;
  // ── Hard Reality Mode ─────────────────────────────────────────────────────
  hrmActive:            boolean;         // HRM bu anda eşikleri gevşetiyor
  hrmRelaxPct:          number;          // gevşetme yüzdesi (ör. 10 = %10 dip azaltıldı)
  // ── Adaptive Filter Engine ────────────────────────────────────────────────
  adaptiveMode:         "NORMAL" | "LOW" | "UNDER" | "STUCK";
  adaptiveGap:          number;          // dailySignals − dailyFillsBuy
  adaptiveCooldownMult: number;          // etkin cooldown çarpanı (0.5–1.0)
  adaptiveDipRelaxPct:  number;          // dip eşiği gevşetme (pp cinsinden, 0–0.25)
  adaptiveEnabled:      boolean;         // kullanıcı adaptive filters'ı açtı mı
}

const execHealth: ExecHealth = {
  lastSignalAt:         null,
  lastOrderAttemptAt:   null,
  lastFilledBuyAt:      null,
  lastFilledBuyPrice:   null,
  lastFilledSellAt:     null,
  lastFilledSellPrice:  null,
  lastBinanceRejectAt:  null,
  lastBinanceRejectMsg: null,
  stateDriftAt:         null,
  stateDriftNote:       null,
  totalOrderAttempts:   0,
  totalBinanceRejects:  0,
  dailySignals:         0,
  dailyOrdersSent:      0,
  dailyFillsBuy:        0,
  dailyFillsSell:       0,
  dailyFilterRejects:   0,
  dailyResetAt:         new Date().toISOString(),
  blockByDip:           0,
  blockByCooldown:      0,
  blockByRegime:        0,
  blockByQuality:       0,
  blockByBalance:       0,
  blockByKS:            0,
  inactiveMinutes:      null,
  lastIdleAlertAt:      null,
  botStatus:            "WAITING",
  botStatusReason:      "Bot yeni başlatıldı",
  hrmActive:            false,
  hrmRelaxPct:          0,
  adaptiveMode:         "NORMAL",
  adaptiveGap:          0,
  adaptiveCooldownMult: 1.0,
  adaptiveDipRelaxPct:  0,
  adaptiveEnabled:      false,
};

function resetExecHealthDaily() {
  const today = new Date().toDateString();
  if (new Date(execHealth.dailyResetAt).toDateString() !== today) {
    execHealth.dailySignals       = 0;
    execHealth.dailyOrdersSent    = 0;
    execHealth.dailyFillsBuy      = 0;
    execHealth.dailyFillsSell     = 0;
    execHealth.dailyFilterRejects = 0;
    execHealth.blockByDip         = 0;
    execHealth.blockByCooldown    = 0;
    execHealth.blockByRegime      = 0;
    execHealth.blockByQuality     = 0;
    execHealth.blockByBalance     = 0;
    execHealth.blockByKS          = 0;
    execHealth.dailyResetAt       = new Date().toISOString();
    resetAdaptiveEngine();
    execHealth.adaptiveMode       = "NORMAL";
    execHealth.adaptiveGap        = 0;
    execHealth.adaptiveCooldownMult = 1.0;
    execHealth.adaptiveDipRelaxPct  = 0;
  }
}

// STATE DRIFT watchdog: son kontrol zamanı
let dcaWatchdogAt = 0;

// symbol → Position
const positions: Record<string, Position> = {};
// symbol → timestamp of last sell
const lastSoldAt: Record<string, number> = {};

// ── Shadow Mode State ────────────────────────────────────────────────────────
const shadowPositions: Record<string, Position> = {};
const shadowTradeHistory: ShadowTrade[] = [];
let shadowActive = false;
let shadowTotalPnl = 0;

const shadowFilters: ShadowFilters = {
  regime:      { enabled: true },
  volatility:  { enabled: true },
  quality:     { enabled: true, value: 30 },   // 30 = daha makul eşik (eski: 55)
  cooldown:    { enabled: true },
  breadth:     { enabled: true },
  correlation: { enabled: false },              // default kapalı
  exposure:    { enabled: true },
  rsi:         { enabled: true, value: 40 },
  volume:      { enabled: false },              // default kapalı
  maxPositions:{ enabled: false, value: 5 },   // default kapalı
};

/** Auto modun açık pozisyon toplam USDT değeri (sermaye paylaşımı için). */
function getAutoOpenPositionValue(): number {
  return Object.values(positions).reduce((sum, p) => sum + (p.amount * p.lastKnownPrice), 0);
}

// ── Intent Queue — "Cooldown'da kaçırdığın iyi giriş fırsatını hatırla" ───────
interface PendingDcaIntent {
  createdAt:   number;
  expiresAt:   number;        // +45 dakika TTL
  confidence:  number;        // 0-100: dip ne kadar güçlüydü
  dipAtCreate: number;        // oluşturulduğundaki dip %
  blockedBy:   "COOLDOWN" | "VOLATILITY" | "REGIME";
}
let pendingDcaIntent: PendingDcaIntent | null = null;

// track which positions already received a 2x-profit Telegram alert
const notifiedDoubleProfit = new Set<string>();

const log: AutoTradeLogEntry[] = [];
let intervalHandle: ReturnType<typeof setInterval> | null = null;

// ── DCA State ─────────────────────────────────────────────────────────────────

const dca: DcaState = {
  enabled:         false,
  amountUsdt:      5,
  dipPct:          0.5,
  takeProfitPct:   1.3,
  stopLossPct:     1.8,
  cooldownMinutes: 8,
  maxPerDay:       5,
  dcaMode:         "CONSERVATIVE",
  maxEntries:      3,
  portfolioMode:   "IGNORE",
  openPosition:    null,
  lastCloseAt:     null,
  todayCycles:              0,
  totalCycles:              0,
  totalProfit:              0,
  totalBought:              0,
  turboAttempts:            0,
  turboQualityRejections:   0,
  turboFullAmount:          false,
  balancePct:               0,
  maxDailyLossUsdt:         0,
  todayLossUsdt:            0,
  autoConvertEnabled:       false,
  autoConvertMinUsdt:       5,
  autoConvertPct:           50,
  multiPositionEnabled:     false,
  timeExitEnabled:          false,
  timeExitHours:            6,
  hardRealityMode:          false,
  adaptiveFilters:          false,
  // Borç sistemi
  debtUsdt:                 0,
  debtRepaid:               0,
};

let dcaDayResetAt         = startOfTodayMs();
let dcaDipMissCount       = 0;
let lastKnownUsdt         = 0;   // son bilinen USDT bakiyesi — bakiye % modu için
let lastPortfolioSyncAt   = 0;  // MANAGED mode: son bakiye kontrolü
let forceNextTradeFlag    = false; // Force to Trade: cooldown + dip bypass (tek kullanım)

// ── Strategy Memory (signal snapshot) ────────────────────────────────────────
// Her tick'te güncellenir — "bot ne düşünüyor?" sorusunun cevabı.
// Karar verici değil; tamamen read-only observation layer.
// ── Decision taxonomy ─────────────────────────────────────────────────────────
// category: conceptual layer (execution / constraint / market)
// scoreType: how to interpret the progress bar in the UI
//   HARD_BLOCK     — binary, no progress; either you're in it or not
//   SOFT_BLOCK     — temporal; progress fills as the block expires (COOLDOWN)
//   SIGNAL_STRENGTH — probabilistic proximity; progress fills toward entry threshold
type DcaDecisionCategory = "execution" | "constraint" | "market";
type DcaScoreType        = "HARD_BLOCK" | "SOFT_BLOCK" | "SIGNAL_STRENGTH";

function dcaDecisionCategory(decision: string): DcaDecisionCategory {
  switch (decision) {
    case "IN_POSITION":
    case "JUST_BOUGHT":  return "execution";
    case "COOLDOWN":
    case "DAILY_LIMIT":
    case "BALANCE_LOW":  return "constraint";
    default:             return "market";
  }
}

function dcaScoreType(decision: string): DcaScoreType {
  switch (decision) {
    case "COOLDOWN":     return "SOFT_BLOCK";      // temporal block, expires
    case "DAILY_LIMIT":
    case "BALANCE_LOW":  return "HARD_BLOCK";       // fixed constraint
    case "IN_POSITION":
    case "JUST_BOUGHT":  return "HARD_BLOCK";       // execution state, deterministic
    default:             return "SIGNAL_STRENGTH";  // market proximity / quality
  }
}

const dcaSignal = {
  price:                0,
  high24h:              0,
  dipFromHigh:          0,
  spreadPct:            0,
  decision:             "STARTING" as string,
  decisionCategory:     "market"          as DcaDecisionCategory,
  scoreType:            "SIGNAL_STRENGTH" as DcaScoreType,
  reasons:              [] as string[],
  progress:             0,
  cooldownRemainingMin: 0,
  // ── Position sizing decision ─────────────────────────────────────────────
  // Computed every tick (projected during DIP_WAIT, final before buy).
  // 1.0 = full configured amount, 0.5 = half — risk-weighted by market context.
  sizeMultiplier:       1.0 as number,
  sizeLevel:            "TAM" as string,  // TAM | YÜKSEK | ORTA | KÜÇÜK
  sizeReasons:          [] as string[],
  availableUsdt:        0,               // son bilinen USDT — UI'da tahmini $ göstermek için
  smartPct:             null as number | null,  // Akıllı Boyut modunda hesaplanan oran
  // ────────────────────────────────────────────────────────────────────────
  regime:               null as import("./market-regime-engine").RegimeResult   | null,
  volatility:           null as import("./volatility-engine").VolatilityResult  | null,
  breadth:              null as import("./breadth-engine").BreadthResult        | null,
  updatedAt:            null as string | null,
};

/**
 * Sürekli risk çarpanı hesabı — 0.15 ile 1.00 arasında çıktı üretir.
 *
 * finalSize = availableCapital × maxRiskPct × riskMultiplier
 *
 * Faktörler (çarpımsal model):
 *   base        : 0.55
 *   dipFactor   : dip eşiği ne kadar aşıldı → [1.0, 1.6]
 *   volFactor   : volatilite rejimi         → extreme:0.50 / high:0.72 / normal:1.0 / low:1.15
 *   regimeFactor: piyasa rejimi             → NORMAL:1.0 / CAUTION:0.65 / DANGER:0.30 / RECOVERY:0.80
 *   spreadFactor: spread maliyeti           → 0.08%+ → düşürür
 *   slFactor    : ardışık stop-loss cezası  → her SL: -12%, min 0.40
 *   exposureFactor: mevcut risk maruziyeti  → yüksek exposure → düşürür
 *
 * Level etiketleri: ≥0.82→TAM | ≥0.62→YÜKSEK | ≥0.38→ORTA | <0.38→KÜÇÜK
 */
function computeRiskMultiplier(opts: {
  dipBeyondThreshold: number;
  volReg:             string;
  regimeMode:         string;
  spreadPct:          number;
  consecutiveSL:      number;
  exposurePct:        number;   // toplam portföy maruziyeti %
  isTurbo?:           boolean;
  turboFullAmount?:   boolean;
}): { multiplier: number; level: string; reasons: string[] } {
  const {
    dipBeyondThreshold, volReg, regimeMode,
    spreadPct, consecutiveSL, exposurePct,
    isTurbo, turboFullAmount,
  } = opts;

  // Turbo tam miktar: her zaman 1.0 — override tüm faktörler
  if (isTurbo && turboFullAmount) {
    return { multiplier: 1.0, level: "TAM", reasons: ["Turbo: Tam miktar modu aktif"] };
  }

  const reasons: string[] = [];

  // 1. Base × dip faktörü — dip derinliği pozitif katkı sağlar
  const dipFactor = 1.0 + Math.min(0.6, dipBeyondThreshold * 0.25);

  // ── Factor dominance cap: tek faktör 0.65'in altına inemez ─────────────────
  // Kombinasyonun aşırı cezalandırmasını önler (0.72 × 0.65 × 0.55 × 0.70 = 0.18 senaryosu).
  // Her faktör kendi aralığında çalışır ama ürüne 0.65'in altında katkı koyamaz.
  const FACTOR_FLOOR = 0.65;

  // 2. Volatilite faktörü — aşırı hareketler riski artırır
  const volFactor = Math.max(FACTOR_FLOOR,
                    volReg === "extreme" ? 0.50
                  : volReg === "high"    ? 0.72
                  : volReg === "low"     ? 1.15
                  :                       1.00); // normal

  // 3. Rejim faktörü — makro risk ortamı
  const regimeFactor = Math.max(FACTOR_FLOOR,
                       regimeMode === "DANGER"   ? 0.30
                     : regimeMode === "CAUTION"  ? 0.65
                     : regimeMode === "RECOVERY" ? 0.80
                     :                            1.00); // NORMAL / UNKNOWN

  // 4. Spread cezası — geniş spread → kötü dolum fiyatı
  const spreadFactor = Math.max(FACTOR_FLOOR, 1.0 - Math.min(0.35, spreadPct * 1.5));

  // 5. Ardışık SL cezası — kayıp serisi → boyutu küçült
  const slFactor = Math.max(FACTOR_FLOOR, 1.0 - consecutiveSL * 0.12);

  // 6. Exposure cezası — portföy zaten açık pozisyonlarla doluysa
  const exposureFactor = Math.max(FACTOR_FLOOR, 1.0 - (exposurePct / 100) * 0.50);

  const raw = 0.55 * dipFactor * volFactor * regimeFactor * spreadFactor * slFactor * exposureFactor;
  const multiplier = Math.min(1.00, Math.max(0.15, raw));

  // ── Açıklama cümleleri ─────────────────────────────────────────────────────
  if (dipBeyondThreshold >= 1.5) reasons.push(`Güçlü dip (+%${dipBeyondThreshold.toFixed(2)} eşik üstü)`);
  else if (dipBeyondThreshold >= 0.5) reasons.push(`Orta dip (+%${dipBeyondThreshold.toFixed(2)})`);
  else reasons.push(`Sınır dip (+%${Math.max(0, dipBeyondThreshold).toFixed(2)})`);

  if (volFactor < 0.80)  reasons.push(volReg === "extreme" ? "Aşırı volatilite (×0.50)" : "Yüksek volatilite (×0.72)");
  else if (volFactor > 1) reasons.push(`Sakin piyasa (×${volFactor.toFixed(2)})`);

  if (regimeFactor < 1.0) reasons.push(`${regimeMode} rejimi (×${regimeFactor.toFixed(2)})`);

  if (spreadFactor < 0.95) reasons.push(`Geniş spread %${spreadPct.toFixed(3)} (×${spreadFactor.toFixed(2)})`);

  if (consecutiveSL > 0) reasons.push(`${consecutiveSL} ardışık SL (×${slFactor.toFixed(2)})`);

  if (exposureFactor < 0.85) reasons.push(`Yüksek exposure %${exposurePct.toFixed(0)} (×${exposureFactor.toFixed(2)})`);

  const level = multiplier >= 0.82 ? "TAM"
              : multiplier >= 0.62 ? "YÜKSEK"
              : multiplier >= 0.38 ? "ORTA"
              :                      "KÜÇÜK";

  return { multiplier, level, reasons };
}

/** Write a new DCA decision into the signal snapshot.
 *  Single writer — keeps decision/category/scoreType/reasons/progress in sync. */
function setDcaDecision(
  decision: string,
  reasons: string[],
  progress: number,
  extra?: { cooldownRemainingMin?: number },
) {
  dcaSignal.decision             = decision;
  dcaSignal.decisionCategory     = dcaDecisionCategory(decision);
  dcaSignal.scoreType            = dcaScoreType(decision);
  dcaSignal.reasons              = reasons;
  dcaSignal.progress             = Math.max(0, Math.min(100, Math.round(progress)));
  dcaSignal.cooldownRemainingMin = extra?.cooldownRemainingMin ?? 0;
  // Entry Blocker sayaçları — her blokaj kararında artır
  resetExecHealthDaily();
  switch (decision) {
    case "DIP_WAIT":       execHealth.blockByDip++;      break;
    case "COOLDOWN":       execHealth.blockByCooldown++; break;
    case "REGIME_BLOCK":   execHealth.blockByRegime++;   break;
    case "QUALITY_REJECT": execHealth.blockByQuality++;  break;
    case "BALANCE_LOW":
    case "DAILY_LIMIT":    execHealth.blockByBalance++;  break;
  }
}

// ── Auto Strategy Signal Snapshot ────────────────────────────────────────────
// Tracks what is blocking (or allowing) new buys in the main auto engine.
// Updated inside runAutoStrategy; read-only from outside.
type AutoBlocker = "KILL_SWITCH" | "DANGER_REGIME" | "ORCHESTRATOR_CHAOS" | "MAX_POSITIONS" | "EXPOSURE_CAP" | null;

// ── computePositionSize v2.3 ──────────────────────────────────────────────────
// Shadow bot bu fonksiyonu kullanır (flag aktifken). Live bot eski sistemi kullanmaya devam eder.
let shadowSizeV23Mode = false;
export function getShadowSizeV23Mode(): boolean { return shadowSizeV23Mode; }
export function setShadowSizeV23Mode(v: boolean): void { shadowSizeV23Mode = v; }

export interface PositionSizeResult {
  finalAmount: number;
  maxSlot:     number;
  rsTopN:      number;
  reason:      "onaylandi" | "slot_dolu" | "risk_limiti" | "kalite_dusuk" | "miktar_yetersiz" | "coin_acik";
}

/**
 * computePositionSize — Portföy büyüklüğüne göre dinamik lot boyutu hesaplar.
 * %20 rezerv kuralı, kalite çarpanı, risk limiti ve slot kontrolü içerir.
 */
export function computePositionSize(params: {
  mevcutUsdt:          number;
  acikPozisyonDegeri:  number;
  acikPozisyonSayisi:  number;
  kaliteSkoru:         number;
  coinZatenAcik?:      boolean;
  regime?:             string;
}): PositionSizeResult {
  const { mevcutUsdt, acikPozisyonDegeri, acikPozisyonSayisi, kaliteSkoru, coinZatenAcik, regime } = params;

  const toplamPortfoy  = mevcutUsdt + acikPozisyonDegeri;
  const rezerv         = toplamPortfoy * 0.20;
  const kullanilabilir = Math.max(0, mevcutUsdt - rezerv);

  const maxSlot =
    toplamPortfoy <  100 ? 2  :
    toplamPortfoy <  200 ? 3  :
    toplamPortfoy <  500 ? 5  :
    toplamPortfoy < 1000 ? 8  : 10;

  const kalanSlot = maxSlot - acikPozisyonSayisi;
  const rsTopN    = regime === "CHAOS"
    ? Math.floor(maxSlot * 1.5)
    : maxSlot * 3;

  if (kalanSlot <= 0)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "slot_dolu" };

  if (coinZatenAcik)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "coin_acik" };

  if (kaliteSkoru < 55)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "kalite_dusuk" };

  if (kullanilabilir < 5)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "miktar_yetersiz" };

  const baz = kullanilabilir / kalanSlot;

  let carpan: number;
  if (toplamPortfoy < 100) {
    carpan = 1.0;
  } else if (toplamPortfoy < 200) {
    carpan = kaliteSkoru >= 75 ? 1.3 : 1.0;
  } else if (toplamPortfoy < 500) {
    carpan = kaliteSkoru >= 85 ? 2.0
           : kaliteSkoru >= 75 ? 1.5
           : kaliteSkoru >= 65 ? 1.3
           : 1.0;
  } else if (toplamPortfoy < 1000) {
    carpan = kaliteSkoru >= 90 ? 2.5
           : kaliteSkoru >= 85 ? 2.0
           : kaliteSkoru >= 75 ? 1.5
           : kaliteSkoru >= 65 ? 1.3
           : 1.0;
  } else {
    carpan = kaliteSkoru >= 90 ? 3.0
           : kaliteSkoru >= 85 ? 2.0
           : kaliteSkoru >= 75 ? 1.5
           : kaliteSkoru >= 65 ? 1.3
           : 1.0;
  }

  const hesaplanan  = baz * carpan;
  const maxPozisyon = kaliteSkoru >= 90
    ? toplamPortfoy * 0.20
    : toplamPortfoy * 0.15;

  const tahminiEkleme = Math.min(hesaplanan, maxPozisyon);
  const projectedRisk = (acikPozisyonDegeri + mevcutUsdt) > 0
    ? (acikPozisyonDegeri + tahminiEkleme) / (acikPozisyonDegeri + mevcutUsdt)
    : 0;

  if (projectedRisk >= 0.80)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "risk_limiti" };

  let final = Math.min(hesaplanan, maxPozisyon);
  final     = Math.min(final, kullanilabilir);

  if (final < 5)
    return { finalAmount: 0, maxSlot, rsTopN, reason: "miktar_yetersiz" };

  return {
    finalAmount: Math.round(final * 100) / 100,
    maxSlot,
    rsTopN,
    reason: "onaylandi",
  };
}

/**
 * computePositionSizeV23 — Dinamik slot başına alım miktarı hesaplar.
 * @param toplamPortfoy Toplam portföy değeri ($USDT + açık pozisyonlar)
 * @param kalanSlot     Mevcut boş slot sayısı (totalSlots - openPositions)
 * @param carpan        Kalite/boyut çarpanı (0.5 – 2.0); 1.0 = standart
 * @param safeMode      Safe mode aktifse boyutu %50 düşür
 */
export function computePositionSizeV23(params: {
  toplamPortfoy: number;
  kalanSlot:     number;
  carpan:        number;
  safeMode?:     boolean;
}): number {
  const { toplamPortfoy, kalanSlot, carpan, safeMode = false } = params;
  if (kalanSlot <= 0 || toplamPortfoy <= 0) return 1;
  const base  = toplamPortfoy / Math.max(kalanSlot, 1);
  const sized = base * carpan * (safeMode ? 0.5 : 1.0);
  return Math.min(Math.max(sized, 1), toplamPortfoy * 0.20);
}

const autoSignal = {
  enabled:      false,
  blocker:      null  as AutoBlocker,
  blockerDetail: "",
  progress:     0,        // 0-100: positions/max for MAX_POSITIONS, 0 for hard blocks
  openCount:    0,
  effectiveMax: 0,
  regime:       null as import("./market-regime-engine").RegimeResult   | null,
  volatility:   null as import("./volatility-engine").VolatilityResult  | null,
  breadth:      null as import("./breadth-engine").BreadthResult        | null,
  cooldowns:    [] as Array<{ symbol: string; remainingMin: number }>,
  updatedAt:    null as string | null,
};

function setAutoSignal(
  blocker: AutoBlocker,
  blockerDetail: string,
  progress: number,
  extra?: { openCount?: number; effectiveMax?: number; cooldowns?: typeof autoSignal.cooldowns },
) {
  autoSignal.blocker       = blocker;
  autoSignal.blockerDetail = blockerDetail;
  autoSignal.progress      = Math.max(0, Math.min(100, Math.round(progress)));
  autoSignal.updatedAt     = new Date().toISOString();
  if (extra?.openCount    !== undefined) autoSignal.openCount    = extra.openCount;
  if (extra?.effectiveMax !== undefined) autoSignal.effectiveMax = extra.effectiveMax;
  if (extra?.cooldowns    !== undefined) autoSignal.cooldowns    = extra.cooldowns;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function startOfTodayMs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function checkDailyReset() {
  if (Date.now() > ks.dailyResetAt + 24 * 60 * 60 * 1000) {
    ks.dailyResetAt      = startOfTodayMs();
    ks.dailyRealizedPnl  = 0;
    ks.dailyStartEquity  = 0;
    ks.consecutiveSL     = 0;
    logger.info("Kill switch: daily stats reset");
  }
}

function dailyLossPct(): number {
  if (ks.dailyStartEquity <= 0) return 0;
  return Math.min(0, (ks.dailyRealizedPnl / ks.dailyStartEquity) * 100);
}

function isKillSwitchActive(): boolean {
  if (!ks.active) return false;
  if (ks.activeUntil && Date.now() > ks.activeUntil) {
    ks.active      = false;
    ks.reason      = null;
    ks.activeUntil = null;
    addLog({ action: "check", price: 0, message: "Kill switch süresi doldu — bot devam ediyor" });
    return false;
  }
  return true;
}

function activateKillSwitch(reason: string, durationMs: number) {
  ks.active      = true;
  ks.reason      = reason;
  ks.activeUntil = Date.now() + durationMs;
  pendingDcaIntent   = null;   // Kill switch: eski intent temizle
  forceNextTradeFlag = false;  // Kill switch: zorla giriş bayrağını sıfırla
  addLog({ action: "error", price: 0, message: `🛑 KİLL SWİTCH: ${reason}` });
  void sendAlert("🛑 Kill Switch Aktif", reason);
  logger.warn({ reason, durationMs }, "Kill switch activated");
}

// ── Execution safety — retry wrapper with exponential backoff ─────────────────

async function withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      consecutiveApiFailures = 0;  // reset on success
      return result;
    } catch (err) {
      lastErr = err;
      logger.warn({ err, attempt, label }, "API call failed, retrying");
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 1000 * attempt)); // 1s, 2s, 3s
      }
    }
  }
  consecutiveApiFailures++;
  if (consecutiveApiFailures >= MAX_API_FAILURES && !ks.active) {
    activateKillSwitch(
      `${MAX_API_FAILURES} ard arda API hatası — güvenlik durdurması`,
      30 * 60_000,
    );
  }
  throw lastErr;
}

// Spread check: fetch Kraken bid/ask, return spread % — >1% = skip trade
async function getKrakenTicker(symbol: string): Promise<{ spreadPct: number; midPrice: number }> {
  const KRAKEN_PAIRS: Record<string, string> = {
    "BTC/USDT": "XBTUSD", "ETH/USDT": "ETHUSD", "SOL/USDT": "SOLUSD",
    "XRP/USDT": "XRPUSD", "ADA/USDT": "ADAUSD", "DOGE/USDT": "XDGUSD", "BNB/USDT": "BNBUSD",
  };
  const pair = KRAKEN_PAIRS[symbol];
  if (!pair) return { spreadPct: 0, midPrice: 0 };
  try {
    const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pair}`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return { spreadPct: 0, midPrice: 0 };
    const json = await res.json() as { result: Record<string, { a: [string]; b: [string] }> };
    const t    = Object.values(json.result)[0];
    if (!t) return { spreadPct: 0, midPrice: 0 };
    const ask  = parseFloat(t.a[0]);
    const bid  = parseFloat(t.b[0]);
    const mid  = (ask + bid) / 2;
    return bid > 0
      ? { spreadPct: ((ask - bid) / bid) * 100, midPrice: mid }
      : { spreadPct: 0, midPrice: 0 };
  } catch {
    return { spreadPct: 0, midPrice: 0 };
  }
}

// ── Persistence ───────────────────────────────────────────────────────────────

function persistConfig() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const cfg: PersistedConfig = {
      enabled: state.enabled, mode: state.mode,
      buyBelowPrice: state.buyBelowPrice, sellAbovePrice: state.sellAbovePrice,
      buyAmountUsdt: state.buyAmountUsdt, riskPercent: state.riskPercent,
      totalAutoTrades: state.totalAutoTrades,
    };
    writeFileSync(STATE_FILE, JSON.stringify(cfg, null, 2));
  } catch (err) { logger.warn({ err }, "Could not persist autotrade state"); }
}

function persistPositions() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(POSITIONS_FILE, JSON.stringify(positions, null, 2));
  } catch (err) { logger.warn({ err }, "Could not persist positions"); }
}

function loadPersistedConfig(): PersistedConfig | null {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")) as PersistedConfig; }
  catch { return null; }
}

function persistDca() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(DCA_FILE, JSON.stringify(dca, null, 2));
  } catch (err) { logger.warn({ err }, "Could not persist DCA state"); }
}

function loadDcaState() {
  try {
    const raw = JSON.parse(readFileSync(DCA_FILE, "utf8")) as Partial<DcaState>;
    Object.assign(dca, raw);
  } catch { /* no file yet */ }
}

// ── Legacy migration (process.cwd() → __dirname path) ─────────────────────────
// __dirname fix öncesi state dosyaları yanlış path'e yazılıyordu.
// İlk boot'ta eski dosyaları tespit edip doğru yere taşıyoruz.
function migrateLegacyDcaState() {
  try {
    const legacyPath = join(process.cwd(), "dca-state.json");
    if (legacyPath === DCA_FILE) return;                          // zaten aynı path
    const raw = JSON.parse(readFileSync(legacyPath, "utf8")) as Partial<DcaState>;
    const legacyCycles = raw.totalCycles ?? 0;
    if (legacyCycles > 0 && dca.totalCycles === 0) {
      // Eski dosyada data var, yenide 0 — migrate et
      Object.assign(dca, raw);
      persistDca();
      logger.info({ from: legacyPath, totalCycles: dca.totalCycles, totalProfit: dca.totalProfit },
        "Legacy DCA state migrate edildi → doğru yola taşındı");
    }
  } catch { /* eski dosya yok, sorun değil */ }
}

function migrateLegacyConfig() {
  try {
    const legacyPath = join(process.cwd(), "autotrade-state.json");
    if (legacyPath === STATE_FILE) return;
    const raw = JSON.parse(readFileSync(legacyPath, "utf8")) as PersistedConfig;
    const legacyTrades = raw.totalAutoTrades ?? 0;
    if (legacyTrades > 0 && state.totalAutoTrades === 0) {
      state.totalAutoTrades = legacyTrades;
      persistConfig();
      logger.info({ from: legacyPath, totalAutoTrades: state.totalAutoTrades },
        "Legacy autotrade state migrate edildi");
    }
  } catch { /* eski dosya yok, sorun değil */ }
}

function loadPositions() {
  try {
    const raw    = readFileSync(POSITIONS_FILE, "utf8");
    const loaded = JSON.parse(raw) as Record<string, Position>;
    // Back-compat: assign default SL/TP if missing
    Object.entries(loaded).forEach(([sym, pos]) => {
      positions[sym] = {
        ...pos,
        stopLossPct:   pos.stopLossPct   ?? FALLBACK_STOP_LOSS_PCT,
        takeProfitPct: pos.takeProfitPct ?? FALLBACK_TAKE_PROFIT_PCT,
        atrAtEntry:       pos.atrAtEntry       ?? 0,
        trailingMode:     pos.trailingMode     ?? "none",
        qualityScore:     pos.qualityScore     ?? 0,
        partialTakenAtr1: pos.partialTakenAtr1 ?? false,
        partialTakenAtr2: pos.partialTakenAtr2 ?? false,
        partialTakenAtr3: pos.partialTakenAtr3 ?? false,
      };
    });
    logger.info({ count: Object.keys(positions).length }, "Positions loaded from disk");
  } catch { /* no file yet */ }
}

// ── Exchange helpers ───────────────────────────────────────────────────────────

// Her coin için doğru lot-size precision — Hata #3 düzeltmesi
// ── Precision cache: sembol → ondalık basamak sayısı ──────────────────────────
const precisionCache = new Map<string, number>();

function getAmountPrecision(sym: string): number {
  // 1. Dinamik cache (Binance'dan çekilmiş)
  const cached = precisionCache.get(sym);
  if (cached !== undefined) return cached;
  // 2. Sembol bazlı kesin değerler (Binance LOT_SIZE stepSize)
  const PREC: Record<string, number> = {
    BTCUSDT: 6,   // 0.000187
    ETHUSDT: 4,   // 0.0049, 0.0050
    BNBUSDT: 3,   // 0.011, 0.012
    SOLUSDT: 3,   // 0.069, 0.070
    XRPUSDT: 1,   // 3.8, 3.9, 4.0
    NEARUSDT: 1,  // 8.4, 8.5
    ARBUSDT: 1,   // 9.7, 9.8
    LINKUSDT: 2,  // 0.54, 0.55
    AVAXUSDT: 2,  // 0.83, 0.84
    ATOMUSDT: 2,  // 1.96, 1.97
    DOGEUSDT: 0,  // 49, 50 (tam sayı)
    TRXUSDT: 0,   // 14, 15 (tam sayı)
    ADAUSDT: 0,   // 42, 43 (tam sayı)
  };
  if (sym in PREC) return PREC[sym]!;
  // 3. Pattern fallback — bilinmeyen semboller için
  if (sym.includes("SHIB") || sym.includes("FLOKI") || sym.includes("PEPE")) return 0;
  if (sym.includes("BNB")) return 3;
  if (sym.includes("ETH")) return 4;
  return 2; // güvenli orta değer
}

/** Binance exchangeInfo'dan stepSize hesapla, cache'e yaz */
async function resolveAmountPrecision(sym: string): Promise<number> {
  const cached = precisionCache.get(sym);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(
      `https://api.binance.com/api/v3/exchangeInfo?symbol=${sym}`,
      { signal: AbortSignal.timeout(6_000) }
    );
    if (res.ok) {
      const data = await res.json() as {
        symbols: Array<{ filters: Array<{ filterType: string; stepSize?: string }> }>
      };
      const lotFilter = data.symbols[0]?.filters.find(f => f.filterType === "LOT_SIZE");
      const stepSize  = lotFilter?.stepSize ?? "1";
      // stepSize örn. "0.001" → precision = 3
      const prec = stepSize.includes(".")
        ? stepSize.replace(/0+$/, "").split(".")[1]?.length ?? 0
        : 0;
      precisionCache.set(sym, prec);
      logger.info({ sym, stepSize, prec }, "precision cache güncellendi");
      return prec;
    }
  } catch (err) {
    logger.warn({ err, sym }, "exchangeInfo çekilemedi, fallback kullanılıyor");
  }
  const fallback = getAmountPrecision(sym);
  precisionCache.set(sym, fallback);
  return fallback;
}

function makeMarket(symbol: string): ccxt.Market {
  const binanceId  = BINANCE_SYMBOLS[symbol] ?? symbol.replace("/", "");
  const [base, quote] = symbol.split("/") as [string, string];
  return {
    id: binanceId, symbol, base, quote,
    baseId: base, quoteId: quote, active: true, type: "spot",
    spot: true, margin: false, swap: false, future: false, option: false,
    contract: false, settle: undefined, settleId: undefined,
    contractSize: undefined, linear: undefined, inverse: undefined,
    expiry: undefined, expiryDatetime: undefined, strike: undefined,
    optionType: undefined, taker: 0.001, maker: 0.001,
    percentage: true, tierBased: false, feeSide: "get",
    precision: { amount: getAmountPrecision(symbol), price: 8 },
    limits: {
      amount: { min: 0.00001, max: undefined },
      price: { min: 0.00000001, max: undefined },
      cost: { min: 1, max: undefined },
      leverage: { min: undefined, max: undefined },
      market: { min: undefined, max: undefined },
    },
    info: {}, created: undefined,
  };
}

function getExchange(extraSymbols: string[] = []): ccxt.Exchange {
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (!apiKey || !secret) throw new Error("EXCHANGE credentials not set");
  const exchangeId  = (process.env["EXCHANGE_ID"] ?? "binance") as keyof typeof ccxt;
  const ExchangeClass = ccxt[exchangeId] as new (config: object) => ccxt.Exchange;
  const proxyUrl = process.env["HTTPS_PROXY"] ?? process.env["HTTP_PROXY"] ?? "";
  const proxyConfig = proxyUrl
    ? (proxyUrl.startsWith("socks") ? { socksProxy: proxyUrl } : { httpProxy: proxyUrl })
    : {};
  const exchange = new ExchangeClass({ apiKey, secret, enableRateLimit: true, ...proxyConfig, options: { fetchCurrencies: false, adjustForTimeDifference: false } });
  const ex = exchange as unknown as Record<string, unknown>;
  const allSymbols = [...new Set([...SUPPORTED_SYMBOLS, ...extraSymbols])];
  const markets: Record<string, ccxt.Market>   = {};
  const marketsById: Record<string, ccxt.Market> = {};
  allSymbols.forEach(sym => {
    const market = makeMarket(sym);
    markets[sym] = market;
    const mid    = BINANCE_SYMBOLS[sym] ?? sym.replace("/", "");
    marketsById[mid] = market;
  });
  ex["markets"]    = markets;
  ex["marketsById"] = marketsById;
  ex["symbols"]    = allSymbols;
  ex["ids"]        = allSymbols.map(s => BINANCE_SYMBOLS[s] ?? s.replace("/", ""));
  ex["currencies"] = {};
  (ex["has"] as Record<string, unknown>)["fetchCurrencies"] = false;
  return exchange;
}

async function fetchBalances() {
  const exchange = getExchange();
  const [spotBal, fundBal] = await Promise.allSettled([
    exchange.fetchBalance({ type: "spot" }),
    exchange.fetchBalance({ type: "funding" }),
  ]);
  return { spot: spotBal, fund: fundBal };
}

async function fetchCurrentBtcPrice(): Promise<number> {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Kraken API error: ${res.status}`);
  const json = await res.json() as { error: string[]; result: Record<string, { c: [string, string] }> };
  if (json.error?.length) throw new Error(`Kraken: ${json.error.join(", ")}`);
  const ticker = Object.values(json.result)[0];
  if (!ticker) throw new Error("No Kraken ticker data");
  return parseFloat(ticker.c[0]);
}

// ── Log helper ────────────────────────────────────────────────────────────────

function addLog(entry: Omit<AutoTradeLogEntry, "id" | "timestamp">) {
  const full: AutoTradeLogEntry = { id: randomUUID(), timestamp: new Date().toISOString(), ...entry };
  log.unshift(full);
  if (log.length > 200) log.length = 200;
  return full;
}

function getTotal(balance: unknown, currency: string): number {
  return (balance as CcxtBalance)?.total?.[currency] ?? 0;
}

// ── Likidite yardımcısı: kârlı pozisyonları satarak USDT oluştur ──────────────
// Önce en kârlı pozisyonun %50'si satılır; USDT yoksa zarardaki de dahil edilir.
const LIQ_MIN_PROFIT_PCT = 1.0;   // normal mod: min %1 kârda sat
const LIQ_SELL_FRACTION  = 0.5;   // her pozisyonun en fazla %50'sini sat
const LIQ_EMERGENCY_THRESHOLD_PCT = 10; // ihtiyacın <%10'u varsa acil mod (zararda da sat)

async function ensureLiquidity(
  requiredUsdt: number,
  excludeSymbol?: string,
): Promise<{ usdtCreated: number; liquidated: string[] }> {
  const result = { usdtCreated: 0, liquidated: [] as string[] };

  // Güncel USDT bakiyesini ölç
  const { spot, fund } = await fetchBalances();
  const spotVal    = spot.status === "fulfilled" ? spot.value : null;
  const fundVal    = fund.status === "fulfilled" ? fund.value : null;
  const currentUsdt = getTotal(spotVal, "USDT") + getTotal(fundVal, "USDT")
                    + getTotal(spotVal, "LDUSDT") + getTotal(fundVal, "LDUSDT");

  if (currentUsdt >= requiredUsdt) return result;

  const usdtNeeded = requiredUsdt - currentUsdt;
  let collected    = 0;
  const emergency  = currentUsdt < requiredUsdt * (LIQ_EMERGENCY_THRESHOLD_PCT / 100);

  // Kâr eşiğini geçen pozisyonları kârlılık sırasına göre sırala
  const candidates = Object.values(positions)
    .filter(p => p.symbol !== excludeSymbol && p.amount > 0.00001)
    .filter(p => {
      const pnlPct = p.lastKnownPrice > 0 && p.buyPrice > 0
        ? ((p.lastKnownPrice - p.buyPrice) / p.buyPrice) * 100
        : 0;
      // Acil modda: -2%'ye kadar zararı da kabul et; normal modda min %1 kâr
      return emergency ? pnlPct > -2 : pnlPct >= LIQ_MIN_PROFIT_PCT;
    })
    .sort((a, b) => {
      const pnlA = a.lastKnownPrice > 0 ? (a.lastKnownPrice - a.buyPrice) / a.buyPrice : -Infinity;
      const pnlB = b.lastKnownPrice > 0 ? (b.lastKnownPrice - b.buyPrice) / b.buyPrice : -Infinity;
      return pnlB - pnlA; // en kârlı önce
    });

  if (candidates.length === 0) return result;

  for (const pos of candidates) {
    if (collected >= usdtNeeded) break;
    const expectedProceeds = pos.amount * LIQ_SELL_FRACTION * pos.lastKnownPrice;
    if (expectedProceeds < 1) continue; // Binance min notional
    try {
      await executePartialSell(
        pos.symbol,
        LIQ_SELL_FRACTION,
        pos.lastKnownPrice,
        `💧 Likidite: ${excludeSymbol ?? "alım"} için USDT oluşturuldu`,
      );
      collected += expectedProceeds;
      result.liquidated.push(`${pos.symbol.split("/")[0]}→$${expectedProceeds.toFixed(0)}`);
      logger.info(
        { symbol: pos.symbol, fraction: LIQ_SELL_FRACTION, expectedProceeds, stillNeeded: Math.max(0, usdtNeeded - collected) },
        "ensureLiquidity: kısmi satış yapıldı",
      );
    } catch (liqErr) {
      logger.warn({ liqErr, symbol: pos.symbol }, "ensureLiquidity: satış başarısız");
    }
  }

  result.usdtCreated = collected;

  if (result.usdtCreated > 0) {
    void sendAlert(
      "💧 Otomatik Likidite",
      `Satılan: ${result.liquidated.join(", ")}\nOluşturulan: $${result.usdtCreated.toFixed(2)}\nHedef: ${excludeSymbol ?? "alım"}${emergency ? " [ACİL MOD]" : ""}`,
    );
  }

  return result;
}

// ── Trade execution ───────────────────────────────────────────────────────────

async function executeBuy(
  symbol: string,
  amountUsdt: number,
  price: number,
  reason: string,
  slPct: number,
  tpPct: number,
  atr = 0,
  qualityScore = 0,
  entryCtx?: { volatilityAtEntry: string; exposureAtEntry: number },
) {
  // Buy lock — DCA alımıyla eşzamanlı çalışmayı engelle
  if (buyInProgress) {
    addLog({ action: "check", price, message: `⚙️ Auto: ${symbol} alım kilidi (DCA işleniyor)` });
    return;
  }
  // ── Katman 3: TradingLock + coin mutex ────────────────────────────────────
  // Katman 1 (orchestrator) + Katman 2 (simple-bot) geçildiyse bile bu bariyer çalışır.
  const _base = symbol.split("/")[0] ?? symbol;
  if (!isBuyAllowed(_base)) {
    addLog({ action: "check", price, message: `🔒 [executeBuy] TradingLock: ${symbol} alımı engellendi` });
    return;
  }
  if (!acquireCoinMutex(_base)) {
    addLog({ action: "check", price, message: `🔒 [executeBuy] Coin mutex: ${symbol} zaten işlemde` });
    return;
  }
  try {  // ← Katman 3 mutex finally wrapper — her çıkışta releaseCoinMutex çağrılır
  // ── Shadow mode (sadece paper trading — gerçek emir yok) ─────────────────
  // NOT: shadow+live paralel için isShadowEngineActive() kanalı kullanılır.
  if (state.shadowMode) {
    const base      = symbol.split("/")[0]!;
    const coin      = base;
    shadowEngineBuy(coin, amountUsdt, price, slPct, tpPct);
    state.totalAutoTrades++;
    persistConfig();
    if (ks.dailyStartEquity === 0) ks.dailyStartEquity = amountUsdt / (state.riskPercent / 100);
    const simAmount = amountUsdt / price;
    const msg = `📝 SHADOW-BUY ${symbol}: $${amountUsdt.toFixed(2)} → ${simAmount.toFixed(6)} ${base} @ $${price.toFixed(4)} [sanal — gerçek emir yok]`;
    state.lastAction = msg;
    addLog({ action: "buy", price, amount: simAmount, cost: amountUsdt, message: msg });
    return;
  }

  execHealth.lastOrderAttemptAt = new Date().toISOString();
  execHealth.totalOrderAttempts++;
  execHealth.dailyOrdersSent++;
  const exchange   = getExchange();
  const amountCoin = amountUsdt / price;
  let order: Awaited<ReturnType<typeof exchange.createMarketBuyOrder>>;
  try {
    order = await exchange.createMarketBuyOrder(symbol, amountCoin);
  } catch (buyErr) {
    const em = buyErr instanceof Error ? buyErr.message : String(buyErr);
    execHealth.lastBinanceRejectAt  = new Date().toISOString();
    execHealth.lastBinanceRejectMsg = `Auto-buy ${symbol}: ${em}`;
    execHealth.totalBinanceRejects++;
    throw buyErr;
  }
  state.totalAutoTrades++;
  persistConfig();
  const filledAmount = order.filled ?? order.amount ?? amountCoin;
  // Gerçek fill fiyatı: CCXT order.average > pre-order ticker > fallback
  const fillPrice = (typeof order.average === "number" && order.average > 0)
    ? order.average
    : (typeof order.price  === "number" && order.price  > 0) ? order.price : price;
  // Gerçek maliyet: CCXT order.cost (cummulativeQuoteQty) varsa kullan,
  // 0 veya tanımsız ise filledAmount × fillPrice ile hesapla (??  0'ı atlamaz)
  const actualCost = (typeof order.cost === "number" && order.cost > 0)
    ? order.cost
    : (filledAmount * fillPrice) || amountUsdt;
  const base = symbol.split("/")[0]!;
  const msg  = `AUTO-BUY ${symbol}: $${actualCost.toFixed(2)} → ${filledAmount.toFixed(6)} ${base} @ $${fillPrice.toFixed(4)} | SL:${slPct.toFixed(1)}% TP:${tpPct.toFixed(1)}% | ${reason}`;
  state.lastAction = msg;
  addLog({ action: "buy", price: fillPrice, amount: filledAmount, cost: actualCost, message: msg });

  positions[symbol] = {
    symbol, amount: filledAmount, buyPrice: fillPrice,
    buyTimestamp: new Date().toISOString(),
    peakPrice: fillPrice, lastKnownPrice: fillPrice, lastPriceAt: new Date().toISOString(),
    stopLossPct: slPct, takeProfitPct: tpPct,
    atrAtEntry: atr, trailingMode: "none", qualityScore,
    partialTakenAtr1: false, partialTakenAtr2: false, partialTakenAtr3: false,
    entryReason: reason, ...entryCtx,
  };
  persistPositions();
  execHealth.lastFilledBuyAt    = new Date().toISOString();
  execHealth.lastFilledBuyPrice = fillPrice;
  execHealth.dailyFillsBuy++;
  // AFE: buy oldu → güncelle (gap küçüldü, mod yumuşayabilir)
  { const a = updateAdaptiveEngine(execHealth.dailySignals, execHealth.dailyFillsBuy);
    execHealth.adaptiveMode = a.mode; execHealth.adaptiveGap = a.executionGap;
    execHealth.adaptiveCooldownMult = a.cooldownMult; execHealth.adaptiveDipRelaxPct = a.dipRelaxPct; }

  // Reset consecutive SL on a successful buy
  ks.consecutiveSL = 0;
  // Record starting equity for this day if not set
  if (ks.dailyStartEquity === 0) ks.dailyStartEquity = amountUsdt / (state.riskPercent / 100);

  logger.info({ symbol, price: fillPrice, amountCoin: filledAmount, orderId: order.id, slPct, tpPct }, "Auto-buy executed");
  } finally {
    releaseCoinMutex(_base);  // Katman 3: her çıkışta (hata dahil) mutex serbest
  }
}

// ── Partial sell: reduce position size, keep remainder for trailing ───────────
async function executePartialSell(
  symbol:   string,
  fraction: number,   // 0.30 = 30%
  price:    number,
  reason:   string,
): Promise<void> {
  const pos = positions[symbol];
  if (!pos || pos.amount <= 0) return;

  const sellAmount = pos.amount * fraction;
  // CCXT kendi precision formatlamasını yapar — Hata #1 + #3 düzeltmesi
  const exchange  = getExchange([symbol]);
  const sellOrder = await exchange.createMarketSellOrder(symbol, sellAmount);
  const proceeds  = sellOrder.cost ?? sellAmount * price;
  const base       = symbol.split("/")[0] ?? symbol;
  const pnl        = (price - pos.buyPrice) * sellAmount;

  // Reduce position, do NOT delete
  pos.amount -= sellAmount;
  ks.dailyRealizedPnl += pnl;

  const msg = `⚡ KISMÎ KÂR AL %${Math.round(fraction * 100)}: ${reason} | ${sellAmount.toFixed(6)} ${base} @ $${price.toFixed(4)} | kâr: +$${pnl.toFixed(2)}`;
  state.lastAction = msg;
  addLog({ action: "sell", price, amount: sellAmount, cost: proceeds, message: msg });

  persistPositions();
  void sendAlert(`⚡ Kısmi Kâr: ${symbol}`, msg);
  logger.info({ symbol, fraction, price, pnl: pnl.toFixed(2) }, "Partial sell executed");
}

async function executeSell(
  symbol: string,
  coinAmount: number,
  price: number,
  reason: string,
  isStopLoss = false,
) {
  // ── Shadow mode (paper trading — gerçek emir yok) ────────────────────────
  if (state.shadowMode) {
    const coin = symbol.split("/")[0]!;
    const avgEntry = getShadowAvgEntry(coin);   // satış öncesi al
    shadowEngineSell(coin, price, reason);
    const grossPnl        = avgEntry > 0 ? (price - avgEntry) * coinAmount : 0;
    // Komisyon düşülmüş net PnL (BNB: %0.075 her yön = %0.15 toplam)
    const COMMISSION_RATE = 0.00075;
    const commission      = (avgEntry * coinAmount + price * coinAmount) * COMMISSION_RATE;
    const pnl             = grossPnl - commission;
    state.paperPnl      += pnl;
    ks.dailyRealizedPnl += pnl;
    cb.recentPnls = [...cb.recentPnls.slice(-4), pnl];
    const last3 = cb.recentPnls.slice(-3);
    if (last3.length === 3 && last3.every(p => p < 0) && cb.pauseUntil <= Date.now()) {
      cb.pauseUntil = Date.now() + 2 * 60 * 60_000;
      const losses = last3.map(p => `$${p.toFixed(2)}`).join(" · ");
      addLog({ action: "error", price, message: `🔌 DEVRE KESİCİ: 3 art arda zarar [${losses}] — 2 saat yeni alım yok` });
      void sendAlert("🔌 Devre Kesici Aktif", `3 art arda zarar: ${losses}\n2 saat yeni alım yok.`);
    }
    state.totalAutoTrades++;
    persistConfig();
    if (isStopLoss) { ks.consecutiveSL++; } else { ks.consecutiveSL = 0; }
    const base = symbol.split("/")[0]!;
    const msg  = `📝 SHADOW-SELL ${symbol}: ${coinAmount.toFixed(6)} ${base} @ $${price.toFixed(4)} [sanal]`;
    state.lastAction = msg;
    addLog({ action: "sell", price, amount: coinAmount, cost: coinAmount * price, message: msg });
    return;
  }

  // Binance REST API ile satış — CCXT dahili .includes() hatasını önler
  const binSymSell = symbol.replace("/", "");
  const baseSell   = symbol.split("/")[0]!;
  const precSell   = baseSell === "BTC" ? 5 : baseSell === "ETH" ? 4 : baseSell === "XRP" ? 0 : 6;
  const stepSell   = precSell === 0 ? 1 : Math.pow(10, -precSell);
  const sellQty    = precSell === 0
    ? Math.floor(coinAmount)
    : parseFloat((Math.floor(coinAmount / stepSell) * stepSell).toFixed(precSell));
  const sellRes    = await binanceDcaOrder("SELL", { symbol: binSymSell, type: "MARKET", quantity: sellQty.toFixed(precSell) });
  state.totalAutoTrades++;
  persistConfig();
  const qty  = parseFloat(sellRes.executedQty)        || coinAmount;
  const cost = parseFloat(sellRes.cummulativeQuoteQty) || coinAmount * price;
  execHealth.lastFilledSellAt    = new Date().toISOString();
  execHealth.lastFilledSellPrice = price;
  execHealth.dailyFillsSell++;
  const base = symbol.split("/")[0]!;
  const msg  = `AUTO-SELL ${symbol}: ${qty.toFixed(6)} ${base} → $${cost.toFixed(2)} @ $${price.toFixed(4)} | ${reason}`;
  state.lastAction = msg;
  addLog({ action: "sell", price, amount: coinAmount, cost, message: msg });

  // Track PnL for kill switch + efficiency tracker
  const pos = positions[symbol];
  if (pos) {
    const pnl = (price - pos.buyPrice) * coinAmount;
    ks.dailyRealizedPnl += pnl;
    if (pnl > 0) { addCapturedWinPnl(pnl, lastRegimeResult?.mode); }
    // Circuit breaker: track consecutive losses
    cb.recentPnls = [...cb.recentPnls.slice(-4), pnl];
    const last3Real = cb.recentPnls.slice(-3);
    if (last3Real.length === 3 && last3Real.every(p => p < 0) && cb.pauseUntil <= Date.now()) {
      cb.pauseUntil = Date.now() + 2 * 60 * 60_000;
      const losses = last3Real.map(p => `$${p.toFixed(2)}`).join(" · ");
      addLog({ action: "error", price, message: `🔌 DEVRE KESİCİ: 3 art arda zarar [${losses}] — 2 saat yeni alım yok` });
      void sendAlert("🔌 Devre Kesici Aktif", `3 art arda zarar: ${losses}\n2 saat yeni alım yok.`);
    }
  }

  if (isStopLoss) {
    ks.consecutiveSL++;
    if (ks.consecutiveSL >= KS_CONSECUTIVE_SL) {
      activateKillSwitch(
        `${KS_CONSECUTIVE_SL} ard arda stop-loss tetiklendi — 1 saat bekleme`,
        60 * 60_000
      );
    }
  } else {
    ks.consecutiveSL = 0;
  }

  // ── Record to analytics engine ────────────────────────────────────────────
  if (pos) {
    recordTrade({
      symbol,
      buyPrice:          pos.buyPrice,
      sellPrice:         price,
      amount:            coinAmount,
      buyTimestamp:      pos.buyTimestamp,
      regime:            lastRegimeResult?.mode ?? "unknown",
      exitReason:        reason,
      qualityScore:      pos.qualityScore ?? 0,
      entryReason:       pos.entryReason,
      volatilityAtEntry: pos.volatilityAtEntry,
      exposureAtEntry:   pos.exposureAtEntry,
    });
  }
  delete positions[symbol];
  notifiedDoubleProfit.delete(symbol);
  lastSoldAt[symbol] = Date.now();
  persistPositions();

  logger.info({ symbol, price, coinAmount }, "Auto-sell executed");
}

// ── Kill switch checks ────────────────────────────────────────────────────────

function evaluateKillSwitch(totalUsdt: number): void {
  checkDailyReset();

  // Record starting equity once
  if (ks.dailyStartEquity === 0 && totalUsdt > 0) ks.dailyStartEquity = totalUsdt;

  // Daily loss check
  const dlPct = dailyLossPct();
  if (dlPct < -KS_DAILY_LOSS_PCT && !ks.active) {
    const lossUsdt   = ks.dailyStartEquity * Math.abs(dlPct) / 100;
    const resumeTime = new Date(Date.now() + 24 * 60 * 60_000)
      .toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short" });
    activateKillSwitch(
      `Günlük kayıp ${dlPct.toFixed(1)}% — 24 saat bekleme`,
      24 * 60 * 60_000
    );
    void sendAlert(
      "🛑 Bot Durduruldu — %5 Zarar Limiti",
      `Günlük zarar eşiği aşıldı, trading durduruldu.\n\n` +
      `Günlük kayıp: ${dlPct.toFixed(2)}% (≈ $${lossUsdt.toFixed(2)})\n` +
      `Başlangıç portföy: $${ks.dailyStartEquity.toFixed(2)}\n` +
      `Şu anki bakiye: $${totalUsdt.toFixed(2)}\n\n` +
      `⏱ Bot ${resumeTime} sonra otomatik devam edecek.\n` +
      `Açık pozisyonlar stop-loss korumasında.`,
    );
  }

  // Weekly DD check → safe mode (logged but buys still blocked via safeMode flag)
  const weeklyLoss = totalUsdt > 0 && ks.dailyStartEquity > 0
    ? ((totalUsdt - ks.dailyStartEquity) / ks.dailyStartEquity) * 100
    : 0;
  if (weeklyLoss < -KS_WEEKLY_LOSS_PCT && !ks.safeMode) {
    ks.safeMode = true;
    addLog({ action: "error", price: 0, message: `⚠️ SAFE MODE: haftalık düşüş ${weeklyLoss.toFixed(1)}%` });
    void sendAlert("⚠️ Safe Mode Aktif", `Haftalık düşüş ${weeklyLoss.toFixed(1)}% — risk azaltıldı`);
  } else if (weeklyLoss > -(KS_WEEKLY_LOSS_PCT / 2)) {
    ks.safeMode = false;
  }
}

// ── Auto strategy ─────────────────────────────────────────────────────────────

async function runAutoStrategy() {
  try {
    state.lastChecked = new Date().toISOString();

    // ── Execute approved CAUTION buys from previous cycle ────────────────────
    const approved = popApproved();
    for (const a of approved) {
      try {
        addLog({ action: "check", price: a.price, message: `✅ ${a.symbol} onaylandı — CAUTION alımı başlatılıyor` });
        await withRetry(
          () => executeBuy(a.symbol, a.amountUsdt, a.price, `[ONAYLANDI-CAUTION] ${a.reason}`, a.slPct, a.tpPct, a.atr, a.qualityScore),
          `buy ${a.symbol} (caution-approved)`,
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        addLog({ action: "error", price: a.price, message: `Onaylı alım hatası (${a.symbol}): ${errMsg}` });
        void sendAlert(`Alım Başarısız — ${a.symbol}`, errMsg);
      }
    }

    // ── 0. Market regime + volatility engines (parallel) ─────────────────────
    let regime:     RegimeResult    | null = lastRegimeResult;
    let vol:        VolatilityResult| null = lastVolatility;
    let marketFilter                       = lastMarketFilter;

    const [regimeRes, volRes, filterRes] = await Promise.allSettled([
      getMarketRegime(),
      getVolatilityRegime(),
      getBtcGlobalFilter(),
    ]);

    if (regimeRes.status === "fulfilled") {
      regime           = regimeRes.value;
      lastRegimeResult = regime;
    } else {
      logger.warn({ err: regimeRes.reason }, "Market regime fetch failed — using last known");
    }

    if (volRes.status === "fulfilled") {
      vol           = volRes.value;
      lastVolatility = vol;
    } else {
      logger.warn({ err: volRes.reason }, "Volatility regime fetch failed — using last known");
    }

    if (filterRes.status === "fulfilled") {
      marketFilter     = filterRes.value;
      lastMarketFilter = marketFilter;
    }

    // ── Log regime metrics ────────────────────────────────────────────────────
    if (regime) {
      addLog({
        action: "check",
        price:  regime.btcPrice,
        message: `🎯 Mod: ${regime.mode} | ADX: ${regime.adx4h.toFixed(0)} | EMA200: $${regime.ema200_4h.toFixed(0)} | Bütçe: %${(regime.budgetMultiplier * 100).toFixed(0)} | Max pos: ${regime.maxPositions}${regime.inCooldown ? ` [cooldown ${regime.cooldownRemainingMin}dk]` : ""}`,
      });
    }
    if (vol) {
      addLog({
        action: "check",
        price:  0,
        message: `📊 Volatilite: ${vol.regime.toUpperCase()} (${vol.realizedVol24h.toFixed(2)}%) | Boyut: ×${vol.positionSizeMultiplier} | SL: ×${vol.slMultiplier}`,
      });
    }

    // ── Market Breadth check ──────────────────────────────────────────────────
    const breadthRes = await getMarketBreadth().catch((err: unknown) => {
      logger.warn({ err }, "Breadth check failed — proceeding without gate");
      return null;
    });
    if (breadthRes) lastBreadth = breadthRes;
    if (breadthRes) {
      addLog({
        action: "check", price: 0,
        message: `🌐 Piyasa Genişliği: ${breadthRes.regime.toUpperCase()} %${breadthRes.breadthPct.toFixed(0)} — ${breadthRes.aboveEma50}/${breadthRes.total} coin EMA50 üstünde`,
      });
    }

    // ── Dynamic coin rotation + scan ─────────────────────────────────────────
    const signals = await scanActiveMarkets();
    addLog({ action: "check", price: 0, message: `Tarama: ${signals.length} coin analiz edildi (dinamik liste)` });

    // ── Piyasa bağlamı + dinamik parametreler (her scan'de güncellenir) ───────
    const _orchDecNow     = getOrchestratorState().lastDecision;
    const dynRsTopN       = getRsTopN(_orchDecNow?.maxPositions ?? 3, _orchDecNow?.scenario ?? "SIDEWAYS");
    if (_orchDecNow?.scenario) setShadowEngineRegime(_orchDecNow.scenario);
    const mktCtx          = getActiveMarketContext();
    const effectiveLive   = getEffectiveLiveMode();
    const effectiveShadow = getEffectiveShadowMode();
    const anyMrMode       = effectiveLive === "MEAN_REVERSION" || effectiveShadow === "MEAN_REVERSION";

    // ── Giriş Filtresi: RS + Momentum ────────────────────────────────────────
    // 1) Fiyat tamponunu her cycle güncelle
    for (const sig of signals) updateSignalBuffer(sig.symbol, sig.currentPrice);

    // 2) Relative Strength — buy adaylarını son ~14dk'ya göre sırala, top-N al
    const rsCandidates: Array<{ symbol: string; rs: number }> = [];
    for (const s of signals) {
      if (s.signal !== "buy" || positions[s.symbol]) continue;
      const rs = getRS15m(s.symbol);
      if (rs !== null) rsCandidates.push({ symbol: s.symbol, rs });
    }
    rsCandidates.sort((a, b) => b.rs - a.rs);
    const rsTopSet = new Set(rsCandidates.slice(0, dynRsTopN).map(x => x.symbol));
    const rsReady  = rsCandidates.length > 0;  // en az 7 cycle birikmeli

    // 3) Filtrelenmiş sinyal listesi (exit loop için signals değişmez)
    //    Buy sinyalleri: RS top-N, momentum (son 3+6 tick) ve MR (mod gerektiriyorsa) şartı
    const _scanBuf: CoinScanEntry[] = [];
    const signalsBuyFiltered = signals.map(s => {
      if (s.signal === "sell") {
        _scanBuf.push({ symbol: s.symbol, signal: "sell", qualScore: s.qualityScore, rsOk: null, momOk: null, mrOk: null, filterPass: false, blocked: null });
        return s;
      }
      if (s.signal !== "buy" || positions[s.symbol]) return s;
      const rsOk  = !rsReady || rsTopSet.has(s.symbol);  // veri yoksa geç (startup grace)
      const momOk = passesMomentum(s.symbol);
      const mrOk  = !anyMrMode || meanReversionSignal(s.symbol);
      const filterPass = rsOk && momOk && mrOk;
      _scanBuf.push({
        symbol: s.symbol, signal: filterPass ? "buy" : "hold", qualScore: s.qualityScore,
        rsOk, momOk, mrOk, filterPass,
        blocked: !rsOk ? "RS" : !momOk ? "Mom" : (!mrOk && anyMrMode ? "MR" : null),
      });
      if (filterPass) return s;
      const bufLen = signalPriceBuffer[s.symbol]?.length ?? 0;
      const rsVal  = getRS15m(s.symbol);
      addLog({
        action: "check", price: s.currentPrice,
        message: `${s.symbol} giriş filtresi: RS${rsOk ? "✓" : `✗(${rsVal !== null ? rsVal.toFixed(2)+"%" : "yok"})`} Mom${momOk ? "✓" : `✗(${bufLen}tick)`}${anyMrMode ? ` MR${mrOk ? "✓" : "✗"}` : ""}`,
      });
      return { ...s, signal: "hold" as const, reason: `${s.reason} | RS${rsOk ? "✓" : "✗"} Mom${momOk ? "✓" : "✗"}${anyMrMode ? ` MR${mrOk ? "✓" : "✗"}` : ""}` };
    });
    lastScanSummary = _scanBuf;

    if (rsReady) {
      addLog({ action: "check", price: 0, message: `📊 RS sıralaması: ${rsCandidates.map(x => `${x.symbol.replace("/USDT","")}(${x.rs.toFixed(2)}%)`).join(" > ")} → Top-${dynRsTopN}: ${[...rsTopSet].join(", ")}` });
    }

    // Raw qualified signals — used by utilization tracker for early-gate accounting
    const rawQualThreshold = mktCtx
      ? getMinQuality(mktCtx, effectiveLive)
      : (regime?.mode === "CAUTION" || regime?.mode === "RECOVERY") ? 48 : 55;
    const rawQualified = signalsBuyFiltered.filter(s => s.signal === "buy" && !positions[s.symbol] && s.qualityScore >= rawQualThreshold);
    // Resolve pending missed-opportunity checks with this scan's fresh prices
    { const pm: Record<string, number> = {}; for (const s of signals) pm[s.symbol] = s.currentPrice; resolveMissedOpportunities(pm); updateShadowEnginePrices(pm); if (state.shadowMode) checkShadowEngineExits(); }
    // ── Shadow bağımsız karar döngüsü ────────────────────────────────────────
    // Shadow kendi sermayesine göre ayrı slot hesaplar — live'dan bağımsız.
    // CHAOS'ta shadow alımı: sadece shadowChaosAllow=true ise devam et.
    if (isShadowEngineActive()) {
      const orchStateShadow = getOrchestratorState();
      const orchDecShadow   = orchStateShadow.lastDecision;
      // CHAOS senaryosu + koruma aktif (allowNewEntries=false) → shadow alımlar bloke.
      // shadowEnabled=false (Shadow Pasif) ise bu mod CHAOS engelinden muaf — bağımsız kontrol.
      const shadowBlockedByChaos = orchStateShadow.shadowEnabled
        && !!orchDecShadow
        && orchDecShadow.scenario === "CHAOS"
        && !orchDecShadow.allowNewEntries;
      if (!shadowBlockedByChaos) {
        const shadowCapital = getShadowEngineTotalValue();
        const shadowSlots   = computeDynamicSlots(shadowCapital);
        const shadowAmtUsdt = shadowSizeV23Mode
          ? computePositionSizeV23({ toplamPortfoy: shadowCapital, kalanSlot: shadowSlots.slots, carpan: 1.0, safeMode: ks.safeMode })
          : shadowSlots.amountPerSlot;
        // Shadow coin listesini COIN_CFG ile senkronize et
        applyShadowCoinList(getCoinCfgKeys());
        shadowEngineEvaluate(signalsBuyFiltered, {
          maxPositions: shadowSlots.slots,
          amountUsdt:   shadowAmtUsdt,
          minQuality:   mktCtx ? getMinQuality(mktCtx, effectiveShadow) : 55,
        });
      }
    }

    // ATR trailing-stop multiplier by volatility regime (wider during high vol)
    const VOL_TRAIL_MULT: Record<string, number> = { LOW: 0.8, NORMAL: 1.0, HIGH: 1.2, EXTREME: 1.5 };
    const atrTrailMult = VOL_TRAIL_MULT[vol?.regime ?? "NORMAL"] ?? 1.0;

    // KAOS modu bilgisi — exit loop'ta pozisyon koruma için bir kez hesaplanır
    const chaosInfo = getChaosInfo();

    // ── 1. Update prices & check dynamic SL / TP ─────────────────────────────
    for (const sig of signals) {
      const pos = positions[sig.symbol];
      if (!pos) continue;

      pos.lastKnownPrice = sig.currentPrice;
      pos.lastPriceAt    = sig.timestamp;
      if (sig.currentPrice > pos.peakPrice) pos.peakPrice = sig.currentPrice;

      const changePct = ((sig.currentPrice - pos.buyPrice) / pos.buyPrice) * 100;


      // ── 2x profit Telegram alert ─────────────────────────────────────────
      if (changePct >= 100 && !notifiedDoubleProfit.has(sig.symbol)) {
        notifiedDoubleProfit.add(sig.symbol);
        const costUsdt   = pos.amount * pos.buyPrice;
        const profitUsdt = pos.amount * (sig.currentPrice - pos.buyPrice);
        void sendAlert(
          `🚀 ${sig.symbol} — Kâr 2x Oldu!`,
          `Pozisyonunuz 2 katına çıktı!\n\n` +
          `Coin: ${sig.symbol}\n` +
          `Alış: $${pos.buyPrice.toFixed(4)}\n` +
          `Şu an: $${sig.currentPrice.toFixed(4)}\n` +
          `Kazanç: +${changePct.toFixed(1)}% (+$${profitUsdt.toFixed(2)})\n` +
          `Yatırım: $${costUsdt.toFixed(2)}\n\n` +
          `💡 Kâr almayı düşünebilirsiniz.`,
        );
        addLog({ action: "check", price: sig.currentPrice, message: `🚀 2x kâr bildirimi gönderildi — ${sig.symbol} +${changePct.toFixed(1)}%` });
      }

      // ── Time Stop: free dead-money positions ──────────────────────────────────
      // Held > 24h, still Phase 0 (no profit move), and < +1% gain → close.
      // Frees capital from stalled trades that never triggered ATR phases.
      {
        const ageHours = (Date.now() - new Date(pos.buyTimestamp).getTime()) / (60 * 60_000);
        if (ageHours >= 24 && pos.trailingMode === "none" && changePct < 1.0) {
          const exitMsg = `⏱ ZAMAN DURUMU: ${ageHours.toFixed(0)}s açık | ${changePct >= 0 ? "+" : ""}${changePct.toFixed(1)}% — sermaye serbest`;
          try {
            await executeSell(sig.symbol, pos.amount, sig.currentPrice, exitMsg, false);
          } catch (err) {
            addLog({ action: "error", price: sig.currentPrice, message: `Zaman durumu hatası: ${err instanceof Error ? err.message : err}` });
          }
          continue;
        }
      }

      // ── Partial Take Profit Ladder ────────────────────────────────────────────
      // +1 ATR → sell 30% of position; +2 ATR → sell another 30%
      // Remaining ~40% continues under ATR trailing stop.
      {
        const atrForP = (pos.atrAtEntry ?? 0) > 0
          ? pos.atrAtEntry
          : pos.buyPrice * pos.stopLossPct / 100 / 1.5;
        const profitNow = sig.currentPrice - pos.buyPrice;
        if (profitNow > 0 && atrForP > 0 && pos.amount > 0) {
          if (!pos.partialTakenAtr3 && pos.partialTakenAtr2 && profitNow >= 3 * atrForP) {
            try {
              await executePartialSell(sig.symbol, 0.25, sig.currentPrice, `+3×ATR $${(3 * atrForP).toFixed(2)}`);
              pos.partialTakenAtr3 = true;
              persistPositions();
            } catch (err) {
              addLog({ action: "error", price: sig.currentPrice, message: `Kısmi sat hatası 3×ATR: ${err instanceof Error ? err.message : err}` });
            }
          } else if (!pos.partialTakenAtr2 && pos.partialTakenAtr1 && profitNow >= 2 * atrForP) {
            try {
              await executePartialSell(sig.symbol, 0.25, sig.currentPrice, `+2×ATR $${(2 * atrForP).toFixed(2)}`);
              pos.partialTakenAtr2 = true;
              persistPositions();
            } catch (err) {
              addLog({ action: "error", price: sig.currentPrice, message: `Kısmi sat hatası 2×ATR: ${err instanceof Error ? err.message : err}` });
            }
          } else if (!pos.partialTakenAtr1 && profitNow >= atrForP) {
            try {
              await executePartialSell(sig.symbol, 0.20, sig.currentPrice, `+1×ATR $${atrForP.toFixed(2)}`);
              pos.partialTakenAtr1 = true;
              persistPositions();
            } catch (err) {
              addLog({ action: "error", price: sig.currentPrice, message: `Kısmi sat hatası 1×ATR: ${err instanceof Error ? err.message : err}` });
            }
          }
        }
      }

      let exitReason = "";
      let isStop     = false;

      // ── KAOS modu çıkış kuralları ────────────────────────────────────────────
      // Normal SL/TP'den önce değerlendirilir; tetiklenirse ATR mantığı atlanır.
      // Kural 1: KAOS ≥ 2 saat → tüm açık pozisyonları kapat (zarar büyümesin)
      // Kural 2: KAOS'ta pozisyon -%1 altına düşerse kapat (dar KAOS stop)
      if (!exitReason && chaosInfo.inChaos) {
        if (chaosInfo.chaosForHours >= 2) {
          exitReason = `🛑 KAOS 2SA: ${chaosInfo.chaosForHours.toFixed(1)}sa KAOS aktif — sermayeyi koru | ${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`;
          isStop = changePct < 0;
        } else if (changePct <= -1.0) {
          exitReason = `🛑 KAOS STOP -%1: ${changePct.toFixed(2)}% | KAOS ${Math.round(chaosInfo.chaosForMs / 60_000)}dk süredir aktif`;
          isStop = true;
        }
      }

      // ── ATR Trailing Stop — 3-phase system ───────────────────────────────────
      // Phase 0 (none):      normal SL + TP
      // Phase 1 (breakeven): profit > 1×ATR → protect entry price
      // Phase 2 (trailing):  profit > 2×ATR → trail 1 ATR below peak
      const atr       = (pos.atrAtEntry ?? 0) > 0
        ? pos.atrAtEntry
        : pos.buyPrice * pos.stopLossPct / 100 / 1.5;  // fallback estimate
      const profitAbs = sig.currentPrice - pos.buyPrice;
      const pctFromPeak = ((sig.currentPrice - pos.peakPrice) / pos.peakPrice) * 100;

      // Advance phase if new thresholds crossed
      if ((pos.trailingMode === "none") && profitAbs > atr) {
        pos.trailingMode = "breakeven";
        addLog({ action: "check", price: sig.currentPrice, message: `🔐 ${sig.symbol} break-even aktif (kâr > 1×ATR $${atr.toFixed(2)})` });
        persistPositions();
      } else if (pos.trailingMode === "breakeven" && profitAbs > 2 * atr) {
        pos.trailingMode = "trailing";
        addLog({ action: "check", price: sig.currentPrice, message: `🎯 ${sig.symbol} ATR trailing aktif (kâr > 2×ATR $${(2 * atr).toFixed(2)}) — zirveden takip` });
        persistPositions();
      }

      if (pos.trailingMode === "trailing") {
        // Trail: 1 ATR × vol-multiplier below running peak
        const trailStop = pos.peakPrice - atr * atrTrailMult;
        if (sig.currentPrice <= trailStop) {
          exitReason = `🎯 ATR TRAILING (×${atrTrailMult.toFixed(1)}): ${changePct >= 0 ? "+" : ""}${changePct.toFixed(1)}% kâr kilitledi | zirve: $${pos.peakPrice.toFixed(4)} → trail: $${trailStop.toFixed(4)}`;
        }
      } else if (pos.trailingMode === "breakeven") {
        if (sig.currentPrice <= pos.buyPrice * 1.001) {
          exitReason = `🔐 BREAK-EVEN: fiyat alış seviyesine döndü | alım: $${pos.buyPrice.toFixed(4)}`;
        } else if (pctFromPeak <= -pos.stopLossPct) {
          exitReason = `🔒 KÂR KİLİTLENDİ (breakeven): zirveden ${Math.abs(pctFromPeak).toFixed(1)}%`;
        }
      } else {
        // Phase 0: classic trailing + hard SL + TP
        const trailingActive = pos.peakPrice >= pos.buyPrice * (1 + pos.stopLossPct / 200);
        if (trailingActive && pctFromPeak <= -pos.stopLossPct) {
          exitReason = changePct >= 0
            ? `🔒 KÂR KİLİTLENDİ: zirveden ${Math.abs(pctFromPeak).toFixed(1)}% → +${changePct.toFixed(1)}%`
            : `🔒 TRAILING STOP: zirveden ${Math.abs(pctFromPeak).toFixed(1)}% (${changePct.toFixed(1)}%)`;
        } else if (changePct <= -pos.stopLossPct) {
          exitReason = `⛔ STOP-LOSS: ${changePct.toFixed(1)}% | SL:${pos.stopLossPct.toFixed(1)}% | alım: $${pos.buyPrice.toFixed(4)}`;
          isStop     = true;
        } else if (changePct >= pos.takeProfitPct) {
          exitReason = `✅ KAR AL: +${changePct.toFixed(1)}% | TP:${pos.takeProfitPct.toFixed(1)}% | alım: $${pos.buyPrice.toFixed(4)}`;
        }
      }

      if (exitReason) {
        try {
          await executeSell(sig.symbol, pos.amount, sig.currentPrice, exitReason, isStop);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const logMsg = `Çıkış satımı hatası (${sig.symbol}): ${errMsg}`;
          addLog({ action: "error", price: sig.currentPrice, message: logMsg });
          void sendAlert(`Satım Başarısız — ${sig.symbol}`, logMsg);
        }
      }
    }

    persistPositions();

    // ── 2. Fetch balances for sell + buy passes ───────────────────────────────
    const { spot, fund } = await fetchBalances();
    const spotVal = spot.status === "fulfilled" ? spot.value : null;
    const fundVal = fund.status === "fulfilled" ? fund.value : null;
    const getAmt  = (currency: string) =>
      getTotal(spotVal, currency) + getTotal(fundVal, currency);

    const totalUsdt = getAmt("USDT");
    evaluateKillSwitch(totalUsdt);

    // ── 3. Sell pass: RSI/MACD sell signals ──────────────────────────────────
    for (const sig of signals) {
      if (sig.signal !== "sell") continue;
      if (positions[sig.symbol] === undefined && lastSoldAt[sig.symbol] && Date.now() - lastSoldAt[sig.symbol]! < 5000) continue;
      const base = sig.symbol.split("/")[0]!;
      const held = getAmt(base);
      if (held < 0.00001) continue;
      try {
        await executeSell(sig.symbol, held, sig.currentPrice, sig.reason);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const logMsg = `Satım hatası (${sig.symbol}): ${errMsg}`;
        addLog({ action: "error", price: sig.currentPrice, message: logMsg });
        void sendAlert(`Satım Başarısız — ${sig.symbol}`, logMsg);
      }
    }

    // ── 4. BTC DCA Scalp (bağımsız — global filtreden etkilenmez) ────────────
    await runDcaCheck();

    // ── 5. Buy pass ───────────────────────────────────────────────────────────

    // Sync auto signal with latest filter state
    autoSignal.enabled    = state.enabled;
    autoSignal.regime     = lastRegimeResult;
    autoSignal.volatility = lastVolatility;
    autoSignal.breadth    = lastBreadth;

    // Gate 1: Kill switch
    if (isKillSwitchActive()) {
      const until = ks.activeUntil ? new Date(ks.activeUntil).toLocaleTimeString("tr-TR") : "?";
      addLog({ action: "check", price: 0, message: `🛑 Kill switch aktif — alım yok (${until}'a kadar)` });
      setAutoSignal("KILL_SWITCH", `Kill switch aktif${ks.activeUntil ? ` — ${until}'a kadar` : ""}`, 0);
      for (const s of rawQualified) recordRejected("MAIN", s.symbol, "KILL_SWITCH", s.qualityScore);
      return;
    }

    // Gate 2: Regime blocks buys (DANGER mode or explicit block)
    const regimeAllowsBuys = regime ? regime.allowBuys : true;
    if (!regimeAllowsBuys) {
      addLog({ action: "check", price: 0, message: `🚫 Mod: ${regime?.mode ?? "?"} — ${regime?.reason ?? "alım engellendi"}` });
      setAutoSignal("DANGER_REGIME", `${regime?.mode ?? "?"} rejimi — ${regime?.reason ?? "alım engellendi"}`, 0);
      for (const s of rawQualified) recordRejected("MAIN", s.symbol, "DANGER_REGIME", s.qualityScore);
      return;
    }

    // Gate 2.5: TradingLock (Katman 3 öncesi strateji loop filtresi)
    const orchState      = getOrchestratorState();
    const orchDecision   = orchState.lastDecision;
    // MİKRO-HESAP DÜZELTMESİ: orchBudgetMult artık boyutu küçültmüyor.
    // SIDEWAYS'de budgetPct=40 → pozisyon ×0.40 oluyor, mikro hesapta zaten küçük
    // slot daha da küçülüp min notional ($5) altına düşüyordu. CHAOS bloğu (aşağıda) korunuyor.
    const orchBudgetMult = 1.0;
    // CHAOS senaryosu + koruma aktif (allowNewEntries=false) → live alımlar bloke.
    // liveEnabled=false (Live Pasif) ise bu mod CHAOS engelinden muaf — bağımsız kontrol.
    const orchBlocksLive = orchState.liveEnabled
      && !!orchDecision
      && orchDecision.scenario === "CHAOS"
      && !orchDecision.allowNewEntries;
    if (!isBuyAllowed("AUTO") || orchBlocksLive) {
      const sc = orchDecision?.scenario ?? "UNKNOWN";
      addLog({ action: "check", price: 0, message: `🛑 Orkestratör: ${sc} — ${orchDecision?.reason ?? "TradingLock"}` });
      setAutoSignal("ORCHESTRATOR_CHAOS", `Orkestratör: ${sc} — alım yok`, 0);
      for (const s of rawQualified) recordRejected("MAIN", s.symbol, "ORCHESTRATOR_CHAOS", s.qualityScore);
      return;
    }

    // Gate 3: Safe mode — halve position sizing
    const safeMultiplier = ks.safeMode ? 0.5 : 1;

    // Gate 4: Effective max positions — dinamik sepet + rejim + volatilite
    const openValueForSlots      = Object.values(positions).reduce((sum, p) => sum + p.amount * p.lastKnownPrice, 0);
    const liveSlots    = computeDynamicSlots(totalUsdt + openValueForSlots);
    const regimeMax    = regime  ? regime.maxPositions              : MAX_OPEN_POSITIONS;
    const volReduce    = vol     ? vol.maxPositionsReduction        : 0;
    const effectiveMax = Math.max(0, Math.min(liveSlots.slots, regimeMax, MAX_OPEN_POSITIONS) - volReduce);
    const openCount    = Object.keys(positions).length;
    if (openCount >= effectiveMax) {
      addLog({ action: "check", price: 0, message: `Max pozisyon (${openCount}/${effectiveMax}) [sepet:${liveSlots.slots}, mod:${regime?.mode ?? "?"}, vol:${vol?.regime ?? "?"}] — alım yok` });
      setAutoSignal("MAX_POSITIONS", `${openCount}/${effectiveMax} pozisyon dolu [${regime?.mode ?? "?"} + vol:${vol?.regime ?? "?"}]`,
        Math.round((openCount / Math.max(1, effectiveMax)) * 100),
        { openCount, effectiveMax });
      for (const s of rawQualified) recordRejected("MAIN", s.symbol, "MAX_POSITIONS", s.qualityScore);
      return;
    }

    // Gate 5: Max wallet exposure
    const openValue      = Object.values(positions).reduce((sum, p) => sum + p.amount * p.lastKnownPrice, 0);
    const totalPortfolio = totalUsdt + openValue;
    const exposurePct    = totalPortfolio > 0 ? (openValue / totalPortfolio) * 100 : 0;
    if (exposurePct >= MAX_WALLET_EXPOSURE_PCT) {
      addLog({ action: "check", price: 0, message: `Cüzdan maruziyeti %${exposurePct.toFixed(0)} — alım yok` });
      setAutoSignal("EXPOSURE_CAP", `Cüzdan maruziyeti %${exposurePct.toFixed(0)} / %${MAX_WALLET_EXPOSURE_PCT} limit`,
        Math.round(exposurePct), { openCount, effectiveMax });
      for (const s of rawQualified) recordRejected("MAIN", s.symbol, "EXPOSURE_CAP", s.qualityScore);
      return;
    }

    // All gates passed — buys allowed
    setAutoSignal(null, "", 100, { openCount, effectiveMax });

    // ── RSI / vol thresholds from regime ─────────────────────────────────────
    // (Breadth block + daily-budget gate → now in Central Decision Engine Tier 1)
    const rsiThreshold  = regime ? regime.rsiThreshold    : 40;
    const volStrictness = regime ? regime.volumeStrictness : 1.0;

    const buySignals = signalsBuyFiltered
      .filter(s => s.signal === "buy")
      .filter(s => !positions[s.symbol])
      .filter(s => {
        // Cross-bot: Simple bot aynı coin'i tutuyorsa atla (çakışma koruması, max 2/coin)
        const rmseOpen = getRmseOpenSymbols();
        if (rmseOpen.includes(s.symbol)) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: Simple bot pozisyon tutuyor (çakışma koruması)` });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Mutual exclusion: if DCA scalp holds an open BTC/USDT position, skip BTC in main strategy
        if (s.symbol === "BTC/USDT" && dca.enabled && dca.openPosition) {
          addLog({ action: "check", price: s.currentPrice, message: "BTC/USDT atlandı: BTC Scalp pozisyon açık (çakışma koruması)" });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Regime-aware RSI gate
        if (rsiThreshold > 0 && s.rsi > rsiThreshold) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: RSI ${s.rsi.toFixed(1)} > eşik ${rsiThreshold} [${regime?.mode}]` });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Volume strictness: CAUTION requires 1.3× average, etc.
        if (volStrictness > 1.0 && s.avgVolume > 0 && s.volume < s.avgVolume * volStrictness) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: hacim yetersiz (×${volStrictness} filtre)` });
          return false;
        }
        return true;
      })
      .filter(s => {
        const lastSold = lastSoldAt[s.symbol];
        if (!lastSold) return true;
        const msSince = Date.now() - lastSold;
        // NORMAL (bull) mode: 5h per-coin cooldown to prevent overstack entry
        // Other modes: 30 min (standard)
        const coinCooldownMs = regime?.mode === "NORMAL" ? 2 * 60 * 60_000 : COOLDOWN_MS;
        if (msSince <= coinCooldownMs) {
          const remaining = Math.ceil((coinCooldownMs - msSince) / 60_000);
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: coin cooldown ${remaining}dk [${regime?.mode === "NORMAL" ? "NORMAL→2sa" : "30dk"}]` });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Enhanced correlation check (group-aware)
        const corr = checkCorrelation(s.symbol, positions as Record<string, unknown>);
        if (!corr.allowed) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: ${corr.reason}` });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Raw quality pre-filter — CAUTION modunda soğuma sinyalleri için 48, diğerlerinde 55
        const minQuality = (regime?.mode === "CAUTION" || regime?.mode === "RECOVERY") ? 48 : 55;
        if (s.qualityScore < minQuality) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: kalite ${s.qualityScore}/100 < ${minQuality} [${regime?.mode ?? "?"}]` });
          return false;
        }
        return true;
      })
      .filter(s => {
        // Group value-exposure limit
        const grp = checkGroupExposure(s.symbol, state.buyAmountUsdt, positions, totalPortfolio);
        if (!grp.allowed) {
          addLog({ action: "check", price: s.currentPrice, message: `${s.symbol} atlandı: ${grp.reason}` });
          return false;
        }
        return true;
      })
      .sort((a, b) => b.qualityScore - a.qualityScore);  // highest quality first

    if (buySignals.length === 0) return;

    // ── Circuit breaker: pause new entries after 3 consecutive losses ─────────
    if (cb.pauseUntil > Date.now()) {
      recordRejected("MAIN", buySignals[0]!.symbol, "CIRCUIT_BREAKER", buySignals[0]!.qualityScore);
      return;
    }
    if (cb.pauseUntil > 0 && cb.pauseUntil <= Date.now()) {
      cb.pauseUntil = 0;
      addLog({ action: "check", price: 0, message: "🔌 Devre kesici sona erdi — alımlar yeniden aktif" });
    }

    const best = buySignals[0]!;

    // ── Correlation risk ──────────────────────────────────────────────────────
    const corrCheck       = checkCorrelation(best.symbol, positions as Record<string, unknown>);
    const corrRiskMult    = corrCheck.riskMultiplier;
    // riskMultiplier 1.0→corrRisk=0, 2.0→corrRisk=100
    const correlationRisk = Math.min(100, (corrRiskMult - 1.0) * 100);

    // ── Spread (fetched before CDE so it feeds the hard-stop gate) ───────────
    const krakenTick = await getKrakenTicker(best.symbol);
    const spreadPct  = krakenTick.spreadPct;
    if (spreadPct > MAX_SPREAD_PCT) {
      addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} atlandı: spread %${spreadPct.toFixed(2)} > %${MAX_SPREAD_PCT} (anormal spread)` });
      recordRejected("MAIN", best.symbol, "SPREAD", best.qualityScore, `spread %${spreadPct.toFixed(2)}`);
      return;
    }
    // Stale signal guard: if Kraken mid-price moved >0.4% UP since signal, we'd be chasing
    if (krakenTick.midPrice > 0) {
      const drift = ((krakenTick.midPrice - best.currentPrice) / best.currentPrice) * 100;
      if (drift > 0.4) {
        addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} atlandı: fiyat %${drift.toFixed(2)} yukarı kaçmış (bayat sinyal)` });
        recordRejected("MAIN", best.symbol, "STALE_SIGNAL", best.qualityScore, `drift %${drift.toFixed(2)}`);
        return;
      }
    }

    // ── Pre-normalized CDE inputs ─────────────────────────────────────────────
    const dailyLossPct     = ks.dailyStartEquity > 0
      ? (ks.dailyRealizedPnl / ks.dailyStartEquity) * 100
      : 0;
    const openPositionCount = Object.keys(positions).length;
    const volatilityStress  = computeVolatilityStress(vol);
    const riskScore         = computeRiskScore(dailyLossPct, exposurePct, openPositionCount, state.maxPositions);
    // Liquidity proxy: volume above average → adequate liquidity (≥ 80 > threshold 40)
    const liquidityScore    = best.volumeOk ? 80 : 50;

    // BTC distance from EMA200 (bull market overextension guard)
    const btcDistFromEma200Pct =
      (regime?.btcPrice && regime?.ema200_4h && regime.ema200_4h > 0)
        ? ((regime.btcPrice - regime.ema200_4h) / regime.ema200_4h) * 100
        : 0;

    // ── Central Decision Engine — single brain, weighted verdict ──────────────
    const cde = decide({
      symbol:               best.symbol,
      qualityScore:         best.qualityScore,
      regime,
      volatility:           vol,
      breadth:              breadthRes,
      volatilityStress,
      riskScore,
      correlationRisk,
      spreadPct,
      liquidityScore,
      cooldown:             false,   // symbols in cooldown already filtered above
      adx4h:                regime?.adx4h,
      openPositions:        openPositionCount,
      maxPositions:         state.maxPositions,
      dailyLossPct,
      exposurePct,
      btcDistFromEma200Pct,
    });
    addLog({
      action:  "check",
      price:   best.currentPrice,
      message: `🧠 Karar Motoru [${best.symbol}]: ${cde.decision} | ${cde.score}/100 | ×${cde.sizeMult.toFixed(2)} | ${cde.reasons.slice(0, 2).join(" · ")}`,
    });
    if (cde.decision === "DO_NOT_ENTER") {
      const movEstimate: MovData = {
        entryPrice: best.currentPrice,
        tpPct:      best.dynamicTpPct,
        slPct:      best.dynamicSlPct,
        amountUsdt: Math.min(totalUsdt * (state.riskPercent / 100), totalPortfolio * 0.15),
      };
      recordRejected("MAIN", best.symbol, "CDE_DO_NOT_ENTER", cde.score, cde.reasons.slice(-1)[0], movEstimate, regime?.mode);
      return;
    }

    // ── Dinamik sepet boyutlandırma ───────────────────────────────────────────
    // Temel alım miktarı = totalPortfolio / liveSlots.slots
    // Üzerine kalite (cde.sizeMult) ve safe mode çarpanı uygulanır.
    const slPct = best.dynamicSlPct * (vol?.slMultiplier ?? 1.0) * (regime?.slMultiplier ?? 1.0);
    const tpPct = best.dynamicTpPct;
    const rawUsdt    = liveSlots.amountPerSlot * safeMultiplier * cde.sizeMult * orchBudgetMult;
    let amountUsdt = Math.min(rawUsdt, totalPortfolio * 0.15);  // never >15% per trade

    // ── Pre-trade projected exposure gate ────────────────────────────────────
    // Block/trim BEFORE a trade can breach the 75% bull cap — not after the fact.
    {
      const BULL_CAP_PCT = 75;
      const projectedExposurePct = totalPortfolio > 0
        ? ((openValue + amountUsdt) / totalPortfolio) * 100
        : 0;
      if (regime?.mode === "NORMAL" && projectedExposurePct > BULL_CAP_PCT) {
        const headroomUsdt = Math.max(0, (BULL_CAP_PCT / 100) * totalPortfolio - openValue);
        if (headroomUsdt < 1) {
          addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} engellendi: projected exposure %${projectedExposurePct.toFixed(0)} → cap %${BULL_CAP_PCT} aşılacak, headroom $0` });
          recordRejected("MAIN", best.symbol, "PROJECTED_EXPOSURE", cde.score, `projected %${projectedExposurePct.toFixed(0)}`,
            { entryPrice: best.currentPrice, tpPct, slPct, amountUsdt }, regime?.mode);
          return;
        }
        addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} kırpıldı: $${amountUsdt.toFixed(2)}→$${headroomUsdt.toFixed(2)} [projected %${projectedExposurePct.toFixed(0)} > cap %${BULL_CAP_PCT}]` });
        amountUsdt = headroomUsdt;
      }
    }

    // ── Per-coin risk budget gate ─────────────────────────────────────────────
    // BTC max %30 | ETH max %25 | others max %15 of total portfolio
    {
      const coinBudgetPct =
        best.symbol.startsWith("BTC") ? 30 :
        best.symbol.startsWith("ETH") ? 25 : 15;
      const currentCoinValue = positions[best.symbol]
        ? (positions[best.symbol].amount * positions[best.symbol].lastKnownPrice)
        : 0;
      const maxCoinUsdt = (coinBudgetPct / 100) * totalPortfolio - currentCoinValue;
      if (maxCoinUsdt < 1) {
        addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} engellendi: coin bütçesi %${coinBudgetPct} dolu ($${currentCoinValue.toFixed(0)} / $${((coinBudgetPct / 100) * totalPortfolio).toFixed(0)})` });
        recordRejected("MAIN", best.symbol, "COIN_BUDGET", cde.score, `budget %${coinBudgetPct} dolu`,
          { entryPrice: best.currentPrice, tpPct, slPct, amountUsdt }, regime?.mode);
        return;
      }
      if (amountUsdt > maxCoinUsdt) {
        addLog({ action: "check", price: best.currentPrice, message: `${best.symbol} kırpıldı: $${amountUsdt.toFixed(2)}→$${maxCoinUsdt.toFixed(2)} [coin bütçe %${coinBudgetPct}]` });
        amountUsdt = maxCoinUsdt;
      }
    }

    if (amountUsdt < 1) {
      // USDT yetersiz — kârlı pozisyonlardan otomatik likidite oluşturmayı dene
      const targetUsdt = Math.max(state.buyAmountUsdt, 10);  // en az yapılandırılmış slot kadar
      const liq = await ensureLiquidity(totalUsdt + targetUsdt, best.symbol);

      if (liq.liquidated.length > 0) {
        // Yeni USDT ile amountUsdt'yi yeniden hesapla
        const newRawUsdt = liveSlots.amountPerSlot * safeMultiplier * cde.sizeMult;
        amountUsdt = Math.min(newRawUsdt, totalPortfolio * 0.15);
        addLog({ action: "check", price: best.currentPrice,
          message: `💧 Likidite: ${liq.liquidated.join(", ")} — $${liq.usdtCreated.toFixed(2)} oluşturuldu → ${best.symbol} için $${amountUsdt.toFixed(2)} tahsis edildi` });
      }

      if (amountUsdt < 1) {
        addLog({ action: "check", price: best.currentPrice,
          message: `Alım sinyali (${best.symbol}) ama yetersiz bütçe ($${amountUsdt.toFixed(2)}) [slot:$${liveSlots.amountPerSlot.toFixed(2)}] — likidite: ${liq.liquidated.join(", ") || "yok"}` });
        recordRejected("MAIN", best.symbol, "INSUFFICIENT_BUDGET", cde.score, `$${amountUsdt.toFixed(2)}`);
        return;
      }
    }

    const modeNote   = regime  ? ` [${regime.mode}]`        : "";
    const volNote    = vol     ? ` vol:${vol.regime}`        : "";
    const trendNote  = best.trend4h !== "neutral" ? ` 4H:${best.trend4h}` : "";

    // ── CAUTION mode → request Telegram approval, don't execute immediately ──
    if (regime?.mode === "CAUTION") {
      if (hasPendingFor(best.symbol)) {
        addLog({ action: "check", price: best.currentPrice, message: `⏳ ${best.symbol} için onay zaten bekleniyor — alım askıda` });
        return;
      }
      await requestCautionApproval({
        symbol:       best.symbol,
        amountUsdt,
        slPct,
        tpPct,
        price:        best.currentPrice,
        rsi:          best.rsi,
        atr:          best.atr,
        qualityScore: best.qualityScore,
        reason:       best.reason + modeNote + volNote + trendNote,
      });
      addLog({ action: "check", price: best.currentPrice, message: `⏳ ${best.symbol} — CAUTION: Telegram onayı istendi ($${amountUsdt.toFixed(2)})` });
      return;
    }

    // ── Normal / RECOVERY mode → execute immediately ──────────────────────────
    addLog({ action: "check", price: best.currentPrice, message: `⭐ ${best.symbol} kalite puanı: ${best.qualityScore}/100` });
    try {
      await withRetry(
        () => executeBuy(best.symbol, amountUsdt, best.currentPrice, best.reason + modeNote + volNote + trendNote, slPct, tpPct, best.atr, best.qualityScore, { volatilityAtEntry: vol?.regime ?? "unknown", exposureAtEntry: exposurePct }),
        `buy ${best.symbol}`,
      );
      recordExecuted("MAIN", best.symbol, cde.score, `$${amountUsdt.toFixed(2)} @ $${best.currentPrice.toFixed(2)}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const logMsg = `Alım hatası (${best.symbol}): ${errMsg}`;
      addLog({ action: "error", price: best.currentPrice, message: logMsg });
      void sendAlert(`Alım Başarısız — ${best.symbol}`, logMsg);
    }

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addLog({ action: "error", price: 0, message: `Strateji hatası: ${msg}` });
    logger.error({ err }, "Auto strategy check failed");
  }
}

// ── Binance signed REST helper (used by DCA — avoids ccxt internal issues) ───
async function binanceDcaOrder(
  side: "BUY" | "SELL",
  params: Record<string, string | number>,
): Promise<{ executedQty: string; cummulativeQuoteQty: string }> {
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (!apiKey || !secret) throw new Error("EXCHANGE credentials not set");

  const p = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    side,
    timestamp: String(Date.now()),
  });
  const sig = createHmac("sha256", secret).update(p.toString()).digest("hex");
  p.set("signature", sig);

  // Hata #2: Native fetch proxy'yi yok sayıyor — ProxyAgent eklendi
  const proxyUrlFetch = process.env["HTTPS_PROXY"] ?? process.env["HTTP_PROXY"] ?? "";
  const { ProxyAgent } = await import("undici");
  const dispatcher = proxyUrlFetch ? new ProxyAgent(proxyUrlFetch) : undefined;

  const res = await fetch("https://api.binance.com/api/v3/order", {
    method:  "POST",
    headers: { "X-MBX-APIKEY": apiKey, "Content-Type": "application/x-www-form-urlencoded" },
    body:    p.toString(),
    signal:  AbortSignal.timeout(10_000),
    ...(dispatcher ? { dispatcher } : {}),
  } as RequestInit);
  const json = await res.json() as Record<string, unknown>;
  if (!res.ok) throw new Error(`Binance sipariş hatası: ${JSON.stringify(json)}`);
  return json as { executedQty: string; cummulativeQuoteQty: string };
}

// ── BTC DCA Accumulation ──────────────────────────────────────────────────────

async function runDcaCheck() {
  if (!dca.enabled) return;

  // Daily reset
  if (Date.now() > dcaDayResetAt + 24 * 60 * 60_000) {
    dcaDayResetAt                  = startOfTodayMs();
    dca.todayCycles                = 0;
    dca.todayLossUsdt              = 0;
    dca.turboAttempts              = 0;
    dca.turboQualityRejections     = 0;
    persistDca();
  }

  try {
    // Fiyat verisi: Kraken önce, başarısız olursa Binance 24hr ticker
    let price = 0, high24h = 0, low24h = 0, bid = 0, ask = 0;
    try {
      const krakenRes = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", {
        signal: AbortSignal.timeout(8_000),
      });
      if (!krakenRes.ok) throw new Error(`Kraken ticker hata: ${krakenRes.status}`);
      const krakenJson = await krakenRes.json() as {
        error: string[];
        result: Record<string, {
          c: [string, string]; h: [string, string]; l: [string, string];
          b: [string, string, string]; a: [string, string, string];
        }>;
      };
      if (krakenJson.error?.length) throw new Error(`Kraken: ${krakenJson.error.join(", ")}`);
      const kt = Object.values(krakenJson.result)[0];
      if (!kt) throw new Error("Kraken: boş ticker");
      price   = parseFloat(kt.c[0]);
      high24h = parseFloat(kt.h[1]);
      low24h  = parseFloat(kt.l[1]);
      bid     = parseFloat(kt.b[0]);
      ask     = parseFloat(kt.a[0]);
    } catch (krakenErr) {
      // Binance 24hr ticker fallback — Kraken geçici hata durumunda pipeline kilitlenmez
      logger.warn({ err: krakenErr }, "[DCA] Kraken başarısız, Binance fallback deneniyor");
      const br = await fetch("https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT", {
        signal: AbortSignal.timeout(8_000),
      });
      if (!br.ok) throw new Error("Fiyat kaynağı yok (Kraken + Binance başarısız)");
      const bj = await br.json() as { lastPrice: string; highPrice: string; lowPrice: string; bidPrice: string; askPrice: string };
      price   = parseFloat(bj.lastPrice);
      high24h = parseFloat(bj.highPrice);
      low24h  = parseFloat(bj.lowPrice);
      bid     = parseFloat(bj.bidPrice);
      ask     = parseFloat(bj.askPrice);
    }
    const dcaSpreadPct = bid > 0 ? ((ask - bid) / bid) * 100 : 0;
    if (price <= 0) return;

    // Update strategy memory snapshot — price + latest filter state
    dcaSignal.price       = price;
    dcaSignal.high24h     = high24h;
    dcaSignal.dipFromHigh = high24h > 0 ? ((high24h - price) / high24h) * 100 : 0;
    dcaSignal.spreadPct   = dcaSpreadPct;
    dcaSignal.regime      = lastRegimeResult;
    dcaSignal.volatility  = lastVolatility;
    dcaSignal.breadth     = lastBreadth;
    dcaSignal.updatedAt   = new Date().toISOString();

    // ── Portföy maruziyet % — tüm risk çarpanı çağrılarında kullanılır ───────
    // Erken hesapla: scale-in bloğu da bu değere ihtiyaç duyar
    const dcaOpenValue  = dca.openPosition ? dca.openPosition.amount * price : 0;
    const totalExposure = dcaOpenValue + getAutoOpenPositionValue();
    const exposurePct   = lastKnownUsdt > 0 ? (totalExposure / lastKnownUsdt) * 100 : 0;

    // ── Inactivity tracker — son alımdan kaç dakika geçti? ───────────────────
    const lastBuyMs    = execHealth.lastFilledBuyAt ? new Date(execHealth.lastFilledBuyAt).getTime() : 0;
    const idleMinutes  = lastBuyMs > 0 ? Math.floor((Date.now() - lastBuyMs) / 60_000) : null;
    execHealth.inactiveMinutes = idleMinutes;
    // 60 dakika pasif kaldıysa ve son uyarıdan en az 60 dk geçtiyse Telegram bildir
    if (idleMinutes !== null && idleMinutes >= 60 && !dca.openPosition) {
      const lastAlertMs = execHealth.lastIdleAlertAt
        ? new Date(execHealth.lastIdleAlertAt).getTime() : 0;
      if (Date.now() - lastAlertMs > 60 * 60_000) {
        execHealth.lastIdleAlertAt = new Date().toISOString();
        const totalBlocks = execHealth.blockByDip + execHealth.blockByCooldown
          + execHealth.blockByRegime + execHealth.blockByQuality + execHealth.blockByBalance;
        const topLine = totalBlocks > 0
          ? [
              execHealth.blockByDip       > 0 ? `Dip: ${execHealth.blockByDip}x`       : "",
              execHealth.blockByCooldown  > 0 ? `Soğuma: ${execHealth.blockByCooldown}x` : "",
              execHealth.blockByRegime    > 0 ? `Rejim: ${execHealth.blockByRegime}x`   : "",
              execHealth.blockByQuality   > 0 ? `Kalite: ${execHealth.blockByQuality}x` : "",
              execHealth.blockByBalance   > 0 ? `Bakiye: ${execHealth.blockByBalance}x` : "",
            ].filter(Boolean).join(" · ")
          : "blok verisi yok";
        void sendAlert("⏳ Bot Pasif",
          `Son ${idleMinutes} dakikadır alım yok.\nRejim: ${lastRegimeResult?.mode ?? "?"}\nBugün bloklar: ${topLine}`);
        logger.info({ idleMinutes, topLine }, "[DCA] Inactivity alert gönderildi");
      }
    }

    // ── PHASE 1: Check open position for TP / SL ─────────────────────────────
    // ── Stuck Position Watchdog ───────────────────────────────────────────────
    // Her 10 dakikada bir: openPosition var ama Binance BTC = 0 → STATE DRIFT!
    const WATCHDOG_INTERVAL_MS = 10 * 60_000;
    if (dca.openPosition && Date.now() - dcaWatchdogAt > WATCHDOG_INTERVAL_MS) {
      dcaWatchdogAt = Date.now();
      try {
        const { spot: ws, fund: wf } = await fetchBalances();
        const actualBtc = getTotal(ws.status === "fulfilled" ? ws.value : null, "BTC")
                        + getTotal(wf.status === "fulfilled" ? wf.value : null, "BTC");
        if (actualBtc < 0.00001) {
          // ── AUTO-HEAL: pozisyon state var ama BTC yok → dışarıdan satılmış, temizle ──
          const note = `State: ${dca.openPosition.amount.toFixed(6)} BTC @ $${dca.openPosition.buyPrice.toFixed(0)} — Exchange: ${actualBtc.toFixed(6)} BTC`;
          dca.openPosition         = null;
          dca.lastCloseAt          = new Date().toISOString();
          execHealth.stateDriftAt  = new Date().toISOString();
          execHealth.stateDriftNote = note;
          persistDca();
          addLog({ action: "error", price, message: `🔧 STATE DRIFT → OTO-DÜZELTME: openPosition temizlendi (Binance'de BTC yok). ${note}` });
          void sendAlert("🔧 STATE DRIFT Otomatik Düzeltme",
            `openPosition state temizlendi.\nBinance'de BTC bulunamadı — pozisyon dışarıdan kapatılmış.\n${note}`);
          // Pozisyon temizlendi, bu turda alım yapmayalım
          return;
        } else {
          addLog({ action: "check", price, message: `✅ Watchdog OK: Binance'de ${actualBtc.toFixed(6)} BTC var (state: ${dca.openPosition.amount.toFixed(6)} BTC)` });
          if (execHealth.stateDriftAt && actualBtc >= 0.00001) execHealth.stateDriftAt = null;
        }
      } catch {
        // Watchdog hatası trading'i durdurmaz — sadece logla
        addLog({ action: "check", price, message: "⚠️ Watchdog: bakiye kontrolü başarısız (API hatası)" });
      }
    }

    if (dca.openPosition) {
      const pnlPct  = ((price - dca.openPosition.buyPrice) / dca.openPosition.buyPrice) * 100;
      const slFloor = dca.openPosition.buyPrice * (1 - dca.stopLossPct / 100);
      const posAgeHPreview = (Date.now() - new Date(dca.openPosition.buyAt).getTime()) / 3600_000;
      const waitingNote = pnlPct < 0
        ? `SL: $${slFloor.toFixed(0)} | ${posAgeHPreview.toFixed(1)}s geçti`
        : `TP: $${dca.openPosition.tpPrice.toFixed(0)}`;
      setDcaDecision("IN_POSITION", [
        `${dca.openPosition.amount.toFixed(6)} BTC @ $${dca.openPosition.buyPrice.toFixed(0)}`,
        `P&L: ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%`,
        waitingNote,
      ], 100);
      const pos = dca.openPosition;

      // ── highWatermark: pozisyon boyunca en yüksek fiyatı takip et ───────────
      const prevHwm = pos.highWatermark ?? pos.buyPrice;
      if (price > prevHwm) {
        pos.highWatermark = price;
        dca.openPosition  = pos;
        persistDca();   // kritik state değişimi — hemen kaydet
      }

      // Breakeven takip (yalnızca yukarı)
      if (price > pos.buyPrice && pos.slPrice < pos.buyPrice) {
        pos.slPrice      = pos.buyPrice;
        dca.openPosition = pos;
        persistDca();
      }

      const posAgeMs  = Date.now() - new Date(pos.buyAt).getTime();
      const posAgeH   = posAgeMs / 3600_000;
      const hitTP     = price >= pos.tpPrice;
      const aboveCost = price >= pos.buyPrice;

      // ── Stop Loss: maliyetin stopLossPct% altına düşünce hemen çık ──────────
      const hardSlPrice = pos.buyPrice * (1 - dca.stopLossPct / 100);
      const hitSL       = !hitTP && price <= hardSlPrice;

      // ── Trailing Exit: kâr başlayınca tepe fiyattan geri dönüşte çık ─────────
      // TP'nin %50'sine ulaşınca trailing aktif →
      //   BASIC mod: %0.2 kâr aktivasyon, %0.15 pullback
      //   Diğer modlar: TP×0.5 aktivasyon, %0.25 pullback
      const hwm         = pos.highWatermark ?? pos.buyPrice;
      const profitToHwm = ((hwm - pos.buyPrice) / pos.buyPrice) * 100;
      const pullback    = hwm > price ? ((hwm - price) / hwm) * 100 : 0;
      const trailActivation = dca.takeProfitPct * 0.50;
      const trailPullback   = 0.25;
      const hitTrailing = !hitTP && !hitSL && profitToHwm >= trailActivation && pullback >= trailPullback;

      // ── Zaman-Bazlı Çıkış: sermayeyi serbest bırak ──────────────────────────
      // • Kârdaysa  → timeExitHours sonra çık (kârı realize et)
      // • Zarardaysa → timeExitHours × 2 sonra çık (sermaye kilidi önle)
      // • Hard cap  → 36 saat — hiçbir ayar olmasa bile
      const teHours          = dca.timeExitEnabled && (dca.timeExitHours ?? 0) > 0 ? (dca.timeExitHours ?? 6) : 0;
      const hitTimeExitProfit = !hitTP && !hitSL && teHours > 0 && aboveCost  && posAgeH >= teHours;
      const hitTimeExitLoss   = !hitTP && !hitSL && teHours > 0 && !aboveCost && posAgeH >= teHours * 2;
      const hitHardCap        = !hitTP && !hitSL && posAgeH >= 36;   // 36s hard cap — her zaman aktif
      const hitTimeExit       = hitTimeExitProfit || hitTimeExitLoss || hitHardCap;

      if (hitTP || hitTrailing || hitSL || hitTimeExit) {
        // Satış kilidi — eşzamanlı DCA buy veya auto sell ile çakışmayı önle
        if (buyInProgress) {
          addLog({ action: "check", price, message: "🪙 DCA satış: alım kilidi aktif, bu tick atlandı" });
          return; // runDcaCheck bir sonraki çağrıda yeniden dener
        }
        buyInProgress = true;
        const STEP_DCA   = 0.00001;
        const dcaSellQty = Math.floor(pos.amount / STEP_DCA) * STEP_DCA;
        let sellRes: Awaited<ReturnType<typeof binanceDcaOrder>>;
        try {
          sellRes = await binanceDcaOrder("SELL", {
            symbol:   "BTCUSDT",
            type:     "MARKET",
            quantity: dcaSellQty.toFixed(5),
          });
        } catch (dcaSellErr) {
          buyInProgress = false;
          throw dcaSellErr;
        }
        buyInProgress = false;
        const proceeds = parseFloat(sellRes.cummulativeQuoteQty) || pos.amount * price;
        execHealth.lastFilledSellAt    = new Date().toISOString();
        execHealth.lastFilledSellPrice = price;
        execHealth.dailyFillsSell++;
        const cost = pos.amount * pos.buyPrice;
        const pnl  = proceeds - cost;

        dca.totalProfit   += pnl;
        dca.totalCycles   += 1;
        dca.todayCycles   += 1;
        if (pnl < 0) {
          dca.todayLossUsdt = (dca.todayLossUsdt ?? 0) + Math.abs(pnl);
          // Borç takibi: sonraki kârlı işlemlerle otomatik kapatılır
          dca.debtUsdt = (dca.debtUsdt ?? 0) + Math.abs(pnl);
          addLog({ action: "check", price, message: `📋 BORÇ: +$${Math.abs(pnl).toFixed(3)} eklendi → Toplam borç: $${dca.debtUsdt.toFixed(3)}` });
        }
        if (pnl > 0) {
          addCapturedWinPnl(pnl, "DCA");
          if ((dca.debtUsdt ?? 0) > 0) {
            const repayment = Math.min(pnl, dca.debtUsdt ?? 0);
            dca.debtUsdt    = Math.max(0, (dca.debtUsdt ?? 0) - repayment);
            dca.debtRepaid  = (dca.debtRepaid ?? 0) + repayment;
            addLog({ action: "check", price, message: `✅ BORÇ ÖDEMESİ: $${repayment.toFixed(3)} kapatıldı → Kalan borç: $${dca.debtUsdt.toFixed(3)}` });
          }
        }
        dca.openPosition = null;
        dca.lastCloseAt  = new Date().toISOString();
        persistDca();

        let emoji: string; let label: string;
        if      (hitTP)              { emoji = "✅"; label = "KÂR AL"; }
        else if (hitTrailing)        { emoji = "📉"; label = `TRAILING (HWM:$${hwm.toFixed(0)}, geri: %${pullback.toFixed(2)})`; }
        else if (hitSL)              { emoji = "🛑"; label = `STOP LOSS (%${dca.stopLossPct})`; }
        else if (hitHardCap)         { emoji = "⏱️"; label = "HARD CAP (36s)"; }
        else if (hitTimeExitLoss)    { emoji = "⏰"; label = `ZAMAN ÇIKIŞ-ZARAR (${(teHours * 2).toFixed(0)}s)`; }
        else                         { emoji = "⏰"; label = `ZAMAN ÇIKIŞ (${teHours}s)`; }
        const debtNote = (dca.debtUsdt ?? 0) > 0 ? ` | Borç: $${dca.debtUsdt.toFixed(3)}` : "";
        const msg = `${emoji} DCA-${label}: ${pos.amount.toFixed(6)} BTC @ $${price.toFixed(0)} | PnL: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(3)} | Toplam kâr: $${dca.totalProfit.toFixed(3)}${debtNote}`;
        addLog({ action: hitTP ? "sell" : "check", price, amount: pos.amount, cost: proceeds, message: msg });
        void sendAlert(`${emoji} BTC Scalp ${label}`,
          `${pos.amount.toFixed(6)} BTC @ $${price.toFixed(0)}\nPnL: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(3)}\nToplam kâr: $${dca.totalProfit.toFixed(3)}${debtNote}`);
        return;
      }

      // ── GROWTH / FREKANS MULTI-POSITION: scale-in check ─────────────────────
      // GROWTH: kademe limiti var (maxEntries, max 3) | FREKANS+multiPositionEnabled: limit yok
      const isFrekansMulti = dca.dcaMode === "FREKANS"; // FREKANS modunda her zaman aktif — toggle gerektirmez
      const hasEntries     = !!(pos.entries && pos.firstEntryPrice);
      const growthOk       = pos.entryMode === "GROWTH" && hasEntries && pos.entries!.length < Math.min(dca.maxEntries, 4);
      const frekansOk      = isFrekansMulti && hasEntries;   // FREKANS averaging: kademe sınırı yok
      if (hasEntries && (growthOk || frekansOk)) {
        const posEntries    = pos.entries!;
        const posFirstPrice = pos.firstEntryPrice!;
        const entryCount    = posEntries.length;
        const dropFromFirst = ((posFirstPrice - price) / posFirstPrice) * 100;

        // ── Volatility-adaptive entry spacing ────────────────────────────────
        // FREKANS multi: çok düşük eşik — küçük dalgalanmalardan yararlan
        // Diğer modlar: normal spacing
        const volReg     = lastVolatility?.regime ?? "normal";
        // 4 kademe spacing: [2.giriş, 3.giriş, 4.giriş] dip eşikleri
        const spacingMap: Record<string, [number, number, number]> = {
          low:     [1.2, 2.8, 5.0],
          normal:  [1.5, 3.5, 6.5],
          high:    [2.0, 4.5, 8.0],
          extreme: [3.0, 6.0, 10.0],
        };
        const [drop2, drop3, drop4] = spacingMap[volReg] ?? [1.5, 3.5, 6.5];
        // FREKANS modunda çok daha küçük eşik: %0.3 / %0.6
        const neededDrop = frekansOk
          ? (entryCount === 1 ? 0.3 : 0.6)
          : (entryCount === 1 ? drop2 : entryCount === 2 ? drop3 : drop4);

        if (dropFromFirst >= neededDrop) {
          const regime     = lastRegimeResult;
          const regimeMode = regime?.mode ?? "UNKNOWN";
          const adxVal     = regime?.adx4h ?? 0;

          // Regime guards
          const isDanger   = regimeMode === "DANGER";
          const isRecovery = regimeMode === "RECOVERY";
          const cautionCap = regimeMode === "CAUTION" && entryCount >= 2;
          // FREKANS multi: ADX ve EMA200 kısıtı yok — hızlı dalgalanmalar için
          const adxHot   = frekansOk ? false : adxVal > 20;
          const ema200   = regime?.ema200_4h ?? 0;
          const belowEma = frekansOk ? false : (ema200 > 0 && price < ema200);

          if (!isDanger && !isRecovery && !cautionCap && !adxHot && !belowEma) {
            try {
              // Scale-in boyut kararı (varsayılan %50; 1.5%+ dip + sakin piyasa → tam)
              const scaleSize = computeRiskMultiplier({
                dipBeyondThreshold: dropFromFirst - neededDrop,
                volReg:             volReg,
                regimeMode:         regimeMode,
                spreadPct:          dcaSpreadPct,
                consecutiveSL:      ks.consecutiveSL ?? 0,
                exposurePct,
                isTurbo:            dca.dcaMode === "TURBO",
                turboFullAmount:    dca.turboFullAmount ?? false,
              });
              // Temel miktar: bakiye % modu ise son bilinen bakiyeyi kullan
              const scaleBasePct  = dca.balancePct ?? 0;
              const scaleBase     = scaleBasePct > 0 && lastKnownUsdt > 0
                ? Math.max(1, Math.floor(lastKnownUsdt * (scaleBasePct / 100) * 100) / 100)
                : dca.amountUsdt;
              const scaleEffectiveAmount = Math.round(scaleBase * scaleSize.multiplier * 100) / 100;
              const scaleRes = await binanceDcaOrder("BUY", {
                symbol:        "BTCUSDT",
                type:          "MARKET",
                quoteOrderQty: scaleEffectiveAmount.toFixed(2),
              });
              const scaleFilled = parseFloat(scaleRes.executedQty) || scaleEffectiveAmount / price;
              const newEntry: DcaEntry = {
                amount: scaleFilled, price, cost: scaleEffectiveAmount,
                at:     new Date().toISOString(),
              };

              // Recalculate avg price, TP — SL = avgPrice (maliyet = breakeven, asla aşağı çekilmez)
              const totalCost   = posEntries.reduce((s, e) => s + e.cost, 0) + scaleEffectiveAmount;
              const totalAmount = pos.amount + scaleFilled;
              const avgPrice    = totalCost / totalAmount;

              pos.amount   = totalAmount;
              pos.buyPrice = avgPrice;
              pos.tpPrice  = avgPrice * (1 + dca.takeProfitPct / 100);
              pos.slPrice  = avgPrice;  // breakeven = ortalama maliyet (asla altına inmez)
              pos.hardFloor = pos.hardFloor ?? posFirstPrice;  // referans: ilk giriş fiyatı
              pos.entries  = [...posEntries, newEntry];
              pos.breakevenActivated = true;  // zaten breakeven'de
              dca.totalBought += scaleFilled;
              dca.openPosition = pos;
              persistDca();

              const entryLabel  = `${pos.entries.length}/${Math.min(dca.maxEntries, 4)}`;
              const scaleSizeNote = scaleSize.multiplier < 1 ? ` [%50 — ${scaleSize.reasons[0] ?? "risk"}]` : "";
              const scaleMsg   = `🪙 DCA-BÜYÜME [${entryLabel}]: +$${scaleEffectiveAmount.toFixed(2)} @ $${price.toFixed(0)} | Dip: %${dropFromFirst.toFixed(1)} | Ort: $${avgPrice.toFixed(0)} | TP: $${pos.tpPrice.toFixed(0)} | Maliyet: $${avgPrice.toFixed(0)}${scaleSizeNote}`;
              addLog({ action: "buy", price, amount: scaleFilled, cost: scaleEffectiveAmount, message: scaleMsg });
              void sendAlert(`🪙 BTC Scalp Büyüme [${entryLabel}]`,
                `+$${scaleEffectiveAmount.toFixed(2)} @ $${price.toFixed(0)}\nDip 1.girişten: %${dropFromFirst.toFixed(1)}\nOrt: $${avgPrice.toFixed(0)} | TP: $${pos.tpPrice.toFixed(0)}\nMaliyet: $${avgPrice.toFixed(0)}${scaleSizeNote}\nVol: ${volReg} | ADX: ${adxVal.toFixed(0)} | Rejim: ${regimeMode}`);
            } catch (scaleErr) {
              const em = scaleErr instanceof Error ? scaleErr.message : String(scaleErr);
              addLog({ action: "error", price, message: `DCA büyüme girişi hatası: ${em}` });
            }
          } else {
            const why = isDanger ? "DANGER rejim"
              : isRecovery  ? "RECOVERY rejim"
              : cautionCap  ? "CAUTION-max2"
              : adxHot      ? `ADX ${adxVal.toFixed(0)} > 20 (trend)`
              : "EMA200 altı";
            addLog({ action: "check", price, message: `🪙 Büyüme girişi engellendi: ${why} | dip:%${dropFromFirst.toFixed(1)} | vol:${volReg} | gerek:%${neededDrop.toFixed(1)}` });
          }
        }
      }

      // Position still open — log current P&L (asla zarara satılmaz — maliyet bekleniyor)
      const unrealized = (price - pos.buyPrice) * pos.amount;
      const entryNote  = pos.entries ? ` [${pos.entries.length}/${Math.min(dca.maxEntries, 4)} giriş]` : "";
      const belowCostNote = price < pos.buyPrice ? ` ⏳ Maliyet bekleniyor ($${pos.buyPrice.toFixed(0)})` : "";
      addLog({ action: "check", price, message: `🪙 DCA pozisyon açık: ${pos.amount.toFixed(6)} BTC @ ort.$${pos.buyPrice.toFixed(0)} | TP: $${pos.tpPrice.toFixed(0)} | Maliyet: $${pos.buyPrice.toFixed(0)}${entryNote} | P&L: $${unrealized.toFixed(3)}${belowCostNote}` });
      return;
    }

    // ── PHASE 2: No open position → look for entry ────────────────────────────
    // State machine: openPosition = tek karar noktası.
    //
    // ── PORTFOLIO SYNC (MANAGED mode only) ───────────────────────────────────
    // IGNORE (default): bot kendi sinyaliyle alım yapar, wallet'a dokunmaz.
    // MANAGED: kullanıcı bilinçli olarak "mevcut BTC'yi de bot yönetsin" dedi.
    //   → Her 5 dk'da bir bakiyeye bakılır (passive input, karar verici değil).
    //   → BTC varsa openPosition açılır; yoksa signal-driven akış devam eder.
    //   → Bot state hâlâ tek otorite: openPosition = null → scan; var → yönet.
    if (dca.portfolioMode === "MANAGED") {
      const PORTFOLIO_SYNC_INTERVAL = 5 * 60_000;
      const MIN_BTC_MANAGED         = 0.0001;
      if (Date.now() - lastPortfolioSyncAt >= PORTFOLIO_SYNC_INTERVAL) {
        lastPortfolioSyncAt = Date.now();
        try {
          const { spot: ps, fund: pf } = await fetchBalances();
          const existingBtc = getTotal(ps.status === "fulfilled" ? ps.value : null, "BTC")
                            + getTotal(pf.status === "fulfilled" ? pf.value : null, "BTC");
          if (existingBtc >= MIN_BTC_MANAGED) {
            const isGrowthMode = dca.dcaMode === "GROWTH";
            const mgTp = price * (1 + dca.takeProfitPct / 100);
            // KURAL: mevcut fiyatı maliyet kabul et — asla altında satış yok
            const mgSl = price;
            dca.openPosition = {
              amount:             existingBtc,
              buyPrice:           price,
              buyAt:              new Date().toISOString(),
              tpPrice:            mgTp,
              slPrice:            mgSl,
              breakevenActivated: true,
              entryMode:          dca.dcaMode,
              firstEntryPrice:    isGrowthMode ? price : undefined,
              hardFloor:          isGrowthMode ? price : undefined,
              entries:            isGrowthMode
                ? [{ amount: existingBtc, price, cost: existingBtc * price, at: new Date().toISOString() }]
                : undefined,
            };
            dca.totalBought += existingBtc;
            persistDca();
            addLog({ action: "buy", price, amount: existingBtc, cost: existingBtc * price,
              message: `📦 PORTFOLIO SYNC: ${existingBtc.toFixed(6)} BTC @ $${price.toFixed(0)} | TP: $${mgTp.toFixed(0)} | Maliyet: $${mgSl.toFixed(0)} [MANAGED]` });
            void sendAlert("📦 Portfolio Sync", `${existingBtc.toFixed(6)} BTC bota alındı @ $${price.toFixed(0)}\nTP: $${mgTp.toFixed(0)} | Maliyet: $${mgSl.toFixed(0)}\n[MANAGED mod] ✅`);
            return;
          }
        } catch (syncErr) {
          logger.warn({ err: syncErr }, "Portfolio sync balance check failed");
        }
      }
    }

    // Pre-compute dip for MOV tracking (price & high24h are already available)
    const dipFromHighPhase2 = high24h > 0 ? ((high24h - price) / high24h) * 100 : 0;
    const dcaMov: MovData | undefined = dipFromHighPhase2 >= dca.dipPct
      ? { entryPrice: price, tpPct: dca.takeProfitPct, slPct: dca.stopLossPct, amountUsdt: dca.amountUsdt }
      : undefined;

    // Mod efektif eşikleri — hard limit'leri aşmaz, kullanıcı ayarlarını gevşetir
    const isTurbo          = dca.dcaMode === "TURBO";
    const isGrowth         = dca.dcaMode === "GROWTH";
    const isFrekans        = dca.dcaMode === "FREKANS";
    const isSafe           = dca.dcaMode === "SAFE";

    const growthDynDip = Math.min(dca.dipPct, 0.9);

    // Her mod için dip tavanı: kullanıcı ayarı yüksekse otomatik kırp
    const effectiveDip     = isTurbo   ? Math.min(dca.dipPct, 0.3)
                           : isGrowth  ? growthDynDip
                           : isFrekans ? dca.dipPct
                           : isSafe    ? Math.min(dca.dipPct, 0.4)
                           :             Math.min(dca.dipPct, 1.0);  // CONSERVATIVE
    const effectiveMaxDay  = isTurbo   ? Math.round(dca.maxPerDay * 1.4)
                           : isFrekans ? 9999
                           : isSafe    ? 9999
                           :             dca.maxPerDay;

    // ── Canlı Filtre Kapısı (Ayarlar paneli) ─────────────────────────────────
    {
      const lf = dca.liveFilters ?? MODE_FILTER_DEFAULTS[dca.dcaMode] ?? MODE_FILTER_DEFAULTS["CONSERVATIVE"]!;
      if (lf.regime?.enabled && lastRegimeResult?.mode === "DANGER") {
        setDcaDecision("REGIME_BLOCK", ["Rejim filtresi aktif (kullanıcı ayarı): DANGER mod", "Ayarlar → Filtre Kontrolleri'nden kapatılabilir"], 0);
        addLog({ action: "check", price, message: "🔴 BTC Scalp: Kullanıcı filtresi — DANGER rejim bloğu" });
        return;
      }
      if (lf.volatility?.enabled && (lastVolatility?.regime === "extreme" || lastVolatility?.regime === "high")) {
        setDcaDecision("VOLATILITY_BLOCK", ["Volatilite filtresi aktif (kullanıcı ayarı)", `Volatilite: ${lastVolatility?.regime}`], 0);
        addLog({ action: "check", price, message: `🔴 BTC Scalp: Kullanıcı filtresi — Volatilite ${lastVolatility?.regime} bloğu` });
        return;
      }
      if (lf.breadth?.enabled && lastBreadth?.regime === "weak") {
        setDcaDecision("BREADTH_BLOCK", ["Piyasa genişliği filtresi aktif (kullanıcı ayarı): weak"], 0);
        addLog({ action: "check", price, message: "🔴 BTC Scalp: Kullanıcı filtresi — Piyasa genişliği weak bloğu" });
        return;
      }
    }

    // ── Intent TTL kontrolü — her tikde süresi dolmuş intenti temizle ─────────
    if (pendingDcaIntent && Date.now() > pendingDcaIntent.expiresAt) {
      addLog({ action: "check", price, message: `🎯 DCA intent süresi doldu (${pendingDcaIntent.blockedBy} bloğu, güven: ${pendingDcaIntent.confidence}, dip: %${pendingDcaIntent.dipAtCreate.toFixed(2)})` });
      pendingDcaIntent = null;
    }

    // Günlük maksimum zarar limiti
    if ((dca.maxDailyLossUsdt ?? 0) > 0 && (dca.todayLossUsdt ?? 0) >= dca.maxDailyLossUsdt!) {
      setDcaDecision("DAILY_LIMIT", [
        `Günlük zarar limiti: $${(dca.todayLossUsdt ?? 0).toFixed(2)} / $${dca.maxDailyLossUsdt!.toFixed(2)}`,
        "Bugün alım yok — gece yarısında sıfırlanır",
      ], 0);
      return;
    }

    // Daily cycle limit
    if (dca.todayCycles >= effectiveMaxDay) {
      setDcaDecision("DAILY_LIMIT", [
        `${dca.todayCycles}/${effectiveMaxDay} işlem yapıldı`,
        "Gün limitine ulaşıldı — gece yarısında sıfırlanır",
      ], 0);
      recordRejected("DCA", "BTC/USDT", "DCA_DAILY_LIMIT", undefined, `${dca.todayCycles}/${effectiveMaxDay}`, dcaMov);
      return;
    }

    // Force to Trade: cooldown'u atla
    if (forceNextTradeFlag) {
      addLog({ action: "check", price, message: "⚡ Force to Trade: cooldown atlandı" });
    }

    // Cooldown after last close
    if (!forceNextTradeFlag && dca.lastCloseAt) {
      const msSince = Date.now() - new Date(dca.lastCloseAt).getTime();
      // ── Cooldown Decision Engine (single active rule, explicit priority) ──────
      // Priority: P1 > P2 > P3 > P4 > P5 > P6 — first match wins, no overlap.
      const volRegime  = lastVolatility?.regime ?? "normal";
      const currentDip = high24h > 0 ? ((high24h - price) / high24h) * 100 : 0;
      const rangePct   = price > 0   ? ((high24h - low24h) / price)  * 100 : 0;

      type CooldownRule = { minutes: number; rule: string };
      const cooldownDecision: CooldownRule =
        // P0b — SAFE TEST: sabit 2 dakika
        isSafe
          ? { minutes: 2,                                rule: "P0:SAFE" }
        // P0c — FREKANS: sabit 8 dakika, volatilite gözetmez
        : isFrekans
          ? { minutes: 8,                                rule: "P0:FREKANS" }
        // P1 — TURBO + extreme/high: güvenlik tavanı 25dk, low-vol kuralları bypass
        : isTurbo && (volRegime === "extreme" || volRegime === "high")
          ? { minutes: 25,                               rule: "P1:TURBO+HIGH" }
        // P2 — TURBO + low: low-vol cooldown'u override et, max 30dk
        : isTurbo && volRegime === "low"
          ? { minutes: Math.min(dca.cooldownMinutes, 30), rule: "P2:TURBO+LOW" }
        // P3 — TURBO + normal: standart TURBO sınırı 25dk
        : isTurbo
          ? { minutes: Math.min(dca.cooldownMinutes, 25), rule: "P3:TURBO" }
        // P4 — volatile market (non-turbo): fırsatlar kısa sürer
        : volRegime === "high" || volRegime === "extreme"
          ? { minutes: 25,                               rule: "P4:HIGH/EXTREME" }
        // P5 — LOW + gerçek dip: en güçlü LOW sinyali
        : volRegime === "low" && currentDip >= 2.5
          ? { minutes: 40,                               rule: "P5:LOW+dip≥2.5" }
        // P6 — LOW + range compression: sıkışma → breakout bekle
        : volRegime === "low" && rangePct < 1.5
          ? { minutes: 40,                               rule: "P6:LOW+compress" }
        // P7 — LOW + 0 günlük trade: pasifliği kır
        : volRegime === "low" && dca.todayCycles === 0
          ? { minutes: 30,                               rule: "P7:LOW+0trade" }
        // P8 — LOW normal: temkinli bekleme (eskiden 55dk, düşürüldü)
        : volRegime === "low"
          ? { minutes: 35,                               rule: "P8:LOW+normal" }
        // P9 — NORMAL / diğer: kullanıcı ayarı
        : { minutes: dca.cooldownMinutes,                rule: "P9:NORMAL" };

      // Adaptive Filter Engine: cooldown multiplier (DANGER/KS asla bypass edilmez)
      const afeCooldownMult = (dca.adaptiveFilters && !dca.openPosition)
        ? getAdaptiveState().cooldownMult : 1.0;
      const effectiveCooldownMs = cooldownDecision.minutes * afeCooldownMult * 60_000;

      if (msSince < effectiveCooldownMs) {
        const remaining = Math.ceil((effectiveCooldownMs - msSince) / 60_000);
        const afeTag = afeCooldownMult < 1.0
          ? ` [AFE ${getAdaptiveState().mode}: ×${afeCooldownMult.toFixed(2)}]` : "";
        setDcaDecision("COOLDOWN", [
          `${remaining}dk bekleniyor`,
          `Kural: ${cooldownDecision.rule} (${cooldownDecision.minutes}dk${afeTag})`,
          `Dip: %${currentDip.toFixed(1)} | Range: %${rangePct.toFixed(1)}`,
        ], Math.round((1 - remaining / (cooldownDecision.minutes * afeCooldownMult)) * 100),
          { cooldownRemainingMin: remaining });
        addLog({ action: "check", price, message: `🪙 DCA cooldown: ${remaining}dk kaldı [${cooldownDecision.rule}, cd:${cooldownDecision.minutes}dk, dip:%${currentDip.toFixed(1)}, range:%${rangePct.toFixed(1)}]` });
        recordRejected("DCA", "BTC/USDT", "DCA_COOLDOWN", undefined, `${remaining}dk [${cooldownDecision.rule}]`, dcaMov);
        // ── Intent Queue: cooldown sırasında dip eşiği geçildiyse fırsatı kaydet
        // Stacking koruması: birden fazla intent yaratma; daha güçlü dip gelirse güncelle.
        if (dipFromHighPhase2 >= effectiveDip) {
          const conf = Math.min(100, Math.round((dipFromHighPhase2 / effectiveDip) * 70));
          if (!pendingDcaIntent) {
            pendingDcaIntent = {
              createdAt:   Date.now(),
              expiresAt:   Date.now() + 45 * 60_000,
              confidence:  conf,
              dipAtCreate: dipFromHighPhase2,
              blockedBy:   "COOLDOWN",
            };
            addLog({ action: "check", price, message: `🎯 DCA intent oluşturuldu: dip %${dipFromHighPhase2.toFixed(2)}, güven ${conf}, 45dk TTL [cooldown bloğu]` });
          } else if (conf > pendingDcaIntent.confidence) {
            // Daha derin dip → mevcut intenti güncelle, yeni oluşturma
            const prev = pendingDcaIntent.confidence;
            pendingDcaIntent = {
              ...pendingDcaIntent,
              expiresAt:   Date.now() + 45 * 60_000,
              confidence:  conf,
              dipAtCreate: dipFromHighPhase2,
            };
            addLog({ action: "check", price, message: `🎯 DCA intent güncellendi: dip %${dipFromHighPhase2.toFixed(2)}, güven ${prev}→${conf}, TTL sıfırlandı` });
          }
          // Mevcut intent daha güçlüyse → değiştirme (intent stacking yok)
        }
        return;
      }
    }

    // Dip check vs 24h high (dipFromHighPhase2 already computed above)
    if (high24h <= 0) return;
    const dipFromHigh = dipFromHighPhase2;

    // Intent aktifse eşiği %20'ye kadar düşür (güven oranıyla orantılı)
    const intentActive        = pendingDcaIntent !== null;
    const intentThresholdMult = intentActive
      ? 1.0 - 0.20 * Math.min(1.0, pendingDcaIntent!.confidence / 100)
      : 1.0;

    // ── Hard Reality Mode (HRM) ───────────────────────────────────────────────
    // Bot 60+ dk alım yapamıyorsa dip eşiğini adım adım gevşet
    const hrmEnabled = dca.hardRealityMode && !dca.openPosition;
    const idleMin    = execHealth.inactiveMinutes ?? 0;
    let hrmMult = 1.0;
    if (hrmEnabled && idleMin >= 90) {
      hrmMult = 0.85;   // Aşama 2: dip −%15
    } else if (hrmEnabled && idleMin >= 60) {
      hrmMult = 0.92;   // Aşama 1: dip −%8
    }
    execHealth.hrmActive   = hrmMult < 1.0;
    execHealth.hrmRelaxPct = Math.round((1 - hrmMult) * 100);

    // Adaptive Filter Engine: dip relaxation (subtracted from threshold)
    const afeDipRelax = (dca.adaptiveFilters && !dca.openPosition)
      ? getAdaptiveState().dipRelaxPct : 0;

    const adjustedDip = Math.max(
      0.50,   // absolute floor — never let dip threshold go below 0.5%
      effectiveDip * intentThresholdMult * hrmMult - afeDipRelax
    );

    if (!forceNextTradeFlag && dipFromHigh < adjustedDip) {
      const dipWaitReasons = [
        `Mevcut dip: %${dipFromHigh.toFixed(2)} — gerekli: %${adjustedDip.toFixed(2)}`,
        `24s yüksek: $${high24h.toFixed(0)}`,
        `Gerekli düşüş: $${(high24h * adjustedDip / 100).toFixed(0)} daha`,
      ];
      if (intentActive) dipWaitReasons.push(`🎯 Intent aktif — eşik %${effectiveDip}→%${adjustedDip.toFixed(2)} (%${((1-intentThresholdMult)*100).toFixed(0)} indirim)`);
      setDcaDecision("DIP_WAIT", dipWaitReasons, Math.min(99, Math.round((dipFromHigh / adjustedDip) * 100)));
      // Boyut projeksiyonu: şu an dip oluşsaydı ne kadar alınırdı?
      { const proj = computeRiskMultiplier({
          dipBeyondThreshold: 0,
          volReg:             lastVolatility?.regime ?? "normal",
          regimeMode:         lastRegimeResult?.mode ?? "UNKNOWN",
          spreadPct:          dcaSpreadPct,
          consecutiveSL:      ks.consecutiveSL ?? 0,
          exposurePct,
          isTurbo:            dca.dcaMode === "TURBO",
          turboFullAmount:    dca.turboFullAmount ?? false,
        });
        dcaSignal.sizeMultiplier = proj.multiplier;
        dcaSignal.sizeLevel      = proj.level;
        dcaSignal.sizeReasons    = proj.reasons;
        dcaSignal.availableUsdt  = lastKnownUsdt;
      }
      // Her 5. çağrıda bir log — her dakika spam yapmaz ama izlenebilir
      dcaDipMissCount = (dcaDipMissCount ?? 0) + 1;
      if (dcaDipMissCount % 5 === 0) {
        addLog({ action: "check", price, message: `🪙 DCA bekliyor: dip %${dipFromHigh.toFixed(2)} < eşik %${effectiveDip} | 24h yüksek: $${high24h.toFixed(0)} | gerekli düşüş: $${((high24h * effectiveDip / 100)).toFixed(0)}` });
      }
      return;
    }
    dcaDipMissCount = 0;

    // Dip eşiği geçti → sinyal! Execution health'e kaydet
    resetExecHealthDaily();
    execHealth.lastSignalAt = new Date().toISOString();
    execHealth.dailySignals++;

    // Dip eşiği geçti → market fırsatı oluştu (kalite kapılarından önce say)
    if (isTurbo) dca.turboAttempts++;


    // ── FREKANS modu: kalite kapısı yok, sadece DANGER rejim bloğu korunur ───────
    if (isFrekans) {
      const frekansRegime = lastRegimeResult?.mode ?? "NORMAL";
      if (frekansRegime === "DANGER") {
        setDcaDecision("REGIME_BLOCK", ["DANGER rejimi — FREKANS modu askıya alındı", "Piyasa çok riskli, koruma devrede"], 0);
        execHealth.dailyFilterRejects++;
        return;
      }
    }

    // ── SAFE TEST modu: sadece spread > MAX ve DANGER rejim bloklar ──────────────
    // Diğer TÜM filtreler (volatilite, kalite, breadth, correlation) devre dışı.
    // Amaç: "execution engine gerçekten çalışıyor mu?" sorusunu yanıtlamak.
    if (isSafe) {
      const safeRegime = lastRegimeResult?.mode ?? "NORMAL";
      if (safeRegime === "DANGER") {
        setDcaDecision("REGIME_BLOCK", ["DANGER rejimi — SAFE TEST modu askıya alındı", "Tek korunan filtre: DANGER rejimi"], 0);
        addLog({ action: "check", price, message: "🔬 SAFE TEST: DANGER rejimi bloğu — tek aktif filtre" });
        execHealth.dailyFilterRejects++;
        return;
      }
      if (dcaSpreadPct > MAX_SPREAD_PCT) {
        setDcaDecision("QUALITY_REJECT", [
          `Spread: %${dcaSpreadPct.toFixed(3)} > %${MAX_SPREAD_PCT} izin verilen`,
          "SAFE TEST — spread tek kalite filtresi",
        ], 70);
        addLog({ action: "check", price, message: `🔬 SAFE TEST atlandı: spread %${dcaSpreadPct.toFixed(3)} > %${MAX_SPREAD_PCT}` });
        execHealth.dailyFilterRejects++;
        return;
      }
      // SAFE: tüm filtreler geçildi — buy path'e düş
      addLog({ action: "check", price, message: `🔬 SAFE TEST: tüm filtreler geçildi (rejim: ${safeRegime}, spread: %${dcaSpreadPct.toFixed(3)})` });
    }

    // ── TURBO kalite kapıları — noise filtresi + rejim-duyarlı eşik ─────────────
    // Force to Trade aktifse bu kapılar atlanır (DANGER hâlâ bloklar — aşağıda kontrol edilir)
    if (isTurbo && !forceNextTradeFlag) {
      const TURBO_MAX_SPREAD = 0.30;
      const TURBO_MIN_RANGE  = 0.15;

      // 1) Spread noise filtresi
      if (dcaSpreadPct > TURBO_MAX_SPREAD) {
        dca.turboQualityRejections++;
        setDcaDecision("QUALITY_REJECT", [
          `Spread: %${dcaSpreadPct.toFixed(3)} > %${TURBO_MAX_SPREAD} izin verilen`,
          "Gürültü filtresi [TURBO] — piyasa bozuk",
        ], 70);
        addLog({ action: "check", price, message: `🚀 TURBO atlandı: spread %${dcaSpreadPct.toFixed(3)} > %${TURBO_MAX_SPREAD} — gürültü filtresi` });
        return;
      }

      // 2) Rejim-duyarlı dip: CAUTION artık extra marj gerektirmez (aynı eşik)
      const turboRegime = lastRegimeResult?.mode ?? "UNKNOWN";
      const turboMinDip = effectiveDip;
      if (dipFromHigh < turboMinDip) {
        dca.turboQualityRejections++;
        setDcaDecision("QUALITY_REJECT", [
          `Dip %${dipFromHigh.toFixed(1)} < %${turboMinDip.toFixed(1)} eşiği`,
          `${turboRegime} rejim — dip bekleniyor`,
        ], Math.min(99, Math.round((dipFromHigh / turboMinDip) * 100)));
        addLog({ action: "check", price, message: `🚀 TURBO bekliyor: dip %${dipFromHigh.toFixed(1)} < %${turboMinDip.toFixed(1)}` });
        return;
      }

      // 3) Bear piyasa bağlamı: 24h range minimum
      const rangePctTurbo = price > 0 ? ((high24h - low24h) / price) * 100 : 0;
      if (rangePctTurbo < TURBO_MIN_RANGE) {
        dca.turboQualityRejections++;
        setDcaDecision("QUALITY_REJECT", [
          `24s range: %${rangePctTurbo.toFixed(2)} < %${TURBO_MIN_RANGE} minimum`,
          "Aşırı sıkışma — momentum yok",
        ], 55);
        addLog({ action: "check", price, message: `🚀 TURBO atlandı: range %${rangePctTurbo.toFixed(2)} < %${TURBO_MIN_RANGE} — sıkışma` });
        return;
      }
    }

    // Force to Trade DANGER bloğu — Force aktifse bile DANGER rejimde giriş yok
    if (forceNextTradeFlag) {
      const forceRegime = lastRegimeResult?.mode ?? "NORMAL";
      if (forceRegime === "DANGER") {
        forceNextTradeFlag = false; // sıfırla — DANGER'da çalışmaz
        setDcaDecision("REGIME_BLOCK", [`DANGER rejimi — Force to Trade engellendi`, "Piyasa çok riskli, güvenlik koruması devrede"], 0);
        addLog({ action: "check", price, message: "⚡ Force to Trade: DANGER rejimi engeli — iptal edildi" });
        return;
      }
      addLog({ action: "check", price, message: `⚡ Force to Trade: tüm filtreler atlandı, alım yapılıyor [rejim: ${forceRegime}]` });
    }

    // Balance check — bakiye % modu veya sabit miktar
    const { spot, fund } = await fetchBalances();
    const spotBal = spot.status === "fulfilled" ? spot.value : null;
    const fundBal = fund.status === "fulfilled" ? fund.value : null;
    let usdt = getTotal(spotBal, "USDT") + getTotal(fundBal, "USDT")
             + getTotal(spotBal, "LDUSDT") + getTotal(fundBal, "LDUSDT");

    // ── Auto-Convert (A): USDT bittiyse likit coin bakiyelerini sat ─────────
    // Önce BTC, sonra ETH, sonra BNB — yeterli USDT oluşunca durur
    const acEnabled = dca.autoConvertEnabled === true;
    const acMin     = dca.autoConvertMinUsdt ?? 5;
    const acPct     = Math.min(100, Math.max(1, dca.autoConvertPct ?? 50));
    if (acEnabled && usdt < acMin && !dca.openPosition) {
      const AC_COINS = [
        { coin: "BTC", sym: "BTCUSDT", step: 0.00001, prec: 5, minVal: 2 },
        { coin: "ETH", sym: "ETHUSDT", step: 0.0001,  prec: 4, minVal: 5 },
        { coin: "BNB", sym: "BNBUSDT", step: 0.001,   prec: 3, minVal: 5 },
      ] as const;
      for (const ac of AC_COINS) {
        if (usdt >= acMin) break;
        const coinOwned = getTotal(spotBal, ac.coin) + getTotal(fundBal, ac.coin);
        // BTC için zaten mevcut `price` değişkenini kullan, diğerleri için hızlı Binance ticker
        let acPrice = ac.coin === "BTC" ? price : 0;
        if (acPrice === 0) {
          try {
            const tickRes = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${ac.sym}`, { signal: AbortSignal.timeout(5_000) });
            const tickJson = await tickRes.json() as { price: string };
            acPrice = parseFloat(tickJson.price);
          } catch { continue; }
        }
        const coinValue  = coinOwned * acPrice;
        if (coinValue < ac.minVal) continue;
        const coinToSell = Math.floor((coinOwned * acPct / 100) / ac.step) * ac.step;
        if (coinToSell * acPrice < 5) continue; // Binance min notional
        try {
          const acRes = await binanceDcaOrder("SELL", {
            symbol:   ac.sym,
            type:     "MARKET",
            quantity: coinToSell.toFixed(ac.prec),
          });
          const proceeds = parseFloat(acRes.cummulativeQuoteQty) || coinToSell * acPrice;
          usdt += proceeds;
          lastKnownUsdt = usdt;
          addLog({ action: "sell", price: acPrice, amount: coinToSell, cost: proceeds,
            message: `♻️ OTOMATIK DÖNÜŞÜM: ${coinToSell.toFixed(ac.prec)} ${ac.coin} → $${proceeds.toFixed(2)} USDT (bakiye $${(usdt - proceeds).toFixed(2)} < $${acMin} eşiği)` });
          void sendAlert(`♻️ Otomatik ${ac.coin}→USDT Dönüşümü`,
            `${coinToSell.toFixed(ac.prec)} ${ac.coin} satıldı → $${proceeds.toFixed(2)} USDT\nNedeni: USDT $${acMin} altına düştü\nYeni USDT: $${usdt.toFixed(2)}`);
        } catch (acErr) {
          const em = acErr instanceof Error ? acErr.message : String(acErr);
          addLog({ action: "error", price: acPrice, message: `♻️ ${ac.coin} otomatik dönüşüm hatası: ${em}` });
        }
      }
    }

    lastKnownUsdt              = usdt;
    dcaSignal.availableUsdt    = usdt;

    // Sermaye paylaşımı: Auto modun açık pozisyonlarını düş (ortaklaşa kullanım)
    const autoCommitted = state.enabled ? getAutoOpenPositionValue() : 0;
    const availableForDca = Math.max(0, usdt - autoCommitted);

    // ── Temel alım tutarı ─────────────────────────────────────────────────────
    // 1) Akıllı Boyut: bot rejim + volatilite + portföy büyüklüğüne göre oranı kendisi hesaplar
    // 2) Manuel %: kullanıcı belirlediği yüzde (balancePct > 0)
    // 3) Sabit: amountUsdt
    let baseAmount: number;
    let effectivePctUsed = 0;
    if (dca.smartSizing) {
      // Rejim bazlı taban oran
      const regimeBase = lastRegimeResult?.mode === "NORMAL"   ? 18
                       : lastRegimeResult?.mode === "RECOVERY" ? 12
                       : lastRegimeResult?.mode === "CAUTION"  ? 15
                       : 10; // DANGER / UNKNOWN — en temkinli
      // Volatilite çarpanı
      const volReg = lastVolatility?.regime ?? "normal";
      const volMult = volReg === "extreme" ? 0.5 : volReg === "high" ? 0.7 : volReg === "low" ? 1.1 : 1.0;
      const smartPct = Math.max(5, Math.min(25, regimeBase * volMult));
      effectivePctUsed = smartPct;
      baseAmount = Math.max(1, Math.floor(availableForDca * (smartPct / 100) * 100) / 100);
      addLog({ action: "check", price, message: `🤖 Akıllı Boyut: %${smartPct.toFixed(1)} × $${availableForDca.toFixed(2)} = $${baseAmount.toFixed(2)} [rejim:${lastRegimeResult?.mode ?? "?"}, vol:${volReg}]` });
    } else {
      const pct = dca.balancePct ?? 0;
      effectivePctUsed = pct;
      baseAmount = pct > 0
        ? Math.max(1, Math.floor(availableForDca * (pct / 100) * 100) / 100)  // serbest bakiye × %
        : dca.amountUsdt;                                                        // sabit
    }
    dcaSignal.smartPct = effectivePctUsed > 0 ? effectivePctUsed : null;

    if (usdt - baseAmount < 1) {
      setDcaDecision("BALANCE_LOW", [
        `Mevcut USDT: $${usdt.toFixed(2)}`,
        effectivePctUsed > 0
          ? `Hesaplanan tutar: %${effectivePctUsed.toFixed(1)} × $${usdt.toFixed(2)} = $${baseAmount.toFixed(2)}`
          : `Gerekli: $${(baseAmount + 1).toFixed(2)} (işlem + $1 tampon)`,
      ], 0);
      addLog({ action: "check", price, message: `🪙 DCA atlandı: yetersiz bakiye ($${usdt.toFixed(2)} < $${(baseAmount + 1).toFixed(2)} gerekli)` });
      recordRejected("DCA", "BTC/USDT", "DCA_BALANCE", undefined, `$${usdt.toFixed(2)} mevcut`, dcaMov);
      return;
    }

    // ── Pozisyon boyutu kararı — sürekli risk çarpanı (0.15-1.00) ───────────
    // finalSize = availableCapital × maxRiskPct × riskMultiplier
    // Eğer intent aracılığıyla giriyorsak intent'i tüket
    if (intentActive && dipFromHigh < effectiveDip) {
      addLog({ action: "check", price, message: `🎯 DCA intent kullanıldı: eşik %${effectiveDip}→%${adjustedDip.toFixed(2)} (güven: ${pendingDcaIntent!.confidence})` });
      pendingDcaIntent = null;
    }
    const sizeDecision = computeRiskMultiplier({
      dipBeyondThreshold: dipFromHigh - effectiveDip,
      volReg:             lastVolatility?.regime ?? "normal",
      regimeMode:         lastRegimeResult?.mode ?? "UNKNOWN",
      spreadPct:          dcaSpreadPct,
      consecutiveSL:      ks.consecutiveSL ?? 0,
      exposurePct,
      isTurbo,
      turboFullAmount:    dca.turboFullAmount ?? false,
    });
    // baseAmount × 0.5 veya 1.0 — bakiye modunda dinamik, sabit modda sabit
    const effectiveAmount = Math.round(baseAmount * sizeDecision.multiplier * 100) / 100;

    dcaSignal.sizeMultiplier = sizeDecision.multiplier;
    dcaSignal.sizeLevel      = sizeDecision.level;
    dcaSignal.sizeReasons    = sizeDecision.reasons;

    const pctLabel = Math.round(sizeDecision.multiplier * 100);
    const sizeNote = ` [AI: ${sizeDecision.level} %${pctLabel} — ${sizeDecision.reasons[0] ?? "koşullar"}]`;

    // ── Min-Edge After Fee Guard ─────────────────────────────────────────────
    // Net kâr = TP − roundtrip komisyon − spread < %0.25 ise alım engellenir.
    // Küçük edge'li scalp'lerde komisyon tüm kârı eritebilir.
    {
      const FEE_ROUNDTRIP_PCT = 0.20; // Binance taker ~%0.1 × 2 taraf
      const netEdgePct = dca.takeProfitPct - FEE_ROUNDTRIP_PCT - dcaSpreadPct;
      const MIN_EDGE_PCT = 0.25;
      if (netEdgePct < MIN_EDGE_PCT) {
        setDcaDecision("QUALITY_REJECT", [
          `Net edge: %${netEdgePct.toFixed(3)} < %${MIN_EDGE_PCT} minimum`,
          `TP %${dca.takeProfitPct} − fee %${FEE_ROUNDTRIP_PCT} − spread %${dcaSpreadPct.toFixed(3)} = %${netEdgePct.toFixed(3)}`,
        ], 60);
        addLog({ action: "check", price, message: `🛡 Edge guard: net %${netEdgePct.toFixed(3)} < %${MIN_EDGE_PCT} — alım engellendi (komisyon+spread TP'yi eritiyor)` });
        return;
      }
    }

    // Buy lock — eşzamanlı Auto + DCA alımını engelle
    if (buyInProgress) {
      addLog({ action: "check", price, message: "🪙 DCA: alım kilidi aktif (başka bir emir işleniyor)" });
      return;
    }
    // Katman 4: DCA yolu — TradingLock son savunma hattı
    if (!isBuyAllowed("BTC")) {
      addLog({ action: "check", price, message: "🔒 DCA: TradingLock — BTCUSDT alımı engellendi" });
      return;
    }
    buyInProgress = true;
    execHealth.lastOrderAttemptAt = new Date().toISOString();
    execHealth.totalOrderAttempts++;
    execHealth.dailyOrdersSent++;
    let buyRes: Awaited<ReturnType<typeof binanceDcaOrder>>;
    try {
      // Execute buy via direct Binance REST (quoteOrderQty = spend exactly X USDT)
      buyRes = await binanceDcaOrder("BUY", {
        symbol:        "BTCUSDT",
        type:          "MARKET",
        quoteOrderQty: effectiveAmount.toFixed(2),
      });
    } catch (dcaBuyErr) {
      const em = dcaBuyErr instanceof Error ? dcaBuyErr.message : String(dcaBuyErr);
      execHealth.lastBinanceRejectAt  = new Date().toISOString();
      execHealth.lastBinanceRejectMsg = `DCA-buy BTCUSDT $${effectiveAmount.toFixed(2)}: ${em}`;
      execHealth.totalBinanceRejects++;
      execHealth.dailyOrdersSent = Math.max(0, execHealth.dailyOrdersSent - 1); // başarısız emir sayılmaz
      buyInProgress = false;
      throw dcaBuyErr;
    } finally {
      buyInProgress = false;
    }
    const filled = parseFloat(buyRes.executedQty) || effectiveAmount / price;

    const firstEntry: DcaEntry = {
      amount: filled, price, cost: effectiveAmount, at: new Date().toISOString(),
    };
    forceNextTradeFlag = false; // tek kullanım — alım gerçekleşti, flag sıfırla
    // ── KURAL: slPrice = maliyet fiyatı (alış fiyatı) — asla altında satış yok ─
    const tpPrice  = price * (1 + dca.takeProfitPct / 100);
    const slPrice  = price;   // breakeven = alış fiyatı (SL aşağıya çekilmez)
    dca.openPosition = {
      amount:             filled,
      buyPrice:           price,
      buyAt:              new Date().toISOString(),
      tpPrice,
      slPrice,
      breakevenActivated: true,   // baştan breakeven — flag artık anlamsız ama uyumluluk için
      entryMode:          isGrowth ? "GROWTH" : dca.dcaMode === "TURBO" ? "TURBO" : isFrekans ? "CONSERVATIVE" : "CONSERVATIVE",
      // FREKANS+multiPositionEnabled: averaging için entries+firstEntryPrice kaydedilir (GROWTH gibi)
      firstEntryPrice:    (isGrowth || isFrekans) ? price : undefined,
      hardFloor:          isGrowth ? price * 0.98 : undefined,
      entries:            (isGrowth || isFrekans) ? [firstEntry] : undefined,
    };
    dca.totalBought        += filled;
    persistDca();
    execHealth.lastFilledBuyAt    = new Date().toISOString();
    execHealth.lastFilledBuyPrice = price;
    execHealth.dailyFillsBuy++;
    // AFE: DCA buy oldu → güncelle
    { const a = updateAdaptiveEngine(execHealth.dailySignals, execHealth.dailyFillsBuy);
      execHealth.adaptiveMode = a.mode; execHealth.adaptiveGap = a.executionGap;
      execHealth.adaptiveCooldownMult = a.cooldownMult; execHealth.adaptiveDipRelaxPct = a.dipRelaxPct; }

    setDcaDecision("JUST_BOUGHT", [
      `${filled.toFixed(6)} BTC @ $${price.toFixed(0)}`,
      `Dip: %${dipFromHigh.toFixed(1)} | TP: $${tpPrice.toFixed(0)} | Bekle: ≥$${slPrice.toFixed(0)}`,
    ], 100);
    const growthTag = isGrowth ? " [GROWTH 1/max]" : "";
    const msg = `🪙 DCA-AL: $${effectiveAmount.toFixed(2)} → ${filled.toFixed(6)} BTC @ $${price.toFixed(0)} | Dip: %${dipFromHigh.toFixed(1)} | TP: $${tpPrice.toFixed(0)} | Maliyet: $${slPrice.toFixed(0)}${growthTag}${sizeNote}`;
    addLog({ action: "buy", price, amount: filled, cost: effectiveAmount, message: msg });
    recordExecuted("DCA", "BTC/USDT", undefined, `dip %${dipFromHigh.toFixed(1)} @ $${price.toFixed(0)}`);
    void sendAlert("🪙 BTC Scalp Alım", `$${effectiveAmount.toFixed(2)} @ $${price.toFixed(0)} | Dip: %${dipFromHigh.toFixed(1)}\nTP: $${tpPrice.toFixed(0)} | Maliyet: $${slPrice.toFixed(0)}${growthTag}\n${sizeNote.trim()}`);

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Binance reject trackinge sadece iç catch'te yakalanmayanları ekle
    if (!execHealth.lastBinanceRejectAt ||
        (execHealth.lastBinanceRejectAt && Date.now() - new Date(execHealth.lastBinanceRejectAt).getTime() > 5000)) {
      if (/binance|sipariş|order|balance|insufficient|lot_size|min_notional/i.test(msg)) {
        execHealth.lastBinanceRejectAt  = new Date().toISOString();
        execHealth.lastBinanceRejectMsg = msg;
        execHealth.totalBinanceRejects++;
      }
    }
    addLog({ action: "error", price: 0, message: `DCA hatası: ${msg}` });
    logger.warn({ err }, "DCA check failed");
  }
}

// ── Threshold mode (BTC only) ─────────────────────────────────────────────────

async function runThresholdCheck() {
  try {
    const price = await fetchCurrentBtcPrice();
    state.lastChecked = new Date().toISOString();
    addLog({ action: "check", price, message: `BTC fiyat: $${price.toFixed(2)}` });

    if (state.buyBelowPrice !== null && price < state.buyBelowPrice) {
      try {
        await executeBuy("BTC/USDT", state.buyAmountUsdt, price, `Fiyat $${state.buyBelowPrice} eşiğinin altında`, FALLBACK_STOP_LOSS_PCT, FALLBACK_TAKE_PROFIT_PCT);
      } catch (err) {
        addLog({ action: "error", price, message: `Alım hatası: ${err instanceof Error ? err.message : String(err)}` });
      }
    }

    if (state.sellAbovePrice !== null && price > state.sellAbovePrice) {
      try {
        const { spot, fund } = await fetchBalances();
        const btc = getTotal(spot.status === "fulfilled" ? spot.value : null, "BTC")
                  + getTotal(fund.status === "fulfilled" ? fund.value : null, "BTC");
        if (btc > 0.00001) await executeSell("BTC/USDT", btc, price, `Fiyat $${state.sellAbovePrice} eşiğinin üstünde`);
      } catch (err) {
        addLog({ action: "error", price, message: `Satım hatası: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
  } catch (err) {
    addLog({ action: "error", price: 0, message: `Kontrol hatası: ${err instanceof Error ? err.message : String(err)}` });
    logger.error({ err }, "Threshold check failed");
  }
}

// ── Shadow-only scan loop (live bot kapalıyken shadow bağımsız çalışır) ──────

let shadowScanHandle: NodeJS.Timeout | null = null;

/** Sadece shadow engine aktifken ve live engine durduğunda çalışır. */
async function runShadowOnlyScan(): Promise<void> {
  if (!isShadowEngineActive()) return;
  try {
    // ── Orkestratör CHAOS bloğu kontrolü ─────────────────────────────────────
    // runAutoStrategy ile aynı mantık: CHAOS senaryosunda shadow alımı engellenir.
    const orchStateShadow  = getOrchestratorState();
    const orchDecShadow    = orchStateShadow.lastDecision;
    // Shadow paper-trade: CHAOS'ta bile çalışabilir (gerçek para değil).
    // getShadowChaosAllow() true ise CHAOS bloğunu atla.
    const shadowChaosOk = getShadowChaosAllow();
    const shadowBlockedByChaos = !shadowChaosOk
      && orchStateShadow.shadowEnabled
      && !!orchDecShadow
      && orchDecShadow.scenario === "CHAOS"
      && !orchDecShadow.allowNewEntries;
    if (shadowBlockedByChaos) {
      logger.info({ scenario: orchDecShadow?.scenario, reason: orchDecShadow?.reason }, "Shadow-only scan: CHAOS bloğu — alım yok");
      return;
    }

    // Bot durdurulduğunda runCheck() çalışmaz → cs.signal stale kalır.
    // Önce fresh price fetch + sinyal güncelle, sonra shadow engine'e ver.
    const { getRmseShadowSignals, runRmseSignalScan } = await import("./simple-bot.js");
    try { await runRmseSignalScan(); } catch (e) {
      logger.warn({ e }, "Shadow-only scan: RMSE sinyal tarama hatası (devam)");
    }
    const rmseSignals   = getRmseShadowSignals();
    const shadowCapital = getShadowEngineTotalValue();
    const shadowSlots   = computeDynamicSlots(shadowCapital);

    // RMSE verisiz ise (bot henüz başlamadı) strategy-engine'e fallback
    const hasRmseData = rmseSignals.some(s => s.currentPrice > 0);
    let signals: typeof rmseSignals;
    let minQ: number;
    if (hasRmseData) {
      signals = rmseSignals;
      minQ    = 48; // GREEN = 52, AMBER = 30 — 48 yalnızca GREEN'i geçirir
      logger.debug({ rmseSignals: rmseSignals.length, green: rmseSignals.filter(s => s.signal === "buy").length }, "Shadow-only scan: RMSE sinyalleri kullanılıyor");
    } else {
      // Fallback: strategy-engine taraması
      const { scanActiveMarkets } = await import("./strategy-engine.js");
      const stratSignals    = await scanActiveMarkets();
      const mktCtx          = getActiveMarketContext();
      const effectiveShadow = getEffectiveShadowMode();
      signals = stratSignals;
      minQ    = mktCtx ? getMinQuality(mktCtx, effectiveShadow) : 48;
      logger.debug({ minQ, fallback: true }, "Shadow-only scan: strategy-engine fallback");
    }

    shadowEngineEvaluate(signals, {
      maxPositions: shadowSlots.slots,
      amountUsdt:   shadowSlots.amountPerSlot,
      minQuality:   minQ,
    });
    const pm: Record<string, number> = {};
    for (const s of signals) {
      const coin = s.symbol.split("/")[0] ?? s.symbol;
      if (s.currentPrice > 0) pm[coin] = s.currentPrice;
    }
    updateShadowEnginePrices(pm);
  } catch (err) {
    logger.warn({ err }, "Shadow-only scan error");
  }
}

export function activateShadowScan(): void {
  if (intervalHandle) return;           // live engine çalışıyor — zaten runAutoStrategy içinde değerleniyor
  if (shadowScanHandle) clearInterval(shadowScanHandle);
  shadowScanHandle = setInterval(() => { void runShadowOnlyScan(); }, 2 * 60_000);
  void runShadowOnlyScan();
  logger.info("Shadow-only scan loop başlatıldı");
}

export function deactivateShadowScan(): void {
  if (shadowScanHandle) { clearInterval(shadowScanHandle); shadowScanHandle = null; }
}

// ── Engine lifecycle ──────────────────────────────────────────────────────────

function startEngine() {
  deactivateShadowScan();               // live engine devralır — shadow-only loop gereksiz
  if (intervalHandle) clearInterval(intervalHandle);
  const isAuto   = state.mode === "auto";
  const interval = isAuto ? CHECK_INTERVAL_MS : THRESHOLD_INTERVAL_MS;
  const checkFn  = isAuto ? runAutoStrategy : runThresholdCheck;
  intervalHandle = setInterval(() => { void checkFn(); }, interval);
  void checkFn();
  logger.info({ mode: state.mode, interval }, "Auto-trade engine started");
}

function stopEngine() {
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
  logger.info("Auto-trade engine stopped");
  if (isShadowEngineActive()) activateShadowScan(); // live engine durdu → shadow bağımsız devam eder
}

// ── Shadow Mode Engine ────────────────────────────────────────────────────────

interface ShadowConfig {
  amountUsdt:          number;  // $ per slot
  dipPct:              number;  // % below 24h high to trigger
  takeProfitPct:       number;  // % gain to close
  stopLossPct:         number;  // 0 = breakeven (never sell at loss)
  cooldownMinutes:     number;  // minutes between buys
  multiPosition:       boolean; // allow multiple open positions
  maxMultiBuy:         number;  // max simultaneous positions (1-5)
  startingBalanceUsdt: number;  // virtual starting balance
}

// Default values — shown in UI for reference
export const SHADOW_CONFIG_DEFAULTS: ShadowConfig = {
  amountUsdt:          25,
  dipPct:              1.5,
  takeProfitPct:       0.8,
  stopLossPct:         0,
  cooldownMinutes:     8,
  multiPosition:       false,
  maxMultiBuy:         3,
  startingBalanceUsdt: 1000,
};

// Default filter values — shown in UI for reference
export const SHADOW_FILTER_DEFAULTS: ShadowFilters = {
  regime:       { enabled: true },
  volatility:   { enabled: true },
  quality:      { enabled: true,  value: 55 },
  cooldown:     { enabled: true },
  breadth:      { enabled: true },
  correlation:  { enabled: false },
  exposure:     { enabled: true },
  rsi:          { enabled: true,  value: 40 },
  volume:       { enabled: false },
  maxPositions: { enabled: false, value: 5 },
};

const shadowConfig: ShadowConfig = { ...SHADOW_CONFIG_DEFAULTS };

let shadowIntervalHandle: NodeJS.Timeout | null = null;
let lastShadowBuyAt      = 0;
let shadowVirtualBalance = shadowConfig.startingBalanceUsdt;
let shadowHigh24h        = 0;
let shadowLastPrice      = 0;
let lastBlockReason: string | null = null;

// ── Shadow Persist / Load ──────────────────────────────────────────────────────
function persistShadow() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SHADOW_FILE, JSON.stringify({
      active:          shadowActive,
      filters:         shadowFilters,
      config:          shadowConfig,
      positions:       shadowPositions,
      tradeHistory:    shadowTradeHistory.slice(0, 100),
      totalPnl:        shadowTotalPnl,
      virtualBalance:  shadowVirtualBalance,
      lastShadowBuyAt,
    }, null, 2));
  } catch (err) { logger.warn({ err }, "Shadow state persist edilemedi"); }
}

function loadShadowState() {
  try {
    const raw = JSON.parse(readFileSync(SHADOW_FILE, "utf8")) as {
      active?: boolean;
      filters?: Partial<ShadowFilters>;
      config?: Partial<typeof shadowConfig>;
      positions?: Record<string, Position>;
      tradeHistory?: ShadowTrade[];
      totalPnl?: number;
      virtualBalance?: number;
      lastShadowBuyAt?: number;
    };
    if (raw.filters)         Object.assign(shadowFilters, raw.filters);
    if (raw.config)          Object.assign(shadowConfig, raw.config);
    if (raw.positions)       Object.assign(shadowPositions, raw.positions);
    if (raw.tradeHistory)    shadowTradeHistory.push(...raw.tradeHistory);
    if (raw.totalPnl        !== undefined) shadowTotalPnl      = raw.totalPnl;
    if (raw.virtualBalance  !== undefined) shadowVirtualBalance = raw.virtualBalance;
    if (raw.lastShadowBuyAt !== undefined) lastShadowBuyAt     = raw.lastShadowBuyAt;
    // active'i en son uygula
    // NOT: Yeni shadow-engine.ts kendi load() fonksiyonuyla se.active'i disk'ten yükler.
    // Burada sadece eski sistem (BTC Kraken tick) state'ini güncelliyoruz.
    // activateShadowScan() app.ts tarafından 8s sonra çağrılıyor — burada tekrar başlatmaya gerek yok.
    if (raw.active === true) {
      shadowActive = true;
      // Eski: startShadowEngine() — yalnızca BTC/Kraken tick'ini başlatırdı, yeni engine'i DEĞİL.
      // Bu satır kaldırıldı: yeni shadow-engine.ts zaten kendi state'ini yükledi (se.active=true).
      logger.info("Shadow engine disk'ten yüklendi — yeni engine kendi state'ini ayrıca yükledi");
    }
  } catch { /* henüz dosya yok */ }
}

async function runShadowTick() {
  if (!shadowActive) return;
  try {
    // Fetch Kraken BTC/USDT price + 24h high
    const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD");
    if (!res.ok) return;
    const json = await res.json() as { result: Record<string, { c: string[]; h: string[] }> };
    const kt   = Object.values(json.result)[0];
    if (!kt) return;
    const price  = parseFloat(kt.c[0]);
    const high24 = parseFloat(kt.h[1]);
    if (!price || !high24) return;
    shadowLastPrice = price;
    shadowHigh24h   = high24;

    // ── Check existing shadow positions for TP / SL ───────────────────────────
    for (const [key, pos] of Object.entries(shadowPositions)) {
      const pnlPct  = ((price - pos.buyPrice) / pos.buyPrice) * 100;
      const tpHit   = pnlPct >= pos.takeProfitPct;
      // SL: 0 = breakeven floor (never sell below buy price)
      const slFloor = pos.stopLossPct === 0 ? pos.buyPrice : pos.buyPrice * (1 - pos.stopLossPct / 100);
      const slHit   = pos.stopLossPct === 0
        ? false                        // breakeven: never trigger SL
        : price <= slFloor;

      if (tpHit || slHit) {
        const sellPrice = tpHit ? price : slFloor;
        const pnl       = (sellPrice - pos.buyPrice) * pos.amount;
        const costUsdt  = pos.buyPrice * pos.amount;
        shadowTotalPnl      += pnl;
        shadowVirtualBalance += costUsdt + pnl;
        const trade: ShadowTrade = {
          id:       `${Date.now()}-${key}`,
          symbol:   pos.symbol,
          buyPrice: pos.buyPrice, sellPrice,
          amount:   pos.amount, costUsdt, pnl,
          pnlPct:   (pnl / costUsdt) * 100,
          openedAt: pos.buyTimestamp, closedAt: new Date().toISOString(),
          reason:   tpHit ? `TP +${pnlPct.toFixed(2)}%` : `SL ${pnlPct.toFixed(2)}%`,
        };
        shadowTradeHistory.unshift(trade);
        if (shadowTradeHistory.length > 300) shadowTradeHistory.pop();
        delete shadowPositions[key];
        logger.info({ key, pnl: pnl.toFixed(2), reason: trade.reason }, "Shadow sell");
      } else {
        shadowPositions[key] = { ...pos, lastKnownPrice: price, lastPriceAt: new Date().toISOString() };
      }
    }

    // ── Gate: max positions ────────────────────────────────────────────────────
    const openCount = Object.keys(shadowPositions).length;
    const maxAllowed = shadowFilters.maxPositions.enabled
      ? (shadowFilters.maxPositions.value ?? 5)
      : shadowConfig.multiPosition
        ? Math.min(5, shadowConfig.maxMultiBuy)
        : 1;
    if (openCount >= maxAllowed) {
      lastBlockReason = `Maks pozisyon doldu (${openCount}/${maxAllowed})`;
      return;
    }

    // ── Gate: dip threshold (always active — core logic) ──────────────────────
    const dipFromHigh = high24 > 0 ? ((high24 - price) / high24) * 100 : 0;
    if (dipFromHigh < shadowConfig.dipPct) {
      lastBlockReason = `Dip yetersiz: %${dipFromHigh.toFixed(2)} < eşik %${shadowConfig.dipPct} (24s yüksek: $${high24.toFixed(0)})`;
      return;
    }

    // ── Gate: cooldown (filter) ────────────────────────────────────────────────
    if (shadowFilters.cooldown.enabled && lastShadowBuyAt > 0) {
      const msSince      = Date.now() - lastShadowBuyAt;
      const slotCooldown = shadowConfig.cooldownMinutes * 60_000;
      if (msSince < slotCooldown) {
        const remainMin = Math.ceil((slotCooldown - msSince) / 60_000);
        lastBlockReason = `Soğuma: ${remainMin}dk kaldı`;
        return;
      }
    }

    // ── Gate: regime (filter) ──────────────────────────────────────────────────
    if (shadowFilters.regime.enabled && lastRegimeResult && !lastRegimeResult.allowBuys) {
      lastBlockReason = `Rejim filtresi: alım izni yok (${lastRegimeResult.mode ?? "?"})`;
      return;
    }

    // ── Gate: volatility (filter) ─────────────────────────────────────────────
    if (shadowFilters.volatility.enabled && lastVolatility && lastVolatility.regime === "extreme") {
      lastBlockReason = `Volatilite filtresi: aşırı (extreme) volatilite`;
      return;
    }

    // ── Gate: RSI (filter) ────────────────────────────────────────────────────
    if (shadowFilters.rsi.enabled) {
      const rsiThreshold = shadowFilters.rsi.value ?? 40;
      const currentRsi   = lastMarketFilter?.btcRsi ?? null;
      if (currentRsi !== null && currentRsi > rsiThreshold) {
        lastBlockReason = `RSI filtresi: ${currentRsi.toFixed(1)} > eşik ${rsiThreshold}`;
        logger.debug({ rsi: currentRsi, threshold: rsiThreshold }, "Shadow: RSI filtresi — alım atlandı");
        return;
      }
    }

    // ── Gate: market breadth (filter) ─────────────────────────────────────────
    if (shadowFilters.breadth.enabled && lastBreadth && !lastBreadth.allowBuys) {
      lastBlockReason = `Breadth filtresi: piyasa genişliği zayıf (${lastBreadth.regime ?? "?"})`;
      return;
    }

    // ── Gate: quality (filter) ────────────────────────────────────────────────
    // Proxy: excess dip depth above threshold → deeper = higher quality
    // qualProxy: 0 = exactly at dipPct, 100 = dipPct × 2 above threshold
    if (shadowFilters.quality.enabled) {
      const minQ     = shadowFilters.quality.value ?? 30;
      const excess   = dipFromHigh - shadowConfig.dipPct;
      const qualProxy = Math.min(100, Math.max(0, (excess / shadowConfig.dipPct) * 100));
      if (qualProxy < minQ) {
        lastBlockReason = `Kalite filtresi: puan ${qualProxy.toFixed(0)} < min ${minQ} (dip %${dipFromHigh.toFixed(2)}, gerekli ~%${(shadowConfig.dipPct * (1 + minQ / 100)).toFixed(2)})`;
        logger.debug({ qualProxy, minQ, dipFromHigh }, "Shadow: Quality filtresi — alım atlandı");
        return;
      }
    }

    // ── Gate: volume (filter) ─────────────────────────────────────────────────
    // BTC/USDT always has sufficient volume on Kraken — skip (no per-tick volume data)

    // ── Gate: exposure (filter) ───────────────────────────────────────────────
    if (shadowFilters.exposure.enabled) {
      const openValue = Object.values(shadowPositions).reduce((s, p) => s + p.buyPrice * p.amount, 0);
      const totalVal  = shadowVirtualBalance + openValue;
      if (totalVal > 0 && openValue / totalVal > 0.80) {
        lastBlockReason = `Maruz kalma filtresi: açık pozisyon %${((openValue / totalVal) * 100).toFixed(0)} > %80`;
        return;
      }
    }

    // ── Check virtual balance ─────────────────────────────────────────────────
    const needed = shadowConfig.amountUsdt;
    if (shadowVirtualBalance < needed) {
      lastBlockReason = `Yetersiz bakiye: $${shadowVirtualBalance.toFixed(2)} < gerekli $${needed}`;
      return;
    }

    // ── Execute shadow buy ────────────────────────────────────────────────────
    const slotNum = openCount + 1;
    const posKey  = shadowConfig.multiPosition ? `BTC-${slotNum}` : "BTC-1";
    const amount  = needed / price;
    shadowVirtualBalance -= needed;
    lastShadowBuyAt = Date.now();
    shadowPositions[posKey] = {
      symbol:    "BTC/USDT",
      amount,
      buyPrice:  price,
      buyTimestamp:   new Date().toISOString(),
      peakPrice:      price,
      lastKnownPrice: price,
      lastPriceAt:    new Date().toISOString(),
      stopLossPct:    shadowConfig.stopLossPct,
      takeProfitPct:  shadowConfig.takeProfitPct,
      atrAtEntry:     0, trailingMode: "none", qualityScore: 0,
      partialTakenAtr1: false, partialTakenAtr2: false, partialTakenAtr3: false,
      entryReason: `Slot ${slotNum} · dip %${dipFromHigh.toFixed(2)} @ $${price.toFixed(0)}`,
    };
    lastBlockReason = null;  // başarılı alım — engel sıfırla
    persistShadow();
    logger.info({ posKey, price, amount: amount.toFixed(6), dipFromHigh: dipFromHigh.toFixed(2), openCount: slotNum }, "Shadow buy");
  } catch (err) {
    logger.warn({ err }, "Shadow tick error");
  }
}

function startShadowEngine() {
  if (shadowIntervalHandle) clearInterval(shadowIntervalHandle);
  shadowIntervalHandle = setInterval(() => { void runShadowTick(); }, 30_000);
  void runShadowTick();
}

function stopShadowEngine() {
  if (shadowIntervalHandle) { clearInterval(shadowIntervalHandle); shadowIntervalHandle = null; }
}

// ── Shadow Public API ─────────────────────────────────────────────────────────

export function getShadowState(): ShadowState {
  const wins  = shadowTradeHistory.filter(t => t.pnl >= 0).length;
  const total = shadowTradeHistory.length;
  return {
    active:         shadowActive,
    filters:        { ...shadowFilters },
    filterDefaults: { ...SHADOW_FILTER_DEFAULTS },
    config:         { ...shadowConfig },
    configDefaults: { ...SHADOW_CONFIG_DEFAULTS },
    positions:      { ...shadowPositions },
    tradeHistory:   shadowTradeHistory.slice(0, 100),
    totalPnl:       shadowTotalPnl,
    totalTrades:    total,
    winRate:        total > 0 ? Math.round((wins / total) * 100) : 0,
    virtualBalance: shadowVirtualBalance,
    lastPrice:      shadowLastPrice,
    high24h:        shadowHigh24h,
    dipFromHigh:    shadowHigh24h > 0 ? ((shadowHigh24h - shadowLastPrice) / shadowHigh24h) * 100 : 0,
    lastBlockReason,
  };
}

export function toggleShadow(active: boolean): ShadowState {
  shadowActive = active;
  if (active) {
    // Yeni multi-coin shadow engine'i başlat (daha önce başlatılmamışsa)
    if (!isShadowEngineActive()) {
      startRealShadowEngine(shadowConfig.startingBalanceUsdt);
      logger.info({ balance: shadowConfig.startingBalanceUsdt }, "toggleShadow: gerçek shadow engine başlatıldı");
    }
    startShadowEngine();    // eski BTC/Kraken tick'ini de çalıştır (geriye dönük uyumluluk)
    activateShadowScan();   // live bot kapalıysa bağımsız scan döngüsünü başlat
  } else {
    stopRealShadowEngine(); // yeni engine'i durdur → se.active = false
    stopShadowEngine();     // eski BTC tick'ini durdur
    deactivateShadowScan(); // shadow-only scan döngüsünü durdur
  }
  persistShadow();
  return getShadowState();
}

export function updateShadowConfig(patch: Partial<ShadowConfig>): ShadowState {
  const prevBalance = shadowConfig.startingBalanceUsdt;
  Object.assign(shadowConfig, patch);
  if (patch.startingBalanceUsdt !== undefined && patch.startingBalanceUsdt !== prevBalance) {
    shadowVirtualBalance = patch.startingBalanceUsdt;
    // Yeni engine aktifse ve bakiye değiştiyse, yeni engine'i de yeniden başlat
    if (isShadowEngineActive()) {
      startRealShadowEngine(patch.startingBalanceUsdt);
    }
  }
  persistShadow();
  return getShadowState();
}

export function updateShadowFilters(patch: Partial<ShadowFilters>): ShadowState {
  Object.assign(shadowFilters, patch);
  persistShadow();
  return getShadowState();
}

export function resetShadow(): ShadowState {
  for (const k of Object.keys(shadowPositions)) delete shadowPositions[k];
  shadowTradeHistory.length = 0;
  shadowTotalPnl       = 0;
  shadowVirtualBalance = shadowConfig.startingBalanceUsdt;
  lastShadowBuyAt      = 0;
  lastBlockReason      = null;
  // Yeni engine'i de sıfırla
  resetRealShadowEngine();
  persistShadow();
  return getShadowState();
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getAutoTradeState(): AutoTradeState {
  return {
    ...state,
    openPositionCount: Object.keys(positions).length,
    killSwitch: {
      active:        ks.active,
      safeMode:      ks.safeMode,
      reason:        ks.reason,
      activeUntil:   ks.activeUntil ? new Date(ks.activeUntil).toISOString() : null,
      consecutiveSL: ks.consecutiveSL,
      dailyLossPct:  Math.round(dailyLossPct() * 10) / 10,
    },
    marketFilter: lastMarketFilter,
  };
}

export function getExecHealth(): ExecHealth {
  // ── Bot canlılık durumu — her çağrıda anlık hesaplanır ────────────────────
  const idleMin     = execHealth.inactiveMinutes;
  const enabled     = dca.enabled;
  const hasPosition = dca.openPosition !== null;
  const totalBlocks = execHealth.blockByDip + execHealth.blockByCooldown
    + execHealth.blockByRegime + execHealth.blockByQuality
    + execHealth.blockByBalance + execHealth.blockByKS;

  let botStatus: "ACTIVE" | "WAITING" | "BROKEN";
  let botStatusReason: string;

  if (!enabled) {
    botStatus = "WAITING";
    botStatusReason = "Bot kapalı";
  } else if (hasPosition) {
    botStatus = "ACTIVE";
    botStatusReason = "Pozisyon açık — TP/SL bekliyor";
  } else if (idleMin === null || idleMin < 30) {
    botStatus = "ACTIVE";
    botStatusReason = idleMin !== null ? `Son alım ${idleMin}dk önce` : "Yeni başlatıldı";
  } else if (idleMin < 90 && totalBlocks > 0) {
    // Hangi bloker en baskın?
    const topBlocker = [
      ["Dip bekliyor",  execHealth.blockByDip],
      ["Soğuma süresi", execHealth.blockByCooldown],
      ["Rejim engeli",  execHealth.blockByRegime],
      ["Kalite filtresi", execHealth.blockByQuality],
      ["Bakiye yetersiz", execHealth.blockByBalance],
      ["Kill switch",   execHealth.blockByKS],
    ].sort((a, b) => (b[1] as number) - (a[1] as number))[0];
    botStatus = "WAITING";
    botStatusReason = `${idleMin}dk — ${topBlocker[0]} (${topBlocker[1]}x)`;
  } else {
    // BROKEN: 90dk+ alım yok
    botStatus = "BROKEN";
    if (totalBlocks === 0) {
      botStatusReason = `${idleMin ?? "?"}dk'dır alım yok — sinyal verisi eksik`;
    } else {
      const topBlocker = [
        ["Dip",    execHealth.blockByDip],
        ["Soğuma", execHealth.blockByCooldown],
        ["Rejim",  execHealth.blockByRegime],
        ["Kalite", execHealth.blockByQuality],
        ["Bakiye", execHealth.blockByBalance],
      ].sort((a, b) => (b[1] as number) - (a[1] as number))[0];
      botStatusReason = `${idleMin ?? "?"}dk'dır alım yok — aşırı filtreleme (${topBlocker[0]})`;
    }
  }

  return { ...execHealth, botStatus, botStatusReason, adaptiveEnabled: dca.adaptiveFilters ?? false };
}

export function getAutoTradeLog(): AutoTradeLogEntry[] { return [...log]; }

export function getOpenPositions(): OpenPosition[] {
  return Object.values(positions).map(pos => {
    const price            = pos.lastKnownPrice;
    const unrealizedPnl    = (price - pos.buyPrice) * pos.amount;
    const unrealizedPnlPct = ((price - pos.buyPrice) / pos.buyPrice) * 100;
    return {
      ...pos,
      unrealizedPnl,
      unrealizedPnlPct,
      stopLossPrice:   pos.buyPrice * (1 - pos.stopLossPct / 100),
      takeProfitPrice: pos.buyPrice * (1 + pos.takeProfitPct / 100),
    };
  });
}

export function updateAutoTradeConfig(config: {
  enabled: boolean;
  mode?: string;
  buyBelowPrice?: number | null;
  sellAbovePrice?: number | null;
  buyAmountUsdt: number;
  riskPercent?: number;
}): AutoTradeState {
  const wasEnabled     = state.enabled;
  state.enabled        = config.enabled;
  state.mode           = config.mode ?? state.mode;
  state.buyBelowPrice  = config.buyBelowPrice ?? state.buyBelowPrice;
  state.sellAbovePrice = config.sellAbovePrice ?? state.sellAbovePrice;
  state.buyAmountUsdt  = config.buyAmountUsdt;
  state.riskPercent    = config.riskPercent ?? state.riskPercent;

  persistConfig();

  if (config.enabled && !wasEnabled) startEngine();
  else if (!config.enabled && wasEnabled) stopEngine();
  else if (config.enabled) startEngine();

  return getAutoTradeState();
}

export function getDcaState(): DcaState { return { ...dca }; }

export function activateForceNextTrade(): { ok: boolean; message: string } {
  if (dca.openPosition) return { ok: false, message: "Açık pozisyon var — önce kapat" };
  if (!dca.enabled)     return { ok: false, message: "Bot kapalı — önce aktif et" };
  forceNextTradeFlag = true;
  addLog({ action: "check", price: dcaSignal.price, message: "⚡ Force to Trade aktifleştirildi — bir sonraki uygun sinyalde cooldown+dip bypass ile alım yapılacak" });
  return { ok: true, message: "Force to Trade aktif. Bir sonraki tick'te uygun koşullar aranacak (DANGER/KILL bloğu hâlâ geçerli)." };
}

// ── Acil Çıkış — tüm live pozisyonları piyasa emriyle kapat, botu durdur ─────

export async function emergencyCloseAll(): Promise<{
  ok: boolean;
  closed: string[];
  totalUsdt: number;
  skipped: string[];
  errors: string[];
}> {
  const closed: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  let totalUsdt = 0;

  const entries = Object.entries(positions);
  if (entries.length === 0) {
    if (state.enabled) { stopEngine(); state.enabled = false; persistConfig(); }
    return { ok: true, closed: [], totalUsdt: 0, skipped: [], errors: [] };
  }

  for (const [symbol, pos] of entries) {
    const price = pos.lastKnownPrice || pos.buyPrice;
    const value = price * pos.amount;

    if (value < 2.0) {
      skipped.push(symbol);
      delete positions[symbol];
      notifiedDoubleProfit.delete(symbol);
      continue;
    }

    try {
      const base  = symbol.split("/")[0]!;
      const bin   = symbol.replace("/", "");
      const prec  = base === "BTC" ? 5 : base === "ETH" ? 4 : base === "XRP" ? 0 : 6;
      const step  = prec === 0 ? 1 : Math.pow(10, -prec);
      const qty   = prec === 0
        ? Math.floor(pos.amount)
        : parseFloat((Math.floor(pos.amount / step) * step).toFixed(prec));

      const res      = await binanceDcaOrder("SELL", { symbol: bin, type: "MARKET", quantity: qty.toFixed(prec) });
      const proceeds = parseFloat(String((res as Record<string, unknown>)["cummulativeQuoteQty"] ?? 0)) || value;
      totalUsdt += proceeds;
      closed.push(symbol);
      addLog({ action: "sell", price, amount: pos.amount, cost: proceeds, message: `🚨 ACİL ÇIKIŞ: ${symbol} → $${proceeds.toFixed(2)}` });
      delete positions[symbol];
      notifiedDoubleProfit.delete(symbol);
      lastSoldAt[symbol] = Date.now();
    } catch (err) {
      errors.push(`${symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  persistPositions();
  if (state.enabled) { stopEngine(); state.enabled = false; persistConfig(); }

  logger.info({ closed: closed.length, totalUsdt, skipped: skipped.length, errors: errors.length }, "Emergency close all executed");
  return { ok: true, closed, totalUsdt, skipped, errors };
}

export function forceCloseDcaPosition(): { ok: boolean; message: string } {
  if (!dca.openPosition) return { ok: false, message: "Açık pozisyon yok" };
  const pos = dca.openPosition;
  addLog({
    action: "sell",
    price: dcaSignal.price,
    message: `⚠️ Pozisyon ZORLA temizlendi — ${pos.amount.toFixed(6)} BTC @ $${pos.buyPrice.toFixed(0)} (manuel)`,
  });
  dca.openPosition = null;
  pendingDcaIntent  = null;
  persistDca();
  return { ok: true, message: `Pozisyon temizlendi (${pos.amount.toFixed(6)} BTC @ $${pos.buyPrice.toFixed(0)})` };
}

export async function forceCloseDcaWithSell(): Promise<{ ok: boolean; message: string }> {
  // Önce gerçek BTC satışını dene (cüzdandan), sonra state'i temizle
  const sellResult = await walletSellAny("BTC/USDT");
  if (dca.openPosition) {
    const pos = dca.openPosition;
    addLog({ action: "sell", price: dcaSignal.price, message: `⚠️ DCA pozisyon kapatıldı (BTC cüzdan satışı) — ${pos.amount.toFixed(6)} BTC` });
    dca.openPosition = null;
    pendingDcaIntent  = null;
    persistDca();
  }
  return sellResult.ok
    ? { ok: true,  message: sellResult.message }
    : { ok: false, message: `Satış başarısız: ${sellResult.message} — state temizlendi` };
}

export function getDcaSignalState() {
  return {
    price:                dcaSignal.price,
    high24h:              dcaSignal.high24h,
    dipFromHigh:          Math.round(dcaSignal.dipFromHigh * 100) / 100,
    spreadPct:            Math.round(dcaSignal.spreadPct * 1000) / 1000,
    decision:             dcaSignal.decision,
    decisionCategory:     dcaSignal.decisionCategory,
    scoreType:            dcaSignal.scoreType,
    reasons:              [...dcaSignal.reasons],
    progress:             dcaSignal.progress,
    cooldownRemainingMin: dcaSignal.cooldownRemainingMin,
    sizeMultiplier:       dcaSignal.sizeMultiplier,
    sizeLevel:            dcaSignal.sizeLevel,
    sizeReasons:          [...dcaSignal.sizeReasons],
    configuredAmountUsdt: dca.amountUsdt,
    balancePct:           dca.balancePct ?? 0,
    smartSizing:          dca.smartSizing ?? false,
    smartPct:             dcaSignal.smartPct,
    availableUsdt:        dcaSignal.availableUsdt,
    forceNextTrade:       forceNextTradeFlag,
    maxDailyLossUsdt:     dca.maxDailyLossUsdt ?? 0,
    todayLossUsdt:        dca.todayLossUsdt ?? 0,
    autoConvertEnabled:   dca.autoConvertEnabled ?? false,
    autoConvertMinUsdt:   dca.autoConvertMinUsdt ?? 5,
    autoConvertPct:       dca.autoConvertPct ?? 50,
    multiPositionEnabled: dca.multiPositionEnabled ?? false,
    timeExitEnabled:      dca.timeExitEnabled ?? false,
    timeExitHours:        dca.timeExitHours ?? 6,
    turboFullAmount:      dca.turboFullAmount ?? false,
    pendingIntent: pendingDcaIntent ? {
      expiresInMin: Math.max(0, Math.round((pendingDcaIntent.expiresAt - Date.now()) / 60_000)),
      confidence:   pendingDcaIntent.confidence,
      dipAtCreate:  Math.round(pendingDcaIntent.dipAtCreate * 100) / 100,
      blockedBy:    pendingDcaIntent.blockedBy,
    } : null,
    regime: dcaSignal.regime ? {
      mode:              dcaSignal.regime.mode,
      reason:            dcaSignal.regime.reason,
      allowBuys:         dcaSignal.regime.allowBuys,
      adx4h:             Math.round(dcaSignal.regime.adx4h * 10) / 10,
    } : null,
    volatility: dcaSignal.volatility ? {
      regime:         dcaSignal.volatility.regime,
      realizedVol24h: Math.round(dcaSignal.volatility.realizedVol24h * 100) / 100,
      reason:         dcaSignal.volatility.reason,
    } : null,
    breadth: dcaSignal.breadth ? {
      regime:        dcaSignal.breadth.regime,
      breadthPct:    Math.round(dcaSignal.breadth.breadthPct * 10) / 10,
      deteriorating: dcaSignal.breadth.deteriorating,
      allowBuys:     dcaSignal.breadth.allowBuys,
    } : null,
    updatedAt: dcaSignal.updatedAt,
  };
}

export function getAutoSignalState() {
  // Compute per-symbol cooldowns at read time (so they're always fresh)
  const cooldowns: Array<{ symbol: string; remainingMin: number }> = [];
  const regimeMode = autoSignal.regime?.mode ?? "NORMAL";
  const coinCooldownMs = regimeMode === "NORMAL" ? 2 * 60 * 60_000 : 30 * 60_000;
  for (const [symbol, ts] of Object.entries(lastSoldAt)) {
    const msSince   = Date.now() - ts;
    if (msSince < coinCooldownMs) {
      const remaining = Math.ceil((coinCooldownMs - msSince) / 60_000);
      cooldowns.push({ symbol, remainingMin: remaining });
    }
  }
  cooldowns.sort((a, b) => b.remainingMin - a.remainingMin);

  return {
    enabled:      autoSignal.enabled,
    blocker:      autoSignal.blocker,
    blockerDetail: autoSignal.blockerDetail,
    progress:     autoSignal.progress,
    openCount:    autoSignal.openCount,
    effectiveMax: autoSignal.effectiveMax,
    cooldowns,
    regime: autoSignal.regime ? {
      mode:      autoSignal.regime.mode,
      reason:    autoSignal.regime.reason,
      allowBuys: autoSignal.regime.allowBuys,
      adx4h:     Math.round(autoSignal.regime.adx4h * 10) / 10,
    } : null,
    volatility: autoSignal.volatility ? {
      regime:         autoSignal.volatility.regime,
      realizedVol24h: Math.round(autoSignal.volatility.realizedVol24h * 100) / 100,
    } : null,
    breadth: autoSignal.breadth ? {
      regime:        autoSignal.breadth.regime,
      breadthPct:    Math.round(autoSignal.breadth.breadthPct * 10) / 10,
      deteriorating: autoSignal.breadth.deteriorating,
      allowBuys:     autoSignal.breadth.allowBuys,
    } : null,
    updatedAt: autoSignal.updatedAt,
  };
}

/** Manuel stat düzeltme — UI veya curl ile geçmiş işlem sayısı/kârı geri yüklenir */
export function patchDcaStats(patch: { totalCycles?: number; todayCycles?: number; totalProfit?: number; totalBought?: number }): DcaState {
  if (patch.totalCycles  !== undefined) dca.totalCycles  = patch.totalCycles;
  if (patch.todayCycles  !== undefined) dca.todayCycles  = patch.todayCycles;
  if (patch.totalProfit  !== undefined) dca.totalProfit  = patch.totalProfit;
  if (patch.totalBought  !== undefined) dca.totalBought  = patch.totalBought;
  persistDca();
  addLog({ action: "check", price: 0, message: `📋 DCA istatistikleri güncellendi: ${dca.totalCycles} toplam işlem | kâr $${dca.totalProfit.toFixed(3)}` });
  return getDcaState();
}

/** Hesaptaki mevcut BTC'yi DCA pozisyonu olarak içe aktar.
 *  Kullanıcının elinde BTC varsa bot bunu TP/SL ile takip eder. */
export async function importBtcPosition(entryPriceOverride?: number): Promise<{ ok: true; position: DcaOpenPosition } | { ok: false; error: string }> {
  if (dca.openPosition) return { ok: false, error: "Zaten açık bir DCA pozisyonu var — önce kapatın." };

  // Fetch balances
  const { spot, fund } = await fetchBalances();
  const btcAmount = getTotal(spot.status === "fulfilled" ? spot.value : null, "BTC")
                  + getTotal(fund.status === "fulfilled" ? fund.value : null, "BTC");
  if (btcAmount < 0.00001) return { ok: false, error: "Binance hesabında yeterli BTC bulunamadı (min 0.00001 BTC)." };

  // Current price from Kraken
  let price = entryPriceOverride ?? 0;
  if (!price) {
    const kr = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8_000) });
    const kj = await kr.json() as { error: string[]; result: Record<string, { c: [string, string] }> };
    if (kj.error?.length) return { ok: false, error: `Kraken fiyat hatası: ${kj.error.join(", ")}` };
    price = parseFloat(Object.values(kj.result)[0]?.c[0] ?? "0");
  }
  if (price <= 0) return { ok: false, error: "Fiyat alınamadı." };

  const tpPrice = price * (1 + dca.takeProfitPct / 100);
  const slPrice = price * (1 - dca.stopLossPct  / 100);
  const isGrowth = dca.dcaMode === "GROWTH";

  const pos: DcaOpenPosition = {
    amount:             btcAmount,
    buyPrice:           price,
    buyAt:              new Date().toISOString(),
    tpPrice,
    slPrice,
    breakevenActivated: false,
    entryMode:          dca.dcaMode,
    firstEntryPrice:    isGrowth ? price : undefined,
    hardFloor:          isGrowth ? price * 0.98 : undefined,
    entries:            isGrowth ? [{ amount: btcAmount, price, cost: btcAmount * price, at: new Date().toISOString() }] : undefined,
  };

  dca.openPosition = pos;
  dca.totalBought += btcAmount;
  persistDca();
  addLog({ action: "buy", price, amount: btcAmount, cost: btcAmount * price,
    message: `📥 BTC İÇE AKTARILDI: ${btcAmount.toFixed(6)} BTC @ $${price.toFixed(0)} | TP: $${tpPrice.toFixed(0)} | SL: $${slPrice.toFixed(0)} [${dca.dcaMode}]` });
  void sendAlert("📥 BTC Pozisyon İçe Aktarıldı",
    `${btcAmount.toFixed(6)} BTC @ $${price.toFixed(0)}\nTP: $${tpPrice.toFixed(0)} | SL: $${slPrice.toFixed(0)}\nBot takibe başladı ✅`);
  return { ok: true, position: pos };
}

export function updateDcaConfig(config: Partial<DcaConfig>): DcaState {
  if (config.enabled         !== undefined) dca.enabled         = config.enabled;
  if (config.amountUsdt      !== undefined) dca.amountUsdt      = config.amountUsdt;
  if (config.dipPct          !== undefined) dca.dipPct          = config.dipPct;
  if (config.takeProfitPct   !== undefined) dca.takeProfitPct   = config.takeProfitPct;
  if (config.stopLossPct     !== undefined) dca.stopLossPct     = config.stopLossPct;
  if (config.cooldownMinutes !== undefined) dca.cooldownMinutes = config.cooldownMinutes;
  if (config.maxPerDay       !== undefined) dca.maxPerDay       = config.maxPerDay;
  if (config.dcaMode         !== undefined) dca.dcaMode         = config.dcaMode;
  if (config.maxEntries      !== undefined) dca.maxEntries      = Math.min(3, Math.max(1, config.maxEntries));
  if (config.portfolioMode   !== undefined) {
    dca.portfolioMode = config.portfolioMode;
    if (config.portfolioMode === "IGNORE") lastPortfolioSyncAt = 0;  // reset so switching back doesn't lag
  }
  if (config.turboFullAmount !== undefined) dca.turboFullAmount = config.turboFullAmount;
  if (config.balancePct      !== undefined) dca.balancePct      = Math.max(0, Math.min(100, config.balancePct));
  if (config.smartSizing       !== undefined) dca.smartSizing       = config.smartSizing;
  if (config.maxDailyLossUsdt  !== undefined) dca.maxDailyLossUsdt  = Math.max(0, config.maxDailyLossUsdt);
  // ── Yeni özellikler (2026-05) ──
  if (config.autoConvertEnabled   !== undefined) dca.autoConvertEnabled   = config.autoConvertEnabled;
  if (config.autoConvertMinUsdt   !== undefined) dca.autoConvertMinUsdt   = Math.max(1, config.autoConvertMinUsdt);
  if (config.autoConvertPct       !== undefined) dca.autoConvertPct       = Math.min(100, Math.max(1, config.autoConvertPct));
  if (config.multiPositionEnabled !== undefined) dca.multiPositionEnabled = config.multiPositionEnabled;
  if (config.timeExitEnabled      !== undefined) dca.timeExitEnabled      = config.timeExitEnabled;
  if (config.timeExitHours        !== undefined) dca.timeExitHours        = Math.max(1, Math.min(72, config.timeExitHours));
  if (config.hardRealityMode      !== undefined) dca.hardRealityMode      = config.hardRealityMode;
  if (config.adaptiveFilters      !== undefined) {
    dca.adaptiveFilters = config.adaptiveFilters;
    execHealth.adaptiveEnabled = config.adaptiveFilters;
  }
  if (config.liveFilters !== undefined) dca.liveFilters = config.liveFilters;
  persistDca();
  const modeTag = dca.dcaMode === "GROWTH"   ? ` | Mod: BÜYÜME+ (max ${Math.min(dca.maxEntries, 4)} giriş)`
    : dca.dcaMode === "TURBO"      ? " | Mod: TURBO 🚀"
    : dca.dcaMode === "SAFE"       ? " | Mod: SAFE TEST 🔬"
    : dca.dcaMode === "FREKANS"    ? " | Mod: FREKANS ⚡"
    :                                " | Mod: CONSERVATIVE";
  if (dca.enabled) addLog({ action: "check", price: 0, message: `🪙 BTC Scalp aktif: $${dca.amountUsdt}/alım | dip %${dca.dipPct} | TP %${dca.takeProfitPct} | SL %${dca.stopLossPct}${modeTag}` });
  else             addLog({ action: "check", price: 0, message: "🪙 BTC Scalp durduruldu" });
  return getDcaState();
}

/** Canlı filtre durumunu ve tüm mod varsayılanlarını döndürür */
export function getLiveFilters(): { filters: ShadowFilters; modeFilters: typeof MODE_FILTER_DEFAULTS; modeParams: typeof MODE_PARAM_DEFAULTS } {
  const mode = dca.dcaMode;
  const defaultFilters = MODE_FILTER_DEFAULTS[mode] ?? MODE_FILTER_DEFAULTS["CONSERVATIVE"]!;
  return {
    filters:    dca.liveFilters ?? defaultFilters,
    modeFilters: MODE_FILTER_DEFAULTS,
    modeParams:  MODE_PARAM_DEFAULTS,
  };
}

/** Canlı filtreleri günceller (sadece gönderilen anahtarlar değişir) */
export function updateLiveFilters(patch: Partial<ShadowFilters>): ShadowFilters {
  const mode = dca.dcaMode;
  const base = dca.liveFilters ?? MODE_FILTER_DEFAULTS[mode] ?? MODE_FILTER_DEFAULTS["CONSERVATIVE"]!;
  dca.liveFilters = { ...base, ...patch } as ShadowFilters;
  persistDca();
  addLog({ action: "check", price: 0, message: `⚙️ Canlı filtreler güncellendi (mod: ${mode})` });
  return dca.liveFilters;
}

/** Canlı filtreleri mevcut mod varsayılanlarına sıfırlar */
export function resetLiveFilters(): ShadowFilters {
  const mode = dca.dcaMode;
  dca.liveFilters = undefined;
  persistDca();
  addLog({ action: "check", price: 0, message: `⚙️ Canlı filtreler sıfırlandı → ${mode} varsayılanları` });
  return MODE_FILTER_DEFAULTS[mode] ?? MODE_FILTER_DEFAULTS["CONSERVATIVE"]!;
}

/** Execution pipeline sıfırlama — STARTING/takılı state'leri temizler */
export function resetExecPipeline(): { ok: boolean; message: string } {
  dcaSignal.decision         = "DIP_WAIT";
  dcaSignal.decisionCategory = "market";
  dcaSignal.reasons          = ["Pipeline sıfırlandı — bir sonraki tick'te yeniden değerlendirilecek"];
  dcaSignal.progress         = 0;
  pendingDcaIntent           = null;
  addLog({ action: "check", price: dcaSignal.price, message: "🔄 Execution pipeline manuel olarak sıfırlandı" });
  return { ok: true, message: "Pipeline sıfırlandı. Bot bir sonraki check döngüsünde yeniden başlayacak." };
}

/** Manuel alım/satım — herhangi bir desteklenen coin için piyasa emri */
// ── Cüzdan satışı: herhangi bir coin için Binance bakiyesinden direkt sat ─────
export async function walletSellAny(symbol: string): Promise<{ ok: boolean; message: string; filled?: number; price?: number }> {
  const base       = symbol.split("/")[0]!;
  const binanceSym = symbol.replace("/", "");
  const prec       = await resolveAmountPrecision(binanceSym);

  // Gerçek bakiyeyi Binance'dan çek (spot + funding)
  let held = 0;
  try {
    const { spot, fund } = await fetchBalances();
    const spotVal = spot.status === "fulfilled" ? spot.value : null;
    const fundVal = fund.status === "fulfilled" ? fund.value : null;
    held = getTotal(spotVal, base) + getTotal(fundVal, base);
  } catch (err) {
    return { ok: false, message: `Binance bakiye hatası: ${String(err)}` };
  }
  if (held <= 0) return { ok: false, message: `Binance'da ${base} yok (bakiye: ${held})` };

  // Anlık fiyat
  const tickerRes = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${binanceSym}`).then(r => r.json()) as { price?: string };
  const price     = parseFloat(tickerRes.price ?? "0");
  if (!price) return { ok: false, message: "Fiyat alınamadı" };

  // Satış miktarı — doğru precision ile aşağı yuvarla
  const qty = prec === 0
    ? Math.floor(held)
    : parseFloat((Math.floor(held * Math.pow(10, prec)) / Math.pow(10, prec)).toFixed(prec));
  if (qty <= 0) return { ok: false, message: `Satılacak miktar çok küçük (${held} ${base})` };
  if (qty * price < 5) return { ok: false, message: `Satış değeri çok düşük: $${(qty * price).toFixed(2)} (min $5)` };

  try {
    const res      = await binanceDcaOrder("SELL", { symbol: binanceSym, type: "MARKET", quantity: qty.toFixed(prec) });
    const proceeds = parseFloat(res.cummulativeQuoteQty) || qty * price;

    addLog({ action: "sell", price, amount: qty, cost: proceeds, message: `💰 CÜZDAN SATIŞI ${base}: ${qty.toFixed(prec)} @ $${price.toFixed(2)} = $${proceeds.toFixed(2)}` });
    void sendAlert(`💰 Cüzdan Satışı — ${base}`, `${qty.toFixed(prec)} ${base} @ $${price.toFixed(2)}`);

    // BTC ise DCA pozisyonunu da temizle
    if (base === "BTC" && dca.openPosition) {
      dca.openPosition = null;
      pendingDcaIntent  = null;
      persistDca();
    }
    return { ok: true, message: `${qty.toFixed(prec)} ${base} satıldı @ $${price.toFixed(2)} = $${proceeds.toFixed(2)}`, filled: qty, price };
  } catch (err) {
    return { ok: false, message: `Satış hatası: ${String(err)}` };
  }
}

export async function manualOrder(opts: {
  side:        "BUY" | "SELL";
  symbol:      string;  // "BTC/USDT" | "XRP/USDT" | "ETH/USDT" + diğer SUPPORTED_SYMBOLS
  amountUsdt?: number;  // BUY için USDT miktarı
  amountBase?: number;  // SELL için coin miktarı (otomatik hesaplanır)
}): Promise<{ ok: boolean; message: string; filled?: number; price?: number; cost?: number }> {
  const { side, symbol, amountUsdt, amountBase } = opts;

  const binanceSym = symbol.replace("/", "");
  const base       = symbol.split("/")[0]!;
  const prec       = await resolveAmountPrecision(binanceSym);

  try {
    // Anlık fiyat al
    const tickerRes = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${binanceSym}`).then(r => r.json()) as { price?: string };
    const price     = parseFloat(tickerRes.price ?? "0");
    if (!price) return { ok: false, message: "Fiyat alınamadı" };

    // Binance NOTIONAL filter minimums per symbol (gerçek Binance minimum — manuel emir için)
    const BINANCE_MIN: Record<string, number> = {
      "BTC/USDT": 5, "XRP/USDT": 5, "ETH/USDT": 5,
      "SOL/USDT": 5, "BNB/USDT": 5, "DOGE/USDT": 5, "LINK/USDT": 5, "NEAR/USDT": 5,
      "TRX/USDT": 5, "AVAX/USDT": 5, "ADA/USDT": 5, "DOT/USDT": 5,
    };
    const minNotional = BINANCE_MIN[symbol] ?? 5;

    if (side === "BUY") {
      // Manuel emirde kullanıcının girdiği miktarı kullan; sadece Binance minimumunu zorla
      const qty = Math.max(amountUsdt ?? minNotional, minNotional);
      // Spot bakiye kontrolü — emir spot cüzdandan gider
      const { spot: spotBal } = await fetchBalances();
      const spotUsdtAvail = spotBal.status === "fulfilled" ? getTotal(spotBal.value, "USDT") : 0;
      if (spotUsdtAvail < qty * 0.98) {
        return {
          ok: false,
          message: `Spot cüzdanda yetersiz USDT: $${spotUsdtAvail.toFixed(2)} var, $${qty.toFixed(2)} gerekli. Binance uygulamasında Funding/Earn → Spot transfer yapın.`,
        };
      }
      // Bakiyeyi aşmamak için güvenli miktar — aşağı yuvarla, 1 cent buffer
      const safeQty = qty > spotUsdtAvail - 0.02
        ? Math.floor((spotUsdtAvail - 0.01) * 100) / 100
        : qty;
      const res = await binanceDcaOrder("BUY", { symbol: binanceSym, type: "MARKET", quoteOrderQty: safeQty.toFixed(2) });
      const filled = parseFloat(res.executedQty) || qty / price;
      // Gerçek fill price: Binance'ın döndürdüğü cummulativeQuoteQty / executedQty
      // Ticker fiyatını (pre-order) kullanmak avgEntry'yi yanlış kaydeder — özellikle flash crash'te
      const cumQuote   = parseFloat(res.cummulativeQuoteQty) || 0;
      const fillPrice  = (filled > 0 && cumQuote > 0) ? cumQuote / filled : price;
      const actualCost = cumQuote > 0 ? cumQuote : qty;
      addLog({ action: "buy", price: fillPrice, amount: filled, cost: actualCost, message: `🖐 MANUEL ALIM ${base}: $${actualCost.toFixed(2)} → ${filled.toFixed(prec)} ${base} @ $${fillPrice.toFixed(2)} (ticker: $${price.toFixed(2)})` });
      void sendAlert(`🖐 Manuel Alım — ${base}`, `$${actualCost.toFixed(2)} @ $${fillPrice.toFixed(2)}`);
      return { ok: true, message: `${filled.toFixed(prec)} ${base} alındı @ $${fillPrice.toFixed(2)}`, filled, price: fillPrice, cost: actualCost };
    } else {
      // SELL: önce bakiye al
      const { spot } = await fetchBalances();
      const spotVal  = spot.status === "fulfilled" ? spot.value : null;
      const held     = getTotal(spotVal, base);
      const sellQty  = amountBase ?? held;
      if (sellQty <= 0) return { ok: false, message: `${base} bakiyesi yok` };
      const qty = prec === 0 ? Math.floor(sellQty) : parseFloat((Math.floor(sellQty / Math.pow(10, -prec)) * Math.pow(10, -prec)).toFixed(prec));
      if (qty <= 0) return { ok: false, message: "Satılacak miktar çok küçük" };
      // Minimum notional check — Binance NOTIONAL filter
      const sellNotional = qty * price;
      if (sellNotional < minNotional) return { ok: false, message: `MIN_NOTIONAL: Satış değeri çok düşük: $${sellNotional.toFixed(2)} (min $${minNotional}). Daha fazla ${base} gerekli.` };
      const res  = await binanceDcaOrder("SELL", { symbol: binanceSym, type: "MARKET", quantity: qty.toFixed(prec) });
      const proceeds = parseFloat(res.cummulativeQuoteQty) || qty * price;
      addLog({ action: "sell", price, amount: qty, cost: proceeds, message: `🖐 MANUEL SATIŞ ${base}: ${qty.toFixed(prec)} ${base} @ $${price.toFixed(2)} = $${proceeds.toFixed(2)}` });
      void sendAlert(`🖐 Manuel Satış — ${base}`, `${qty.toFixed(prec)} ${base} @ $${price.toFixed(2)}`);
      return { ok: true, message: `${qty.toFixed(prec)} ${base} satıldı @ $${price.toFixed(2)} = $${proceeds.toFixed(2)}`, filled: qty, price, cost: proceeds };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    addLog({ action: "error", price: 0, message: `🖐 Manuel işlem hatası (${symbol} ${side}): ${msg}` });
    return { ok: false, message: msg };
  }
}

// ── Legacy stubs — route uyumluluğu için (veri artık izlenmiyor) ─────────────
export function getAltTradeHistory(): unknown[] { return []; }
export function getManualCostBasis(): Record<string, unknown> { return {}; }

// Manual kill switch override
export function resetKillSwitch(): void {
  ks.active        = false;
  ks.reason        = null;
  ks.activeUntil   = null;
  ks.consecutiveSL = 0;
  addLog({ action: "check", price: 0, message: "Kill switch manuel olarak sıfırlandı" });
  logger.info("Kill switch manually reset");
}

// ── Periyodik State Yedekleme — VPS restart'larda state kaybını önler ─────────
// Her 60 saniyede bir dca + shadow state'i diske yazar.
setInterval(() => {
  try { persistDca(); } catch { /* sessiz */ }
  try { persistShadow(); } catch { /* sessiz */ }
}, 60_000);

// ── Adaptive Filter Engine — her 10 dakikada bir execution gap güncelle ────────
setInterval(() => {
  try {
    const a = updateAdaptiveEngine(execHealth.dailySignals, execHealth.dailyFillsBuy);
    execHealth.adaptiveMode       = a.mode;
    execHealth.adaptiveGap        = a.executionGap;
    execHealth.adaptiveCooldownMult = a.cooldownMult;
    execHealth.adaptiveDipRelaxPct  = a.dipRelaxPct;
  } catch { /* sessiz */ }
}, 10 * 60_000);

// ── Startup BTC Kurtarma — Takipsiz BTC varsa otomatik al ─────────────────────
// VPS restart sonrası openPosition null kalabilir ama Binance'daki BTC gerçek.
// Boot'tan 45sn sonra kontrol et: pozisyon yok AMA 0.00001+ BTC varsa → import.
// Entry fiyatı: son bilinen DCA alım fiyatı (lastDcaBuyPrice) — bilinmiyorsa anlık.
setTimeout(async () => {
  try {
    if (dca.openPosition) return;                         // zaten takipte — gerek yok
    const { spot: ps, fund: pf } = await fetchBalances();
    const totalBtc = getTotal(ps.status === "fulfilled" ? ps.value : null, "BTC")
                   + getTotal(pf.status === "fulfilled" ? pf.value : null, "BTC");
    const MIN_RECOVER = 0.00001;
    if (totalBtc < MIN_RECOVER) return;
    // Anlık fiyatı Kraken'dan al
    const kr = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", {
      signal: AbortSignal.timeout(8_000),
    });
    if (!kr.ok) return;
    const kj = await kr.json() as { result: Record<string, { c: [string, string] }> };
    const currentPrice = parseFloat(Object.values(kj.result)[0]?.c[0] ?? "0");
    if (currentPrice <= 0) return;

    const entryPrice = currentPrice;
    const recoverTp  = entryPrice * (1 + dca.takeProfitPct / 100);

    dca.openPosition = {
      amount:             totalBtc,
      buyPrice:           entryPrice,
      buyAt:              new Date().toISOString(),
      tpPrice:            recoverTp,
      slPrice:            entryPrice,   // breakeven = alış fiyatı (asla altında satılmaz)
      breakevenActivated: true,
      entryMode:          dca.dcaMode,
      firstEntryPrice:    undefined,
      hardFloor:          undefined,
      entries:            undefined,
    };
    dca.totalBought += totalBtc;
    persistDca();
    const msg = `🔄 STARTUP KURTARMA: ${totalBtc.toFixed(6)} BTC bota alındı | Anlık fiyat: $${entryPrice.toFixed(0)} | TP: $${recoverTp.toFixed(0)} | Asla zarara satılmaz`;
    addLog({ action: "buy", price: entryPrice, amount: totalBtc, cost: totalBtc * entryPrice, message: msg });
    void sendAlert("🔄 BTC Kurtarma",
      `${totalBtc.toFixed(6)} BTC otomatik bota alındı\nFiyat: $${entryPrice.toFixed(0)}\nTP: $${recoverTp.toFixed(0)}\nZarara asla satılmaz ✅`);
    logger.info({ totalBtc, entryPrice }, "Startup BTC recovery: takipsiz BTC import edildi");
  } catch (err) {
    logger.warn({ err }, "Startup BTC recovery check failed");
  }
}, 45_000);


// ── Portföy Senkronizasyonu ────────────────────────────────────────────────────
// Bot sadece kendi açtığı pozisyonları yönetiyor. Bu fonksiyon startup'ta
// Binance cüzdanındaki tüm coinleri positions[] listesine ekler.
// Sonuç: SL/TP takibi, doğru portföy hesabı, sell sinyallerinde satış çalışır.
async function autoAdoptAllPositions(): Promise<void> {
  try {
    const { spot, fund } = await fetchBalances();
    const spotVal = spot.status === "fulfilled" ? spot.value : null;
    const fundVal = fund.status === "fulfilled" ? fund.value : null;

    const SKIP_COINS = new Set(["USDT","BUSD","USDC","TUSD","DAI","FDUSD","USDP","BTC"]);
    const allCoins = [...new Set([
      ...Object.keys((spotVal as any)?.total ?? {}),
      ...Object.keys((fundVal as any)?.total ?? {}),
    ])].filter(c => !SKIP_COINS.has(c) && !c.startsWith("LD") && c.length > 0);

    let adopted = 0;
    for (const coin of allCoins) {
      const symbol = `${coin}/USDT`;
      if (positions[symbol]) continue;

      const amount = getTotal(spotVal, coin) + getTotal(fundVal, coin);
      if (amount <= 0) continue;

      let price = 0;
      try {
        const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${coin}USDT`,
          { signal: AbortSignal.timeout(5_000) });
        if (r.ok) price = parseFloat(((await r.json()) as { price?: string }).price ?? "0");
      } catch { /* fiyat alınamadı */ }

      if (price <= 0 || amount * price < 5) continue;

      positions[symbol] = {
        symbol, amount,
        buyPrice:         price,
        buyTimestamp:     new Date().toISOString(),
        peakPrice:        price,
        lastKnownPrice:   price,
        lastPriceAt:      new Date().toISOString(),
        stopLossPct:      FALLBACK_STOP_LOSS_PCT,
        takeProfitPct:    FALLBACK_TAKE_PROFIT_PCT,
        atrAtEntry:       0,
        trailingMode:     "none" as const,
        qualityScore:     50,
        partialTakenAtr1: false,
        partialTakenAtr2: false,
        partialTakenAtr3: false,
        entryReason: `AUTO-ADOPT: $${(amount * price).toFixed(2)} cuzdandan takibe alindi`,
      };
      addLog({ action: "buy", price, amount, cost: amount * price,
        message: `ADOPT: ${amount.toFixed(6)} ${coin} @ $${price.toFixed(4)} = $${(amount * price).toFixed(2)} [SL:${FALLBACK_STOP_LOSS_PCT}% TP:${FALLBACK_TAKE_PROFIT_PCT}%]` });
      adopted++;
    }

    if (adopted > 0) {
      persistPositions();
      logger.info({ adopted }, "autoAdoptAllPositions: tamamlandi");
      addLog({ action: "check", price: 0, message: `AUTO-ADOPT: ${adopted} coin takibe alindi` });
    } else {
      logger.info("autoAdoptAllPositions: yeni coin yok");
    }
  } catch (err) {
    logger.warn({ err }, "autoAdoptAllPositions hatasi (non-critical)");
  }
}


// ── Boot ──────────────────────────────────────────────────────────────────────

(function initFromDisk() {
  loadPositions();
  loadDcaState();
  loadShadowState();
  migrateLegacyDcaState();   // eski path'teki DCA istatistiklerini geri yükle
  const cfg = loadPersistedConfig();
  if (!cfg) {
    // İlk kurulum — varsayılan olarak aktif + güvenli mod
    state.enabled       = true;
    dca.enabled         = true;
    dca.dcaMode         = "CONSERVATIVE";
    persistConfig();
    persistDca();
    startEngine();
    logger.info("Fresh install — bot Güvenli modda otomatik başlatıldı");
    addLog({ action: "check", price: 0, message: "İlk kurulum — sistem aktif, BTC Scalp Güvenli modda başlatıldı" });
    return;
  }
  state.mode            = cfg.mode;
  state.buyBelowPrice   = cfg.buyBelowPrice;
  state.sellAbovePrice  = cfg.sellAbovePrice;
  state.buyAmountUsdt   = cfg.buyAmountUsdt;
  state.riskPercent     = cfg.riskPercent;
  state.totalAutoTrades = cfg.totalAutoTrades ?? 0;
  migrateLegacyConfig(); // eski path'teki totalAutoTrades'i geri yükle (henüz 0 ise)
  if (cfg.enabled) {
    state.enabled = true;
    startEngine();
    logger.info({ mode: state.mode, totalAutoTrades: state.totalAutoTrades }, "Auto-trade engine resumed from persisted state");
    addLog({ action: "check", price: 0, message: `Sunucu yeniden başlatıldı — bot kaldığı yerden devam ediyor (toplam ${state.totalAutoTrades} işlem)` });
  }
  // Portfoy senkronizasyonu: 60sn sonra cuzdandaki coinleri takibe al
  setTimeout(() => { void autoAdoptAllPositions(); }, 60_000);
})();
