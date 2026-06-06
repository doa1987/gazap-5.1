// ── RMSE 3.0 — Kontrollü Saldırgan Bot Motoru ────────────────────────────────
//
// 10 katman:
// 1. Strateji Kişilikleri (6 karakter)
// 2. Strateji Yarışması (hangisi kazanıyor?)
// 3. Dinamik Slot Boyutu (confidence bazlı)
// 4. Belirsizlik Motoru (zarar değil, güven)
// 5. Kriz Fırsatı Taraması (güçlü kalan coinler)
// 6. Strateji Evrimi (mutasyon)
// 7. Mezarlık Sistemi (başarısız stratejiler arşivlenir)
// 8. Şampiyonlar Ligi (shadow → live promosyon)
// 9. Portföy Komutanı (korelasyon engeli)
// 10. Öğrenme Seviyeleri (param → strateji → piyasa → kendini)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { sendAlert } from "./notifier.js";
import { getAnalytics } from "./analytics-engine.js";
import { getOrchestratorState, getActiveMarketContext } from "./orchestrator.js";
import { getMLBridgeCache } from "./ml-data-bridge.js";
import { type StrategyModeName } from "./strategy-mode.js";

const DATA_DIR  = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const RMSE_FILE = join(DATA_DIR, "rmse3-state.json");

// ── 1. STRATEJİ KİŞİLİKLERİ ─────────────────────────────────────────────────

export type PersonalityKey =
  | "SCALPER"
  | "MOMENTUM_HUNTER"
  | "DIP_BUYER"
  | "TREND_RIDER"
  | "ROTATION_CHASER"
  | "DEFENDER"
  | "SNIPER"

export interface Personality {
  key:              PersonalityKey;
  label:            string;
  emoji:            string;
  modeMap:          StrategyModeName;
  minTrades:        number;
  minConfidence:    number;
  slotMultiplier:   number;
  regimes:          string[];
  description:      string;
}

export const PERSONALITIES: Record<PersonalityKey, Personality> = {
  SCALPER: {
    key: "SCALPER", label: "Scalper", emoji: "⚡",
    modeMap: "SCALP", minTrades: 20, minConfidence: 50,
    slotMultiplier: 1.0, regimes: ["SIDEWAYS", "CAUTION", "RECOVERY"],
    description: "Hızlı gir çık, küçük ama güvenli karlar",
  },
  MOMENTUM_HUNTER: {
    key: "MOMENTUM_HUNTER", label: "Momentum Hunter", emoji: "🚀",
    modeMap: "MOMENTUM_RIDE", minTrades: 15, minConfidence: 65,
    slotMultiplier: 1.5, regimes: ["BULL", "RECOVERY"],
    description: "Güçlü momentumu yakala, büyük hamle",
  },
  DIP_BUYER: {
    key: "DIP_BUYER", label: "Dip Buyer", emoji: "📉",
    modeMap: "MEAN_REVERSION", minTrades: 25, minConfidence: 60,
    slotMultiplier: 1.2, regimes: ["BEAR", "SIDEWAYS", "CAUTION"],
    description: "Düşüşte al, ortalamaya dönüşü bekle",
  },
  TREND_RIDER: {
    key: "TREND_RIDER", label: "Trend Rider", emoji: "🏄",
    modeMap: "DINAMIK", minTrades: 20, minConfidence: 70,
    slotMultiplier: 1.3, regimes: ["BULL", "RECOVERY"],
    description: "Güçlü trendi takip et, trailing ile çık",
  },
  ROTATION_CHASER: {
    key: "ROTATION_CHASER", label: "Rotation Chaser", emoji: "🔄",
    modeMap: "VOLATILITE", minTrades: 30, minConfidence: 55,
    slotMultiplier: 1.1, regimes: ["SIDEWAYS", "BULL", "CAUTION"],
    description: "Sektör rotasyonunu yakala, güçlü coinlere geç",
  },
  DEFENDER: {
    key: "DEFENDER", label: "Defender", emoji: "🛡️",
    modeMap: "GUVENLI", minTrades: 10, minConfidence: 40,
    slotMultiplier: 0.5, regimes: ["CHAOS", "PANIC", "BEAR", "CAUTION"],
    description: "Sermaye koru, minimum risk, negatif piyasada bekle",
  },
  SNIPER: {
    key: "SNIPER", label: "Sniper", emoji: "🎯",
    modeMap: "SNIPER" as StrategyModeName,
    minTrades: 100, minConfidence: 82, slotMultiplier: 3.5,
    regimes: ["BULL", "RECOVERY"],
    description: "Nadir büyük fırsat — volume spike + yüksek güven = büyük lot",
  },
};

