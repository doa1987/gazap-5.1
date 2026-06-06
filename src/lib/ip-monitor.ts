// Monitors the server's public IP every 5 minutes.
// If it changes, sends a Telegram + email alert immediately.

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { logger } from "./logger";
import { sendAlert } from "./notifier";

const CHECK_INTERVAL_MS = 5 * 60_000;
const DATA_DIR  = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const IP_FILE   = join(DATA_DIR, "last-ip.txt");

// Multiple fallback services so a single outage doesn't cause false alerts
const IP_SOURCES = [
  "https://api.ipify.org?format=json",
  "https://ifconfig.me/ip",
  "https://api4.my-ip.io/v2/ip.json",
];

async function fetchPublicIp(): Promise<string | null> {
  for (const url of IP_SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6_000) });
      if (!res.ok) continue;
      const text = await res.text();
      // Try to parse JSON (ipify, my-ip.io), otherwise treat raw text as IP
      try {
        const json = JSON.parse(text) as Record<string, string>;
        const ip = json["ip"] ?? json["IP"] ?? json["ipAddress"];
        if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
      } catch {
        const ip = text.trim();
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
      }
    } catch {
      // Try next source
    }
  }
  return null;
}

function loadStoredIp(): string | null {
  try { return readFileSync(IP_FILE, "utf8").trim() || null; }
  catch { return null; }
}

function saveIp(ip: string): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(IP_FILE, ip);
  } catch (err) {
    logger.warn({ err }, "Could not save IP to disk");
  }
}

async function check(): Promise<void> {
  const current = await fetchPublicIp();
  if (!current) {
    logger.warn("IP monitor: could not fetch public IP from any source");
    return;
  }

  const stored = loadStoredIp();

  if (!stored) {
    // First run — just save, no alert
    saveIp(current);
    logger.info({ ip: current }, "IP monitor: initial IP recorded");
    return;
  }

  if (current !== stored) {
    logger.warn({ oldIp: stored, newIp: current }, "IP monitor: public IP changed — sending alert");
    saveIp(current);
    void sendAlert(
      "🚨 Sunucu IP'si Değişti!",
      `Eski IP: ${stored}\nYeni IP: ${current}\n\nBinance API → IP Whitelist güncellemeniz gerekiyor!\nAksi takdirde bot işlem yapamaz.`
    );
  }
}

export function startIpMonitor(): void {
  // Run immediately on startup, then every 5 minutes
  void check();
  setInterval(() => { void check(); }, CHECK_INTERVAL_MS);
  logger.info({ intervalMs: CHECK_INTERVAL_MS }, "IP monitor started");
}
