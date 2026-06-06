// ── Bot Orchestrator v2 ──────────────────────────────────────────────────────
// Ana kontrolcü: piyasa verilerine göre tüm botları yönetir.
//
// Güncelleme sıklığı (Binance API rate limit: 1200 req/dk → max 720 req/dk):
//   - Breadth:  her 5 dakikada bir
//   - Regime:   her 15 dakikada bir
//   - Volatility: her 10 dakikada bir
//   - Karar:    her 5 dakikada bir (cache'lenmiş verilerle)
//
// Hata toleransı:
//   - Her güncelleme başarısız olursa son bilinen değer korunur
//   - 3 ardışık başarısız güncelleme → CAUTION fallback (CHAOS'a düşülmez)

import { logger } from "./logger";
import { getMarketRegime, type MarketMode } from "./market-regime-engine";
import { getVolatilityRegime } from "./volatility-engine";
import { getMarketBreadth } from "./breadth-engine";
import { getDcaState, updateDcaConfig, type DcaConfig } from "./autotrade-engine";
import { sendAlert } from "./notifier";
import { setTradingLock } from "./trading-lock.js";
import { setAutoStrategyMode, getLiveMode, getShadowMode } from "./strategy-mode.js";
import { setAdaptationFrozen } from "./strategy-performance.js";
import { buildMarketContext, type MarketContext, type ContextRegime } from "./market-context.js";
import { selectStrategy } from "./strategy-selector.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DATA_DIR       = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const CHAOS_FILE     = join(DATA_DIR, "chaos-state.json");
const ORCH_SETTINGS  = join(DATA_DIR, "orch-settings.json");
const DECISION_FILE  = join(DATA_DIR, "orch-last-decision.json");

// CHAOS timeout callback — circular import olmadan app.ts tarafından inject edilir
let _chaosTimeoutCallback: (() => Promise<void>) | null = null;
export function registerChaosTimeoutCallback(fn: () => Promise<void>): void {
  _chaosTimeoutCallback = fn;
}

function loadChaosStartedAt(): number | null {
  try {
    const raw = JSON.parse(readFileSync(CHAOS_FILE, "utf-8")) as { chaosStartedAt?: number | null };
    return raw.chaosStartedAt ?? null;
  } catch { return null; }
}

function persistChaosStartedAt(ts: number | null): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(CHAOS_FILE, JSON.stringify({ chaosStartedAt: ts }), "utf-8");
  } catch (err) { logger.warn({ err }, "Orchestrator: chaos-state persist hatası"); }
}

interface OrchSettings { liveEnabled: boolean; shadowEnabled: boolean; }

function loadOrchSettings(): OrchSettings {
  try {
    const raw = JSON.parse(readFileSync(ORCH_SETTINGS, "utf-8")) as Partial<OrchSettings>;
    return {
      liveEnabled:   raw.liveEnabled   ?? true,
      shadowEnabled: raw.shadowEnabled ?? true,
    };
  } catch { return { liveEnabled: true, shadowEnabled: true }; }
}

function persistOrchSettings(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(ORCH_SETTINGS, JSON.stringify({ liveEnabled: state.liveEnabled, shadowEnabled: state.shadowEnabled }), "utf-8");
  } catch (err) { logger.warn({ err }, "Orchestrator: settings persist hatası"); }
}

interface PersistedDecision {
  lastDecision: OrchestratorDecision | null;
  history:      OrchestratorDecision[];
}

function loadLastDecision(): PersistedDecision {
  try {
    const raw = JSON.parse(readFileSync(DECISION_FILE, "utf-8")) as Partial<PersistedDecision>;
    return {
      lastDecision: raw.lastDecision ?? null,
      history:      Array.isArray(raw.history) ? raw.history.slice(0, HISTORY_MAX) : [],
    };
  } catch { return { lastDecision: null, history: [] }; }
}

function persistLastDecision(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(DECISION_FILE, JSON.stringify({
      lastDecision: state.lastDecision,
      history:      state.history.slice(0, HISTORY_MAX),
    }), "utf-8");
  } catch (err) { logger.warn({ err }, "Orchestrator: decision persist hatası"); }
}