// ── 2. STRATEJİ YARIŞMASI ────────────────────────────────────────────────────

export interface PersonalityStats {
  key:           PersonalityKey;
  trades:        number;
  wins:          number;
  totalPnl:      number;
  avgPnl:        number;
  winRate:       number;
  score:         number;
  status:        "active" | "shadow" | "archived" | "champion";
  shadowTrades:  number;
  shadowPnl:     number;
  lastActive:    number | null;
  archiveReason: string | null;
  mutations:     MutationRecord[];
}

export interface MutationRecord {
  ts:       number;
  param:    string;
  oldValue: number;
  newValue: number;
  reason:   string;
  result:   "committed" | "rolled_back" | "pending";
}

// ── 3. DİNAMİK SLOT BOYUTU ───────────────────────────────────────────────────

export interface SlotDecision {
  baseSlot:   number;
  finalSlot:  number;
  confidence: number;
  multiplier: number;
  reason:     string;
}

export function computeDynamicSlot(
  baseSlot:      number,
  confidence:    number,
  personality:   PersonalityKey,
  portfolioUsdt: number,
): SlotDecision {
  const p = PERSONALITIES[personality];

  let confidenceMultiplier = 0.5;
  if      (confidence >= 90) confidenceMultiplier = 2.0;
  else if (confidence >= 80) confidenceMultiplier = 1.6;
  else if (confidence >= 70) confidenceMultiplier = 1.3;
  else if (confidence >= 60) confidenceMultiplier = 1.0;
  else if (confidence >= 50) confidenceMultiplier = 0.8;
  else                        confidenceMultiplier = 0.5;

  const multiplier  = confidenceMultiplier * p.slotMultiplier;
  const maxSafe     = portfolioUsdt * 0.15;
  const rawSlot     = baseSlot * multiplier;
  const finalSlot   = Math.min(rawSlot, maxSafe, baseSlot * 2.5);

  return {
    baseSlot,
    finalSlot:  Math.round(finalSlot * 100) / 100,
    confidence,
    multiplier: Math.round(multiplier * 100) / 100,
    reason:     `${personality} × conf${confidence} = ${multiplier.toFixed(2)}x → $${finalSlot.toFixed(2)}`,
  };
}

// ── 4. BELİRSİZLİK MOTORU ────────────────────────────────────────────────────

export interface UncertaintyResult {
  shouldTrade: boolean;
  reason:      string;
  confidence:  number;
  riskLevel:   "low" | "medium" | "high" | "extreme";
}

export function evaluateUncertainty(
  regime:      string,
  confidence:  number,
  volatility:  number,
  breadth:     number,
  relStrength: number,
): UncertaintyResult {

  if (regime === "PANIC" && confidence < 70) {
    return { shouldTrade: false, reason: "PANIC + düşük güven", confidence, riskLevel: "extreme" };
  }
  if (regime === "PANIC" && confidence >= 80 && relStrength > 20) {
    return { shouldTrade: true, reason: "PANIC'te güçlü coin fırsatı", confidence, riskLevel: "high" };
  }
  if (regime === "CHAOS" && confidence < 75) {
    return { shouldTrade: false, reason: "CHAOS + yetersiz güven", confidence, riskLevel: "extreme" };
  }
  if (volatility > 5 && confidence < 60) {
    return { shouldTrade: false, reason: "Yüksek volatilite + düşük güven", confidence, riskLevel: "high" };
  }
  if (breadth < 20 && confidence < 65) {
    return { shouldTrade: false, reason: "Zayıf piyasa genişliği", confidence, riskLevel: "high" };
  }

  const riskLevel: UncertaintyResult["riskLevel"] =
    confidence >= 80 && breadth >= 60 ? "low"     :
    confidence >= 65 && breadth >= 40 ? "medium"  :
    confidence >= 50                   ? "high"    : "extreme";

  return {
    shouldTrade: riskLevel !== "extreme",
    reason:      `${regime} conf:${confidence} breadth:${breadth} → ${riskLevel}`,
    confidence,
    riskLevel,
  };
}

