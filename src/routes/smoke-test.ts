import { Router } from "express";
import * as ccxt from "ccxt";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { logger } from "../lib/logger";

const router = Router();

interface HealthState {
  deploy:    string;
  timestamp: string;
  health:    "OK" | "FAIL";
  api:       "OK" | "FAIL";
  exchange:  "OK" | "FAIL" | "SKIP";
  telegram:  "OK" | "FAIL" | "SKIP";
  errors:    string[];
}

async function runSmokeTest(): Promise<HealthState> {
  const errors: string[] = [];
  const deploy = process.env["DEPLOY_VERSION"] ?? "unknown";
  const state: HealthState = {
    deploy,
    timestamp: new Date().toISOString(),
    health:   "OK",
    api:      "OK",
    exchange: "SKIP",
    telegram: "SKIP",
    errors,
  };

  // ── Exchange bağlantısı ──────────────────────────────────────────────────
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (apiKey && secret) {
    try {
      const exchangeId = (process.env["EXCHANGE_ID"] ?? "binance") as keyof typeof ccxt;
      const ExchangeClass = ccxt[exchangeId] as new (cfg: object) => ccxt.Exchange;
      const ex = new ExchangeClass({
        apiKey, secret,
        options: { defaultType: "spot", adjustForTimeDifference: true },
        timeout: 10_000,
      });
      await ex.fetchTicker("BTC/USDT");
      state.exchange = "OK";
    } catch (err) {
      state.exchange = "FAIL";
      errors.push(`exchange: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Telegram token ──────────────────────────────────────────────────────
  const tgToken = process.env["TELEGRAM_TOKEN"];
  if (tgToken) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${tgToken}/getMe`, {
        signal: AbortSignal.timeout(8_000),
      });
      state.telegram = r.ok ? "OK" : "FAIL";
      if (!r.ok) errors.push(`telegram: HTTP ${r.status}`);
    } catch (err) {
      state.telegram = "FAIL";
      errors.push(`telegram: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  state.health = errors.length === 0 ? "OK" : "FAIL";

  // ── Health state dosyasına yaz ──────────────────────────────────────────
  try {
    const dataDir = join(process.cwd(), "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "health-state.json"), JSON.stringify(state, null, 2));
  } catch (err) {
    logger.warn({ err }, "health-state.json yazılamadı");
  }

  return state;
}

// POST /api/smoke-test — deploy sonrası doğrulama
router.post("/smoke-test", async (req, res) => {
  try {
    const result = await runSmokeTest();
    const status = result.health === "OK" ? 200 : 503;
    res.status(status).json(result);
  } catch (err) {
    req.log.error({ err }, "Smoke test çalıştırılamadı");
    res.status(500).json({ health: "FAIL", errors: [String(err)] });
  }
});

// GET /api/health-state — son smoke test sonucunu döndür
router.get("/health-state", (_req, res) => {
  try {
    const { readFileSync } = require("fs") as typeof import("fs");
    const raw = readFileSync(join(process.cwd(), "data", "health-state.json"), "utf8");
    res.json(JSON.parse(raw) as unknown);
  } catch {
    res.status(404).json({ error: "Henüz smoke test çalıştırılmadı" });
  }
});

export { runSmokeTest };
export default router;
