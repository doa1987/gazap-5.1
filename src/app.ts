import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import pinoHttp from "pino-http";
import { rateLimit } from "express-rate-limit";
import router from "./routes";
import assistantRouter from "./routes/assistant.js";
import { logger } from "./lib/logger";
import { startAutoTuning } from "./lib/auto-tuning-engine";
import { startOrchestrator, registerChaosTimeoutCallback, getOrchestratorState } from "./lib/orchestrator";
import { startApexEngine, getApexState } from "./lib/apex-engine";
import { startGazap } from "./lib/gazap-engine";
import { startMLBridge } from "./lib/ml-data-bridge.js";
import { startShadowCoinAdvisor } from "./lib/shadow-coin-advisor";
import { startRMSE3 } from "./lib/rmse-engine";
import { emergencyCloseAll, activateShadowScan } from "./lib/autotrade-engine";
import { emergencyCloseAllSimpleBot } from "./lib/simple-bot";
import { initNarrativeEngine } from "./lib/narrative-engine";
import { startNewsCollector } from "./lib/news-collector";
import { initHIL } from "./lib/hil-engine";
import { initNIE } from "./lib/nie-engine";
import { sendAlert } from "./lib/notifier";
import { getAllPerformance } from "./lib/strategy-performance";

// ── WAF — path traversal, null-byte, scanner koruması ──────────────────────
const SCANNER_PATHS = ["/wp-", "/phpinfo", "/.env", "/shell", "/etc/passwd",
  "/cgi-bin", "/.git", "/xmlrpc", "/phpmyadmin", "/actuator", "/console"];
const TRAVERSAL_RE  = /(\.\.|%2e%2e|%252e|%c0%ae|0x2e|\0|%00)/i;

function waf(req: Request, res: Response, next: NextFunction): void {
  const url = req.url;
  if (TRAVERSAL_RE.test(url)) { res.status(400).end(); return; }
  if (SCANNER_PATHS.some(p => url.toLowerCase().startsWith(p))) { res.status(404).end(); return; }
  // Oversized headers (header injection attempt)
  const totalHeaderSize = req.rawHeaders.reduce((n, h) => n + h.length, 0);
  if (totalHeaderSize > 8192) { res.status(431).end(); return; }
  next();
}

const app: Express = express();
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(waf);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Rate limiting — brute-force / scanner koruması ─────────────────────────
const apiLimiter = rateLimit({
  windowMs: 60_000,          // 1 dakika
  max: 120,                  // IP başına max 120 istek/dk
  standardHeaders: "draft-8",
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Çok fazla istek" },
  skip: (req) => req.ip === "127.0.0.1" || req.ip === "::1",
});
const strictLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,                   // hassas endpoint'ler için daha kısıtlı
  standardHeaders: "draft-8",
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: "Çok fazla istek" },
  skip: (req) => req.ip === "127.0.0.1" || req.ip === "::1",
});
// iOS Safari cache fix — JSON yanıtları asla cache'leme (Android/iOS arasında stale data sorunu)
// Also handle /trading-dashboard/api/... prefix used by frontend on VPS (no reverse proxy)
const apiPrefixes = ["/api", "/trading-dashboard/api"];
app.use(apiPrefixes, (_req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});
app.use(apiPrefixes, apiLimiter);
app.use(["/api/autotrade/dca", "/trading-dashboard/api/autotrade/dca"], strictLimiter);
app.use(["/api/autotrade/status", "/trading-dashboard/api/autotrade/status"], strictLimiter);

app.use(apiPrefixes, router);

app.use(["/api/assistant", "/trading-dashboard/api/assistant"], assistantRouter);