// ── 5. KRİZ FIRSATI TARAMASI ─────────────────────────────────────────────────

export interface CrisisOpportunity {
  coin:          string;
  btcChangePct:  number;
  coinChangePct: number;
  relStrength:   number;
  score:         number;
  reason:        string;
}

export async function scanCrisisOpportunities(
  btcChange1h: number,
  coinPrices:  Record<string, { change1h: number; volume: number }>,
): Promise<CrisisOpportunity[]> {

  if (btcChange1h > -3) return [];

  const opportunities: CrisisOpportunity[] = [];

  for (const [coin, data] of Object.entries(coinPrices)) {
    const relStrength = data.change1h - btcChange1h;
    if (relStrength < 2) continue;
    if (data.volume < 1_000_000) continue;

    const score = Math.min(100, Math.round(
      relStrength * 10 +
      (data.volume > 10_000_000 ? 20 : 0) +
      (relStrength > 5 ? 20 : 0)
    ));

    opportunities.push({
      coin,
      btcChangePct:  btcChange1h,
      coinChangePct: data.change1h,
      relStrength:   Math.round(relStrength * 100) / 100,
      score,
      reason: `BTC ${btcChange1h.toFixed(1)}% iken ${coin} ${data.change1h.toFixed(1)}% (RS: +${relStrength.toFixed(1)})`,
    });
  }

  return opportunities.sort((a, b) => b.score - a.score).slice(0, 5);
}

// ── 6. STRATEJİ EVRİMİ (Mutasyon) ───────────────────────────────────────────

const MUTATION_PARAMS = [
  { param: "minConfidence",  min: 45,  max: 85,  step: 5   },
  { param: "slotMultiplier", min: 0.5, max: 2.0, step: 0.1 },
] as const;

export function attemptMutation(
  stats:  PersonalityStats,
  reason: string,
): MutationRecord | null {

  if (stats.trades < 50) return null;

  const target       = MUTATION_PARAMS[Math.floor(Math.random() * MUTATION_PARAMS.length)]!;
  const p            = PERSONALITIES[stats.key];
  const currentValue = (p as unknown as Record<string, number>)[target.param] ?? 0;
  const direction    = stats.winRate < 0.5 ? -1 : 1;
  const newValue     = Math.max(
    target.min,
    Math.min(target.max, currentValue + direction * target.step),
  );

  if (Math.abs(newValue - currentValue) < 0.001) return null;

  return {
    ts: Date.now(),
    param:    target.param,
    oldValue: currentValue,
    newValue,
    reason,
    result: "pending",
  };
}

// ── 7. MEZARLIK SİSTEMİ ──────────────────────────────────────────────────────

const ARCHIVE_THRESHOLD_TRADES = 100;
const ARCHIVE_THRESHOLD_PNL    = -5;

export function shouldArchive(stats: PersonalityStats): { archive: boolean; reason: string } {
  if (stats.trades < ARCHIVE_THRESHOLD_TRADES) {
    return { archive: false, reason: "Yetersiz veri" };
  }
  if (stats.totalPnl < ARCHIVE_THRESHOLD_PNL) {
    return {
      archive: true,
      reason:  `${stats.trades} işlemde $${stats.totalPnl.toFixed(2)} toplam zarar`,
    };
  }
  if (stats.winRate < 0.35 && stats.trades >= 50) {
    return {
      archive: true,
      reason:  `${stats.trades} işlemde %${Math.round(stats.winRate * 100)} win rate`,
    };
  }
  return { archive: false, reason: "Performans kabul edilebilir" };
}

// ── 8. ŞAMPIYONLAR LİGİ ──────────────────────────────────────────────────────