// ── Tip tanımları ─────────────────────────────────────────────────────────────

export type OrchestratorScenario = "BULL" | "SIDEWAYS" | "CHAOS" | "RECOVERY" | "BEAR" | "PANIC";

export interface OrchestratorDecision {
  scenario:        OrchestratorScenario;
  activeMode:      DcaConfig["dcaMode"];
  reason:          string;
  budgetPct:       number;
  maxPositions:    number;
  allowNewEntries: boolean;
  timestamp:       string;
}

export interface OrchestratorState {
  enabled:             boolean;         // computed: liveEnabled || shadowEnabled
  liveEnabled:         boolean;         // Live orch: DCA mod + live strateji güncellemesi
  shadowEnabled:       boolean;         // Shadow orch: shadow strateji güncellemesi
  lastDecision:        OrchestratorDecision | null;
  lastRunAt:           string | null;
  overrideActive:      boolean;
  history:             OrchestratorDecision[];
  updatedMinsAgo:      number | null;
  consecutiveFailures: number;
  chaosStartedAt:      number | null;   // KAOS başladığında Unix ms — persist edilir
  chaosTimeoutHours:   number;          // Ayarlanabilir timeout (varsayılan 2 saat)
  chaosRemainingMs:    number | null;   // Timeout'a kalan ms (frontend sayacı için)
  shadowChaosAllow:    boolean;         // CHAOS'ta shadow bot alım yapabilir mi?
  liveChaosAllow:      boolean;         // CHAOS'ta live bot alım yapabilir mi?
  panicStartedAt:      number | null;   // PANIC başladığında Unix ms
  panicCooldownUntil:  number | null;   // 6 saat cooldown bitiş zamanı
}

export interface ChaosInfo {
  inChaos:       boolean;
  chaosStartedAt: number | null;
  chaosForMs:    number;
  chaosForHours: number;
}

// ── Sabitler ──────────────────────────────────────────────────────────────────

const DECISION_INTERVAL_MS = 5  * 60_000;  // karar döngüsü: her 5 dakika
const BREADTH_TTL_MS       = 5  * 60_000;  // breadth cache TTL
const REGIME_TTL_MS        = 15 * 60_000;  // regime cache TTL
const VOL_TTL_MS           = 10 * 60_000;  // volatility cache TTL
const HISTORY_MAX          = 48;
const MAX_CONSECUTIVE_FAIL = 3;            // 3 ardışık hata → CAUTION fallback

const SCENARIO_MODE_MAP: Record<OrchestratorScenario, DcaConfig["dcaMode"]> = {
  BULL:      "TURBO",
  SIDEWAYS:  "CONSERVATIVE",
  CHAOS:     "CONSERVATIVE",
  RECOVERY:  "GROWTH",
  BEAR:      "CONSERVATIVE",
  PANIC:     "CONSERVATIVE",
};

const SCENARIO_BUDGET_MAP: Record<OrchestratorScenario, number> = {
  BULL:      80,
  SIDEWAYS:  40,
  CHAOS:     0,
  RECOVERY:  30,
  BEAR:      20,
  PANIC:     0,
};

// ── State ─────────────────────────────────────────────────────────────────────

const _orchSettings  = loadOrchSettings();
const _savedDecision = loadLastDecision();   // restart sonrası son karar + geçmiş

const state: OrchestratorState = {
  enabled:             false,
  liveEnabled:         _orchSettings.liveEnabled,
  shadowEnabled:       _orchSettings.shadowEnabled,
  lastDecision:        _savedDecision.lastDecision,   // artık null değil — diskten yüklendi
  lastRunAt:           _savedDecision.lastDecision?.timestamp ?? null,
  overrideActive:      false,
  history:             _savedDecision.history,
  updatedMinsAgo:      null,
  consecutiveFailures: 0,
  chaosStartedAt:      loadChaosStartedAt(),
  chaosTimeoutHours:   2,
  chaosRemainingMs:    null,
  shadowChaosAllow:    false,
  liveChaosAllow:      false,
  panicStartedAt:      null,
  panicCooldownUntil:  null,
};

