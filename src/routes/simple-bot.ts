import { Router } from "express";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import {
  startShadowBot, stopShadowBot, getShadowBotState,
  setShadowInitialBalance, getShadowTrades, getShadowStats, resetShadowBot,
} from "../lib/shadow-bot.js";
import { activateShadowScan, deactivateShadowScan } from "../lib/autotrade-engine.js";
import {
  getSimpleBotState,
  startSimpleBot,
  stopSimpleBot,
  updateSimpleBotConfig,
  resetCoinPosition,
  resetCircuitBreaker,
  resumeCoin,
  syncPositionsFromWallet,
  setPosition,
  forceCheck,
  forceSellCoin,
  walletSellCoin,
  fixDustPositions,
  emergencyCloseAllSimpleBot,
  getSimpleBotStats,
  holdLockDiag,
  getDecisionTrace,
  diagnose,
  fetchBinanceLiveTrades,
  fetchBinanceTradesBySymbol,
  // ── Yeni: dinamik coin yönetimi + orchestrator ──────────────────────────
  addCoin,
  removeCoin,
  listCoins,
  changeRole,
  pauseCoinByGovernor,
  resumeCoinByGovernor,
  smartRemoveCoin,
  getDustQueue,
  getOrchestratorStatus,
  getWalletBalances,
  getBinancePnlAudit,
  triggerDustConvertNow,
  convertDustToBnbManual,
  forceBuyCoin,
  getCoinModeMap,
  getDynamicSlotState,
  setDynamicSlotEnabled,
  getHumanBehaviorState,
  setHumanBehavior,
  importBinanceTradesAsClosedTrades,
} from "../lib/simple-bot";
import { setWeeklyTarget, getLossDiagnosis, getPnlAudit, resetStats, getTrades, getStatsResetAt, getCoinStats } from "../lib/trade-stats";
import { sendTelegram, isTelegramEnabled } from "../lib/notifier.js";
import { updateMLBridge } from "../lib/ml-data-bridge.js";
import { recordStrategyTrade, resetPerformance, getTotalStrategyTrades } from "../lib/strategy-performance.js";

const _ROUTE_DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");

const router = Router();

// ── Portföy Yapılandırma (Ana Para) ───────────────────────────────────────────
const PORTFOLIO_CFG_PATH = join(process.cwd(), "data", "portfolio-config.json");

interface PortfolioConfig {
  manualPrincipal: number;
  principalNote:   string;
  updatedAt:       number;
}
function loadPortfolioCfg(): PortfolioConfig {
  try {
    if (existsSync(PORTFOLIO_CFG_PATH)) {
      return JSON.parse(readFileSync(PORTFOLIO_CFG_PATH, "utf-8")) as PortfolioConfig;
    }
  } catch { /* dosya yok */ }
  return { manualPrincipal: 0, principalNote: "", updatedAt: 0 };
}
function savePortfolioCfg(cfg: PortfolioConfig): void {
  writeFileSync(PORTFOLIO_CFG_PATH, JSON.stringify(cfg, null, 2), "utf-8");
}

// ── Manuel Yatırım Kayıtları ───────────────────────────────────────────────────
const PORTFOLIO_DEPOSITS_PATH = join(process.cwd(), "data", "portfolio-deposits.json");

interface ManualDeposit {
  id:        string;
  date:      number;    // timestamp ms (gün başı UTC)
  asset:     string;    // BTC, USDT, GBP, vb.
  amount:    number;
  priceUsdt: number;    // o tarihteki 1 birim USDT fiyatı
  totalUsdt: number;    // amount * priceUsdt
  note:      string;
}
function loadManualDeposits(): ManualDeposit[] {
  try {
    if (existsSync(PORTFOLIO_DEPOSITS_PATH))
      return JSON.parse(readFileSync(PORTFOLIO_DEPOSITS_PATH, "utf-8")) as ManualDeposit[];
  } catch { /* dosya yok */ }
  return [];
}
function saveManualDeposits(deps: ManualDeposit[]): void {
  writeFileSync(PORTFOLIO_DEPOSITS_PATH, JSON.stringify(deps, null, 2), "utf-8");
}

// ── Bot kontrolü ──────────────────────────────────────────────────────────────
router.get("/simple-bot/state", (_req, res) => {
  res.json(getSimpleBotState());
});

router.post("/simple-bot/start", (_req, res) => {
  startSimpleBot();
  res.json(getSimpleBotState());
});

router.post("/simple-bot/stop", (_req, res) => {
  stopSimpleBot();
  res.json(getSimpleBotState());
});

// ── Config güncelle ───────────────────────────────────────────────────────────
// Tüm CoinKey string kabul eder (dinamik liste için sabit liste kaldırıldı)
router.patch("/simple-bot/config", (req, res) => {
  const body = req.body as {
    tradeSlotUsdt?:         number;
    stopLossPct?:           number;
    holdThreshPct?:         number;
    takeProfitPct?:         number;
    autoProfitTarget?:      boolean;
    pausedCoins?:           string[];
    boostMode?:             boolean;
    trendRotation?:         boolean;
    cooldownSec?:           number;
    nightMode?:             boolean;
    maxDailyTrades?:        number;
    spreadCheckEnabled?:    boolean;
    marketCrashProtection?: boolean;
    coinTp1Enabled?:        boolean;
    coinTp1?:               Record<string, number>;
    lotMode?:               "auto" | "manual";
    manualLotUsdt?:         number;
    shadowSizeV23?:         boolean;
    circuitBreaker?: {
      enabled?:         boolean;
      drawdownPct?:     number;
      cooldownMinutes?: number;
    };
  };

  updateSimpleBotConfig({
    tradeSlotUsdt:         body.tradeSlotUsdt,
    stopLossPct:           body.stopLossPct,
    holdThreshPct:         body.holdThreshPct,
    takeProfitPct:         body.takeProfitPct,
    autoProfitTarget:      body.autoProfitTarget,
    pausedCoins:           Array.isArray(body.pausedCoins) ? body.pausedCoins : undefined,
    boostMode:             typeof body.boostMode    === "boolean" ? body.boostMode    : undefined,
    trendRotation:         typeof body.trendRotation === "boolean" ? body.trendRotation : undefined,
    cooldownSec:           typeof body.cooldownSec  === "number"  ? body.cooldownSec  : undefined,
    nightMode:             typeof body.nightMode    === "boolean" ? body.nightMode    : undefined,
    maxDailyTrades:        typeof body.maxDailyTrades === "number" ? body.maxDailyTrades : undefined,
    spreadCheckEnabled:    typeof body.spreadCheckEnabled    === "boolean" ? body.spreadCheckEnabled    : undefined,
    marketCrashProtection: typeof body.marketCrashProtection === "boolean" ? body.marketCrashProtection : undefined,
    coinTp1Enabled:        typeof body.coinTp1Enabled === "boolean" ? body.coinTp1Enabled : undefined,
    coinTp1:               body.coinTp1,
    lotMode:               body.lotMode,
    manualLotUsdt:         typeof body.manualLotUsdt === "number" ? body.manualLotUsdt : undefined,
    shadowSizeV23:         typeof body.shadowSizeV23 === "boolean" ? body.shadowSizeV23 : undefined,
    circuitBreaker:        body.circuitBreaker as { enabled: boolean; drawdownPct: number; cooldownMinutes: number } | undefined,
  });

  res.json(getSimpleBotState());
});