const CHAMPION_THRESHOLD_TRADES = 50;
const CHAMPION_WIN_RATE         = 0.60;
const CHAMPION_AVG_PNL          = 0.5;

export function shouldPromoteToChampion(stats: PersonalityStats): { promote: boolean; reason: string } {
  if (stats.shadowTrades < CHAMPION_THRESHOLD_TRADES) {
    return { promote: false, reason: `Shadow'da ${stats.shadowTrades}/${CHAMPION_THRESHOLD_TRADES} işlem` };
  }

  const shadowWinRate = stats.shadowTrades > 0 ? stats.wins / stats.shadowTrades : 0;
  const shadowAvgPnl  = stats.shadowTrades > 0 ? stats.shadowPnl / stats.shadowTrades : 0;

  if (shadowWinRate >= CHAMPION_WIN_RATE && shadowAvgPnl >= CHAMPION_AVG_PNL) {
    return {
      promote: true,
      reason:  `Shadow: %${Math.round(shadowWinRate * 100)} win, $${shadowAvgPnl.toFixed(3)} avg`,
    };
  }
  return { promote: false, reason: "Şampiyonluk kriteri karşılanmadı" };
}

// ── 9. PORTFÖY KOMUTANI ──────────────────────────────────────────────────────

const COIN_FAMILIES: Record<string, string[]> = {
  ISO20022:  ["XRP", "XLM", "HBAR", "ALGO", "QNT"],
  L1:        ["BTC", "ETH", "SOL", "AVAX", "ADA"],
  MEME:      ["DOGE", "SHIB", "PEPE", "FLOKI"],
  AI:        ["FET", "AGIX", "OCEAN", "NMR"],
  DEFI:      ["UNI", "AAVE", "COMP", "CRV"],
  GAMING:    ["AXS", "SAND", "MANA", "ENJ"],
};

export function checkPortfolioCorrelation(
  newCoin:       string,
  openPositions: string[],
  maxPerFamily   = 1,
): { allowed: boolean; reason: string; family: string | null } {

  for (const [family, coins] of Object.entries(COIN_FAMILIES)) {
    if (!coins.includes(newCoin)) continue;
    const openInFamily = openPositions.filter(c => coins.includes(c));
    if (openInFamily.length >= maxPerFamily) {
      return {
        allowed: false,
        reason:  `${newCoin} ${family} ailesinde, açık: ${openInFamily.join(", ")}`,
        family,
      };
    }
  }
  return { allowed: true, reason: "Korelasyon yok", family: null };
}

// ── 10. ÖĞRENME SEVİYELERİ ──────────────────────────────────────────────────

export type LearningLevel = 1 | 2 | 3 | 4;

export interface LearningStatus {
  level:       LearningLevel;
  label:       string;
  description: string;
  progress:    number;
  nextTarget:  string;
}

export function getLearningLevel(totalTrades: number, statsCount: number): LearningStatus {
  if (totalTrades >= 1000 && statsCount >= 4) {
    return {
      level: 4, label: "Kendini Öğreniyor",
      description: "Hangi kararlarım sürekli yanlış?",
      progress:    Math.min(100, Math.round((totalTrades / 5000) * 100)),
      nextTarget:  "5000 işlem → tam öz-değerlendirme",
    };
  }
  if (totalTrades >= 500 && statsCount >= 3) {
    return {
      level: 3, label: "Piyasayı Öğreniyor",
      description: "Bu rejimde ne çalışıyor?",
      progress:    Math.min(100, Math.round(((totalTrades - 500) / 500) * 100)),
      nextTarget:  "1000 işlem → Seviye 4",
    };
  }
  if (totalTrades >= 100 && statsCount >= 2) {
    return {
      level: 2, label: "Strateji Öğreniyor",
      description: "Momentum mu, Dip mi, Trend mi?",
      progress:    Math.min(100, Math.round(((totalTrades - 100) / 400) * 100)),
      nextTarget:  "500 işlem → Seviye 3",
    };
  }
  return {
    level: 1, label: "Parametre Öğreniyor",
    description: "TP, SL, Momentum eşiği",
    progress:    Math.min(100, Math.round((totalTrades / 100) * 100)),
    nextTarget:  "100 işlem + 2 strateji → Seviye 2",
  };
}

