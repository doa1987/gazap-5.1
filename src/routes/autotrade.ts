import { Router } from "express";
import { getKellyStats, resetKellyDrawdown } from "../lib/dynamic-kelly.js";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SetAutoTradeConfigBody } from "@workspace/api-zod";
import { getAutoTradeState, getAutoTradeLog, updateAutoTradeConfig, getOpenPositions, getDcaState, updateDcaConfig, patchDcaStats, importBtcPosition, getDcaSignalState, getAutoSignalState, forceCloseDcaPosition, forceCloseDcaWithSell, activateForceNextTrade, getExecHealth, resetExecPipeline, manualOrder, walletSellAny, getAltTradeHistory, getLiveFilters, updateLiveFilters, resetLiveFilters, MODE_PARAM_DEFAULTS, MODE_FILTER_DEFAULTS, emergencyCloseAll, getLastScanSummary, getMonitoredCoinList, activateShadowScan, type ShadowFilters } from "../lib/autotrade-engine";
import {
  emergencyCloseShadow, getShadowEngineRawState, toggleHoldingCoin,
  getShadowCoinListState, addShadowCoin, removeShadowCoin,
  toggleManualPauseShadowCoin, resetShadowCoinData, applyShadowCoinList,
} from "../lib/shadow-engine";
import { runShadowCoinScan, getAdvisorState, queueShadowCoin, dequeueShadowCoin, setAutoApply } from "../lib/shadow-coin-advisor";
import { stopSimpleBot, emergencyCloseAllSimpleBot, walletSellCoin, listCoins } from "../lib/simple-bot";
import { getOrchestratorState, setOrchestratorOverride, setOrchestratorEnabled, setLiveOrchestratorEnabled, setShadowOrchestratorEnabled, triggerOrchestration, setChaosTimeoutHours, getShadowChaosAllow, getLiveChaosAllow, setChaosAllow } from "../lib/orchestrator";
import { getApexState, setApexActive, getApexLastScores, runApexNow, computeApexDecision, buildApexContext } from "../lib/apex-engine";
import { getGazapSnapshot, getGazapState, getGazapAudit, setGazapEnabled, runGazapNow, promoteShadowToLive as gazapPromote, isGazapActive, isGazapRunning, resetGazapDrift, setGazapCbEnabled } from "../lib/gazap-engine";
import { getRecentOpportunities } from "../lib/utilization-tracker";
import { getHILState, getHILFeed, getHILPredictions, setHILManualInfluence, getCoinRegimeMemory, getNewsPatternStats, getMissedOpportunities } from "../lib/hil-engine.js";
import { analyzeSymbol, scanAllMarkets, SUPPORTED_SYMBOLS } from "../lib/strategy-engine";
import { getAnalytics, getLossBreakdown } from "../lib/analytics-engine";
import { getMLBridgeCache, updateMLBridge, loadCoinLists, saveCoinLists } from "../lib/ml-data-bridge.js";
import { getAllPerformance, getTotalStrategyTrades, getStrategyStats } from "../lib/strategy-performance.js";
import { computeMaturityStatus } from "../lib/system-maturity.js";
import { computeMLLevelStatus } from "../lib/ml-learning-levels.js";
import { getGenerationState, openNewGeneration } from "../lib/generation-engine.js";
import { checkMLService } from "../lib/ml-client.js";
import { sendTelegram, addChatId, listChatIds, isTelegramEnabled } from "../lib/notifier";
import { getBotHealth, getBotHealthBoth } from "../lib/bot-health.js";
import { getDynamicScannerState } from "../lib/dynamic-coin-scanner.js";
import { getNarrativeMemory, getShadowStats, isNarrativeLiveUnlocked, getRecentNarrativeEvents, computeNarrativeSignal } from "../lib/narrative-engine.js";
import { getNewsCache } from "../lib/news-collector.js";

const router = Router();

router.get("/autotrade/status", (req, res) => {
  res.json(getAutoTradeState());
});

router.post("/autotrade/config", (req, res) => {
  const parsed = SetAutoTradeConfigBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid config" }); return; }
  const updated = updateAutoTradeConfig(parsed.data);
  res.json(updated);
});

router.get("/autotrade/log", (req, res) => {
  res.json(getAutoTradeLog());
});

router.get("/autotrade/strategy", async (req, res) => {
  try {
    const symbol = typeof req.query["symbol"] === "string" ? req.query["symbol"] : "BTC/USDT";
    const analysis = await analyzeSymbol(symbol);
    res.json(analysis);
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to get strategy signal");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.get("/autotrade/scan", async (req, res) => {
  try {
    const signals = await scanAllMarkets();
    res.json(signals);
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to scan markets");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.get("/autotrade/positions", (req, res) => {
  res.json(getOpenPositions());
});

router.get("/autotrade/analytics", (req, res) => {
  res.json(getAnalytics());
});

router.get("/autotrade/dca", (req, res) => {
  res.json(getDcaState());
});

router.get("/autotrade/dca/live-filters", (_req, res) => {
  res.json(getLiveFilters());
});

router.post("/autotrade/dca/live-filters", (req, res) => {
  try {
    const patch = req.body as Partial<ShadowFilters>;
    const updated = updateLiveFilters(patch);
    res.json({ ok: true, filters: updated });
  } catch (err) {
    req.log.error({ err }, "updateLiveFilters failed");
    res.status(500).json({ error: String(err) });
  }
});

router.delete("/autotrade/dca/live-filters", (_req, res) => {
  const filters = resetLiveFilters();
  res.json({ ok: true, filters });
});

router.get("/autotrade/dca/mode-defaults", (_req, res) => {
  res.json({ params: MODE_PARAM_DEFAULTS, filters: MODE_FILTER_DEFAULTS });
});

router.post("/send-status", async (req, res) => {
  if (!isTelegramEnabled()) { res.json({ ok: false, message: "Telegram aktif değil. /api/telegram/configure ile etkinleştirin." }); return; }
  if (listChatIds().length === 0) { res.json({ ok: false, message: "Kayıtlı chat ID yok. Önce /start komutunu Telegram botuna gönderin." }); return; }
  try {
    const dcaSt  = getDcaState();
    const autoSt = getAutoTradeState();
    const lf     = getLiveFilters();
    const pos    = dcaSt.openPosition;
    const posLine = pos
      ? `📌 BTC Pozisyon: ${pos.amount.toFixed(6)} BTC @ $${pos.buyPrice.toFixed(0)} | TP: $${pos.tpPrice.toFixed(0)}`
      : "📌 BTC: Açık pozisyon yok";
    const activeFilters = (Object.entries(lf.filters) as Array<[string, { enabled: boolean }]>)
      .filter(([, f]) => f.enabled).map(([k]) => k).join(", ") || "yok";
    const msg = [
      `🤖 KriptoBot Aktif Durum`,
      ``,
      `🪙 BTC Scalp: ${dcaSt.enabled ? "✅ Aktif" : "⏸ Durdu"} | Mod: ${dcaSt.dcaMode}`,
      posLine,
      `⚙️ Dip: %${dcaSt.dipPct} | TP: %${dcaSt.takeProfitPct} | SL: %${dcaSt.stopLossPct}`,
      `🔍 Aktif filtreler: ${activeFilters}`,
      ``,
      `🤖 AutoTrade: ${autoSt.enabled ? "✅ Aktif" : "⏸ Durdu"}`,
      `📊 Açık pozisyon: ${autoSt.openPositionCount ?? 0}/${autoSt.maxPositions ?? 3}`,
      ``,
      `⏰ ${new Date().toLocaleString("tr-TR")}`,
    ].join("\n");
    await sendTelegram(msg);
    res.json({ ok: true, message: "✅ Durum Telegram'a gönderildi" });
  } catch (err) {
    req.log.error({ err }, "send-status failed");
    res.status(500).json({ error: String(err) });
  }
});

router.get("/autotrade/dca/signal", (req, res) => {
  res.json(getDcaSignalState());
});

router.get("/autotrade/signal", (req, res) => {
  res.json(getAutoSignalState());
});

router.get("/autotrade/diagnostics/rejections", (_req, res) => {
  const events = getRecentOpportunities(200);
  const rejections = events
    .filter(e => e.outcome === "REJECTED")
    .map(e => ({
      ts:     e.ts,
      symbol: e.symbol,
      reason: e.reason,
      score:  e.score,
      detail: e.detail,
    }));
  res.json({ count: rejections.length, rejections });
});

router.post("/autotrade/dca/stats", (req, res) => {
  const body = req.body as Record<string, unknown>;
  const patch = {
    totalCycles:  typeof body["totalCycles"]  === "number" ? body["totalCycles"]  : undefined,
    todayCycles:  typeof body["todayCycles"]  === "number" ? body["todayCycles"]  : undefined,
    totalProfit:  typeof body["totalProfit"]  === "number" ? body["totalProfit"]  : undefined,
    totalBought:  typeof body["totalBought"]  === "number" ? body["totalBought"]  : undefined,
  };
  res.json(patchDcaStats(patch));
});

router.post("/autotrade/dca/import-btc", async (req, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    const entryPrice = typeof body["entryPrice"] === "number" ? body["entryPrice"] : undefined;
    const result = await importBtcPosition(entryPrice);
    if (!result.ok) { res.status(400).json({ error: result.error }); return; }
    res.json(result);
  } catch (err: unknown) {
    req.log.error({ err }, "importBtcPosition failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Bilinmeyen hata" });
  }
});