// ── Pozisyon yönetimi ─────────────────────────────────────────────────────────
// Dinamik: artık coin listesi sabit değil, tüm string coinler kabul edilir
router.post("/simple-bot/reset-position", (req, res) => {
  const { coin } = req.body as { coin?: string };
  resetCoinPosition(coin ?? "ALL");
  res.json(getSimpleBotState());
});

router.post("/simple-bot/force-check", (_req, res) => {
  forceCheck();
  res.json({ ok: true, status: getSimpleBotState().status });
});

router.post("/simple-bot/resume-coin", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) {
    res.status(400).json({ error: "coin gerekli (veya ALL)" });
    return;
  }
  resumeCoin(coin);
  res.json({ ok: true, status: getSimpleBotState().status });
});

router.post("/simple-bot/sync-positions", async (_req, res) => {
  try {
    const result = await syncPositionsFromWallet();
    res.json({ ok: true, result, state: getSimpleBotState() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// Manuel pozisyon ayarla — dinamik coin listesi destekli
router.post("/simple-bot/set-position", (req, res) => {
  const { coin, qty, avgEntry } = req.body as { coin?: string; qty?: number; avgEntry?: number };
  if (!coin || qty == null || avgEntry == null) {
    res.status(400).json({ error: "coin, qty ve avgEntry gerekli" });
    return;
  }
  setPosition(coin, qty, avgEntry);
  res.json(getSimpleBotState());
});

// Manuel satış — tüm coinler desteklenir (slave dahil)
router.post("/simple-bot/force-sell", async (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) {
    res.status(400).json({ error: "coin gerekli" });
    return;
  }
  const stateResult = await forceSellCoin(coin);
  if (stateResult.ok) {
    res.json({ ...stateResult, state: getSimpleBotState() });
    return;
  }
  // Fallback: Binance cüzdanından direkt sat
  const walletResult = await walletSellCoin(coin);
  res.json({ ...walletResult, fallback: "wallet", state: getSimpleBotState() });
});

// Cüzdan satışı — tüm coinler desteklenir
// Manuel alım — per-coin buy (slot büyüklüğü kadar)
router.post("/simple-bot/force-buy", async (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ error: "coin gerekli" }); return; }
  try {
    const result = await forceBuyCoin(coin);
    res.json({ ...result, state: getSimpleBotState() });
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

// Per-coin strateji modu haritası
router.get("/simple-bot/coin-mode", (_req, res) => {
  res.json({ coinMode: getCoinModeMap() });
});

// Per-coin istatistik özeti
router.get("/simple-bot/coin-stats", (_req, res) => {
  const coin = (typeof _req.query["coin"] === "string" ? _req.query["coin"] : undefined);
  res.json(getCoinStats(coin));
});

router.post("/simple-bot/wallet-sell", async (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) {
    res.status(400).json({ error: "coin gerekli" });
    return;
  }
  try {
    const result = await walletSellCoin(coin);
    res.json({ ...result, state: getSimpleBotState() });
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

router.post("/simple-bot/emergency-close-all", async (_req, res) => {
  try {
    const result = await emergencyCloseAllSimpleBot();
    res.json({ ok: true, ...result, state: getSimpleBotState() });
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

router.post("/simple-bot/fix-dust", async (_req, res) => {
  try {
    const result = await fixDustPositions();
    res.json({ ok: true, ...result, state: getSimpleBotState() });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

router.post("/simple-bot/circuit-breaker-reset", (_req, res) => {
  resetCircuitBreaker();
  res.json({ ok: true, state: getSimpleBotState() });
});

// ── İstatistikler ─────────────────────────────────────────────────────────────
router.get("/simple-bot/stats", (_req, res) => {
  res.json(getSimpleBotStats());
});

router.patch("/simple-bot/stats/weekly-target", (req, res) => {
  const { target } = req.body as { target?: number };
  if (typeof target === "number" && target >= 0) setWeeklyTarget(target);
  res.json(getSimpleBotStats());
});

router.get("/simple-bot/hold-lock-diag", async (_req, res) => {
  try { res.json(await holdLockDiag()); }
  catch (err) { res.status(500).json({ error: String(err) }); }
});

router.get("/simple-bot/decision-trace", (_req, res) => {
  res.json(getDecisionTrace());
});

router.get("/simple-bot/diagnostic", async (_req, res) => {
  try { res.json(await diagnose()); }
  catch (err) { res.status(500).json({ error: String(err) }); }
});

router.get("/simple-bot/loss-diagnosis", (req, res) => {
  const days = Math.min(365, Math.max(1, parseInt(String(req.query["days"] ?? "30"), 10) || 30));
  res.json(getLossDiagnosis(days));
});

router.get("/simple-bot/pnl-audit", (_req, res) => {
  const audit  = getPnlAudit();
  const state  = getSimpleBotState();
  let openPositionValue = 0;
  for (const cs of Object.values(state.coins as Record<string, { close: number; position: { qty: number } }>)) {
    if (cs.position.qty > 0.000001) openPositionValue += cs.position.qty * cs.close;
  }
  openPositionValue = Math.round(openPositionValue * 100) / 100;
  const truePnl = Math.round((audit.totalSellProceeds + openPositionValue - audit.totalBuyCost) * 100) / 100;
  res.json({ ...audit, openPositionValue, truePnl });
});

router.get("/simple-bot/trade-history", (_req, res) => {
  try { res.json(getTrades()); }
  catch (err) { res.status(500).json({ error: String(err) }); }
});

// Dust → BNB anında tetikle (otomatik scheduler tetikle)
router.post("/simple-bot/dust-convert-now", async (_req, res) => {
  try {
    const result = await triggerDustConvertNow();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

// Manuel "BNB'ye Çevir" — detaylı sonuç
router.post("/simple-bot/convert-dust-bnb", async (_req, res) => {
  try {
    const result = await convertDustToBnbManual();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

// ── Shadow Bot ────────────────────────────────────────────────────────────────
router.get("/shadow-bot/state",  (_req, res) => res.json(getShadowBotState()));
router.get("/shadow-bot/trades", (_req, res) => res.json(getShadowTrades()));
router.get("/shadow-bot/stats",  (_req, res) => res.json(getShadowStats()));

router.post("/shadow-bot/start", (req, res) => {
  const body = (req.body as { initialUsdt?: number } | undefined) ?? {};
  const { initialUsdt } = body;
  setShadowInitialBalance(initialUsdt ?? 5000);
  startShadowBot();
  activateShadowScan();   // live bot kapalıysa bağımsız scan döngüsünü başlat
  res.json({ ok: true, state: getShadowBotState() });
});
router.post("/shadow-bot/stop",  (_req, res) => {
  stopShadowBot();
  deactivateShadowScan(); // shadow-only scan döngüsünü durdur
  res.json({ ok: true, state: getShadowBotState() });
});
router.post("/shadow-bot/reset", (_req, res) => {
  resetShadowBot();
  deactivateShadowScan();
  res.json({ ok: true, state: getShadowBotState() });
});

// Binance gerçek PnL audit (myTrades FIFO)
router.get("/simple-bot/binance-pnl", async (req, res) => {
  const days = Math.min(90, Math.max(1, parseInt(String(req.query["days"] ?? "30"), 10) || 30));
  try {
    const audit = await getBinancePnlAudit(days);
    res.json(audit);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// Binance işlem geçmişi — tek sembol + zaman aralığı destekli
router.get("/simple-bot/binance-trades", async (req, res) => {
  try {
    const symbol    = typeof req.query["symbol"]    === "string" ? req.query["symbol"]    : null;
    const startTime = typeof req.query["startTime"] === "string" ? parseInt(req.query["startTime"], 10) : null;
    const endTime   = typeof req.query["endTime"]   === "string" ? parseInt(req.query["endTime"],   10) : null;

    if (symbol) {
      const trades = await fetchBinanceTradesBySymbol(symbol, startTime, endTime);
      res.json(trades);
    } else {
      const trades = await fetchBinanceLiveTrades(80);
      res.json({ trades });
    }
  } catch (err) {
    res.status(500).json({ error: String(err), trades: [] });
  }
});

// Bot karar izi — TDE buffer
router.get("/simple-bot/decision-trace", (_req, res) => {
  res.json(getDecisionTrace());
});

router.post("/simple-bot/stats-reset", (_req, res) => {
  resetStats();
  res.json({ ok: true, resetAt: Date.now() });
});

router.get("/simple-bot/stats-reset-at", (_req, res) => {
  res.json({ resetAt: getStatsResetAt() });
});

// ── Dinamik Coin Yönetimi ─────────────────────────────────────────────────────

/**
 * GET /api/simple-bot/coins
 * Aktif coin listesini döner
 */
router.get("/simple-bot/coins", (_req, res) => {
  res.json({ ok: true, coins: listCoins() });
});

/**
 * POST /api/simple-bot/coins/add
 * Body: { ticker: "AVAX", role?: "master" | "slave" }
 * Binance'da validate eder, ekler
 */
router.post("/simple-bot/coins/add", async (req, res) => {
  const { ticker, role } = req.body as { ticker?: string; role?: "master" | "slave" };
  if (!ticker || typeof ticker !== "string" || ticker.trim().length < 2) {
    res.status(400).json({ ok: false, message: "ticker gerekli (ör: AVAX, SOL)" });
    return;
  }
  try {
    const result = await addCoin(ticker.trim(), role ?? "slave");
    if (result.ok) {
      res.json({ ...result, coins: listCoins() });
    } else {
      res.status(400).json(result);
    }
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

/**
 * DELETE /api/simple-bot/coins/:ticker
 * Açık pozisyon varsa silinemez; dust bakiyesi varsa silinemez
 * Query: ?skipDustCheck=1 → dust kontrolünü atla
 */
router.delete("/simple-bot/coins/:ticker", async (req, res) => {
  const ticker = req.params["ticker"];
  if (!ticker) {
    res.status(400).json({ ok: false, message: "ticker gerekli" });
    return;
  }
  const skipDust = req.query["skipDustCheck"] === "1";
  const result = await removeCoin(ticker, { checkDust: !skipDust });
  if (result.ok) {
    res.json({ ...result, coins: listCoins() });
  } else {
    res.status(400).json(result);
  }
});

/**
 * GET /api/simple-bot/dust-queue
 * Dust temizleme kuyruğu
 */
router.get("/simple-bot/dust-queue", (_req, res) => {
  res.json({ ok: true, queue: getDustQueue() });
});

/**
 * PATCH /api/simple-bot/coins/:ticker/role
 * Body: { role: "master" | "slave" }
 */
router.patch("/simple-bot/coins/:ticker/role", (req, res) => {
  const ticker = req.params["ticker"];
  const { role } = req.body as { role?: "master" | "slave" };
  if (!ticker || !role || !["master", "slave"].includes(role)) {
    res.status(400).json({ ok: false, message: "ticker ve role (master|slave) gerekli" });
    return;
  }
  const result = changeRole(ticker, role);
  if (result.ok) {
    res.json({ ...result, coins: listCoins() });
  } else {
    res.status(400).json(result);
  }
});

/**
 * POST /api/simple-bot/coins/:ticker/pause
 * Coin ticaretini duraklat (silmeden)
 */
router.post("/simple-bot/coins/:ticker/pause", (req, res) => {
  const ticker = req.params["ticker"];
  if (!ticker) { res.status(400).json({ ok: false, message: "ticker gerekli" }); return; }
  const result = pauseCoinByGovernor(ticker);
  res.json({ ...result, coins: listCoins() });
});

/**
 * POST /api/simple-bot/coins/:ticker/resume
 * Duraklatılmış coin'i sürdür
 */
router.post("/simple-bot/coins/:ticker/resume", (req, res) => {
  const ticker = req.params["ticker"];
  if (!ticker) { res.status(400).json({ ok: false, message: "ticker gerekli" }); return; }
  const result = resumeCoinByGovernor(ticker);
  res.json({ ...result, coins: listCoins() });
});

// ── Orchestrator ──────────────────────────────────────────────────────────────

/**
 * GET /api/simple-bot/orchestrator
 * Orchestrator durumu: mode, reason, btcDrop1h, stableCheck, resumeAt
 */
router.get("/simple-bot/orchestrator", (_req, res) => {
  res.json({ ok: true, orchestrator: getOrchestratorStatus() });
});

// ── Dinamik Wallet Bakiye ──────────────────────────────────────────────────────

/**
 * GET /api/simple-bot/wallet
 * Binance cüzdanındaki tüm coinlerin bakiyelerini + fiyatlarını döner.
 * Bot coin listesi + USDT + BTC; avgEntry ve hasPosition dahil.
 */
router.get("/simple-bot/wallet", async (_req, res) => {
  try {
    const key = process.env.EXCHANGE_API_KEY ?? "";
    const sec = process.env.EXCHANGE_SECRET  ?? "";

    if (!key || !sec) {
      res.status(200).json({ coins: [], error: "API anahtarları eksik" });
      return;
    }

    const { createHmac } = await import("node:crypto");
    const ts  = Date.now();
    const qs  = `timestamp=${ts}`;
    const sig = createHmac("sha256", sec).update(qs).digest("hex");

    const r = await fetch(
      `https://api.binance.com/api/v3/account?${qs}&signature=${sig}`,
      { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) }
    );

    if (!r.ok) {
      res.status(200).json({ coins: [], error: `Binance hata: ${r.status}` });
      return;
    }

    const account = await r.json() as {
      balances?: Array<{ asset: string; free: string; locked: string }>;
    };

    const balances = account.balances ?? [];

    const botState  = getSimpleBotState();
    const botCoins  = Object.keys(botState.coins);
    const allAssets = Array.from(new Set(["USDT", "BTC", ...botCoins]));

    const nonZero = balances.filter(b => {
      const qty = parseFloat(b.free) + parseFloat(b.locked);
      return qty > 0 && allAssets.includes(b.asset);
    });

    const priceMap: Record<string, number> = { USDT: 1 };

    await Promise.allSettled(
      nonZero
        .filter(b => b.asset !== "USDT")
        .map(async b => {
          try {
            const pr = await fetch(
              `https://api.binance.com/api/v3/ticker/price?symbol=${b.asset}USDT`,
              { signal: AbortSignal.timeout(4_000) }
            );
            if (pr.ok) {
              const pd = await pr.json() as { price: string };
              priceMap[b.asset] = parseFloat(pd.price);
            }
          } catch { /* fiyat alınamazsa atla */ }
        })
    );

    const coins = nonZero.map(b => {
      const qty        = parseFloat(b.free) + parseFloat(b.locked);
      const price      = priceMap[b.asset] ?? 0;
      const valueUsdt  = qty * price;
      const avgEntry   = botState.coins[b.asset]?.position?.avgEntry ?? 0;

      return {
        coin:        b.asset,
        role:        botCoins.includes(b.asset) ? "bot" : "other",
        qty:         Math.round(qty * 1e8) / 1e8,
        price:       Math.round(price * 1e6) / 1e6,
        valueUsdt:   Math.round(valueUsdt * 100) / 100,
        avgEntry:    Math.round(avgEntry * 1e6) / 1e6,
        hasPosition: (botState.coins[b.asset]?.position?.qty ?? 0) > 0.000001,
      };
    })
      .filter(c => c.valueUsdt >= 0.01)
      .sort((a, b) => b.valueUsdt - a.valueUsdt);

    res.json({
      coins,
      total: Math.round(coins.reduce((s, c) => s + c.valueUsdt, 0) * 100) / 100,
    });

  } catch (err) {
    res.status(200).json({ coins: [], error: String(err) });
  }
});

// ── Portföy Özeti — Ana Para vs Mevcut Varlık ─────────────────────────────────
router.post("/simple-bot/portfolio-principal", (req, res) => {
  const { manual, note } = req.body as { manual?: number; note?: string };
  if (typeof manual !== "number" || manual < 0) {
    res.status(400).json({ ok: false, message: "manual değer gerekli (sayı, ≥0)" });
    return;
  }
  const cfg: PortfolioConfig = { manualPrincipal: manual, principalNote: note ?? "", updatedAt: Date.now() };
  savePortfolioCfg(cfg);
  res.json({ ok: true, cfg });
});

// ── Manuel Yatırım Kayıtları CRUD ─────────────────────────────────────────────
router.get("/simple-bot/portfolio-deposits", (_req, res) => {
  const deps  = loadManualDeposits();
  const total = deps.reduce((s, d) => s + d.totalUsdt, 0);
  res.json({ deposits: deps, total: Math.round(total * 100) / 100 });
});

router.post("/simple-bot/portfolio-deposits", (req, res) => {
  const { date, asset, amount, priceUsdt, note } = req.body as {
    date?: number; asset?: string; amount?: number; priceUsdt?: number; note?: string;
  };
  if (!date || !asset || typeof amount !== "number" || typeof priceUsdt !== "number") {
    res.status(400).json({ ok: false, message: "date, asset, amount, priceUsdt gerekli" }); return;
  }
  const deps  = loadManualDeposits();
  const entry: ManualDeposit = {
    id:        `dep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    date,
    asset:     asset.toUpperCase(),
    amount,
    priceUsdt,
    totalUsdt: Math.round(amount * priceUsdt * 100) / 100,
    note:      note ?? "",
  };
  deps.push(entry);
  deps.sort((a, b) => a.date - b.date);
  saveManualDeposits(deps);
  res.json({ ok: true, entry, deposits: deps });
});

router.delete("/simple-bot/portfolio-deposits/:id", (req, res) => {
  const { id } = req.params;
  const deps = loadManualDeposits().filter(d => d.id !== id);
  saveManualDeposits(deps);
  res.json({ ok: true, deposits: deps });
});

// ── Tarihsel fiyat — Binance klines ───────────────────────────────────────────
router.get("/simple-bot/historical-price", async (req, res) => {
  const asset = String(req.query["asset"] ?? "BTC").toUpperCase();
  const ts    = Number(req.query["ts"] ?? 0);
  if (!ts) { res.status(400).json({ error: "ts (ms timestamp) gerekli" }); return; }

  // Stablecoin / fiat sabit kur
  if (["USDT","BUSD","USDC","FDUSD"].includes(asset)) {
    res.json({ asset, ts, priceUsdt: 1 }); return;
  }
  if (asset === "GBP") { res.json({ asset, ts, priceUsdt: 1.27 }); return; }
  if (asset === "EUR") { res.json({ asset, ts, priceUsdt: 1.08 }); return; }
  if (asset === "USD") { res.json({ asset, ts, priceUsdt: 1 });    return; }

  try {
    const symbol = `${asset}USDT`;
    const url    = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1d&startTime=${ts}&limit=1`;
    const r      = await fetch(url, { signal: AbortSignal.timeout(6_000) });
    if (!r.ok) { res.json({ asset, ts, priceUsdt: 0, error: `Binance ${r.status}` }); return; }
    const data = await r.json() as [number, string, string, string, string, ...unknown[]][];
    if (!data || data.length === 0) { res.json({ asset, ts, priceUsdt: 0, error: "Veri bulunamadı" }); return; }
    res.json({ asset, ts, priceUsdt: parseFloat(data[0][4]) });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get("/simple-bot/portfolio-summary", async (_req, res) => {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET  ?? "";
  if (!key || !sec) {
    res.json({ error: "API anahtarları eksik", principal: 0, currentValue: 0, realPnl: 0 });
    return;
  }

  const sinceTs = 1746057600000; // 1 Mayıs 2026 00:00 UTC
  const portfolioCfg = loadPortfolioCfg();

  // ── signed Binance helper ──────────────────────────────────────────────────
  const binanceSigned = async (path: string, extra = ""): Promise<unknown> => {
    const ts  = Date.now();
    const qs  = `timestamp=${ts}${extra ? "&" + extra : ""}`;
    const sig = createHmac("sha256", sec).update(qs).digest("hex");
    const r   = await fetch(`https://api.binance.com${path}?${qs}&signature=${sig}`, {
      headers: { "X-MBX-APIKEY": key },
      signal:  AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`Binance ${r.status}: ${await r.text()}`);
    return r.json();
  };

  try {
    // ── 1. Kripto yatırımları (Mayıs 2026'dan itibaren) ───────────────────
    type CryptoDep = { amount: string; coin: string; insertTime: number; status: number; txId: string; network: string };
    const cryptoDeps: CryptoDep[] = [];
    try {
      const d = await binanceSigned("/sapi/v1/capital/deposit/hisrec", `startTime=${sinceTs}&limit=500`) as CryptoDep[];
      if (Array.isArray(d)) cryptoDeps.push(...d.filter(x => x.status === 1));
    } catch { /* izin yok, atla */ }

    // ── 2. Fiat yatırımları ────────────────────────────────────────────────
    type FiatDep = { indicatedAmount: string; fiatCurrency: string; createTime: number; status: string; orderNo: string };
    const fiatDeps: FiatDep[] = [];
    try {
      const f = await binanceSigned("/sapi/v1/fiat/orders", `transactionType=0&beginTime=${sinceTs}&limit=500`) as { data?: FiatDep[] };
      const list = Array.isArray(f) ? f as FiatDep[] : (f?.data ?? []);
      fiatDeps.push(...list.filter(x => x.status === "Successful" || x.status === "Completed"));
    } catch { /* izin yok, atla */ }

    // ── 3. Anlık bakiyeler ─────────────────────────────────────────────────
    const accData = await binanceSigned("/api/v3/account") as { balances?: Array<{ asset: string; free: string; locked: string }> };
    const rawBals = (accData.balances ?? []).filter(b => parseFloat(b.free) + parseFloat(b.locked) > 0.0000001);

    // ── 4. Fiyatlar ───────────────────────────────────────────────────────
    const priceMap: Record<string, number> = { USDT: 1, BUSD: 1, USDC: 1, FDUSD: 1 };
    await Promise.allSettled(
      rawBals.filter(b => !priceMap[b.asset]).map(async b => {
        try {
          const pr = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${b.asset}USDT`, { signal: AbortSignal.timeout(4_000) });
          if (pr.ok) { const pd = await pr.json() as { price: string }; priceMap[b.asset] = parseFloat(pd.price); }
        } catch { /* fiyat yok */ }
      })
    );

    // Portföy dağılımı
    const portfolio = rawBals
      .map(b => {
        const qty  = parseFloat(b.free) + parseFloat(b.locked);
        const prc  = priceMap[b.asset] ?? 0;
        return { coin: b.asset, qty: Math.round(qty * 1e8) / 1e8, price: prc, usdtValue: Math.round(qty * prc * 100) / 100 };
      })
      .filter(x => x.usdtValue >= 0.5)
      .sort((a, b) => b.usdtValue - a.usdtValue);

    const currentValue = portfolio.reduce((s, x) => s + x.usdtValue, 0);

    // ── 5. Yatırım geçmişi (principal) ────────────────────────────────────
    const deposits: Array<{ time: number; amount: number; asset: string; usdtValue: number; source: string; id: string }> = [];
    for (const d of cryptoDeps) {
      const amt = parseFloat(d.amount);
      const prc = priceMap[d.coin] ?? 1;
      const uv  = (d.coin === "USDT" || d.coin === "BUSD" || d.coin === "USDC") ? amt : amt * prc;
      deposits.push({ time: d.insertTime, amount: amt, asset: d.coin, usdtValue: Math.round(uv * 100) / 100, source: "crypto", id: d.txId });
    }
    for (const f of fiatDeps) {
      const amt = parseFloat(f.indicatedAmount);
      // Fiat → USDT tahmini kur (TRY ~33, EUR ~1.08, GBP ~1.27, USD = 1)
      const fiatRates: Record<string, number> = { USD: 1, USDT: 1, EUR: 1.08, GBP: 1.27, TRY: 0.031 };
      const uv = amt * (fiatRates[f.fiatCurrency] ?? 1);
      deposits.push({ time: f.createTime, amount: amt, asset: f.fiatCurrency, usdtValue: Math.round(uv * 100) / 100, source: "fiat", id: f.orderNo });
    }
    deposits.sort((a, b) => a.time - b.time);
    const depositPrincipal = deposits.reduce((s, d) => s + d.usdtValue, 0);

    // Manuel deposit kayıtları → en güvenilir kaynak
    const manualDeps      = loadManualDeposits();
    const manualDepsTotal = manualDeps.reduce((s, d) => s + d.totalUsdt, 0);
    const principal = manualDepsTotal > 0 ? manualDepsTotal
                    : portfolioCfg.manualPrincipal > 0 ? portfolioCfg.manualPrincipal
                    : depositPrincipal;

    // ── 6. FIFO işlem istatistikleri (Mayıs 2026'dan) ─────────────────────
    const COINS_LIST = ["BTC","XRP","ETH","SOL","BNB","DOGE","LINK","NEAR","TRX","AVAX","ADA","ZEC","USD1"];
    const BNB_EST_PRICE = 640;
    let totalMatched = 0, wins = 0, losses = 0, realizedPnl = 0;

    const coinTradeResults = await Promise.allSettled(COINS_LIST.map(async coin => {
      try {
        const ts3 = Date.now();
        const qs3 = `symbol=${coin}USDT&limit=500&startTime=${sinceTs}&timestamp=${ts3}`;
        const sig3 = createHmac("sha256", sec).update(qs3).digest("hex");
        const tr = await fetch(`https://api.binance.com/api/v3/myTrades?${qs3}&signature=${sig3}`, {
          headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000),
        });
        if (!tr.ok) return null;
        const trades = await tr.json() as Array<{
          isBuyer: boolean; price: string; qty: string; quoteQty: string;
          commission: string; commissionAsset: string; time: number;
        }>;

        interface BuyLotPS { qty: number; origQty: number; quoteQty: number; comm: number; }
        const lots: BuyLotPS[] = [];
        let coinPnl = 0, cWins = 0, cLosses = 0, cMatched = 0;
        for (const t of [...trades].sort((a, b) => a.time - b.time)) {
          const comm = t.commissionAsset === "USDT" ? parseFloat(t.commission)
            : t.commissionAsset === "BNB" ? parseFloat(t.commission) * BNB_EST_PRICE : 0;
          if (t.isBuyer) {
            const qty = parseFloat(t.qty);
            lots.push({ qty, origQty: qty, quoteQty: parseFloat(t.quoteQty), comm });
          } else {
            let remainSell   = parseFloat(t.qty);
            const sellTotQty = parseFloat(t.qty);
            const sellPrice  = parseFloat(t.price);
            const sellTotC   = comm;
            let matchedQty = 0, totalBuyCost = 0, totalBuyComm = 0;
            while (remainSell > 1e-8 && lots.length > 0) {
              const lot  = lots[0]!;
              const take = Math.min(lot.qty, remainSell);
              const frac = take / lot.origQty;
              totalBuyCost += lot.quoteQty * frac;
              totalBuyComm += lot.comm     * frac;
              matchedQty   += take;
              remainSell   -= take;
              lot.qty      -= take;
              if (lot.qty < 1e-8) lots.shift();
            }
            if (matchedQty < 1e-8) continue;
            const sellComm  = sellTotC * (matchedQty / sellTotQty);
            const sellQuote = sellPrice * matchedQty;
            const gross     = sellQuote - totalBuyCost;
            const net       = gross - totalBuyComm - sellComm;
            coinPnl  += net;
            cMatched++;
            if (net > 0.001) cWins++; else cLosses++;
          }
        }
        return { coinPnl, cWins, cLosses, cMatched };
      } catch { return null; }
    }));

    for (const r of coinTradeResults) {
      if (r.status === "fulfilled" && r.value) {
        realizedPnl += r.value.coinPnl;
        wins        += r.value.cWins;
        losses      += r.value.cLosses;
        totalMatched += r.value.cMatched;
      }
    }

    const realPnl    = currentValue - principal;
    const realPnlPct = principal > 0 ? (realPnl / principal) * 100 : 0;
    const marketPnl  = realPnl - realizedPnl; // coin değer değişimi etkisi

    res.json({
      principal:        Math.round(principal * 100) / 100,
      depositPrincipal: Math.round(depositPrincipal * 100) / 100,
      manualPrincipal:  portfolioCfg.manualPrincipal,
      principalNote:    portfolioCfg.principalNote,
      manualDepsTotal:  Math.round(manualDepsTotal * 100) / 100,
      manualDepsCount:  manualDeps.length,
      currentValue:     Math.round(currentValue * 100) / 100,
      realPnl:          Math.round(realPnl * 100) / 100,
      realPnlPct:       Math.round(realPnlPct * 10) / 10,
      marketPnl:        Math.round(marketPnl * 100) / 100,
      realizedPnl:      Math.round(realizedPnl * 100) / 100,
      deposits,
      portfolio,
      tradeStats: { total: totalMatched, wins, losses, pnl: Math.round(realizedPnl * 100) / 100 },
      sinceTs,
      fetchedAt: Date.now(),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── Shadow Bot Analiz → Telegram ─────────────────────────────────────────────
router.post("/shadow-bot/send-analysis", async (_req, res) => {
  if (!isTelegramEnabled()) {
    res.json({ ok: false, message: "Telegram aktif değil" });
    return;
  }
  const stats = getShadowStats();
  const sells = (stats.recentTrades as Array<{
    ts: number; coin: string; side: string; pnl?: number; pnlPct?: number; reason?: string;
  }>).filter(t => t.side === "sell");
  if (sells.length === 0) {
    await sendTelegram("👻 *Shadow Bot Analiz*\nHenüz tamamlanmış işlem yok.");
    res.json({ ok: true });
    return;
  }
  const wins     = sells.filter(t => (t.pnl ?? 0) > 0.001);
  const losses   = sells.filter(t => (t.pnl ?? 0) < -0.001);
  const totalPnl = sells.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const avgLoss  = losses.length > 0 ? losses.reduce((s, t) => s + (t.pnl ?? 0), 0) / losses.length : 0;
  const winRate  = sells.length > 0 ? Math.round((wins.length / sells.length) * 100) : 0;
  // Telegram mesajı için en son 10 işlemi göster (okunabilirlik)
  const recent10 = [...sells].sort((a, b) => b.ts - a.ts).slice(0, 10);
  const lines: string[] = [
    `👻 *Shadow Bot — Tüm İşlem Analizi*`,
    `📊 Toplam: ${sells.length} satış  |  Win Rate: %${winRate}`,
    `✅ Kazanan: ${wins.length}  ❌ Kaybeden: ${losses.length}`,
    `Net PnL: ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`,
    `Ort. kayıp: $${avgLoss.toFixed(2)}`,
    ``,
    `📋 *Son 10 İşlem:*`,
    ...recent10.map((t, i) => {
      const pnl  = t.pnl ?? 0;
      const icon = pnl > 0.001 ? "🟢" : pnl < -0.001 ? "🔴" : "⚪";
      return `${icon} ${i + 1}. ${t.coin}: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} — ${t.reason ?? "—"}`;
    }),
  ];
  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// ── Shadow Zarar Kök Sebep Analizi → Telegram ────────────────────────────────
router.post("/shadow-bot/send-loss-report", async (_req, res) => {
  if (!isTelegramEnabled()) {
    res.json({ ok: false, message: "Telegram aktif değil" });
    return;
  }
  const stats = getShadowStats();
  const allSells = (stats.recentTrades as Array<{
    ts: number; coin: string; side: string; pnl?: number; pnlPct?: number; reason?: string;
  }>).filter(t => t.side === "sell");

  const losses = allSells
    .filter(t => (t.pnl ?? 0) < -0.001)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 20);

  if (losses.length === 0) {
    await sendTelegram("👻 *Shadow Zarar Raporu*\nSon işlemlerde kayıp yok — strateji iyi çalışıyor! ✅");
    res.json({ ok: true });
    return;
  }

  const totalLoss    = losses.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const avgLoss      = totalLoss / losses.length;
  const avgLossPct   = losses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / losses.length;

  // Sebep kategorileri
  const slLosses     = losses.filter(t => t.reason && (t.reason.includes("SL") || t.reason.includes("-%")));
  const microLosses  = losses.filter(t => t.reason && (t.reason.toLowerCase().includes("micro") || t.reason.toLowerCase().includes("trailing")));
  const signalLosses = losses.filter(t => t.reason && (t.reason.includes("SELL") || t.reason.includes("sell")));
  const otherLosses  = losses.filter(t => !slLosses.includes(t) && !microLosses.includes(t) && !signalLosses.includes(t));

  // Coin dağılımı
  const coinMap: Record<string, number> = {};
  losses.forEach(t => { coinMap[t.coin] = (coinMap[t.coin] ?? 0) + 1; });
  const topLossCoins = Object.entries(coinMap).sort(([, a], [, b]) => b - a).slice(0, 3);

  // Saat dağılımı
  const hourMap: Record<number, number> = {};
  losses.forEach(t => { const h = new Date(t.ts).getHours(); hourMap[h] = (hourMap[h] ?? 0) + 1; });
  const topHours = Object.entries(hourMap).sort(([, a], [, b]) => b - a).slice(0, 2)
    .map(([h]) => `${h}:00–${Number(h)+1}:00`).join(", ");

  // Kök sebep yüzdeleri
  const pctSl     = Math.round((slLosses.length / losses.length) * 100);
  const pctMicro  = Math.round((microLosses.length / losses.length) * 100);
  const pctSignal = Math.round((signalLosses.length / losses.length) * 100);
  const pctOther  = 100 - pctSl - pctMicro - pctSignal;

  // En kritik sebep
  const maxPct    = Math.max(pctSl, pctMicro, pctSignal, pctOther);
  let mainCause   = "Bilinmiyor";
  let mainAction  = "Strateji parametrelerini gözden geçirin";
  if (maxPct === pctSl && pctSl > 0) {
    mainCause  = "Stop-loss çok dar — normal dalgalanma tetikliyor";
    mainAction = "SL eşiğini %0.35–0.45 aralığına çekin veya Dinamik mod deneyin";
  } else if (maxPct === pctMicro && pctMicro > 0) {
    mainCause  = "Micro stop / trailing çok agresif";
    mainAction = "Micro stop %0.30'a yükselt, trailing ATR çarpanını 1.2'ye çek";
  } else if (maxPct === pctSignal && pctSignal > 0) {
    mainCause  = "Sinyal bazlı satış — giriş zamanlaması zayıf";
    mainAction = "Giriş öncesi 1–2 tick daha bekle, momentum eşiğini artır";
  } else if (pctOther > 0) {
    mainCause  = "Karma sebepler (piyasa rejimi uyumsuzluğu olabilir)";
    mainAction = "Otomatik mod dene — rejime göre strateji seçer";
  }

  // Telegram mesajı
  const lines: string[] = [
    `👻 *Shadow Zarar Kök Sebep Analizi*`,
    `Son ${losses.length} kayıplı işlem`,
    `💸 Toplam: $${totalLoss.toFixed(2)} | Ort: $${avgLoss.toFixed(2)} (%${avgLossPct.toFixed(1)})`,
    ``,
    `🔍 *Sebep Dağılımı:*`,
  ];

  if (pctSl > 0) {
    const avg = slLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / slLosses.length;
    lines.push(`%${pctSl} — Stop-loss: ${slLosses.length} işlem, ort %${avg.toFixed(2)}`);
    lines.push(`  → Sebep: Normal dalgalanma SL'yi tetikliyor`);
    lines.push(`  → Çözüm: SL eşiğini biraz genişlet`);
  }
  if (pctMicro > 0) {
    const avg = microLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / microLosses.length;
    lines.push(`%${pctMicro} — Micro/Trailing: ${microLosses.length} işlem, ort %${avg.toFixed(2)}`);
    lines.push(`  → Sebep: Trailing stop çok sıkı`);
    lines.push(`  → Çözüm: Trailing ATR çarpanını artır`);
  }
  if (pctSignal > 0) {
    const avg = signalLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / signalLosses.length;
    lines.push(`%${pctSignal} — Sinyal satışı: ${signalLosses.length} işlem, ort %${avg.toFixed(2)}`);
    lines.push(`  → Sebep: Satış sinyali erken geldi`);
    lines.push(`  → Çözüm: Sinyal kalite eşiğini yükselt`);
  }
  if (pctOther > 0) {
    lines.push(`%${pctOther} — Diğer: ${otherLosses.length} işlem`);
  }

  lines.push(``, `📌 *Coin Kırılımı (en çok kayıp):*`);
  topLossCoins.forEach(([coin, cnt]) => lines.push(`  ${coin}: ${cnt} kayıplı işlem`));

  if (topHours) {
    lines.push(`⏰ *Kayıp yoğun saatler:* ${topHours}`);
  }

  lines.push(
    ``,
    `🚨 *Ana Sorun:*`,
    mainCause,
    ``,
    `💡 *Öneri:*`,
    mainAction,
  );

  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// ── Live Bot Son İşlemler (analiz paneli için) ────────────────────────────────
router.get("/simple-bot/recent-trades", (_req, res) => {
  const allTrades = getTrades() as Array<{
    timestamp: number; coin: string; side: string;
    pnl?: number; pnlPct?: number; reason?: string; cost: number;
  }>;
  const recent = allTrades
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 40);
  res.json(recent);
});

// ── Live Bot Özet Analiz → Telegram ──────────────────────────────────────────
router.post("/simple-bot/send-analysis", async (_req, res) => {
  if (!isTelegramEnabled()) { res.json({ ok: false, message: "Telegram aktif değil" }); return; }
  const allTrades = getTrades() as Array<{
    timestamp: number; coin: string; side: string;
    pnl?: number; pnlPct?: number; reason?: string; cost: number;
  }>;
  const sells = allTrades
    .filter(t => t.side === "sell")
    .sort((a, b) => b.timestamp - a.timestamp);
  if (sells.length === 0) {
    await sendTelegram("🤖 *Live Bot Analiz*\nHenüz tamamlanmış satış yok.");
    res.json({ ok: true }); return;
  }
  const wins      = sells.filter(t => (t.pnl ?? 0) > 0.001);
  const losses    = sells.filter(t => (t.pnl ?? 0) < -0.001);
  const totalPnl  = sells.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const avgLoss   = losses.length > 0 ? losses.reduce((s, t) => s + (t.pnl ?? 0), 0) / losses.length : 0;
  const winRate   = sells.length > 0 ? Math.round((wins.length / sells.length) * 100) : 0;
  const recent10  = sells.slice(0, 10);
  const lines: string[] = [
    `🤖 *Live Bot — Tüm İşlem Analizi*`,
    `📊 Toplam: ${sells.length} satış  |  Win Rate: %${winRate}`,
    `✅ Kazanan: ${wins.length}  ❌ Kaybeden: ${losses.length}`,
    `Net PnL: ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`,
    `Ort. kayıp: $${avgLoss.toFixed(2)}`,
    ``,
    `📋 *Son 10 İşlem:*`,
    ...recent10.map((t, i) => {
      const pnl  = t.pnl ?? 0;
      const icon = pnl > 0.001 ? "🟢" : pnl < -0.001 ? "🔴" : "⚪";
      return `${icon} ${i + 1}. ${t.coin}: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} — ${t.reason ?? "—"}`;
    }),
  ];
  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// ── Live Bot Zarar Kök Sebep Analizi → Telegram ───────────────────────────────
router.post("/simple-bot/send-loss-report", async (_req, res) => {
  if (!isTelegramEnabled()) { res.json({ ok: false, message: "Telegram aktif değil" }); return; }
  const allTrades = getTrades() as Array<{
    timestamp: number; coin: string; side: string;
    pnl?: number; pnlPct?: number; reason?: string; cost: number;
  }>;
  const losses = allTrades
    .filter(t => t.side === "sell" && (t.pnl ?? 0) < -0.001)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 20);
  if (losses.length === 0) {
    await sendTelegram("🤖 *Live Zarar Raporu*\nSon işlemlerde kayıp yok — strateji iyi çalışıyor! ✅");
    res.json({ ok: true }); return;
  }
  const totalLoss   = losses.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const avgLoss     = totalLoss / losses.length;
  const avgLossPct  = losses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / losses.length;
  const slLosses    = losses.filter(t => t.reason && (t.reason.includes("SL") || t.reason.includes("-%")));
  const microLosses = losses.filter(t => t.reason && (t.reason.toLowerCase().includes("micro") || t.reason.toLowerCase().includes("trailing")));
  const signalLosses= losses.filter(t => t.reason && (t.reason.includes("SELL") || t.reason.includes("sell")));
  const otherLosses = losses.filter(t => !slLosses.includes(t) && !microLosses.includes(t) && !signalLosses.includes(t));
  const coinMap: Record<string, number> = {};
  losses.forEach(t => { coinMap[t.coin] = (coinMap[t.coin] ?? 0) + 1; });
  const topLossCoins = Object.entries(coinMap).sort(([, a], [, b]) => b - a).slice(0, 3);
  const hourMap: Record<number, number> = {};
  losses.forEach(t => { const h = new Date(t.timestamp).getHours(); hourMap[h] = (hourMap[h] ?? 0) + 1; });
  const topHours = Object.entries(hourMap).sort(([, a], [, b]) => b - a).slice(0, 2)
    .map(([h]) => `${h}:00–${Number(h)+1}:00`).join(", ");
  const pctSl     = Math.round((slLosses.length / losses.length) * 100);
  const pctMicro  = Math.round((microLosses.length / losses.length) * 100);
  const pctSignal = Math.round((signalLosses.length / losses.length) * 100);
  const pctOther  = 100 - pctSl - pctMicro - pctSignal;
  const maxPct    = Math.max(pctSl, pctMicro, pctSignal, pctOther);
  let mainCause   = "Bilinmiyor";
  let mainAction  = "Strateji parametrelerini gözden geçirin";
  if (maxPct === pctSl && pctSl > 0)         { mainCause = "Stop-loss çok dar — normal dalgalanma tetikliyor"; mainAction = "SL eşiğini %0.35–0.45 aralığına çekin"; }
  else if (maxPct === pctMicro && pctMicro > 0) { mainCause = "Micro stop / trailing çok agresif"; mainAction = "Micro stop %0.30'a yükselt, trailing ATR çarpanını 1.2'ye çek"; }
  else if (maxPct === pctSignal && pctSignal > 0) { mainCause = "Sinyal bazlı satış — giriş zamanlaması zayıf"; mainAction = "Giriş öncesi 1–2 tick daha bekle, momentum eşiğini artır"; }
  else if (pctOther > 0) { mainCause = "Karma sebepler (piyasa rejimi uyumsuzluğu olabilir)"; mainAction = "Otomatik mod dene — rejime göre strateji seçer"; }
  const lines: string[] = [
    `🤖 *Live Bot Zarar Kök Sebep Analizi*`,
    `Son ${losses.length} kayıplı işlem`,
    `💸 Toplam: $${totalLoss.toFixed(2)} | Ort: $${avgLoss.toFixed(2)} (%${avgLossPct.toFixed(1)})`,
    ``, `🔍 *Sebep Dağılımı:*`,
  ];
  if (pctSl > 0)     { const avg = slLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / slLosses.length; lines.push(`%${pctSl} — Stop-loss: ${slLosses.length} işlem, ort %${avg.toFixed(2)}`, `  → Sebep: Normal dalgalanma SL'yi tetikliyor`, `  → Çözüm: SL eşiğini biraz genişlet`); }
  if (pctMicro > 0)  { const avg = microLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / microLosses.length; lines.push(`%${pctMicro} — Micro/Trailing: ${microLosses.length} işlem, ort %${avg.toFixed(2)}`, `  → Çözüm: Trailing ATR çarpanını artır`); }
  if (pctSignal > 0) { const avg = signalLosses.reduce((s, t) => s + (t.pnlPct ?? 0), 0) / signalLosses.length; lines.push(`%${pctSignal} — Sinyal satışı: ${signalLosses.length} işlem, ort %${avg.toFixed(2)}`, `  → Çözüm: Sinyal kalite eşiğini yükselt`); }
  if (pctOther > 0)  { lines.push(`%${pctOther} — Diğer: ${otherLosses.length} işlem`); }
  lines.push(``, `📌 *Coin Kırılımı:*`);
  topLossCoins.forEach(([coin, cnt]) => lines.push(`  ${coin}: ${cnt} kayıplı işlem`));
  if (topHours) lines.push(`⏰ *Kayıp yoğun saatler:* ${topHours}`);
  lines.push(``, `🚨 *Ana Sorun:*`, mainCause, ``, `💡 *Öneri:*`, mainAction);
  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// ── İşlem Geçmişi → Telegram ─────────────────────────────────────────────────
router.post("/simple-bot/send-history", async (_req, res) => {
  if (!isTelegramEnabled()) {
    res.json({ ok: false, message: "Telegram aktif değil" });
    return;
  }
  const allTrades = getTrades() as Array<{
    timestamp: number; coin: string; side: string;
    pnl?: number; pnlPct?: number; cost: number;
  }>;
  const allSells = allTrades
    .filter(t => t.side === "sell")
    .sort((a, b) => b.timestamp - a.timestamp);
  const sells = allSells.slice(0, 15); // Telegram okunabilirliği için son 15 göster
  if (allSells.length === 0) {
    await sendTelegram("📊 *İşlem Geçmişi*\nHenüz tamamlanmış satış yok.");
    res.json({ ok: true });
    return;
  }
  const wins    = allSells.filter(t => (t.pnl ?? 0) > 0);
  const losses  = allSells.filter(t => (t.pnl ?? 0) < 0);
  const totalPnl = allSells.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const lines: string[] = [
    `📊 *İşlem Geçmişi — Son ${sells.length} Satış*`,
    `✅ ${wins.length} kazanan · ❌ ${losses.length} kaybeden`,
    `Net PnL: ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`,
    ``,
    ...sells.slice(0, 10).map((t, i) => {
      const pnl  = t.pnl ?? 0;
      const pct  = t.pnlPct ?? 0;
      const icon = pnl > 0 ? "🟢" : pnl < 0 ? "🔴" : "⚪";
      const dt   = new Date(t.timestamp).toLocaleString("tr-TR", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
      });
      return `${icon} ${i + 1}. ${t.coin} ${dt}: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} (%${pct.toFixed(1)})`;
    }),
  ];
  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// ── Dinamik Slot Sistemi ──────────────────────────────────────────────────────

router.get("/simple-bot/dynamic-slot", (_req, res) => {
  try { res.json(getDynamicSlotState()); }
  catch (err) { res.status(500).json({ error: String(err) }); }
});

router.post("/simple-bot/dynamic-slot/toggle", (req, res) => {
  try {
    const { enabled } = req.body as { enabled: boolean };
    if (typeof enabled !== "boolean") {
      res.status(400).json({ ok: false, message: "enabled boolean olmalı" }); return;
    }
    setDynamicSlotEnabled(enabled);
    res.json({ ok: true, state: getDynamicSlotState() });
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

// ── İnsan Davranışı Bariyeri ──────────────────────────────────────────────────

router.get("/simple-bot/human-behavior", (_req, res) => {
  try { res.json({ ok: true, ...getHumanBehaviorState() }); }
  catch (err) { res.status(500).json({ error: String(err) }); }
});

router.post("/simple-bot/human-behavior", (req, res) => {
  try {
    const { enabled, confidenceMin } = req.body as { enabled: boolean; confidenceMin?: number };
    if (typeof enabled !== "boolean") {
      res.status(400).json({ ok: false, message: "enabled boolean olmalı" }); return;
    }
    setHumanBehavior(enabled, confidenceMin);
    res.json({ ok: true, ...getHumanBehaviorState() });
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err) });
  }
});

// ── POST /api/simple-bot/import-binance-trades ────────────────────────────────
// Binance myTrades geçmişini FIFO eşleştirerek closed-trades.json'a ekler
// ve ML Bridge'i yeniden hesaplar.
router.post("/simple-bot/import-binance-trades", async (req, res) => {
  try {
    const days = typeof (req.body as { days?: number }).days === "number"
      ? (req.body as { days: number }).days
      : 90;

    const result = await importBinanceTradesAsClosedTrades(days);

    // ML Bridge'i güncelle (yeni veri varsa)
    if (result.added > 0) {
      updateMLBridge();
    }

    req.log.info(result, "import-binance-trades: tamamlandı");
    res.json({ ok: true, ...result });
  } catch (err) {
    req.log.error({ err }, "import-binance-trades: hata");
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// ── POST /api/simple-bot/backfill-strategy ────────────────────────────────────
// closed-trades.json'daki tüm kayıtları strategy-performance'a ekler.
// reset=true gönderilirse önce strateji store'u temizler.
router.post("/simple-bot/backfill-strategy", async (req, res) => {
  try {
    const doReset = (req.body as { reset?: boolean }).reset !== false; // default: true

    const TRADES_PATH = join(_ROUTE_DATA_DIR, "closed-trades.json");
    interface ClosedTradeRaw {
      symbol: string; pnlUsdt: number; pnlPct: number;
      holdTimeMs?: number; regime?: string; sellTimestamp?: string;
      exitReason?: string; entryReason?: string;
    }
    let trades: ClosedTradeRaw[] = [];
    try {
      trades = JSON.parse(readFileSync(TRADES_PATH, "utf-8")) as ClosedTradeRaw[];
    } catch {
      res.json({ ok: true, backfilled: 0, message: "closed-trades.json bulunamadı" });
      return;
    }

    if (doReset) resetPerformance();

    let backfilled = 0;
    for (const t of trades) {
      try {
        const coin   = t.symbol.replace(/USDT$/i, "");
        const side: "live" | "shadow" = /shadow/i.test(t.entryReason ?? "") ? "shadow" : "live";
        const hour   = t.sellTimestamp ? new Date(t.sellTimestamp).getHours() : 12;
        const regime = t.regime && t.regime !== "neutral" ? t.regime.toUpperCase() : "SIDEWAYS";
        recordStrategyTrade({
          mode:       "SCALP",
          side,
          coin,
          pnl:        t.pnlUsdt ?? 0,
          pnlPct:     t.pnlPct  ?? 0,
          durationMs: t.holdTimeMs ?? 0,
          regime,
          hour,
          reason:     t.exitReason ?? "binance-import",
        });
        backfilled++;
      } catch { /* skip bad record */ }
    }

    req.log.info({ backfilled, total: trades.length, reset: doReset }, "backfill-strategy: tamamlandı");
    res.json({ ok: true, backfilled, total: trades.length, strategyTotal: getTotalStrategyTrades() });
  } catch (err) {
    req.log.error({ err }, "backfill-strategy: hata");
    res.status(500).json({ ok: false, error: String(err) });
  }
});

export default router;