let intervalHandle:   ReturnType<typeof setInterval> | null = null;
let previousScenario: OrchestratorScenario | null = null;

// ── Veri cache'leri (ayrı TTL) ────────────────────────────────────────────────

type RegimeCache = Awaited<ReturnType<typeof getMarketRegime>> | null;
type VolCache    = Awaited<ReturnType<typeof getVolatilityRegime>> | null;
type BreadthCache = Awaited<ReturnType<typeof getMarketBreadth>> | null;

let cachedRegime:  RegimeCache  = null;
let cachedVol:     VolCache     = null;
let cachedBreadth: BreadthCache = null;
let lastRegimeFetch  = 0;
let lastVolFetch     = 0;
let lastBreadthFetch = 0;

// ── Senaryo hesaplama ─────────────────────────────────────────────────────────

// BTC geçmiş fiyat değişimini hesaplamak için cache
let btcPriceHistory: { price: number; ts: number }[] = [];

function recordBtcPrice(price: number): void {
  const now = Date.now();
  btcPriceHistory.push({ price, ts: now });
  // Son 72 saati tut
  btcPriceHistory = btcPriceHistory.filter(p => now - p.ts < 72 * 60 * 60_000);
}

function getBtcChangePct(hoursAgo: number): number | null {
  const cutoff = Date.now() - hoursAgo * 60 * 60_000;
  const oldEntry = btcPriceHistory.find(p => p.ts >= cutoff);
  if (!oldEntry || btcPriceHistory.length === 0) return null;
  const current = btcPriceHistory[btcPriceHistory.length - 1]!.price;
  return ((current - oldEntry.price) / oldEntry.price) * 100;
}

function computeScenario(
  regimeMode:   MarketMode,
  volRegime:    string,
  breadthPct:   number,
  breadthAllow: boolean,
  adx4h:        number,
  btcDrop4h:    number,
  btcPrice:     number,
): { scenario: OrchestratorScenario; reason: string } {
  // BTC fiyatını geçmiş cache'e kaydet
  recordBtcPrice(btcPrice);

  // PANIC koşulu: BTC 72s ≤ -%8 VEYA BTC 24s ≤ -%5
  const btcChange72h = getBtcChangePct(72);
  const btcChange24h = getBtcChangePct(24);

  if (
    (btcChange72h !== null && btcChange72h <= -8) ||
    (btcChange24h !== null && btcChange24h <= -5)
  ) {
    const reason72 = btcChange72h !== null ? `72s: %${btcChange72h.toFixed(1)}` : "";
    const reason24 = btcChange24h !== null ? `24s: %${btcChange24h.toFixed(1)}` : "";
    return {
      scenario: "PANIC",
      reason: `🚨 BTC çöküş: ${[reason72, reason24].filter(Boolean).join(" | ")} — tüm pozisyonlar kapatılıyor`,
    };
  }

  if (regimeMode === "DANGER") {
    return { scenario: "CHAOS", reason: "DANGER rejimi — tüm alımlar durduruldu" };
  }
  if (!breadthAllow || breadthPct < 30) {
    return { scenario: "CHAOS", reason: `Piyasa genişliği çok zayıf (%${breadthPct.toFixed(0)}) — alım yok` };
  }
  if (volRegime === "extreme") {
    return { scenario: "CHAOS", reason: "Aşırı volatilite (extreme) — kaos modu" };
  }
  // BEAR: BTC güçlü düşüyor + zayıf breadth + trend aktif
  if (btcDrop4h < -2 && breadthPct < 45 && adx4h > 20) {
    return {
      scenario: "BEAR",
      reason: `BTC 4s %${btcDrop4h.toFixed(1)} düşüş + genişlik %${breadthPct.toFixed(0)} + ADX ${adx4h.toFixed(0)} — Ayı rejimi`,
    };
  }
  if (regimeMode === "RECOVERY") {
    return { scenario: "RECOVERY", reason: "RECOVERY rejimi — büyüme modu, küçük pozisyonlar" };
  }
  if (regimeMode === "NORMAL" && breadthPct >= 55 && (volRegime === "normal" || volRegime === "low")) {
    return { scenario: "BULL", reason: `NORMAL rejim + genişlik %${breadthPct.toFixed(0)} + ${volRegime} vol — TURBO mod` };
  }
  return {
    scenario: "SIDEWAYS",
    reason: `${regimeMode} rejim + genişlik %${breadthPct.toFixed(0)} + ${volRegime} vol — temkinli scalp`,
  };
}

