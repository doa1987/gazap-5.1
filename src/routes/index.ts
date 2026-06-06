import { Router, type IRouter } from "express";
import path from "path";
import { fileURLToPath } from "url";
import { readFileSync, existsSync } from "fs";
import healthRouter from "./health";
import tradingRouter from "./trading";
import autotradeRouter from "./autotrade";
import performanceRouter from "./performance";
import smokeTestRouter from "./smoke-test";
import simpleBotRouter from "./simple-bot";
import statsRouter from "./stats";
import strategyRouter from "./strategy";
import adminRouter from "./admin";
import rmseTuneRouter from "./rmse-tune";
import systemRouter from "./system";
import nieRouter from "./nie";

// __dirname = dist/ klasörü (hem Replit hem VPS'te doğru çalışır)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "public");   // dist/../public
const dataDir   = path.join(__dirname, "..", "data");     // dist/../data

const router: IRouter = Router();

router.use(healthRouter);
router.use(tradingRouter);
router.use(autotradeRouter);
router.use(performanceRouter);
router.use(smokeTestRouter);
router.use(simpleBotRouter);
router.use(statsRouter);
router.use(strategyRouter);
router.use(adminRouter);
router.use(rmseTuneRouter);
router.use(systemRouter);
router.use(nieRouter);

router.get("/server-ip", async (req, res) => {
  try {
    const r = await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(5000) });
    const data = await r.json() as { ip: string };
    res.json({ ip: data.ip });
  } catch {
    res.status(500).json({ error: "Could not determine server IP" });
  }
});

router.get("/version", (_req, res) => {
  try {
    const snapshotFile = path.join(dataDir, "source-snapshot.json");
    const builtAt = existsSync(snapshotFile)
      ? (JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, string>)["_builtAt"] ?? "bilinmiyor"
      : "bilinmiyor";
    res.json({ status: "ok", builtAt, uptime: Math.floor(process.uptime()) + "s", deployMarker: "DEPLOY_MARKER_20260601" });
  } catch {
    res.json({ status: "ok", builtAt: "okunamadı", uptime: Math.floor(process.uptime()) + "s", deployMarker: "DEPLOY_MARKER_20260601" });
  }
});

router.get("/download-bot", (_req, res) => {
  res.download(path.join(dataDir, "trading-bot.tar.gz"), "trading-bot.tar.gz");
});

router.get("/download-update", (_req, res) => {
  res.download(path.join(dataDir, "vps-update.tar.gz"), "vps-update.tar.gz");
});

router.get("/checksum", (_req, res) => {
  try {
    const hash = readFileSync(path.join(dataDir, "vps-update.sha256"), "utf8").trim();
    res.json({ sha256: hash });
  } catch {
    res.status(404).json({ error: "Checksum not found" });
  }
});

// restore.sh — self-updating bootstrap script
router.get("/restore", (_req, res) => {
  try {
    const script = readFileSync(path.join(publicDir, "restore.sh"), "utf8");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(script);
  } catch {
    res.status(404).send("# restore.sh not found");
  }
});

// setup-https.sh
router.get("/setup-https", (_req, res) => {
  try {
    const script = readFileSync(path.join(publicDir, "setup-https.sh"), "utf8");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(script);
  } catch {
    res.status(404).send("# setup-https.sh not found");
  }
});

// ── Kaynak kod context (AI hata ayıklama için) ─────────────────────────────
router.get("/code-context", (_req, res) => {
  const snapshotFile = path.join(dataDir, "source-snapshot.json");
  if (!existsSync(snapshotFile)) {
    res.status(404).json({ error: "Kaynak snapshot bulunamadı — önce build alın" });
    return;
  }
  try {
    const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, string>;
    const builtAt  = snapshot["_builtAt"] ?? "bilinmiyor";

    // Düz metin olarak döndür — AI'a kopyalamak için ideal
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    let output = `# KriptoBot — Kaynak Kod Snapshot\n`;
    output    += `# Build tarihi: ${builtAt}\n`;
    output    += `# Toplam dosya: ${Object.keys(snapshot).filter(k => k !== "_builtAt").length}\n\n`;

    for (const [file, content] of Object.entries(snapshot)) {
      if (file === "_builtAt") continue;
      output += `${"=".repeat(80)}\n`;
      output += `## FILE: ${file}\n`;
      output += `${"=".repeat(80)}\n`;
      output += content + "\n\n";
    }
    res.send(output);
  } catch {
    res.status(500).json({ error: "Snapshot okunamadı" });
  }
});

// ── Coin ID mapping for Coingecko fallback ─────────────────────────────────
const COINGECKO_ID: Record<string, string> = {
  BTC: "bitcoin", XRP: "ripple", ETH: "ethereum", SOL: "solana",
  BNB: "binancecoin", DOGE: "dogecoin", LINK: "chainlink", NEAR: "near",
};

// ── Binance kline proxy — falls back to Coingecko if Binance is geo-blocked ─
router.get("/klines", async (req, res) => {
  const symbol   = (typeof req.query["symbol"]   === "string" ? req.query["symbol"]   : "BTCUSDT").toUpperCase();
  const interval = typeof req.query["interval"]  === "string" ? req.query["interval"]  : "1h";
  const limit    = Number(typeof req.query["limit"] === "string" ? req.query["limit"] : "24") || 24;

  // 1️⃣ Try Binance
  try {
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const raw = await r.json() as unknown[][];
      const candles = raw.map(k => ({
        time:  k[0] as number,
        open:  parseFloat(k[1] as string),
        high:  parseFloat(k[2] as string),
        low:   parseFloat(k[3] as string),
        close: parseFloat(k[4] as string),
        vol:   parseFloat(k[5] as string),
      }));
      res.json(candles); return;
    }
  } catch { /* fall through to Coingecko */ }

  // 2️⃣ Fallback: Coingecko market_chart (hourly, last 2 days → slice last 24 points)
  const base = symbol.replace(/USDT$/, "");
  const coinId = COINGECKO_ID[base];
  if (!coinId) { res.status(400).json({ error: `Unknown coin: ${base}` }); return; }
  try {
    const cgUrl = `https://api.coingecko.com/api/v3/coins/${coinId}/market_chart?vs_currency=usd&days=2&interval=hourly`;
    const r2 = await fetch(cgUrl, { signal: AbortSignal.timeout(8000) });
    if (!r2.ok) { res.status(502).json({ error: "klines unavailable" }); return; }
    const body = await r2.json() as { prices: [number, number][] };
    const pts = body.prices.slice(-limit);
    const candles = pts.map(([ts, price]) => ({
      time: ts, open: price, high: price, low: price, close: price, vol: 0,
    }));
    res.json(candles);
  } catch (err) {
    req.log.warn({ err }, "klines fallback (coingecko) failed");
    res.status(500).json({ error: "klines fetch failed" });
  }
});

export default router;
