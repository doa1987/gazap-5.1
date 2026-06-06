// ── Strateji Modu Sistemi ─────────────────────────────────────────────────────
// Live ve Shadow botlar bağımsız strateji çalıştırır.
// Restart gerekmeden anlık değişim desteklenir.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sendAlert } from "./notifier.js";
import { logger } from "./logger.js";
import {
  getLiveTuneOverride, getShadowTuneOverride, getLiveMicroAdjust,
  getAutoTuneLiveParams, getAutoTuneShadowParams,
} from "./rmse-tune-engine.js";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const STATE_FILE = join(DATA_DIR, "strategy-state.json");

// ── Tip tanımları ──────────────────────────────────────────────────────────────

export type StrategyModeName =
  | "SCALP"
  | "GUVENLI"
  | "DINAMIK"
  | "AGRESIF"
  | "MEAN_REVERSION"
  | "MOMENTUM_RIDE"
  | "VOLATILITE"
  | "OTOMATIK"
  | "KAOS"
  | "AUTO_TUNE"
  | "SNIPER";

export interface StrategyParams {
  tp1Pct:              number;   // TP1 eşiği %
  tp1SellRatio:        number;   // TP1'de satılacak oran (0.5 = %50)
  tp2Pct:              number;   // TP2 eşiği % (0 = yok, trailing ile çıkış)
  slPct:               number;   // Stop-loss %
  breakevenActivatePct: number;  // Bu kâr %'inde stop maliyete taşınır (0 = kapalı)
  trailingActivatePct: number;   // Bu kâr %'inde trailing başlar (0 = kapalı)
  trailingPct:         number;   // Trailing stop mesafesi %
  slotMultiplier:      number;   // Pozisyon büyüklüğü çarpanı (1.0 = normal)
  entryMode:           "standard" | "mean_reversion" | "momentum_ride";
}

export interface StrategyModeDefinition {
  name:        StrategyModeName;
  label:       string;
  emoji:       string;
  description: string;
  bestFor:     string;
  params:      StrategyParams;
}

// ── 8 Strateji Modu ───────────────────────────────────────────────────────────