// ── Kararı uygula → DCA config güncelle ──────────────────────────────────────

async function applyDecision(decision: OrchestratorDecision): Promise<void> {
  const dca = getDcaState();

  if (decision.scenario === "CHAOS" || decision.scenario === "PANIC") {
    if (dca.enabled) {
      updateDcaConfig({ enabled: false });
      logger.warn(`Orchestrator: ${decision.scenario} — DCA durduruldu`);
    }
    return;
  }

  const patch: Partial<DcaConfig> = {
    enabled: true,
    dcaMode: decision.activeMode,
  };

  if (decision.scenario === "BULL") {
    patch.dipPct          = 0.5;
    patch.takeProfitPct   = 1.3;
    patch.cooldownMinutes = 25;
    patch.maxPerDay       = 8;
  } else if (decision.scenario === "RECOVERY") {
    patch.dipPct          = 0.9;
    patch.takeProfitPct   = 1.0;
    patch.cooldownMinutes = 35;
    patch.maxEntries      = 2;
  } else {
    patch.dipPct          = 1.5;
    patch.takeProfitPct   = 0.8;
    patch.cooldownMinutes = 40;
    patch.maxPerDay       = 4;
  }

  updateDcaConfig(patch);
  logger.info({ scenario: decision.scenario, patch }, "Orchestrator: DCA config güncellendi");
}

// ── Cache güncelleyiciler (ayrı TTL) ──────────────────────────────────────────

async function refreshBreadthIfStale(): Promise<void> {
  if (Date.now() - lastBreadthFetch < BREADTH_TTL_MS) return;
  try {
    cachedBreadth = await getMarketBreadth();
    lastBreadthFetch = Date.now();
  } catch (err) {
    logger.warn({ err }, "Orchestrator: breadth güncellenemedi — son değer korunuyor");
  }
}

async function refreshRegimeIfStale(): Promise<void> {
  if (Date.now() - lastRegimeFetch < REGIME_TTL_MS) return;
  try {
    cachedRegime = await getMarketRegime();
    lastRegimeFetch = Date.now();
  } catch (err) {
    logger.warn({ err }, "Orchestrator: regime güncellenemedi — son değer korunuyor");
  }
}

async function refreshVolIfStale(): Promise<void> {
  if (Date.now() - lastVolFetch < VOL_TTL_MS) return;
  try {
    cachedVol = await getVolatilityRegime();
    lastVolFetch = Date.now();
  } catch (err) {
    logger.warn({ err }, "Orchestrator: volatilite güncellenemedi — son değer korunuyor");
  }
}

// ── Ana orkestrasyon döngüsü ──────────────────────────────────────────────────

