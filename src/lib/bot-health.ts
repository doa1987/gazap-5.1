import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

void join; void dirname; void fileURLToPath;

export interface BotHealthCheck {
  name:    string;
  status:  "ok" | "blocking" | "warning" | "waiting" | "error";
  reason:  string;
  value?:  string;
  eta?:    string;
}

export interface BotHealthStatus {
  overall:    "trading" | "waiting" | "blocked" | "error";
  summary:    string;
  checks:     BotHealthCheck[];
  lastScanAt: number | null;
  updatedAt:  number;
  side:       "live" | "shadow";
}

let _liveHealth:   BotHealthStatus = makeDefault("live");
let _shadowHealth: BotHealthStatus = makeDefault("shadow");

function makeDefault(side: "live" | "shadow"): BotHealthStatus {
  return {
    overall: "waiting", summary: "Başlatılıyor...",
    checks: [], lastScanAt: null, updatedAt: Date.now(), side,
  };
}

export function updateBotHealth(side: "live" | "shadow", checks: BotHealthCheck[]): void {
  const blocking = checks.filter(c => c.status === "blocking" || c.status === "error");
  const waiting  = checks.filter(c => c.status === "waiting");

  const overall: BotHealthStatus["overall"] =
    blocking.length > 0 ? "blocked" :
    waiting.length  > 0 ? "waiting" : "trading";

  let summary = "";
  if (overall === "trading") {
    summary = "✅ İşlem yapıyor";
  } else if (blocking.length > 0) {
    summary = `🚫 ${blocking[0]!.name}: ${blocking[0]!.reason}`;
  } else if (waiting.length > 0) {
    summary = `⏳ ${waiting[0]!.name}: ${waiting[0]!.reason}`;
  }

  const status: BotHealthStatus = {
    overall, summary, checks,
    lastScanAt: Date.now(),
    updatedAt:  Date.now(),
    side,
  };

  if (side === "live") _liveHealth   = status;
  else                 _shadowHealth = status;
}

export function getBotHealth(side: "live" | "shadow"): BotHealthStatus {
  return side === "live" ? { ..._liveHealth } : { ..._shadowHealth };
}

export function getBotHealthBoth(): { live: BotHealthStatus; shadow: BotHealthStatus } {
  return { live: { ..._liveHealth }, shadow: { ..._shadowHealth } };
}