export const STRATEGY_MODES: Record<StrategyModeName, StrategyModeDefinition> = {
  SCALP: {
    name: "SCALP", label: "Scalp", emoji: "⚡",
    description: "Mevcut sistem — küçük hızlı kârlar, düşük risk",
    bestFor: "Yatay piyasa, düşük volatilite",
    params: { tp1Pct: 0.25, tp1SellRatio: 0.5, tp2Pct: 0.40, slPct: 0.40,
      breakevenActivatePct: 0, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  GUVENLI: {
    name: "GUVENLI", label: "Güvenli", emoji: "🛡",
    description: "Breakeven stop — kâr eşiği geçince stop maliyete taşınır",
    bestFor: "Belirsiz piyasa, sermaye koruma öncelikli",
    params: { tp1Pct: 0.30, tp1SellRatio: 0.5, tp2Pct: 0.60, slPct: 0.40,
      breakevenActivatePct: 0.20, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  DINAMIK: {
    name: "DINAMIK", label: "Dinamik", emoji: "📈",
    description: "Trailing stop — fiyat yükseldikçe stop otomatik kayar",
    bestFor: "Trend dönemleri, yükseliş trendi",
    params: { tp1Pct: 0.35, tp1SellRatio: 0.4, tp2Pct: 0, slPct: 0.50,
      breakevenActivatePct: 0.25, trailingActivatePct: 0.25, trailingPct: 0.30,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  AGRESIF: {
    name: "AGRESIF", label: "Agresif", emoji: "🔥",
    description: "Geniş TP/SL + trailing — büyük hareketleri yakalar",
    bestFor: "Güçlü BULL rejimi, yüksek volatilite",
    params: { tp1Pct: 0.50, tp1SellRatio: 0.3, tp2Pct: 1.00, slPct: 0.60,
      breakevenActivatePct: 0, trailingActivatePct: 0.40, trailingPct: 0.40,
      slotMultiplier: 1.5, entryMode: "standard" },
  },
  MEAN_REVERSION: {
    name: "MEAN_REVERSION", label: "Mean Reversion", emoji: "🔄",
    description: "EMA altına düşünce al, EMA'ya dönünce sat",
    bestFor: "Yatay sıkışma, ADX < 20",
    params: { tp1Pct: 0.20, tp1SellRatio: 0.5, tp2Pct: 0.30, slPct: 0.40,
      breakevenActivatePct: 0.15, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "mean_reversion" },
  },
  MOMENTUM_RIDE: {
    name: "MOMENTUM_RIDE", label: "Momentum Ride", emoji: "🚀",
    description: "Güçlü momentum yakala, zayıflayınca trailing ile çık",
    bestFor: "BULL rejimi, güçlü yükseliş trendi",
    params: { tp1Pct: 0.40, tp1SellRatio: 0.3, tp2Pct: 0, slPct: 0.35,
      breakevenActivatePct: 0.25, trailingActivatePct: 0.30, trailingPct: 0.25,
      slotMultiplier: 1.0, entryMode: "momentum_ride" },
  },
  VOLATILITE: {
    name: "VOLATILITE", label: "Volatilite Bazlı", emoji: "📊",
    description: "Piyasa volatilitesine göre otomatik parametre ayarı",
    bestFor: "Her piyasa koşulunda çalışır, adaptif",
    params: { tp1Pct: 0.35, tp1SellRatio: 0.5, tp2Pct: 0.60, slPct: 0.40,
      breakevenActivatePct: 0, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  OTOMATIK: {
    name: "OTOMATIK", label: "Otomatik", emoji: "🤖",
    description: "Orkestratör piyasa koşuluna göre modu otomatik seçer",
    bestFor: "Ellere bırakmak istemeyenler",
    params: { tp1Pct: 0.25, tp1SellRatio: 0.5, tp2Pct: 0.40, slPct: 0.40,
      breakevenActivatePct: 0, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  KAOS: {
    name: "KAOS", label: "Kaos", emoji: "🌪",
    description: "CHAOS senaryosu için — hızlı kâr al, sıkı stop, küçük pozisyon",
    bestFor: "Yüksek volatilite, öngörülemeyen hareketler, CHAOS rejimi",
    params: { tp1Pct: 0.22, tp1SellRatio: 0.70, tp2Pct: 0.38, slPct: 0.30,
      breakevenActivatePct: 0.18, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 0.50, entryMode: "standard" },
  },
  AUTO_TUNE: {
    name: "AUTO_TUNE", label: "Auto-Tune", emoji: "🎯",
    description: "Parametreler otomatik optimize edilir — işlem sonuçları ve canlı sinyallere göre sürekli güncellenir",
    bestFor: "Her piyasa koşulu — kendini sürekli adapte eder",
    params: { tp1Pct: 0.25, tp1SellRatio: 0.5, tp2Pct: 0.40, slPct: 0.40,
      breakevenActivatePct: 0, trailingActivatePct: 0, trailingPct: 0,
      slotMultiplier: 1.0, entryMode: "standard" },
  },
  SNIPER: {
    name: "SNIPER", label: "Sniper", emoji: "🎯",
    description: "Nadir fırsat — yüksek güvende büyük lot, hızlı çıkış. 2x+ hedef.",
    bestFor: "BULL + breadth>60 + volume spike + confidence>82",
    params: {
      tp1Pct:               1.50,
      tp1SellRatio:         0.40,
      tp2Pct:               3.00,
      slPct:                0.80,
      breakevenActivatePct: 0.80,
      trailingActivatePct:  1.50,
      trailingPct:          0.60,
      slotMultiplier:       3.5,
      entryMode:            "momentum_ride",
    },
  },
};

// ── State ──────────────────────────────────────────────────────────────────────

interface StrategyStateFile {
  live:   StrategyModeName;
  shadow: StrategyModeName;
}

let _state: StrategyStateFile = { live: "SCALP", shadow: "SCALP" };

// OTOMATIK modda orkestratörün belirlediği efektif mod
let _autoLiveMode:   StrategyModeName = "SCALP";
let _autoShadowMode: StrategyModeName = "SCALP";

function loadState(): void {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf-8")) as Partial<StrategyStateFile>;
    if (raw.live   && raw.live   in STRATEGY_MODES) _state.live   = raw.live;
    if (raw.shadow && raw.shadow in STRATEGY_MODES) _state.shadow = raw.shadow;
  } catch { /* ilk çalışma */ }
}

function persistState(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(_state, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "strategy-mode: state persist hatası"); }
}

loadState();

// ── Genel API ──────────────────────────────────────────────────────────────────

export function getLiveMode():   StrategyModeName { return _state.live;   }
export function getShadowMode(): StrategyModeName { return _state.shadow; }

/** OTOMATIK modda gerçek efektif modu döndürür */
export function getEffectiveLiveMode(): StrategyModeName {
  return _state.live   === "OTOMATIK" ? _autoLiveMode   : _state.live;
}
export function getEffectiveShadowMode(): StrategyModeName {
  return _state.shadow === "OTOMATIK" ? _autoShadowMode : _state.shadow;
}

export function getLiveParams(): StrategyParams {
  const effectiveMode = getEffectiveLiveMode();

  // AUTO_TUNE: parametreler tune engine'den gelir (currentParams + micro-adjust)
  if (effectiveMode === "AUTO_TUNE") {
    const p    = getAutoTuneLiveParams();
    const base = STRATEGY_MODES["AUTO_TUNE"].params;
    return { ...base, tp1Pct: p.tp1, tp2Pct: p.tp2, slPct: p.sl };
  }

  const base = STRATEGY_MODES[effectiveMode].params;
  const ov   = getLiveTuneOverride();
  const ma   = getLiveMicroAdjust();
  let params: StrategyParams = ov ? { ...base, tp1Pct: ov.tp1, tp2Pct: ov.tp2, slPct: ov.sl } : base;
  if (ma?.active) {
    if (ma.delta.sl  !== undefined) params = { ...params, slPct:  ma.delta.sl  };
    if (ma.delta.tp1 !== undefined) params = { ...params, tp1Pct: ma.delta.tp1 };
    if (ma.delta.tp2 !== undefined) params = { ...params, tp2Pct: ma.delta.tp2 };
  }
  return params;
}

export function getShadowParams(): StrategyParams {
  const effectiveMode = getEffectiveShadowMode();

  // AUTO_TUNE: parametreler tune engine'den gelir
  if (effectiveMode === "AUTO_TUNE") {
    const p    = getAutoTuneShadowParams();
    const base = STRATEGY_MODES["AUTO_TUNE"].params;
    return { ...base, tp1Pct: p.tp1, tp2Pct: p.tp2, slPct: p.sl };
  }

  const base = STRATEGY_MODES[effectiveMode].params;
  const ov   = getShadowTuneOverride();
  const ma   = getLiveMicroAdjust();
  let params: StrategyParams = ov ? { ...base, tp1Pct: ov.tp1, tp2Pct: ov.tp2, slPct: ov.sl } : base;
  if (ma?.active) {
    if (ma.delta.sl  !== undefined) params = { ...params, slPct:  ma.delta.sl  };
    if (ma.delta.tp1 !== undefined) params = { ...params, tp1Pct: ma.delta.tp1 };
    if (ma.delta.tp2 !== undefined) params = { ...params, tp2Pct: ma.delta.tp2 };
  }
  return params;
}

export function getFullState() {
  return {
    live:              _state.live,
    shadow:            _state.shadow,
    effectiveLive:     getEffectiveLiveMode(),
    effectiveShadow:   getEffectiveShadowMode(),
    liveParams:        getLiveParams(),
    shadowParams:      getShadowParams(),
    modes:             Object.values(STRATEGY_MODES).map(m => ({
      name: m.name, label: m.label, emoji: m.emoji,
      description: m.description, bestFor: m.bestFor, params: m.params,
    })),
  };
}

// ── Mod değiştir ───────────────────────────────────────────────────────────────

export async function setStrategyMode(
  target: "live" | "shadow",
  mode:   StrategyModeName,
): Promise<void> {
  const prev = target === "live" ? _state.live : _state.shadow;
  if (target === "live") _state.live   = mode;
  else                   _state.shadow = mode;
  persistState();

  logger.info({ target, prev, mode }, "strategy-mode: mod değişti");

  const def = STRATEGY_MODES[mode];
  try {
    const detail =
      `${prev} → ${def.emoji} ${mode} (${def.label})\n` +
      `TP1:%${def.params.tp1Pct} TP2:%${def.params.tp2Pct} SL:%${def.params.slPct}` +
      (def.params.breakevenActivatePct > 0 ? ` | Breakeven:%${def.params.breakevenActivatePct}` : "") +
      (def.params.trailingActivatePct  > 0 ? ` | Trailing:%${def.params.trailingPct}` : "");
    await sendAlert(
      `🎯 Strateji Değişti [${target === "live" ? "LIVE" : "SHADOW"}]`,
      detail,
    );
  } catch { /* Telegram hatası kritik değil */ }
}

// ── OTOMATIK mod: orkestratör auto-seçim ──────────────────────────────────────

export function setAutoStrategyMode(target: "live" | "shadow", mode: StrategyModeName): void {
  if (target === "live") _autoLiveMode   = mode;
  else                   _autoShadowMode = mode;
}

// ── Orkestratör tavsiyesi ──────────────────────────────────────────────────────

export function getRecommendedMode(
  scenario:  string,
  volRegime: string,
): StrategyModeName {
  if (scenario === "CHAOS")    return "KAOS";
  if (scenario === "BEAR")     return "MEAN_REVERSION";
  if (scenario === "RECOVERY") return "GUVENLI";
  if (scenario === "BULL") {
    if (volRegime === "high" || volRegime === "extreme") return "AGRESIF";
    return "MOMENTUM_RIDE";
  }
  // SIDEWAYS / CAUTION
  if (volRegime === "low") return "MEAN_REVERSION";
  return "SCALP";
}