router.post("/autotrade/dca", (req, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    const config = {
      enabled:       typeof body["enabled"]       === "boolean" ? body["enabled"]       : undefined,
      amountUsdt:    typeof body["amountUsdt"]    === "number"  ? body["amountUsdt"]    : undefined,
      dipPct:        typeof body["dipPct"]        === "number"  ? body["dipPct"]        : undefined,
      cooldownMinutes: typeof body["cooldownMinutes"] === "number" ? body["cooldownMinutes"]
                     : typeof body["cooldownHours"]   === "number" ? body["cooldownHours"]
                     : undefined,
      maxPerDay:     typeof body["maxPerDay"]     === "number"  ? body["maxPerDay"]     : undefined,
      dcaMode:       body["dcaMode"] === "CONSERVATIVE" || body["dcaMode"] === "GROWTH" || body["dcaMode"] === "TURBO"
                       || body["dcaMode"] === "FREKANS" || body["dcaMode"] === "SAFE"
                     ? body["dcaMode"] as "CONSERVATIVE" | "GROWTH" | "TURBO" | "FREKANS" | "SAFE"
                     : undefined,
      portfolioMode: body["portfolioMode"] === "IGNORE" || body["portfolioMode"] === "MANAGED"
                     ? body["portfolioMode"] as "IGNORE" | "MANAGED"
                     : undefined,
      takeProfitPct: typeof body["takeProfitPct"] === "number" ? body["takeProfitPct"] : undefined,
      stopLossPct:   typeof body["stopLossPct"]   === "number" ? body["stopLossPct"]   : undefined,
      balancePct:    typeof body["balancePct"]     === "number" ? body["balancePct"]    : undefined,
      turboFullAmount: typeof body["turboFullAmount"] === "boolean" ? body["turboFullAmount"] : undefined,
      smartSizing:        typeof body["smartSizing"]        === "boolean" ? body["smartSizing"]        : undefined,
      maxDailyLossUsdt:   typeof body["maxDailyLossUsdt"]   === "number"  ? body["maxDailyLossUsdt"]   : undefined,
      autoConvertEnabled:   typeof body["autoConvertEnabled"]   === "boolean" ? body["autoConvertEnabled"]   : undefined,
      autoConvertMinUsdt:   typeof body["autoConvertMinUsdt"]   === "number"  ? body["autoConvertMinUsdt"]   : undefined,
      autoConvertPct:       typeof body["autoConvertPct"]       === "number"  ? body["autoConvertPct"]       : undefined,
      multiPositionEnabled: typeof body["multiPositionEnabled"] === "boolean" ? body["multiPositionEnabled"] : undefined,
      timeExitEnabled:      typeof body["timeExitEnabled"]      === "boolean" ? body["timeExitEnabled"]      : undefined,
      timeExitHours:        typeof body["timeExitHours"]        === "number"  ? body["timeExitHours"]        : undefined,
      hardRealityMode:      typeof body["hardRealityMode"]      === "boolean" ? body["hardRealityMode"]      : undefined,
      adaptiveFilters:      typeof body["adaptiveFilters"]      === "boolean" ? body["adaptiveFilters"]      : undefined,
    };
    res.json(updateDcaConfig(config));
  } catch (err: unknown) {
    req.log.error({ err }, "updateDcaConfig failed");
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

router.delete("/autotrade/dca/position", (req, res) => {
  res.json(forceCloseDcaPosition());
});

router.post("/autotrade/dca/force", (req, res) => {
  res.json(activateForceNextTrade());
});

// Cüzdan satışı: herhangi bir coin için Binance bakiyesinden direkt sat (state=0 olsa bile)
router.post("/autotrade/wallet-sell", async (req, res) => {
  const { symbol } = req.body as { symbol?: string };
  if (!symbol || !symbol.includes("/USDT")) {
    res.status(400).json({ ok: false, error: 'symbol gerekli (örn: "BTC/USDT", "SOL/USDT")' });
    return;
  }
  try {
    // BTC için DCA state'ini de temizle
    const result = symbol === "BTC/USDT"
      ? await forceCloseDcaWithSell()
      : await walletSellAny(symbol);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// ── Bot context — AI analizi için tam durum raporu ─────────────────────────
router.get("/bot-context", (req, res) => {
  const dca   = getDcaState();
  const state = getAutoTradeState();
  const logs  = getAutoTradeLog().slice(-40);
  const ts    = new Date().toISOString();

  const lines: string[] = [
    `# KriptoBot Execution Context`,
    `> Oluşturulma: ${ts}`,
    ``,
    `## DCA Bot Durumu`,
    `- Aktif: ${dca.enabled}`,
    `- Mod: ${dca.dcaMode}`,
    `- Alım tutarı: $${dca.amountUsdt}`,
    `- Dip eşiği: %${dca.dipPct}`,
    `- Kâr al: %${dca.takeProfitPct}`,
    `- Zarar kes: %${dca.stopLossPct}`,
    `- Soğuma: ${dca.cooldownMinutes}dk`,
    `- Günlük max: ${dca.maxPerDay}`,
    `- Bugün yapılan: ${dca.todayCycles}`,
    `- Toplam işlem: ${dca.totalCycles}`,
    `- Toplam kâr: $${(dca.totalProfit ?? 0).toFixed(4)}`,
    ``,
    `### Açık Pozisyon`,
    dca.openPosition
      ? [
          `- Alış fiyatı: $${dca.openPosition.buyPrice}`,
          `- BTC miktarı: ${dca.openPosition.amount}`,
          `- TP fiyatı: $${dca.openPosition.tpPrice}`,
          `- Giriş zamanı: ${dca.openPosition.buyAt}`,
        ].join("\n")
      : "Yok",
    ``,
    `## AutoTrade Durumu`,
    `- Aktif: ${state.enabled}`,
    `- Mod: ${state.mode}`,
    `- Shadow: ${state.shadowMode}`,
    ``,
    `## Son 40 Log`,
    `\`\`\``,
    ...logs.map(l => `[${l.timestamp}] ${l.action.padEnd(12)} $${l.price} ${l.message}`),
    `\`\`\``,
    ``,
    `## Execution Analiz Soruları`,
    `Bu context'i analiz eden AI şu soruları yanıtlamalı:`,
    `1. Bot gerçekten trade yapıyor mu? (log'daki buy/sell oranına bak)`,
    `2. IN_POSITION stuck var mı? (openPosition var ama log'da son sell yok)`,
    `3. Filtreler çok sıkı mı? (hiç buy yok ama enabled=true)`,
    `4. Execution path doğru mu? (buy var ama sell yok)`,
    `5. Config mantıklı mı? (dip/tp/sl oranları)`,
  ];

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.send(lines.join("\n"));
});

// ── Coin Signal Scoring — RSI + momentum + volume → GREEN/AMBER/RED ──────────
// Önbellek: 60 sn
let signalCache: { data: unknown; at: number } | null = null;

async function fetchKlines(symbol: string, interval = "5m", limit = 60): Promise<number[][]> {
  const url  = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const r    = await fetch(url, { signal: AbortSignal.timeout(6000) });
  const data = await r.json() as unknown;
  if (!Array.isArray(data)) throw new Error(`Binance klines not an array for ${symbol}: HTTP ${r.status}`);
  return data as number[][];
}

function calcRsi(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d; else losses += Math.abs(d);
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function scoreSignal(klines: number[][]): { signal: "GREEN" | "AMBER" | "RED"; entryScore: number; exitScore: number; rsi: number; momentum: number } {
  const closes  = klines.map(k => parseFloat(String(k[4])));
  const volumes = klines.map(k => parseFloat(String(k[5])));
  const rsi     = calcRsi(closes);
  const last    = closes[closes.length - 1] ?? 0;
  const hour4   = closes[0] ?? last;
  const momentum = hour4 > 0 ? ((last - hour4) / hour4) * 100 : 0;
  const avgVol   = volumes.slice(0, -1).reduce((a, b) => a + b, 0) / Math.max(1, volumes.length - 1);
  const curVol   = volumes[volumes.length - 1] ?? 0;
  const volRatio = avgVol > 0 ? curVol / avgVol : 1;

  const entryScore = Math.max(0, Math.min(100,
    (100 - rsi) * 0.40 +
    Math.min(100, Math.max(0, momentum * 10 + 50)) * 0.35 +
    Math.min(100, volRatio * 50) * 0.25
  ));
  const exitScore = Math.max(0, Math.min(100,
    rsi * 0.45 +
    Math.min(100, Math.max(0, -momentum * 10 + 50)) * 0.35 +
    Math.min(100, volRatio * 50) * 0.20
  ));

  const signal: "GREEN" | "AMBER" | "RED" =
    entryScore >= 60 ? "GREEN" :
    exitScore  >= 60 ? "RED"   : "AMBER";
  return { signal, entryScore, exitScore, rsi, momentum };
}

const AMBER_SIGNAL = { signal: "AMBER" as const, entryScore: 50, exitScore: 50, rsi: 50, momentum: 0 };

function calcRsiOnly(klines: number[][]): number {
  const closes = klines.map(k => parseFloat(String(k[4])));
  if (closes.length < 15) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return Math.round(100 - 100 / (1 + rs));
}

router.get("/coin-signals", async (_req, res) => {
  try {
    if (signalCache && Date.now() - signalCache.at < 60_000) {
      res.json(signalCache.data); return;
    }
    const tryKlines = async (sym: string, interval = "5m", limit = 60) => {
      try { return await fetchKlines(sym, interval, limit); } catch { return null; }
    };
    const [btcK5, xrpK5, ethK5, btcK1h, xrpK1h, ethK1h, btcK15, xrpK15, ethK15] = await Promise.all([
      tryKlines("BTCUSDT"), tryKlines("XRPUSDT"), tryKlines("ETHUSDT"),
      tryKlines("BTCUSDT", "1h", 30), tryKlines("XRPUSDT", "1h", 30), tryKlines("ETHUSDT", "1h", 30),
      tryKlines("BTCUSDT", "15m", 30), tryKlines("XRPUSDT", "15m", 30), tryKlines("ETHUSDT", "15m", 30),
    ]);
    type BaseSignal = { signal: "GREEN" | "AMBER" | "RED"; entryScore: number; exitScore: number; rsi: number; momentum: number; };
    const enrich = (base: BaseSignal, k1h: number[][] | null, k15: number[][] | null) => ({
      ...base,
      rsi1h:  k1h  ? calcRsiOnly(k1h)  : null,
      rsi15m: k15  ? calcRsiOnly(k15)  : null,
    });
    const data = {
      btc: enrich(btcK5 ? scoreSignal(btcK5) : AMBER_SIGNAL, btcK1h, btcK15),
      xrp: enrich(xrpK5 ? scoreSignal(xrpK5) : AMBER_SIGNAL, xrpK1h, xrpK15),
      eth: enrich(ethK5 ? scoreSignal(ethK5) : AMBER_SIGNAL, ethK1h, ethK15),
      updatedAt: new Date().toISOString(),
      partial: !btcK5 || !xrpK5 || !ethK5,
    };
    signalCache = { data, at: Date.now() };
    res.json(data);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Sinyal alınamadı" });
  }
});

// ── Narrative v4 Status ────────────────────────────────────────────────────
router.get("/autotrade/narrative-status", (_req, res) => {
  try {
    const newsCache = getNewsCache();
    res.json({
      memory:       getNarrativeMemory(),
      shadowStats:  getShadowStats(),
      liveUnlocked: isNarrativeLiveUnlocked(),
      recentEvents: getRecentNarrativeEvents(15),
      newsCache:    Object.fromEntries(
        Object.entries(newsCache).map(([coin, data]) => [
          coin,
          {
            positive:       data.positive,
            negative:       data.negative,
            total:          data.total,
            sentimentScore: data.total > 0
              ? Math.round(50 + (data.positive - data.negative) / data.total * 50)
              : 50,
            updatedAt: data.updatedAt,
          },
        ]),
      ),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── Narrative Signal — tek coin ────────────────────────────────────────────
router.get("/autotrade/narrative-signal/:coin", (req, res) => {
  try {
    const coin  = req.params.coin.toUpperCase();
    const cache = getNewsCache()[coin];
    if (!cache) { res.json({ coin, signal: null, message: "Veri yok" }); return; }
    const signal = computeNarrativeSignal(coin, cache.positive, cache.negative, 0, 0, "UNKNOWN");
    res.json({ coin, signal });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── Altcoin Micro Scalp — XRP + ETH anlık fiyat ve dip bilgisi ────────────
router.get("/altcoin-scalp", async (_req, res) => {
  try {
    const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=XRPUSD,ETHUSD", {
      signal: AbortSignal.timeout(8000),
    });
    const json = await r.json() as {
      error: string[];
      result: Record<string, {
        c: [string, string];
        o: string;
        h: [string, string];
        l: [string, string];
      }>;
    };
    if (json.error?.length) throw new Error(json.error.join(", "));

    const parse = (key: string, symbol: string) => {
      const t = Object.entries(json.result).find(([k]) => k.toLowerCase().includes(key))?.[1];
      if (!t) throw new Error(`No ticker for ${symbol}`);
      const price   = parseFloat(t.c[0]);
      const open    = parseFloat(t.o);
      const high24h = parseFloat(t.h[1]);
      const low24h  = parseFloat(t.l[1]);
      return {
        symbol,
        price,
        change24h:   open > 0 ? ((price - open) / open) * 100 : 0,
        high24h,
        low24h,
        dipFromHigh: high24h > 0 ? ((high24h - price) / high24h) * 100 : 0,
      };
    };

    res.json({ xrp: parse("xrp", "XRP/USDT"), eth: parse("eth", "ETH/USDT") });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Bilinmeyen hata" });
  }
});

// ── Telegram durum sorgulama ────────────────────────────────────────────────
router.get("/telegram-status", (_req, res) => {
  const tokenSet  = !!process.env["TELEGRAM_TOKEN"];
  const envChatId = parseInt(process.env["TELEGRAM_CHAT_ID"] ?? "", 10);
  const chatIds   = listChatIds();
  res.json({
    tokenSet,
    botEnabled: isTelegramEnabled(),
    chatCount:  chatIds.length,
    chatIds:    chatIds.map(id => String(id)),
    envChatId:  !isNaN(envChatId) && envChatId > 0 ? envChatId : null,
    ready:      isTelegramEnabled() && chatIds.length > 0,
  });
});

// ── Chat ID manuel kaydı (dashboard'dan) ────────────────────────────────────
router.post("/telegram-register", (req, res) => {
  const body   = req.body as Record<string, unknown>;
  const chatId = typeof body["chatId"] === "number"
    ? body["chatId"]
    : parseInt(String(body["chatId"] ?? ""), 10);

  if (isNaN(chatId) || chatId <= 0) {
    res.status(400).json({ error: "Geçersiz chatId — pozitif bir sayı olmalı" });
    return;
  }
  addChatId(chatId);
  res.json({ ok: true, chatId, message: `ChatId ${chatId} kaydedildi` });
});

// ── Bot context URL'ini Telegram'a gönder ─────────────────────────────────
router.post("/send-context", async (req, res) => {
  // Öncelik: PUBLIC_URL env > REPLIT_DOMAINS > VPS IP > localhost
  const publicUrl    = process.env["PUBLIC_URL"]?.trim();
  const replitDomain = (process.env["REPLIT_DOMAINS"] ?? "").split(",")[0]?.trim();
  const vpsIp        = process.env["VPS_IP"]?.trim();

  const base = publicUrl
    ? publicUrl.replace(/\/$/, "")
    : replitDomain
      ? `https://${replitDomain}`
      : vpsIp
        ? `http://${vpsIp}`
        : "http://localhost";

  const url = `${base}/api/bot-context`;

  // Neden başarısız olduğunu açıkla
  if (!isTelegramEnabled()) {
    res.json({ ok: false, url, message: "TELEGRAM_TOKEN ayarlı değil — bot başlamamış" });
    return;
  }
  if (listChatIds().length === 0) {
    res.json({ ok: false, url, message: "Kayıtlı chatId yok — bota /start yazın veya chatId'nizi girin" });
    return;
  }

  const ts  = new Date().toLocaleString("tr-TR");
  const msg =
    `🤖 *KriptoBot — AI Analiz Linki*\n\n` +
    `Bot context hazırlandı\\. Bu linki AI'a ver:\n` +
    `👉 ${url}\n\n` +
    `Link tıklanabilir değilse kopyala\\.\n` +
    `⏰ ${ts}`;

  await sendTelegram(msg);
  res.json({ ok: true, url, message: "Telegram'a gönderildi" });
});

// ── Kaynak kodu linkini Telegram'a gönder ──────────────────────────────────
router.post("/send-code-context", async (req, res) => {
  const publicUrl    = process.env["PUBLIC_URL"]?.trim();
  const replitDomain = (process.env["REPLIT_DOMAINS"] ?? "").split(",")[0]?.trim();
  const vpsIp        = process.env["VPS_IP"]?.trim();
  const base = publicUrl
    ? publicUrl.replace(/\/$/, "")
    : replitDomain ? `https://${replitDomain}`
    : vpsIp        ? `http://${vpsIp}`
    : "http://localhost";

  const url = `${base}/api/code-context`;

  if (!isTelegramEnabled()) {
    res.json({ ok: false, url, message: "TELEGRAM_TOKEN ayarlı değil" });
    return;
  }
  if (listChatIds().length === 0) {
    res.json({ ok: false, url, message: "Kayıtlı chatId yok" });
    return;
  }

  const ts  = new Date().toLocaleString("tr-TR");
  const msg =
    `💻 *KriptoBot — Kaynak Kod Linki*\n\n` +
    `Tüm kaynak kodlar bu linkte\\.\n` +
    `AI'a yapıştır → hata ayıklama yap:\n` +
    `👉 ${url}\n\n` +
    `⏰ ${ts}`;

  await sendTelegram(msg);
  res.json({ ok: true, url, message: "Kod context Telegram'a gönderildi" });
});

router.get("/exec-health", (_req, res) => {
  res.json(getExecHealth());
});

// ── Pipeline kurtarma — execution state sıfırla ───────────────────────────
router.post("/autotrade/dca/recovery", (_req, res) => {
  res.json(resetExecPipeline());
});

// ── Alt coin işlem geçmişi ─────────────────────────────────────────────────
router.get("/autotrade/dca/alt-trades", (_req, res) => {
  res.json(getAltTradeHistory());
});

// ── Manuel alım/satım ─────────────────────────────────────────────────────
// POST /api/autotrade/manual { side:"BUY"|"SELL", symbol:"BTC/USDT"|"XRP/USDT"|"ETH/USDT", amountUsdt?:number, amountBase?:number }
router.post("/autotrade/manual", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const side   = body["side"] === "BUY" || body["side"] === "SELL" ? body["side"] as "BUY" | "SELL" : null;
  const symbol = typeof body["symbol"] === "string" ? body["symbol"] : null;
  const amountUsdt = typeof body["amountUsdt"] === "number" ? body["amountUsdt"] : undefined;
  const amountBase = typeof body["amountBase"] === "number" ? body["amountBase"] : undefined;
  if (!side || !symbol) {
    res.status(400).json({ ok: false, error: "side ve symbol zorunlu" });
    return;
  }
  try {
    const result = await manualOrder({ side, symbol, amountUsdt, amountBase });
    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

// ── Orchestrator ──────────────────────────────────────────────────────────────
router.get("/orchestrator/state", (_req, res) => {
  res.json(getOrchestratorState());
});

router.post("/orchestrator/override", (req, res) => {
  const active = Boolean((req.body as { active?: boolean }).active);
  setOrchestratorOverride(active);
  res.json({ ok: true, overrideActive: active });
});

router.post("/orchestrator/enabled", (req, res) => {
  const active = Boolean((req.body as { active?: boolean }).active);
  setOrchestratorEnabled(active);
  res.json({ ok: true, enabled: active });
});

router.post("/orchestrator/enabled/live", (req, res) => {
  const active = Boolean((req.body as { active?: boolean }).active);
  setLiveOrchestratorEnabled(active);
  res.json({ ok: true, liveEnabled: active });
});

router.post("/orchestrator/enabled/shadow", (req, res) => {
  const active = Boolean((req.body as { active?: boolean }).active);
  setShadowOrchestratorEnabled(active);
  if (active) activateShadowScan();
  res.json({ ok: true, shadowEnabled: active });
});

router.get("/autotrade/shadow-trades", (_req, res) => {
  const raw = getShadowEngineRawState();
  const trades = (raw.shadowTrades as Array<{ ts: number; coin: string; side: string; price: number; qty: number; cost: number; pnl?: number; pnlPct?: number; reason?: string }>)
    .slice(0, 50);
  res.json(trades);
});

router.get("/autotrade/scan-summary", (_req, res) => {
  res.json(getLastScanSummary());
});

router.get("/autotrade/coin-list", (_req, res) => {
  res.json(getMonitoredCoinList());
});

// ── Acil Çıkış — tüm live pozisyonları piyasa emriyle kapat ──────────────────
router.post("/autotrade/emergency-close", async (req, res) => {
  try {
    const result = await emergencyCloseAll();
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Emergency close failed");
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Shadow Acil Çıkış — tüm shadow pozisyonları sanal fiyatlardan kapat ──────
router.post("/autotrade/shadow-emergency-close", (req, res) => {
  try {
    const result = emergencyCloseShadow();
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Shadow emergency close failed");
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Shadow holding coin toggle ────────────────────────────────────────────────
router.post("/autotrade/shadow-toggle-holding", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = toggleHoldingCoin(coin);
  res.json({ ok: true, ...result });
});

// ── Shadow Coin Listesi Yönetimi ──────────────────────────────────────────────

router.get("/autotrade/shadow-coin-list", (_req, res) => {
  res.json({ ok: true, coinList: getShadowCoinListState() });
});

router.post("/autotrade/shadow-coin-add", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = addShadowCoin(coin);
  res.json(result);
});

router.post("/autotrade/shadow-coin-remove", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = removeShadowCoin(coin);
  res.json(result);
});

router.post("/autotrade/shadow-coin-pause", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = toggleManualPauseShadowCoin(coin);
  res.json(result);
});

router.post("/autotrade/shadow-coin-reset", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = resetShadowCoinData(coin);
  res.json(result);
});

// ── Shadow Coin Öneri Sistemi ─────────────────────────────────────────────────

router.get("/autotrade/shadow-coin-suggestions", (_req, res) => {
  res.json({ ok: true, ...getAdvisorState() });
});

router.post("/autotrade/shadow-coin-scan-now", async (_req, res) => {
  const state = await runShadowCoinScan();
  res.json({ ok: true, ...state });
});

router.post("/autotrade/shadow-coin-apply-suggestions", (req, res) => {
  const { coins } = req.body as { coins?: string[] };
  if (!Array.isArray(coins) || coins.length === 0) {
    res.status(400).json({ ok: false, error: "coins array required" }); return;
  }
  const result = applyShadowCoinList(coins);
  res.json(result);
});

router.post("/autotrade/shadow-coin-queue", (req, res) => {
  const { coin } = req.body as { coin?: string };
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = queueShadowCoin(coin);
  res.json(result);
});

router.delete("/autotrade/shadow-coin-queue/:coin", (req, res) => {
  const { coin } = req.params;
  if (!coin) { res.status(400).json({ ok: false, error: "coin required" }); return; }
  const result = dequeueShadowCoin(coin);
  res.json(result);
});

router.post("/autotrade/shadow-coin-auto-apply", (req, res) => {
  const { enabled } = req.body as { enabled?: boolean };
  if (typeof enabled !== "boolean") {
    res.status(400).json({ ok: false, error: "enabled (boolean) required" }); return;
  }
  setAutoApply(enabled);
  res.json({ ok: true, autoApply: enabled });
});

router.post("/orchestrator/trigger", async (_req, res) => {
  const decision = await triggerOrchestration();
  res.json(decision);
});

router.post("/orchestrator/chaos-timeout", (req, res) => {
  const hours = Number((req.body as { hours?: unknown }).hours);
  if (!isFinite(hours) || hours < 0.5 || hours > 24) {
    res.status(400).json({ ok: false, error: "hours: 0.5–24 arası olmalı" });
    return;
  }
  setChaosTimeoutHours(hours);
  res.json({ ok: true, chaosTimeoutHours: hours });
});

router.get("/orchestrator/chaos-allow", (_req, res) => {
  res.json({ shadowChaosAllow: getShadowChaosAllow(), liveChaosAllow: getLiveChaosAllow() });
});

router.post("/orchestrator/chaos-allow", (req, res) => {
  const body = req.body as { shadowChaosAllow?: unknown; liveChaosAllow?: unknown };
  const shadow = typeof body.shadowChaosAllow === "boolean" ? body.shadowChaosAllow : getShadowChaosAllow();
  const live   = typeof body.liveChaosAllow   === "boolean" ? body.liveChaosAllow   : getLiveChaosAllow();
  setChaosAllow(shadow, live);
  res.json({ ok: true, shadowChaosAllow: shadow, liveChaosAllow: live });
});

router.post("/orchestrator/send-telegram", async (_req, res) => {
  if (!isTelegramEnabled()) {
    res.json({ ok: false, message: "Telegram aktif değil" });
    return;
  }
  const state = getOrchestratorState();
  const dec = state.lastDecision;
  const scenarioEmoji: Record<string, string> = { BULL: "🚀", SIDEWAYS: "⚖️", CHAOS: "🛑", RECOVERY: "🔄" };
  const modeLabel: Record<string, string> = {
    TURBO: "Turbo", CONSERVATIVE: "Muhafazakâr", GROWTH: "Büyüme", FREKANS: "Frekans", SAFE: "Güvenli",
  };
  const lines: string[] = [`🧠 *Orkestratör Durumu*`];
  if (dec) {
    lines.push(
      `Senaryo: ${scenarioEmoji[dec.scenario] ?? ""} ${dec.scenario}`,
      `Mod: ${modeLabel[dec.activeMode] ?? dec.activeMode}`,
      `Neden: ${dec.reason}`,
      `Bütçe: %${dec.budgetPct} · Max pozisyon: ${dec.maxPositions}`,
      `Yeni giriş: ${dec.allowNewEntries ? "✅ Açık" : "🔒 Kapalı"}`,
    );
  } else {
    lines.push("Henüz karar verilmedi");
  }
  lines.push(
    `Son çalışma: ${state.lastRunAt ? new Date(state.lastRunAt).toLocaleString("tr-TR") : "—"}`,
    `Geçmiş kararlar: ${state.history.length}`,
  );
  if (state.overrideActive) lines.push("⚠️ Override aktif — manuel mod korunuyor");
  if (state.chaosStartedAt && dec?.scenario === "CHAOS") {
    const elapsedMin = Math.floor((Date.now() - state.chaosStartedAt) / 60_000);
    lines.push(`🛑 CHAOS ${elapsedMin} dk süredir aktif`);
  }
  await sendTelegram(lines.join("\n"));
  res.json({ ok: true });
});

// POST /api/autotrade/emergency-exit
// Tüm açık pozisyonlar piyasa fiyatından kapanır, korunan coinler (BTC/ETH/BNB/XRP) hariç wallet bakiyeleri satılır, botlar durdurulur
router.post("/autotrade/emergency-exit", async (req, res) => {
  try {
    req.log.warn("EMERGENCY EXIT triggered");

    const results = {
      closedLive:  [] as string[],
      closedRmse:  [] as string[],
      sold:        [] as string[],
      errors:      [] as string[],
    };

    stopSimpleBot();
    const cur = getAutoTradeState();
    updateAutoTradeConfig({ enabled: false, buyAmountUsdt: cur.buyAmountUsdt });

    await Promise.allSettled([
      (async () => {
        try {
          const r = await emergencyCloseAll();
          results.closedLive = (r as unknown as { closed?: string[] }).closed ?? [];
        } catch (e) { results.errors.push(`DCA: ${String(e)}`); }
      })(),
      (async () => {
        try {
          const r = await emergencyCloseAllSimpleBot();
          results.closedRmse = r.closed ?? [];
        } catch (e) { results.errors.push(`RMSE: ${String(e)}`); }
      })(),
    ]);

    const allCoins = listCoins();
    for (const { coin } of allCoins) {
      try {
        const r = await walletSellCoin(coin);
        if (r.ok) results.sold.push(coin);
        else results.errors.push(`${coin}: satılamadı`);
      } catch (e) { results.errors.push(`${coin}: ${String(e)}`); }
    }

    const closed = [...results.closedLive, ...results.closedRmse];
    const msg = [
      "🚨 ACİL ÇIKIŞ YAPILDI — TÜM PORTFÖY SATILDI",
      `Kapatılan: ${closed.join(", ") || "—"}`,
      `Satılan: ${results.sold.join(", ") || "—"}`,
      results.errors.length ? `Hatalar: ${results.errors.join("; ")}` : "",
    ].filter(Boolean).join("\n");
    try { await sendTelegram(msg); } catch { /* ignore */ }

    req.log.warn({ results }, "Emergency exit complete");
    res.json({ ok: true, closedLive: results.closedLive, closedRmse: results.closedRmse, sold: results.sold, errors: results.errors });
  } catch (err) {
    req.log.error({ err }, "Emergency exit failed");
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// ── APEX Engine ───────────────────────────────────────────────────────────────

router.get("/autotrade/apex", (req, res) => {
  const state  = getApexState();
  const scores = getApexLastScores();
  res.json({ ok: true, ...state, currentScores: scores });
});

router.post("/autotrade/apex/toggle", (req, res) => {
  const { active, target } = req.body as { active?: boolean; target?: "live" | "shadow" | "both" };
  if (typeof active !== "boolean") {
    res.status(400).json({ ok: false, error: "active (boolean) required" }); return;
  }
  const t = target === "live" || target === "shadow" ? target : "both";
  setApexActive(active, t);
  req.log.info({ active, target: t }, "apex: toggle");
  res.json({ ok: true, active, target: t });
});

router.post("/autotrade/apex/run-now", async (req, res) => {
  try {
    const decision = await runApexNow();
    res.json({ ok: true, decision });
  } catch (err) {
    req.log.error({ err }, "apex: run-now hatası");
    res.status(500).json({ ok: false, error: String(err) });
  }
});

router.get("/autotrade/apex/preview", (req, res) => {
  const side = (req.query["side"] as string) === "shadow" ? "shadow" : "live";
  const ctx      = buildApexContext(side);
  const decision = computeApexDecision(ctx);
  res.json({ ok: true, decision, ctx });
});

// ── GAZAP Engine Routes ────────────────────────────────────────────────────────

router.get("/autotrade/gazap/state", (req, res) => {
  const side = (req.query["side"] as string) === "shadow" ? "shadow" : "live";
  const snap = getGazapSnapshot(side);
  const audit = getGazapAudit(20);
  res.json({ ok: true, snap, audit, active: isGazapActive(), running: isGazapRunning() });
});

router.get("/autotrade/gazap/both", (req, res) => {
  const live   = getGazapSnapshot("live");
  const shadow = getGazapSnapshot("shadow");
  const audit  = getGazapAudit(30);
  res.json({ ok: true, live, shadow, audit, active: isGazapActive(), running: isGazapRunning() });
});

router.post("/autotrade/gazap/toggle", (req, res) => {
  const { side, enabled } = req.body as { side: "live" | "shadow"; enabled: boolean };
  if (side !== "live" && side !== "shadow") {
    res.status(400).json({ ok: false, error: "side must be live or shadow" });
    return;
  }
  setGazapEnabled(side, enabled);
  res.json({ ok: true, side, enabled });
});

router.post("/autotrade/gazap/run-now", (req, res) => {
  const { side } = req.body as { side?: "live" | "shadow" };
  const s = side === "shadow" ? "shadow" : "live";
  runGazapNow(s);
  res.json({ ok: true, side: s });
});

router.post("/autotrade/gazap/promote", (_req, res) => {
  const result = gazapPromote();
  res.json(result);
});

router.post("/autotrade/gazap/toggle-cb", (req, res) => {
  const { side, enabled } = req.body as { side: "live" | "shadow"; enabled: boolean };
  if (side !== "live" && side !== "shadow") { res.status(400).json({ error: "side gerekli" }); return; }
  setGazapCbEnabled(side, !!enabled);
  res.json({ ok: true, side, cbEnabled: !!enabled });
});

router.post("/autotrade/gazap/reset-drift", (req, res) => {
  const { side } = req.body as { side?: string };
  const s = side === "shadow" ? "shadow" : side === "both" ? "both" : "live";
  resetGazapDrift(s as "live" | "shadow" | "both");
  res.json({ ok: true, side: s, message: `Drift sıfırlandı (${s})` });
});

// ── ML Bridge Routes ────────────────────────────────────────────────────────

router.get("/autotrade/ml-bridge", (_req, res) => {
  res.json(getMLBridgeCache());
});

router.post("/autotrade/ml-bridge/refresh", (_req, res) => {
  try {
    updateMLBridge();
    res.json({ ok: true, cache: getMLBridgeCache() });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// ── Apex Coin Lists (blacklist / whitelist) ─────────────────────────────────

router.get("/autotrade/apex/coin-lists", (_req, res) => {
  res.json(loadCoinLists());
});

router.post("/autotrade/apex/coin-lists", (req, res) => {
  const { action, coin } = req.body as { action: string; coin: string };
  if (!action || !coin) { res.status(400).json({ ok: false, error: "action ve coin gerekli" }); return; }
  const lists = loadCoinLists();
  const c = coin.trim().toUpperCase();

  if (action === "blacklist")     { if (!lists.blacklist.includes(c)) lists.blacklist.push(c); }
  else if (action === "unblacklist") { lists.blacklist = lists.blacklist.filter(x => x !== c); }
  else if (action === "whitelist")   { if (!lists.whitelist.includes(c)) lists.whitelist.push(c); }
  else if (action === "unwhitelist") { lists.whitelist = lists.whitelist.filter(x => x !== c); }
  else { res.status(400).json({ ok: false, error: "Bilinmeyen action" }); return; }

  saveCoinLists(lists);
  req.log.info({ action, coin: c }, "apex coin-lists güncellendi");
  res.json({ ok: true, lists });
});

// ── GET /api/autotrade/ml-status ─────────────────────────────────────────────

const _ML_DATA_DIR      = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const MODEL_SUMMARY_PATH = "/root/artifacts/ml-service/models/training_summary.json";

router.get("/autotrade/ml-status", async (_req, res) => {
  try {
    const [mlAvailable, mlCache, gazapLive, gazapShadow, apexState] = await Promise.all([
      checkMLService(),
      Promise.resolve(getMLBridgeCache()),
      Promise.resolve(getGazapState("live")),
      Promise.resolve(getGazapState("shadow")),
      Promise.resolve(getApexState()),
    ]);

    // Kapalı işlem sayısı
    let closedTrades = 0;
    try {
      const raw = JSON.parse(readFileSync(join(_ML_DATA_DIR, "closed-trades.json"), "utf-8")) as unknown[];
      closedTrades = raw.length;
    } catch { /* ignore */ }

    // Strateji kayıt sayısı (KAOS + AUTO_TUNE dahil tüm modlar)
    const strategyRecords = getTotalStrategyTrades();

    // Model özeti (eğitim sonrası dosyası)
    let trainSummary: Record<string, unknown> = {};
    try {
      if (existsSync(MODEL_SUMMARY_PATH)) {
        trainSummary = JSON.parse(readFileSync(MODEL_SUMMARY_PATH, "utf-8")) as Record<string, unknown>;
      }
    } catch { /* ignore */ }

    // XGBoost servis health detayı
    let xgboostModels: string[] = [];
    try {
      const h = await fetch("http://localhost:8090/health", { signal: AbortSignal.timeout(1000) });
      const hd = await h.json() as { models?: string[] };
      xgboostModels = hd.models ?? [];
    } catch { /* ignore */ }

    const mlRecords = mlCache.totalTrades;
    const trainThreshold = 1000;

    const status = {
      xgboost: {
        serviceOnline: mlAvailable,
        modelsReady:   mlAvailable,
        serviceUrl:    "http://localhost:8090",
        models:        xgboostModels,
        lastPredictAt: null,
        predictCount:  0,
        errorCount:    0,
        lastError:     null,
      },
      mlBridge: {
        active:       mlCache.updatedAt > 0,
        lastUpdateAt: mlCache.updatedAt || null,
        totalTrades:  mlCache.totalTrades,
        coinCount:    mlCache.coinRanking?.length ?? 0,
        bannedCombos: mlCache.bannedCombos?.length ?? 0,
        kellyModes:   Object.keys(mlCache.kellyByMode ?? {}).length,
        nextUpdateIn: null,
      },
      gazap: {
        liveEnabled:    gazapLive?.enabled ?? false,
        shadowEnabled:  gazapShadow?.enabled ?? false,
        livePhase:      gazapLive?.phase ?? "stable",
        shadowPhase:    gazapShadow?.phase ?? "stable",
        lastRunAt:      gazapLive?.lastRunAt ?? null,
        experimentsRun: getGazapAudit(100).filter(a => a.verdict === "EXPERIMENT_START").length,
        lastAction:     getGazapAudit(1)[0]?.action ?? null,
      },
      apex: {
        active:          apexState.active,
        target:          apexState.target,
        locked:          apexState.locked,
        lastDecisionAt:  apexState.lastDecision?.ts ?? null,
        decisionsTotal:  apexState.history?.length ?? 0,
        mlBonusApplied:  0,
      },
      dataCollection: {
        mlRecords,
        closedTrades,
        strategyRecords,
        mlReadyForTrain: mlRecords >= trainThreshold,
        trainThreshold,
      },
      models: [
        {
          name:        "Outcome Model (WIN/LOSS)",
          key:         "outcome",
          active:      mlAvailable,
          loaded:      mlAvailable,
          error:       null,
          lastTrainAt: (trainSummary.trained_at as number | null) ?? null,
          accuracy:    ((trainSummary.outcome_model as { accuracy?: number } | null)?.accuracy) ?? null,
          auc:         ((trainSummary.outcome_model as { auc?: number } | null)?.auc) ?? null,
          sampleCount: (trainSummary.records as number) ?? 0,
          source:      mlAvailable ? "xgboost" as const : "rule_based" as const,
        },
        {
          name:        "Coin Score Model",
          key:         "coin",
          active:      mlAvailable,
          loaded:      mlAvailable,
          error:       null,
          lastTrainAt: (trainSummary.trained_at as number | null) ?? null,
          accuracy:    null,
          auc:         null,
          sampleCount: (trainSummary.records as number) ?? 0,
          source:      mlAvailable ? "xgboost" as const : "statistical" as const,
        },
        {
          name:        "ML Bridge (Coin Ranking)",
          key:         "ml_bridge",
          active:      (mlCache.updatedAt ?? 0) > 0,
          loaded:      mlCache.totalTrades > 0,
          error:       null,
          lastTrainAt: mlCache.updatedAt || null,
          accuracy:    null,
          auc:         null,
          sampleCount: mlCache.totalTrades,
          source:      "statistical" as const,
        },
      ],
    };

    res.json(status);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── GET /api/autotrade/ml-learning-progress ──────────────────────────────────

router.get("/autotrade/ml-learning-progress", (_req, res) => {
  const mlCache   = getMLBridgeCache();
  const analytics = getAnalytics();
  const gazapLog  = getGazapAudit(200);

  const totalTrades = mlCache.totalTrades || analytics.totalTrades || 0;

  let closedTrades = totalTrades;
  try {
    const raw = JSON.parse(
      readFileSync(join(_ML_DATA_DIR, "closed-trades.json"), "utf-8")
    ) as unknown[];
    closedTrades = raw.length;
  } catch { /* ignore */ }

  const strategyRecords = getTotalStrategyTrades();
  const maturity        = computeMaturityStatus();

  const gazapExperiments = gazapLog.filter(l => l.verdict === "EXPERIMENT_START").length;
  const gazapCommits     = gazapLog.filter(l => l.verdict === "COMMITTED").length;
  const gazapSuccess     = gazapLog.filter(l => l.verdict === "COMMITTED" && (l as any).gain > 0).length;

  const lossBreakdown = getLossBreakdown(100);
  const latePct   = lossBreakdown.find(b => b.category === "LATE_ENTRY")?.sharePct       ?? 0;
  const volPct    = lossBreakdown.find(b => b.category === "VOLATILITY_SPIKE")?.sharePct ?? 0;
  const regimePct = lossBreakdown.find(b => b.category === "REGIME_MISMATCH")?.sharePct  ?? 0;

  // modelConfidence = (auc - 0.50) / 0.50 * 100 → reverse: auc = 0.50 + mc/200
  const auc        = 0.50 + maturity.metrics.modelConfidence / 200;
  const commitSucc = maturity.metrics.commitSuccess;

  /** Baraj aşılmışsa escalate, yoksa normal yüzde */
  function pct(current: number, min: number, max: number): number {
    return Math.min(100, Math.round((Math.max(0, current - min) / (max - min)) * 100));
  }

  /** graduated status: met → learning beyond initial target */
  function status(current: number, basic: number, advanced: number): string {
    if (current < basic) return "learning";
    if (current < advanced) return "learned";
    return "mastered";
  }

  const coinRankLen = mlCache.coinRanking?.length ?? 0;

  // ── Seviye 1: Temel öğrenme (düşük eşik) ──────────────────────────────────
  const lv1Items = [
    {
      label:       "Sinyal Kalitesi",
      description: closedTrades >= 500
        ? `${closedTrades} işlem — gelişmiş sinyal pattern'i aktif`
        : closedTrades >= 50
        ? `${closedTrades}/500 işlem — sinyal kalibrasyonu devam ediyor`
        : `Sinyal öğrenmek için ${50 - closedTrades} işlem daha`,
      progress:    pct(closedTrades, 0, 500),
      status:      status(closedTrades, 50, 500),
      color:       "#5856d6",
      icon:        "⚡",
      dataPoints:  closedTrades,
      minRequired: 50,
      nextTarget:  500,
    },
    {
      label:       "Zarar Sınıflandırma",
      description: latePct > 0 || volPct > 0
        ? `Geç giriş: %${latePct.toFixed(0)} · Volatilite: %${volPct.toFixed(0)} · Rejim: %${regimePct.toFixed(0)}`
        : closedTrades >= 30 ? "Zarar kategorileri tamamlandı" : `${Math.max(0, 30 - closedTrades)} işlem daha`,
      progress:    pct(closedTrades, 0, 500),
      status:      status(closedTrades, 30, 500),
      color:       "#ff3b30",
      icon:        "🔍",
      dataPoints:  closedTrades,
      minRequired: 30,
      nextTarget:  500,
    },
    {
      label:       "Coin Başarı Oranı",
      description: coinRankLen >= 10
        ? `${coinRankLen} coin analiz edildi · ${mlCache.bannedCombos?.length ?? 0} yasaklı kombinasyon · derin ranking aktif`
        : coinRankLen >= 5
        ? `${coinRankLen}/10 coin — ranking genişliyor`
        : `Coin ranklaması için ${Math.max(0, 5 - coinRankLen)} coin daha`,
      progress:    pct(coinRankLen, 0, 10),
      status:      status(coinRankLen, 5, 10),
      color:       "#30d158",
      icon:        "🏆",
      dataPoints:  coinRankLen,
      minRequired: 5,
      nextTarget:  10,
    },
    {
      label:       "Saat Optimizasyonu",
      description: strategyRecords >= 1000
        ? `${strategyRecords} kayıt — saat bazlı strateji optimize edildi`
        : strategyRecords >= 100
        ? `${strategyRecords}/1000 kayıt — daha hassas saat haritası için devam`
        : `${Math.max(0, 100 - strategyRecords)} işlem daha gerekli`,
      progress:    pct(strategyRecords, 0, 1000),
      status:      status(strategyRecords, 100, 1000),
      color:       "#ff9f0a",
      icon:        "🕐",
      dataPoints:  strategyRecords,
      minRequired: 100,
      nextTarget:  1000,
    },
    {
      label:       "GAZAP Parametre Tünü",
      description: gazapCommits >= 10
        ? `${gazapCommits} commit · ${gazapExperiments} deney · başarı oranı %${commitSucc}`
        : gazapCommits >= 3
        ? `${gazapCommits}/10 commit — daha fazla optimizasyon için GAZAP'ın çalışması gerekiyor`
        : gazapCommits > 0
        ? `${gazapCommits} commit · ${gazapExperiments} deney — TP/SL/QualMin ayarlandı`
        : "GAZAP henüz deney yapmadı — zarar birikmesi bekleniyor",
      progress:    pct(gazapCommits, 0, 10),
      status:      status(gazapCommits, 3, 10),
      color:       "#ff6b35",
      icon:        "⚙️",
      dataPoints:  gazapCommits,
      minRequired: 3,
      nextTarget:  10,
    },
    {
      label:       "Kelly Pozisyon Boyutu",
      description: closedTrades >= 500
        ? `${Object.keys(mlCache.kellyByMode ?? {}).length} mod kalibre edildi — dinamik boyutlandırma aktif`
        : closedTrades >= 10
        ? `${closedTrades}/500 işlem — Kelly hassasiyeti artıyor`
        : `Kelly için ${Math.max(0, 10 - closedTrades)} işlem daha`,
      progress:    pct(closedTrades, 0, 500),
      status:      status(closedTrades, 10, 500),
      color:       "#64d2ff",
      icon:        "💰",
      dataPoints:  closedTrades,
      minRequired: 10,
      nextTarget:  500,
    },
    {
      label:       "XGBoost Modeli",
      description: auc >= 0.70
        ? `AUC ${(auc).toFixed(3)} — Model olgun (hedef ≥0.70 ✅)`
        : auc >= 0.65
        ? `AUC ${(auc).toFixed(3)} — Uygun (hedef ≥0.70 için daha fazla veri)`
        : closedTrades >= 1000
        ? `${closedTrades} kayıt hazır — AUC henüz yeterli değil`
        : `${closedTrades}/1000 ML kaydı birikti`,
      progress:    Math.min(100, Math.round((Math.max(0, (auc * 100) - 55) / (70 - 55)) * 100)),
      status:      auc >= 0.70 ? "mastered" : auc >= 0.65 ? "learned" : "learning",
      color:       "#bf5af2",
      icon:        "🤖",
      dataPoints:  closedTrades,
      minRequired: 1000,
      nextTarget:  5000,
    },
  ];

  // ── Seviye 2: İleri hedefler (aktif sonra göster) ─────────────────────────
  const allBasicMet = closedTrades >= 50 && gazapCommits >= 3 && coinRankLen >= 5;
  const lv2Items = allBasicMet ? [
    {
      label:       "Rejim Doğruluğu",
      description: maturity.metrics.regimeAccuracy >= 85
        ? `%${maturity.metrics.regimeAccuracy} doğruluk — rejim tespiti olgun`
        : `Rejim doğruluğu %${maturity.metrics.regimeAccuracy} — hedef ≥%85`,
      progress:    pct(maturity.metrics.regimeAccuracy, 60, 90),
      status:      maturity.metrics.regimeAccuracy >= 85 ? "mastered" : "learned",
      color:       "#00c7be",
      icon:        "🌊",
      dataPoints:  maturity.metrics.regimeAccuracy,
      minRequired: 75,
      nextTarget:  90,
      tier:        2,
    },
    {
      label:       "Commit Başarı Oranı",
      description: commitSucc >= 60
        ? `%${commitSucc} başarı — GAZAP tutarlı kâr sağlıyor`
        : gazapCommits >= 3
        ? `%${commitSucc} başarı — hedef ≥%60 (${gazapSuccess}/${gazapCommits} commit kârlı)`
        : "3+ commit tamamlanınca hesaplanacak",
      progress:    pct(commitSucc, 0, 60),
      status:      commitSucc >= 60 ? "mastered" : gazapCommits >= 3 ? "learned" : "learning",
      color:       "#34c759",
      icon:        "✅",
      dataPoints:  commitSucc,
      minRequired: 40,
      nextTarget:  60,
      tier:        2,
    },
    {
      label:       "Shadow → Live Geçişi",
      description: maturity.metrics.shadowSimilarity >= 80
        ? `%${maturity.metrics.shadowSimilarity} benzerlik — shadow başarılı tahmin ediyor`
        : `%${maturity.metrics.shadowSimilarity} benzerlik — hedef ≥%80`,
      progress:    pct(maturity.metrics.shadowSimilarity, 40, 80),
      status:      maturity.metrics.shadowSimilarity >= 80 ? "mastered" : "learned",
      color:       "#ff2d55",
      icon:        "👁️",
      dataPoints:  maturity.metrics.shadowSimilarity,
      minRequired: 60,
      nextTarget:  80,
      tier:        2,
    },
  ] : [];

  const allItems = [...lv1Items, ...lv2Items];
  const masteredCount = allItems.filter(i => i.status === "mastered").length;
  const learnedCount  = allItems.filter(i => i.status !== "learning").length;
  const overallPct    = Math.round((learnedCount / allItems.length) * 100);

  const stage: "collecting" | "learning" | "trained" | "optimizing" | "mastered" =
    masteredCount >= 7                              ? "mastered"   :
    closedTrades  >= 1000 && learnedCount >= 6      ? "trained"    :
    learnedCount  >= 4                              ? "optimizing" :
    learnedCount  >= 2                              ? "learning"   : "collecting";

  res.json({ items: allItems, overallPct, totalTrades: closedTrades, stage });
});

// ── POST /api/autotrade/ml-retrain ───────────────────────────────────────────

router.post("/autotrade/ml-retrain", async (req, res) => {
  try {
    const { exec } = await import("node:child_process");
    exec(
      "cd /root/artifacts/ml-service && python3 ml-trainer.py >> /var/log/ml-trainer.log 2>&1",
      (err) => { if (err) req.log.warn({ err }, "ml-retrain: trainer hatası"); },
    );
    res.json({ ok: true, message: "Eğitim başlatıldı — arka planda çalışıyor" });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// ── RMSE 3.0 ──────────────────────────────────────────────────────────────────

import {
  getRMSE3State, setRMSE3Enabled, getLeaderboard,
  getChampions, getActivePersonality, PERSONALITIES,
} from "../lib/rmse-engine.js";

// GET /api/autotrade/rmse3
router.get("/autotrade/rmse3", (_req, res) => {
  res.json({
    state:        getRMSE3State(),
    leaderboard:  getLeaderboard(),
    champions:    getChampions(),
    personality:  getActivePersonality(),
    personalities: PERSONALITIES,
  });
});

// POST /api/autotrade/rmse3/toggle
router.post("/autotrade/rmse3/toggle", (req, res) => {
  const { enabled } = req.body as { enabled: boolean };
  setRMSE3Enabled(Boolean(enabled));
  res.json({ ok: true, enabled: Boolean(enabled) });
});

router.get("/system/bot-health", (_req, res) => {
  res.json(getBotHealthBoth());
});

router.get("/system/bot-health/live", (_req, res) => {
  res.json(getBotHealth("live"));
});

router.get("/system/bot-health/shadow", (_req, res) => {
  res.json(getBotHealth("shadow"));
});

router.get("/system/dynamic-scanner", (_req, res) => {
  res.json(getDynamicScannerState());
});

router.get("/system/market-overview", async (_req, res) => {
  try {
    const { getMarketOverview }     = await import("../lib/market-overview.js");
    const { getActiveMarketContext } = await import("../lib/orchestrator.js");
    const orchCtx    = getActiveMarketContext();
    const orchBreadth = orchCtx?.breadthPct ?? undefined;
    const overview   = await getMarketOverview(orchBreadth);
    res.json(overview);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get("/autotrade/ml-levels", (_req, res) => {
  try {
    const cache      = getMLBridgeCache();
    const analytics  = getAnalytics();
    const gazapAudit = getGazapAudit(50);
    const status = computeMLLevelStatus(
      cache.totalTrades,
      analytics as unknown as Record<string, unknown>,
      cache as unknown as Record<string, unknown>,
      gazapAudit,
    );
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── Strategy Dashboard ─────────────────────────────────────────────────────────

router.get("/autotrade/strategy-dashboard", (_req, res) => {
  try {
    const perf = getAllPerformance();
    const kellyStats = getKellyStats();
    const extraModes = ["KAOS", "SNIPER"] as const;
    for (const mode of extraModes) {
      if (!perf.modes[mode]) {
        perf.modes[mode] = {
          live:   getStrategyStats(mode as Parameters<typeof getStrategyStats>[0], "live"),
          shadow: getStrategyStats(mode as Parameters<typeof getStrategyStats>[0], "shadow"),
        };
      }
    }
    res.json({ ...perf, kellyStats });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── Dynamic Kelly ──────────────────────────────────────────────────────────────

router.get("/autotrade/kelly-stats", (_req, res) => {
  res.json(getKellyStats());
});

router.post("/autotrade/kelly-reset-drawdown", (_req, res) => {
  resetKellyDrawdown();
  res.json({ ok: true, stats: getKellyStats() });
});

// ── System Maturity ────────────────────────────────────────────────────────────

router.get("/autotrade/system-maturity", (_req, res) => {
  try {
    res.json(computeMaturityStatus());
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get("/autotrade/generation-state", (_req, res) => {
  res.json(getGenerationState());
});

router.post("/autotrade/generation/new", (req, res) => {
  const { name, reason } = req.body as { name: string; reason: string };
  openNewGeneration(name, reason);
  res.json({ ok: true, state: getGenerationState() });
});

// ── HIL endpoints ─────────────────────────────────────────────────────────────
router.get("/autotrade/hil/state", (_req, res) => res.json(getHILState()));

router.get("/autotrade/hil/feed", (req, res) => {
  const limit = Math.min(500, parseInt((req.query.limit as string) ?? "15") || 15);
  res.json({ records: getHILFeed(limit), state: getHILState() });
});

router.get("/autotrade/hil/predictions", (_req, res) => res.json(getHILPredictions(50)));

router.post("/autotrade/hil/influence", (req, res) => {
  const { enabled } = req.body as { enabled: boolean };
  const result = setHILManualInfluence(enabled);
  res.json({ ...result, state: getHILState() });
});

router.get("/autotrade/hil/memory", (_req, res) => res.json(getCoinRegimeMemory()));

router.get("/autotrade/hil/patterns", (_req, res) => res.json(getNewsPatternStats()));

router.get("/autotrade/hil/missed", (_req, res) => res.json(getMissedOpportunities(50)));

export default router;

void SUPPORTED_SYMBOLS;