async function runOrchestration(): Promise<void> {
  if ((!state.liveEnabled && !state.shadowEnabled) || state.overrideActive) return;

  try {
    state.lastRunAt = new Date().toISOString();

    // Paralel cache güncellemesi (sadece TTL süresi dolmuşsa API çağrısı yapar)
    await Promise.all([
      refreshBreadthIfStale(),
      refreshRegimeIfStale(),
      refreshVolIfStale(),
    ]);

    // Tüm veri mevcut değilse veya cache boşsa hata sayacını artır
    if (!cachedRegime) {
      state.consecutiveFailures++;
      logger.warn({ failures: state.consecutiveFailures }, "Orchestrator: regime verisi yok — atlanıyor");

      // 3 ardışık hata → CAUTION fallback (CHAOS'a düşme)
      if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAIL && state.lastDecision?.scenario === "CHAOS") {
        const fallback: OrchestratorDecision = {
          scenario: "SIDEWAYS",
          activeMode: "CONSERVATIVE",
          reason: `${state.consecutiveFailures} ardışık hata — CAUTION fallback`,
          budgetPct: 20,
          maxPositions: 1,
          allowNewEntries: true,
          timestamp: new Date().toISOString(),
        };
        state.lastDecision = fallback;
        setTradingLock(true, "Orchestrator: CAUTION fallback — alım açıldı");
        logger.warn({ fallback }, "Orchestrator: hata toleransı — CAUTION fallback uygulandı");
      }
      return;
    }

    // Başarılı güncelleme → hata sayacını sıfırla
    state.consecutiveFailures = 0;

    const { scenario, reason } = computeScenario(
      cachedRegime.mode,
      cachedVol?.regime ?? "normal",
      cachedBreadth?.breadthPct ?? 50,
      cachedBreadth?.allowBuys ?? true,
      cachedRegime.adx4h,
      cachedRegime.btcDrop4h,
      cachedRegime.btcPrice,
    );

    const activeMode      = SCENARIO_MODE_MAP[scenario];
    const budgetPct       = SCENARIO_BUDGET_MAP[scenario];
    const allowNewEntries = scenario !== "CHAOS" && scenario !== "PANIC";
    const maxPositions    = scenario === "BULL" ? 3 : scenario === "RECOVERY" ? 2 : 1;

    // ── PANIC zaman takibi + cooldown ─────────────────────────────────────────
    if (scenario === "PANIC") {
      if (state.panicStartedAt === null) {
        state.panicStartedAt      = Date.now();
        state.panicCooldownUntil  = Date.now() + 6 * 60 * 60_000; // 6 saat cooldown
        logger.warn({ panicStartedAt: state.panicStartedAt }, "Orchestrator: PANIC başladı");
        void sendAlert(
          "🚨 PANİK MODU",
          `BTC sert düşüş tespit edildi\nTüm pozisyonlar kapatılıyor\n6 saat bekleme başlatıldı\n${reason}`,
        );
        if (_chaosTimeoutCallback) {
          try { await _chaosTimeoutCallback(); }
          catch (cbErr) { logger.error({ cbErr }, "Orchestrator: PANIC callback hatası"); }
        }
      }
    } else if (state.panicStartedAt !== null) {
      // PANIC sona erdi — cooldown bitti mi?
      if (state.panicCooldownUntil && Date.now() > state.panicCooldownUntil) {
        state.panicStartedAt      = null;
        state.panicCooldownUntil  = null;
        logger.info("Orchestrator: PANIC cooldown bitti — alımlar serbest");
        void sendAlert("✅ Toparlanma Sinyali", "PANIC cooldown bitti — alıma hazır, onay bekliyor");
      }
    }

    // PANIC cooldown'da hâlâ alım yok
    const inPanicCooldown = state.panicCooldownUntil !== null && Date.now() < state.panicCooldownUntil;

    const decision: OrchestratorDecision = {
      scenario,
      activeMode,
      reason,
      budgetPct,
      maxPositions,
      allowNewEntries,
      timestamp: new Date().toISOString(),
    };

    // ── CHAOS zaman takibi + timeout otomatik kapama ──────────────────────────
    if (scenario === "CHAOS" && state.chaosStartedAt === null) {
      // CHAOS yeni başladı — zaman damgasını kaydet
      state.chaosStartedAt = Date.now();
      persistChaosStartedAt(state.chaosStartedAt);
      logger.info({ chaosStartedAt: state.chaosStartedAt }, "Orchestrator: CHAOS başladı — süre sayacı başlatıldı");
    } else if (scenario !== "CHAOS" && state.chaosStartedAt !== null) {
      // CHAOS sona erdi — sayacı temizle
      const durationMins = Math.round((Date.now() - state.chaosStartedAt) / 60_000);
      logger.info({ durationMins }, "Orchestrator: CHAOS sona erdi — sayaç sıfırlandı");
      state.chaosStartedAt = null;
      persistChaosStartedAt(null);
    }

    // ── CHAOS timeout: süre doldu → tüm pozisyonları kapat ───────────────────
    if (scenario === "CHAOS" && state.chaosStartedAt !== null) {
      const timeoutMs = state.chaosTimeoutHours * 60 * 60_000;
      const elapsedMs = Date.now() - state.chaosStartedAt;
      state.chaosRemainingMs = Math.max(0, timeoutMs - elapsedMs);
      if (elapsedMs > timeoutMs) {
        logger.warn({ elapsedMs, timeoutMs, hours: state.chaosTimeoutHours },
          "Orchestrator: CHAOS timeout — tüm pozisyonlar kapatılıyor");
        void sendAlert(
          "🚨 CHAOS Timeout",
          `${state.chaosTimeoutHours} saat CHAOS — tüm pozisyonlar kapatıldı`,
        );
        state.chaosStartedAt = null;
        persistChaosStartedAt(null);
        if (_chaosTimeoutCallback) {
          try { await _chaosTimeoutCallback(); }
          catch (cbErr) { logger.error({ cbErr }, "Orchestrator: chaos timeout callback hatası"); }
        }
      }
    } else {
      state.chaosRemainingMs = null;
    }

    // ── Adaptasyon freeze: CHAOS'ta dondur, diğer senaryolarda serbest bırak ─
    setAdaptationFrozen(scenario === "CHAOS");

    // ── OTOMATIK strateji modu: senaryo değişince auto-mod güncelle ─────────
    const chaosDurationMs = state.chaosStartedAt ? Math.max(0, Date.now() - state.chaosStartedAt) : 0;
    const mktCtxForStrategy = buildMarketContext({
      scenario:        scenario as ContextRegime,
      breadthPct:      cachedBreadth?.breadthPct ?? 50,
      realizedVol24h:  cachedVol?.realizedVol24h ?? 1.5,
      adx4h:           cachedRegime.adx4h,
      btcDrop4h:       cachedRegime.btcDrop4h,
      chaosDurationMs,
    });
    const recStratMode = selectStrategy(mktCtxForStrategy, "OTOMATIK");
    if (state.liveEnabled   && getLiveMode()   === "OTOMATIK") setAutoStrategyMode("live",   recStratMode);
    if (state.shadowEnabled && getShadowMode() === "OTOMATIK") setAutoStrategyMode("shadow", recStratMode);

    if (scenario !== previousScenario) {
      const oldScenario = previousScenario;
      if (state.liveEnabled) await applyDecision(decision);
      previousScenario = scenario;

      const emoji = scenario === "BULL" ? "🚀" : scenario === "CHAOS" ? "🛑" : scenario === "PANIC" ? "🚨" : scenario === "RECOVERY" ? "🔄" : scenario === "BEAR" ? "🐻" : "⚖️";
      void sendAlert(
        `${emoji} Orkestratör: ${scenario}`,
        `Senaryo değişti: ${oldScenario ?? "—"} → ${scenario}\nMod: ${activeMode} | Bütçe: %${budgetPct} | ${reason}`,
      );

      logger.info({ from: oldScenario, to: scenario, activeMode, budgetPct, reason }, "Orchestrator: senaryo değişti");
    }

    state.lastDecision = decision;
    // Katman 1: TradingLock'u güncelle (sadece live orch aktifse)
    // SCALP modunda breadth-CHAOS TradingLock'u kapatmaz — scalp yön bağımsız çalışır.
    // DANGER rejimi veya extreme volatilite durumunda yine de kilitler.
    if (state.liveEnabled) {
      // CHAOS/PANIC/PANIC-cooldown'da alım yok — mod fark etmez (scalpBypass kaldırıldı)
      const finalAllow = (scenario === "PANIC" || inPanicCooldown || scenario === "CHAOS")
        ? false
        : allowNewEntries;
      setTradingLock(finalAllow, `Orchestrator: ${scenario}${inPanicCooldown ? " (cooldown)" : ""} — ${reason}`);
    }
    state.history.unshift(decision);
    if (state.history.length > HISTORY_MAX) state.history.length = HISTORY_MAX;
    persistLastDecision();   // her karardan sonra diske yaz — restart sonrası sıfırdan başlamaz

  } catch (err) {
    state.consecutiveFailures++;
    logger.error({ err, failures: state.consecutiveFailures }, "Orchestrator: döngü hatası");
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

function syncIntervalState(): void {
  const shouldRun = state.liveEnabled || state.shadowEnabled;
  state.enabled = shouldRun;
  if (shouldRun && !intervalHandle) {
    intervalHandle = setInterval(() => { void runOrchestration(); }, DECISION_INTERVAL_MS);
    void runOrchestration();
  } else if (!shouldRun && intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    logger.info("Orchestrator durduruldu (live ve shadow ikisi de pasif)");
  }
}

export function startOrchestrator(): void {
  if (intervalHandle) clearInterval(intervalHandle);
  state.enabled = state.liveEnabled || state.shadowEnabled;

  if (state.liveEnabled) {
    // Diskten yüklenen son karar varsa onu hemen uygula — "optimistik açık" penceresi olmaz
    const saved = state.lastDecision;
    if (saved) {
      // CHAOS/BEAR senaryolarında alım kapalı kalır — scalpBypass yok
      const isBlocking = saved.scenario === "CHAOS" || saved.scenario === "BEAR";
      setTradingLock(
        isBlocking ? false : saved.allowNewEntries,
        `Orchestrator başlatıldı — son karar (${saved.scenario}) diskten yüklendi`,
      );
      previousScenario = saved.scenario;
      logger.info({ scenario: saved.scenario, allowNewEntries: saved.allowNewEntries },
        "Orchestrator: startup — son karar diskten restore edildi");
    } else {
      // İlk kez çalışıyor (hiç karar yok) — optimistik açık
      setTradingLock(true, "Orchestrator başlatıldı — ilk karar bekleniyor (optimistik açık)");
    }
  } else {
    setTradingLock(true, "Orchestrator live devre dışı — alımlar serbest");
  }

  intervalHandle = setInterval(() => { void runOrchestration(); }, DECISION_INTERVAL_MS);
  void runOrchestration();
  logger.info({ liveEnabled: state.liveEnabled, shadowEnabled: state.shadowEnabled }, "Orchestrator başlatıldı (5dk aralıklı — breadth:5dk, regime:15dk, vol:10dk)");
}

export function stopOrchestrator(): void {
  state.enabled      = false;
  state.liveEnabled  = false;
  state.shadowEnabled = false;
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
  // Orchestrator durduğunda kilidi aç — bot bağımsız çalışsın
  setTradingLock(true, "Orchestrator durduruldu — alımlar serbest");
  logger.info("Orchestrator durduruldu");
}

export function setOrchestratorOverride(active: boolean): void {
  state.overrideActive = active;
  logger.info({ active }, "Orchestrator override güncellendi");
}

export function setOrchestratorEnabled(active: boolean): void {
  if (active) startOrchestrator(); else stopOrchestrator();
}

export function setLiveOrchestratorEnabled(active: boolean): void {
  state.liveEnabled = active;
  syncIntervalState();
  persistOrchSettings();
  // Live orch kapatılınca kilidi aç — orchestrator artık kontrol etmiyor
  if (!active) setTradingLock(true, "Orchestrator live kapatıldı — alımlar serbest");
  logger.info({ liveEnabled: active }, "Orchestrator: live modu güncellendi");
}

export function setShadowOrchestratorEnabled(active: boolean): void {
  state.shadowEnabled = active;
  syncIntervalState();
  persistOrchSettings();
  logger.info({ shadowEnabled: active }, "Orchestrator: shadow modu güncellendi");
}

export function getShadowOrchestratorEnabled(): boolean { return state.shadowEnabled; }

// ── CHAOS bilgisi (exit loop için) ────────────────────────────────────────────
export function getChaosInfo(): ChaosInfo {
  const inChaos      = state.enabled && state.lastDecision?.scenario === "CHAOS";
  const startedAt    = inChaos ? (state.chaosStartedAt ?? Date.now()) : null;
  const chaosForMs   = inChaos && startedAt ? Date.now() - startedAt : 0;
  return {
    inChaos:        inChaos ?? false,
    chaosStartedAt: startedAt,
    chaosForMs,
    chaosForHours:  chaosForMs / (60 * 60_000),
  };
}

export function getChaosTimeoutMs(): number {
  return state.chaosTimeoutHours * 60 * 60_000;
}

export function setChaosTimeoutHours(hours: number): void {
  state.chaosTimeoutHours = Math.max(0.5, Math.min(24, hours));
  logger.info({ chaosTimeoutHours: state.chaosTimeoutHours }, "Orchestrator: CHAOS timeout güncellendi");
}

export function getOrchestratorState(): OrchestratorState {
  const updatedMinsAgo = state.lastRunAt
    ? Math.round((Date.now() - new Date(state.lastRunAt).getTime()) / 60_000)
    : null;
  // chaosRemainingMs'i gerçek zamanlı hesapla (son döngüden bu yana değişmiş olabilir)
  const timeoutMs     = state.chaosTimeoutHours * 60 * 60_000;
  const chaosRemaining = state.chaosStartedAt
    ? Math.max(0, timeoutMs - (Date.now() - state.chaosStartedAt))
    : null;
  return {
    ...state,
    history:          [...state.history],
    updatedMinsAgo,
    chaosRemainingMs: chaosRemaining,
  };
}

/** Cache'lenmiş breadth yüzdesini döndürür — null yerine lastDecision'dan parse eder, yoksa 50 */
export function getCachedBreadthPct(): number {
  if (cachedBreadth !== null) return cachedBreadth.breadthPct;
  // fallback: lastDecision reason'dan parse et (%9 gibi)
  const reason = state.lastDecision?.reason ?? "";
  const match  = reason.match(/\(%([\d.]+)\)/);
  if (match?.[1]) return parseFloat(match[1]);
  return 50; // hiç veri yoksa nötr
}

/** Mevcut piyasa bağlamını döndürür — cache'lenmiş verileri kullanır, API çağrısı yapmaz */
export function getActiveMarketContext(): MarketContext | null {
  if (!cachedRegime) return null;
  const scenario = (state.lastDecision?.scenario ?? "SIDEWAYS") as ContextRegime;
  const chaosDurationMs = state.chaosStartedAt
    ? Math.max(0, Date.now() - state.chaosStartedAt)
    : 0;
  return buildMarketContext({
    scenario,
    breadthPct:     cachedBreadth?.breadthPct ?? 50,
    realizedVol24h: cachedVol?.realizedVol24h ?? 1.5,
    adx4h:          cachedRegime.adx4h,
    btcDrop4h:      cachedRegime.btcDrop4h,
    chaosDurationMs,
  });
}

export async function triggerOrchestration(): Promise<OrchestratorDecision | null> {
  // TTL'leri sıfırla → zorla taze veri çek
  lastBreadthFetch = 0;
  lastRegimeFetch  = 0;
  lastVolFetch     = 0;
  await runOrchestration();
  return state.lastDecision;
}

// ── CHAOS alım izinleri ────────────────────────────────────────────────────────

export function getShadowChaosAllow(): boolean { return state.shadowChaosAllow; }
export function getLiveChaosAllow():   boolean { return state.liveChaosAllow; }

export function setChaosAllow(shadow: boolean, live: boolean): void {
  state.shadowChaosAllow = shadow;
  state.liveChaosAllow   = live;
  logger.info({ shadowChaosAllow: shadow, liveChaosAllow: live }, "Orchestrator: CHAOS alım izinleri güncellendi");
}

/** Son bilinen BTC fiyatını döner — btcPriceHistory veya cachedRegime'den */
export function getLastBtcPrice(): number {
  if (btcPriceHistory.length > 0) {
    return btcPriceHistory[btcPriceHistory.length - 1]!.price;
  }
  return cachedRegime?.btcPrice ?? 0;
}