// ── STATE ────────────────────────────────────────────────────────────────────

export interface RMSE3State {
  enabled:           boolean;
  activePersonality: PersonalityKey;
  personalities:     Record<PersonalityKey, PersonalityStats>;
  champions:         PersonalityKey[];
  archived:          PersonalityKey[];
  lastCrisisAt:      number | null;
  lastSlotDecision:  SlotDecision | null;
  learningStatus:    LearningStatus;
  lastTickAt:        number | null;
}

function makeDefaultStats(key: PersonalityKey): PersonalityStats {
  return {
    key, trades: 0, wins: 0, totalPnl: 0,
    avgPnl: 0, winRate: 0, score: 0,
    status:       "shadow",
    shadowTrades: 0, shadowPnl: 0,
    lastActive:   null, archiveReason: null, mutations: [],
  };
}

let _state: RMSE3State = {
  enabled:           false,
  activePersonality: "SCALPER",
  personalities: {
    SCALPER:          makeDefaultStats("SCALPER"),
    MOMENTUM_HUNTER:  makeDefaultStats("MOMENTUM_HUNTER"),
    DIP_BUYER:        makeDefaultStats("DIP_BUYER"),
    TREND_RIDER:      makeDefaultStats("TREND_RIDER"),
    ROTATION_CHASER:  makeDefaultStats("ROTATION_CHASER"),
    DEFENDER:         makeDefaultStats("DEFENDER"),
    SNIPER:           makeDefaultStats("SNIPER"),
  },
  champions:         [],
  archived:          [],
  lastCrisisAt:      null,
  lastSlotDecision:  null,
  learningStatus:    getLearningLevel(0, 0),
  lastTickAt:        null,
};

function loadState(): void {
  try {
    const raw = JSON.parse(readFileSync(RMSE_FILE, "utf-8")) as Partial<RMSE3State>;
    _state = { ..._state, ...raw };
  } catch { /* ilk çalışma */ }
}

function saveState(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(RMSE_FILE, JSON.stringify(_state, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "rmse3: saveState hatası"); }
}

loadState();

// ── Ticaret kaydı ─────────────────────────────────────────────────────────────

export function recordPersonalityTrade(
  personality: PersonalityKey,
  pnl:         number,
  side:        "live" | "shadow",
): void {
  const stats      = _state.personalities[personality];
  stats.trades++;
  stats.totalPnl  += pnl;
  stats.avgPnl     = stats.totalPnl / stats.trades;
  if (pnl > 0) stats.wins++;
  stats.winRate    = stats.wins / stats.trades;
  stats.lastActive = Date.now();

  if (side === "shadow") {
    stats.shadowTrades++;
    stats.shadowPnl += pnl;
  }

  stats.score = Math.min(100, Math.round(
    stats.winRate * 50 +
    (stats.avgPnl > 0 ? Math.min(30, stats.avgPnl * 100) : 0) +
    Math.min(20, stats.trades / 10)
  ));

  saveState();
}

// ── Ana tick ──────────────────────────────────────────────────────────────────

