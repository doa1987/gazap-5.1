// ── Brain Status — Ana sayfa için tek endpoint ────────────────────────────────
// APEX + Orkestratör + ML Bridge + Portföy verilerini birleştirir

import { readFileSync } from "node:fs";
import { getOrchestratorState, getActiveMarketContext, getLastBtcPrice } from "./orchestrator.js";
import { getApexState } from "./apex-engine.js";
import { getGazapState, getGazapAudit } from "./gazap-engine.js";
import { getMLBridgeCache } from "./ml-data-bridge.js";

export interface BrainStatus {
  botStatus:        "active" | "stopped" | "chaos" | "panic";
  anyActive:        boolean;
  regime:           string;
  regimeEmoji:      string;
  regimeColor:      string;
  btcPrice:         number;
  btcChange1h:      number;
  btcChange4h:      number;
  breadthPct:       number;
  volatilitySigma:  number;
  adx:              number;
  apexMode:         string;
  apexConfidence:   number;
  apexActive:       boolean;
  apexLocked:       boolean;
  portfolioUsdt:    number;
  todayPnl:         number;
  weekPnl:          number;
  mlReady:          boolean;
  mlAuc:            number | null;
  bannedCombos:     number;
  gazapPhase:       string;
  gazapLastAction:  string | null;
  thought:          string;
  thoughtDetail:    string[];
  lastUpdated:      number;
}

const REGIME_EMOJI: Record<string, string> = {
  BULL:     "🚀",
  SIDEWAYS: "⚖️",
  CHAOS:    "🌪️",
  PANIC:    "🚨",
  BEAR:     "🐻",
  RECOVERY: "🔄",
  CAUTION:  "⚠️",
};

const REGIME_COLOR: Record<string, string> = {
  BULL:     "#30d158",
  SIDEWAYS: "#ff9f0a",
  CHAOS:    "#ff3b30",
  PANIC:    "#ff3b30",
  BEAR:     "#ff453a",
  RECOVERY: "#64d2ff",
  CAUTION:  "#ff9f0a",
};

function buildThought(
  regime:         string,
  apexMode:       string,
  apexConfidence: number,
  gazapPhase:     string,
  mlReady:        boolean,
  btcChange1h:    number,
  breadthPct:     number,
): { thought: string; detail: string[] } {
  const emoji    = REGIME_EMOJI[regime] ?? "⚖️";
  const details: string[] = [];
  let thought = "";

  if (regime === "PANIC") {
    thought = `🚨 PANİK — BTC sert düşüyor, pozisyon kapatıldı, bekliyorum`;
    details.push(`BTC 4s: ${btcChange1h > 0 ? "+" : ""}${btcChange1h.toFixed(1)}%`);
    details.push("Tüm alımlar bloke");
  } else if (regime === "CHAOS") {
    thought = `🌪️ KAOS — Piyasa karışık, yeni alım yapmıyorum`;
    details.push(`Breadth: %${breadthPct.toFixed(0)} (zayıf)`);
    details.push("Mevcut pozisyonlar TP/SL bekliyor");
  } else if (regime === "BULL") {
    thought = `🚀 BOĞA — ${apexMode} modunda fırsat arıyorum (%${apexConfidence} güven)`;
    details.push(`Breadth: %${breadthPct.toFixed(0)} (güçlü)`);
    details.push(`BTC momentum: ${btcChange1h > 0 ? "+" : ""}${btcChange1h.toFixed(1)}%`);
  } else if (regime === "BEAR") {
    thought = `🐻 AYI — Piyasa düşüşte, ${apexMode} ile dikkatli ileriyorum`;
    details.push("Pozisyon boyutları küçük");
    details.push(`Breadth: %${breadthPct.toFixed(0)} (zayıf)`);
  } else if (regime === "RECOVERY") {
    thought = `🔄 TOPARLANMA — Piyasa düzeliyor, ${apexMode} ile temkinli alım yapıyorum`;
    details.push(`Güven: %${apexConfidence}`);
    details.push("Küçük pozisyonlarla test ediyorum");
  } else {
    thought = `${emoji} ${regime} — ${apexMode} modunda sinyal bekliyorum (%${apexConfidence} güven)`;
    details.push(`Breadth: %${breadthPct.toFixed(0)}`);
    details.push(`BTC: ${btcChange1h > 0 ? "+" : ""}${btcChange1h.toFixed(1)}% (4s)`);
  }

  if (gazapPhase === "experiment") {
    details.push("⚙️ GAZAP parametre deneyi yapıyor");
  } else if (gazapPhase === "cooldown") {
    details.push("⚙️ GAZAP cooldown aşamasında");
  }

  if (mlReady) {
    details.push("🤖 XGBoost aktif — karar kalitesi artırıldı");
  }

  return { thought, detail: details };
}

export function getBrainStatus(
  portfolioUsdt = 0,
  todayPnl      = 0,
  weekPnl       = 0,
  mlOnline      = false,
): BrainStatus {
  const orchState = getOrchestratorState();
  const mktCtx    = getActiveMarketContext();
  const apexState = getApexState();
  const gazapLive = getGazapState("live");
  const mlCache   = getMLBridgeCache();
  const gazapLog  = getGazapAudit(10);

  const regime       = orchState.lastDecision?.scenario ?? mktCtx?.regime ?? "SIDEWAYS";
  const apexMode     = apexState.lastDecision?.selectedMode ?? "SCALP";
  const apexConf     = apexState.lastDecision?.confidence   ?? 50;
  const gazapPhase   = gazapLive?.phase ?? "stable";
  const lastAction   = gazapLog.slice(-1)[0]?.action ?? null;

  const btcChange1h     = mktCtx?.btcDrop4h     ?? 0;
  const breadthPct      = mktCtx?.breadthPct    ?? 50;
  const volatilitySigma = mktCtx?.volatility    ?? 1.5;
  const adx             = mktCtx?.adx           ?? 20;

  const botStatus: BrainStatus["botStatus"] =
    regime === "PANIC"                             ? "panic"   :
    regime === "CHAOS"                             ? "chaos"   :
    (orchState.liveEnabled || apexState.active)    ? "active"  : "stopped";

  const { thought, detail } = buildThought(
    regime, apexMode, apexConf, gazapPhase, mlOnline, btcChange1h, breadthPct,
  );

  let mlAuc: number | null = null;
  try {
    const summary = JSON.parse(
      readFileSync("/root/artifacts/ml-service/models/training_summary.json", "utf-8")
    ) as { outcome_model?: { auc?: number } };
    mlAuc = summary?.outcome_model?.auc ?? null;
  } catch { /* VPS dışında dosya olmayabilir */ }

  return {
    botStatus,
    anyActive:       botStatus === "active",
    regime,
    regimeEmoji:     REGIME_EMOJI[regime]  ?? "⚖️",
    regimeColor:     REGIME_COLOR[regime]  ?? "#ff9f0a",
    btcPrice:        getLastBtcPrice(),
    btcChange1h,
    btcChange4h:     btcChange1h,
    breadthPct,
    volatilitySigma,
    adx,
    apexMode,
    apexConfidence:  apexConf,
    apexActive:      apexState.active,
    apexLocked:      apexState.locked,
    portfolioUsdt,
    todayPnl,
    weekPnl,
    mlReady:         mlOnline,
    mlAuc,
    bannedCombos:    mlCache.bannedCombos?.length ?? 0,
    gazapPhase,
    gazapLastAction: lastAction,
    thought,
    thoughtDetail:   detail,
    lastUpdated:     Date.now(),
  };
}