// ── Günlük 23:00 UTC Telegram Raporu ───────────────────────────────────────
async function sendDailyReport(): Promise<void> {
  try {
    const perf  = getAllPerformance();
    const orch  = getOrchestratorState();
    const scenario = orch.lastDecision?.scenario ?? "—";

    // Shadow modların özeti
    const modeLines: string[] = [];
    let totalTrades = 0, totalWins = 0, totalPnl = 0;
    for (const [modeName, data] of Object.entries(perf.modes)) {
      const sh = data.shadow;
      if (sh.trades === 0) continue;
      totalTrades += sh.trades;
      totalWins   += sh.wins;
      totalPnl    += sh.totalPnl;
      modeLines.push(`  ${modeName}: ${sh.wins}K/${sh.trades - sh.wins}Z | PnL:${sh.totalPnl >= 0 ? "+" : ""}${sh.totalPnl.toFixed(3)}`);
    }
    const winRate = totalTrades > 0 ? ((totalWins / totalTrades) * 100).toFixed(0) : "—";
    const pnlStr  = totalPnl >= 0 ? `+${totalPnl.toFixed(3)}` : totalPnl.toFixed(3);

    const lines = [
      `📊 Günlük Shadow Raporu`,
      `Rejim: ${scenario} | Saat: 23:00 UTC`,
      ``,
      `Toplam: ${totalTrades} işlem | %${winRate} kazanma | PnL: ${pnlStr}`,
    ];
    if (modeLines.length) {
      lines.push(``, `Mod bazlı (shadow):`, ...modeLines);
    }
    if (perf.adaptationLog?.length) {
      const recent = perf.adaptationLog.slice(0, 3);
      lines.push(``, `Son adaptasyonlar:`, ...recent.map(a => `  ${a.from}→${a.to}: ${a.reason}`));
    }

    await sendAlert("📅 Günlük Rapor", lines.join("\n"));
    logger.info({ totalTrades, winRate, totalPnl }, "Günlük rapor Telegram'a gönderildi");
  } catch (err) {
    logger.warn({ err }, "Günlük rapor gönderilemedi");
  }
}

let _lastDailyReportDate = "";
setInterval(() => {
  const now = new Date();
  if (now.getUTCHours() !== 23 || now.getUTCMinutes() > 1) return;
  const today = now.toISOString().slice(0, 10);
  if (_lastDailyReportDate === today) return;
  _lastDailyReportDate = today;
  void sendDailyReport();
}, 60_000);

// Narrative v4 — haber hafızası ve shadow portfolio
initNIE();
initNarrativeEngine();
startNewsCollector();
initHIL();
logger.info("Narrative v4 engine started (30min collection cycle)");

// Start background services
startAutoTuning();
logger.info("Auto-tuning engine scheduled (runs every 24h)");
startRMSE3();
logger.info("RMSE 3.0 engine started (6 personalities, 15min tick)");
startOrchestrator();
startShadowCoinAdvisor();

// APEX çalışıyorsa timer'ı başlat (state dosyasından restore edilir)
if (getApexState().active) {
  startApexEngine();
  logger.info("APEX engine resumed from saved state");
}

// GAZAP kapalı çevrim oto-tune motoru
startGazap();
logger.info("GAZAP engine started");

// ML Data Bridge — coin ranking, Kelly, yasaklı kombinasyonlar
startMLBridge();
logger.info("ML Bridge started");

// pm2 restart sonrası shadow-only scan loop'u garantile.
// activateShadowScan() içinde live engine çalışıyorsa erken çıkış yapıyor — güvenli.
setTimeout(() => {
  logger.info("Startup: shadow scan loop kontrol ediliyor");
  activateShadowScan();
}, 8_000);

// CHAOS timeout → tüm pozisyonları kapat (auto + RMSE)
registerChaosTimeoutCallback(async () => {
  await Promise.allSettled([
    emergencyCloseAll(),
    emergencyCloseAllSimpleBot(),
  ]);
  logger.warn("CHAOS timeout callback: tüm pozisyonlar kapatıldı");
});

// Serve dashboard static files when running on VPS (outside Replit proxy)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dashboardDist = path.join(__dirname, "..", "public");
// Redirect bare root to the dashboard base path BEFORE static middleware
app.get("/", (_req, res) => { res.redirect(302, "/trading-dashboard/"); });
// index.html — hiçbir zaman cache'leme (güncellemeler anında yansısın)
app.get(["/trading-dashboard/", "/trading-dashboard/index.html"], (_req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.sendFile(path.join(dashboardDist, "index.html"));
});
// Hashed assets (JS/CSS) — uzun süreli cache OK, isim hash içeriyor
app.use("/trading-dashboard", express.static(dashboardDist, {
  maxAge: "1y",
  immutable: true,
  index: false,
}));
// SPA fallback — tüm bilinmeyen path'ler index.html'e
app.get("/trading-dashboard/{*splat}", (_req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.sendFile(path.join(dashboardDist, "index.html"));
});

// ── Global error handler ───────────────────────────────────────────────────
// Catches URIError from serve-static (malformed/path-traversal URLs) and any
// other synchronous middleware errors — prevents Express 5 from crashing.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof URIError) {
    res.status(400).end();
    return;
  }
  logger.error({ err }, "Unhandled middleware error");
  res.status(500).end();
});

export default app;