export async function runRMSE3Tick(): Promise<void> {
  _state.lastTickAt = Date.now();

  const analytics   = getAnalytics();
  const totalTrades = analytics.totalTrades;
  const orchState   = getOrchestratorState();
  const regime      = orchState.lastDecision?.scenario ?? "SIDEWAYS";

  // ML cache — gelecekte kullanım için
  void getMLBridgeCache();

  // getActiveMarketContext — gelecekte kullanım için
  void getActiveMarketContext();

  const activeCount = Object.values(_state.personalities)
    .filter(p => p.trades >= 20).length;
  _state.learningStatus = getLearningLevel(totalTrades, activeCount);

  if (totalTrades < 20) {
    logger.debug({ totalTrades }, "rmse3: veri bekleniyor (min 20)");
    saveState();
    return;
  }

  // ── Mezarlık kontrolü ─────────────────────────────────────────────────────
  for (const [key, stats] of Object.entries(_state.personalities)) {
    if (stats.status === "archived") continue;
    const { archive, reason } = shouldArchive(stats);
    if (archive) {
      stats.status        = "archived";
      stats.archiveReason = reason;
      _state.archived.push(key as PersonalityKey);
      logger.warn({ key, reason }, "rmse3: strateji arşivlendi");
      void sendAlert("🪦 Strateji Arşivlendi", `${key}: ${reason}`);
    }
  }

  // ── Şampiyonlar ligi kontrolü ─────────────────────────────────────────────
  for (const [key, stats] of Object.entries(_state.personalities)) {
    if (stats.status !== "shadow") continue;
    const { promote, reason } = shouldPromoteToChampion(stats);
    if (promote) {
      stats.status = "champion";
      if (!_state.champions.includes(key as PersonalityKey)) {
        _state.champions.push(key as PersonalityKey);
      }
      logger.info({ key, reason }, "rmse3: şampiyona yükseltildi");
      void sendAlert("🏆 Şampiyon!", `${key} live'a hazır: ${reason}`);
    }
  }

  // ── En iyi kişiliği seç ───────────────────────────────────────────────────
  if (totalTrades >= 50) {
    const candidates = Object.values(_state.personalities)
      .filter(p =>
        p.status !== "archived" &&
        p.trades >= PERSONALITIES[p.key].minTrades &&
        PERSONALITIES[p.key].regimes.includes(regime)
      )
      .sort((a, b) => b.score - a.score);

    if (candidates.length > 0 && candidates[0]!.key !== _state.activePersonality) {
      const best = candidates[0]!;
      const prev = _state.activePersonality;
      _state.activePersonality = best.key;

      logger.info({ from: prev, to: best.key, regime, score: best.score }, "rmse3: kişilik değişti");
      void sendAlert(
        "🎭 Kişilik Değişimi",
        `${prev} → ${PERSONALITIES[best.key].emoji} ${PERSONALITIES[best.key].label}\n${regime} rejiminde daha iyi performans`,
      );
    }
  }

  // ── Mutasyon dene ─────────────────────────────────────────────────────────
  for (const [key, stats] of Object.entries(_state.personalities)) {
    if (stats.trades < 50 || stats.mutations.some(m => m.result === "pending")) continue;

    if (stats.winRate < 0.45 || stats.avgPnl < 0) {
      const mutation = attemptMutation(stats, `Kötü performans: %${Math.round(stats.winRate * 100)} win`);
      if (mutation) {
        stats.mutations.push(mutation);
        logger.info({ key, mutation }, "rmse3: mutasyon başlatıldı");
      }
    }
  }

  saveState();
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getRMSE3State(): RMSE3State { return { ..._state }; }

export function setRMSE3Enabled(enabled: boolean): void {
  _state.enabled = enabled;
  saveState();
  logger.info({ enabled }, "rmse3: durum değişti");
}

export function getActivePersonality(): Personality {
  return PERSONALITIES[_state.activePersonality];
}

export function getChampions(): Personality[] {
  return _state.champions.map(k => PERSONALITIES[k]);
}

export function getLeaderboard(): PersonalityStats[] {
  return Object.values(_state.personalities)
    .filter(p => p.trades > 0)
    .sort((a, b) => b.score - a.score);
}

export function computeSlotForCurrentPersonality(
  baseSlot:      number,
  confidence:    number,
  portfolioUsdt: number,
): SlotDecision {
  const decision = computeDynamicSlot(
    baseSlot, confidence, _state.activePersonality, portfolioUsdt,
  );
  _state.lastSlotDecision = decision;
  saveState();
  return decision;
}

// ── Zamanlayıcı — her 15 dk ──────────────────────────────────────────────────

let _timer: ReturnType<typeof setInterval> | null = null;

export function startRMSE3(): void {
  if (_timer) clearInterval(_timer);
  void runRMSE3Tick();
  _timer = setInterval(() => void runRMSE3Tick(), 15 * 60_000);
  logger.info("rmse3: başlatıldı");
}

export function stopRMSE3(): void {
  if (_timer) { clearInterval(_timer); _timer = null; }
}
