/**
 * shadow-engine.ts — Paper-trade state manager (zero circular deps)
 * autotrade-engine bu modülü güvenle import eder.
 * shadow-bot.ts public API'yi bu modüle delege eder.
 */
import { logger } from "./logger.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { recordShadowTuneTrade } from "./rmse-tune-engine.js";
import { sendAlert } from "./notifier.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrade as recordAnalyticsTrade } from "./analytics-engine.js";
import { recordStrategyTrade } from "./strategy-performance.js";
import { getEffectiveShadowMode } from "./strategy-mode.js";
import { computeKellySize, recordKellyTrade } from "./dynamic-kelly.js";
import { getCachedBreadth, getCachedBtcChange24h, getCachedFearGreed, getCachedFundingRate } from "./market-overview.js";

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface ShadowEnginePosition {
  coin: string; qty: number; avgEntry: number; totalCost: number;
  buyCount: number; lastSellAt: number; slPct: number; tpPct: number;
  buyTimestamp: number; qualityScore?: number;
}
export interface ShadowEngineTrade {
  ts: number; coin: string; side: "buy" | "sell";
  price: number; qty: number; cost: number;
  pnl?: number; pnlPct?: number; reason?: string;
}
interface ShadowState {
  active: boolean; usdt: number; initialUsdt: number;
  positions: Record<string, ShadowEnginePosition>;
  trades: ShadowEngineTrade[];
  status: string; lastCheckAt: number;
  holdingCoins: string[];      // "holding/portföy" coinler — scalping PnL'ine dahil değil
  shadowCoinList: string[];    // bağımsız shadow coin listesi (boşsa live bot listesini takip eder)
  manualPausedCoins: string[]; // kullanıcının manuel durdurduğu coinler
}

// ── Disk ──────────────────────────────────────────────────────────────────────

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const STATE_FILE = join(DATA_DIR, "shadow-engine-state.json");

const emptyPos = (coin: string): ShadowEnginePosition => ({
  coin, qty: 0, avgEntry: 0, totalCost: 0, buyCount: 0, lastSellAt: 0,
  slPct: 0.40, tpPct: 0.35, buyTimestamp: 0,
});

// Dışarıdan set edilebilen regime cache (circular dep olmadan)
let _shadowRegime = "SIDEWAYS";
export function setShadowEngineRegime(regime: string): void { _shadowRegime = regime; }

// Seed portföy — shadow başladığında/sıfırlandığında otomatik holding olarak işaretlenir
const DEFAULT_HOLDING_COINS = ["BNB"];

let se: ShadowState = {
  active: false, usdt: 5000, initialUsdt: 5000,
  positions: {}, trades: [], status: "Hazır", lastCheckAt: 0,
  holdingCoins: [...DEFAULT_HOLDING_COINS],
  shadowCoinList: [],
  manualPausedCoins: [],
};

// Fiyat cache — autotrade-engine tarafından her scan sonrası güncellenir
const priceCache: Record<string, number> = {};

function persist(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(se, null, 2), "utf-8");
  } catch (err) { logger.warn({ err }, "shadow-engine: persist failed"); }
}

function load(): void {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf-8")) as Partial<ShadowState>;
    if (raw.usdt         !== undefined) se.usdt         = raw.usdt;
    if (raw.initialUsdt  !== undefined) se.initialUsdt  = raw.initialUsdt;
    if (raw.positions    !== undefined) se.positions    = raw.positions;
    if (raw.trades       !== undefined) se.trades       = raw.trades;
    if (raw.active       !== undefined) se.active       = raw.active;
    if (Array.isArray(raw.holdingCoins))       se.holdingCoins       = raw.holdingCoins;
    if (Array.isArray(raw.shadowCoinList))     se.shadowCoinList     = raw.shadowCoinList;
    if (Array.isArray(raw.manualPausedCoins))  se.manualPausedCoins  = raw.manualPausedCoins;
    logger.info(
      { trades: se.trades.length, active: se.active, holdingCoins: se.holdingCoins, shadowCoinList: se.shadowCoinList },
      "shadow-engine: loaded",
    );
  } catch { /* first run */ }
}
load();

// ── Shadow coin otomatik duraklatma ───────────────────────────────────────────
// 24 saatte 5+ zararlı işlem → coin 24 saat duraklatılır, Telegram bildirimi gönderilir

const shadowCoinPauseMap:  Record<string, number> = {};  // coin → pauseUntil timestamp
const shadowCoinLossCount: Record<string, number> = {};  // `coin_DATESTRING` → count

export function recordShadowTradeLoss(coin: string): void {
  const key = `${coin}_${new Date().toDateString()}`;
  shadowCoinLossCount[key] = (shadowCoinLossCount[key] ?? 0) + 1;
  const count = shadowCoinLossCount[key];

  if (count >= 5) {
    const pauseUntil = Date.now() + 24 * 60 * 60_000;
    shadowCoinPauseMap[coin] = pauseUntil;
    logger.warn({ coin, lossCount: count }, "Shadow: coin 24 saat duraklatıldı");
    void sendAlert(
      `⚠️ Shadow: ${coin} duraklatıldı`,
      `24 saatte ${count} zararlı işlem\n24 saat yeni shadow alım yok`,
    );
  }
}

export function isShadowCoinPaused(coin: string): boolean {
  const until = shadowCoinPauseMap[coin];
  if (!until) return false;
  if (Date.now() > until) {
    delete shadowCoinPauseMap[coin];
    return false;
  }
  return true;
}

// ── Holding coin yönetimi ─────────────────────────────────────────────────────

/** Bir coini "holding" (portföy tutma) olarak işaretle / kaldır. */
export function toggleHoldingCoin(coin: string): { holdingCoins: string[]; isHolding: boolean } {
  const idx = se.holdingCoins.indexOf(coin);
  if (idx === -1) {
    se.holdingCoins = [...se.holdingCoins, coin];
  } else {
    se.holdingCoins = se.holdingCoins.filter(c => c !== coin);
  }
  persist();
  const isHolding = se.holdingCoins.includes(coin);
  logger.info({ coin, isHolding }, "shadow-engine: holding coin güncellendi");
  return { holdingCoins: [...se.holdingCoins], isHolding };
}

export function getHoldingCoins(): string[] { return [...se.holdingCoins]; }

export function getShadowCoinPauseStatus(): Record<string, { pausedUntil: number; remainingMin: number }> {
  const result: Record<string, { pausedUntil: number; remainingMin: number }> = {};
  for (const [coin, until] of Object.entries(shadowCoinPauseMap)) {
    if (Date.now() <= until) {
      result[coin] = { pausedUntil: until, remainingMin: Math.ceil((until - Date.now()) / 60_000) };
    }
  }
  return result;
}

// ── Fiyat güncellemesi ────────────────────────────────────────────────────────

export function updateShadowEnginePrices(prices: Record<string, number>): void {
  // prices: { "SOL/USDT": 80.88, ... } formatı (autotrade-engine'den)
  for (const [sym, p] of Object.entries(prices)) {
    if (p > 0) priceCache[sym.split("/")[0] ?? sym] = p;
  }
}

/**
 * shadowMode=true için: her fiyat güncellemesinde shadow pozisyonlarını kontrol et.
 * Paralel mod için kullanılmaz (orada live satışlar hook ile shadow'u tetikler).
 */
export function checkShadowEngineExits(): void {
  if (!se.active) return;
  for (const [coin, pos] of Object.entries(se.positions)) {
    if (pos.qty < 0.0000001 || pos.avgEntry <= 0) continue;
    const price = priceCache[coin];
    if (!price || price <= 0) continue;
    const pnlPct = ((price - pos.avgEntry) / pos.avgEntry) * 100;
    if (pnlPct <= -pos.slPct) {
      shadowEngineSell(coin, price, `🛑 SHADOW SL -%${pos.slPct.toFixed(1)} (${pnlPct.toFixed(2)}%)`);
    } else if (pnlPct >= pos.tpPct) {
      shadowEngineSell(coin, price, `🎯 SHADOW TP +%${pos.tpPct.toFixed(1)} (${pnlPct.toFixed(2)}%)`);
    }
  }
}

// ── Alım / Satım ──────────────────────────────────────────────────────────────

export function isShadowEngineActive(): boolean { return se.active; }

/** Satış öncesi avgEntry al — autotrade-engine PnL hesabı için */
export function getShadowAvgEntry(coin: string): number {
  return se.positions[coin]?.avgEntry ?? 0;
}

export function shadowEngineBuy(
  coin: string, amountUsdt: number, price: number, slPct = 0.40, tpPct = 0.35,
): void {
  if (!se.active || price <= 0) return;

  // Bağımsız shadow coin listesi kontrolü (liste doluysa sadece listedeki coinlere izin ver)
  if (se.shadowCoinList.length > 0 && !se.shadowCoinList.includes(coin)) {
    return;
  }

  // Manuel duraklatma kontrolü (kullanıcı tarafından durdurulmuş)
  if (se.manualPausedCoins.includes(coin)) {
    logger.info({ coin }, "Shadow: coin manuel durdurulmuş — alım engellendi");
    se.status = `Shadow: ${coin} manuel olarak durduruldu`;
    return;
  }

  // Otomatik duraklatma kontrolü (24h kayıp limiti)
  if (isShadowCoinPaused(coin)) {
    logger.info({ coin }, "Shadow: coin duraklatılmış — alım engellendi");
    se.status = `Shadow: ${coin} duraklatılmış (24h limit)`;
    return;
  }

  // %20 rezerv kuralı — toplam shadow değerinin %20'si USDT'de kalmalı
  const totalValue     = getShadowEngineTotalValue();
  const rezerv         = totalValue * 0.20;
  const kullanilabilir = Math.max(0, se.usdt - rezerv);
  if (kullanilabilir < 1) {
    logger.info({ coin, se_usdt: se.usdt, rezerv: rezerv.toFixed(2) }, "Shadow: %20 rezerv limiti — alım engellendi");
    se.status = `Shadow rezerv: $${rezerv.toFixed(2)} ayrıldı, alım yok`;
    return;
  }

  const safeUsdt = Math.min(amountUsdt, kullanilabilir, se.usdt - 0.01);
  if (safeUsdt < 1) {
    logger.warn({ coin, amountUsdt, usdtAvail: se.usdt }, "shadow-engine: USDT yetersiz");
    return;
  }
  const qty     = safeUsdt / price;
  const pos     = se.positions[coin] ?? emptyPos(coin);
  const newQty  = pos.qty + qty;
  const newCost = pos.totalCost + safeUsdt;
  const isNewPos = pos.qty < 0.0000001;
  se.positions[coin] = {
    coin, qty: newQty, avgEntry: newCost / newQty, totalCost: newCost,
    buyCount: pos.buyCount + 1, lastSellAt: pos.lastSellAt, slPct, tpPct,
    buyTimestamp: isNewPos ? Date.now() : pos.buyTimestamp,
  };
  se.usdt -= safeUsdt;
  se.trades.push({ ts: Date.now(), coin, side: "buy", price, qty, cost: safeUsdt });
  se.lastCheckAt = Date.now();
  se.status = `📝 SHADOW BUY ${coin}: $${safeUsdt.toFixed(2)} @ $${price.toFixed(4)}`;
  logger.info({ coin, price, qty: qty.toFixed(6), safeUsdt, left: se.usdt.toFixed(2) }, "SHADOW-ENGINE BUY");
  persist();
}

const SHADOW_COMMISSION_RATE = 0.00075; // BNB komisyon — %0.075 her yön

export function shadowEngineSell(coin: string, price: number, reason: string): void {
  const pos = se.positions[coin];
  if (!pos || pos.qty < 0.0000001 || price <= 0) return;
  const proceeds   = pos.qty * price;
  const grossPnl   = proceeds - pos.totalCost;
  // Komisyon düşülmüş net PnL (alış + satış tarafı)
  const commission = (pos.totalCost + proceeds) * SHADOW_COMMISSION_RATE;
  const pnl        = grossPnl - commission;
  const pnlPct     = pos.totalCost > 0 ? (pnl / pos.totalCost) * 100 : 0;
  se.usdt += proceeds;
  se.trades.push({ ts: Date.now(), coin, side: "sell", price, qty: pos.qty, cost: proceeds, pnl, pnlPct, reason });
  try { recordShadowTuneTrade({ coin, pnl, pnlPct, reason }); } catch { /* non-critical */ }

  // Dynamic Kelly öğrenmesi
  try {
    recordKellyTrade({
      mode:          getEffectiveShadowMode(),
      pnlUsdt:       pnl,
      pnlPct:        pnlPct ?? 0,
      portfolioUsdt: se.usdt,
      sniperScore:   0,
      confidence:    55,
    });
  } catch { /* non-critical */ }

  // ML + Strateji performans kaydı (shadow trade istatistiklerine dahil edilir)
  try {
    const holdMs = pos.buyTimestamp > 0 ? Date.now() - pos.buyTimestamp : 0;
    const mode   = getEffectiveShadowMode();
    recordAnalyticsTrade({
      symbol:       `${coin}USDT`,
      buyPrice:     pos.avgEntry,
      sellPrice:    price,
      amount:       pos.qty,
      buyTimestamp: new Date(pos.buyTimestamp > 0 ? pos.buyTimestamp : Date.now() - holdMs).toISOString(),
      regime:       _shadowRegime,
      exitReason:   reason,
      qualityScore: pos.qualityScore ?? 52,
      entryReason:  `SHADOW GREEN: ${coin}`,
    });
    recordStrategyTrade({
      mode,
      side:       "shadow",
      coin,
      pnl,
      pnlPct,
      durationMs: holdMs,
      regime:     _shadowRegime,
      hour:       new Date().getHours(),
      reason,
    });
  } catch { /* non-critical */ }

  // HIL kaydı (shadow)
  try {
    void import("./hil-engine.js").then(({ recordHILTrade }) =>
      import("./news-collector.js").then(({ getCoinSentiment }) =>
        import("./narrative-engine.js").then(async ({ computeHumanBehavior }) => {
          const sentiment = getCoinSentiment(coin);
          const behavior  = computeHumanBehavior(
            sentiment.positive, sentiment.negative, sentiment.total, 0
          );
          const fundingRate = await getCachedFundingRate();
          recordHILTrade({
            tradeId:          `shadow_${coin}_${Date.now()}`,
            coin, side: "shadow",
            pnlUsdt:          pnl,
            pnlPct:           pnlPct,
            buyTimestamp:     pos.buyTimestamp > 0 ? new Date(pos.buyTimestamp).toISOString() : new Date().toISOString(),
            sellTimestamp:    new Date().toISOString(),
            holdTimeMs:       pos.buyTimestamp > 0 ? Date.now() - pos.buyTimestamp : 0,
            exitReason:       reason,
            regime:           _shadowRegime,
            fearGreed:        getCachedFearGreed(),
            fundingRate,
            breadthPct:       getCachedBreadth(),
            btcChange24h:     getCachedBtcChange24h(),
            narrativeScore:   sentiment.sentimentScore,
            dominantEmotion:  behavior.dominantEmotion,
            panicProbability: behavior.panicProbability,
            liquidityScore:   50,
            newsSources:      sentiment.sources ?? [],
            totalHeadlines:   sentiment.total,
          });
        })
      )
    );
  } catch { /* non-critical */ }

  // Zararlı işlem kaydı — otomatik duraklatma için
  if (pnl < 0) recordShadowTradeLoss(coin);
  se.positions[coin] = { ...emptyPos(coin), lastSellAt: Date.now(), slPct: pos.slPct, tpPct: pos.tpPct };
  se.lastCheckAt = Date.now();
  se.status = `📝 SHADOW SELL ${coin}: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`;
  logger.info({ coin, price, proceeds: proceeds.toFixed(2), grossPnl: grossPnl.toFixed(2), commission: commission.toFixed(4), pnl: pnl.toFixed(2), left: se.usdt.toFixed(2) }, "SHADOW-ENGINE SELL");
  persist();
}

export function shadowEnginePartialSell(
  coin: string, fraction: number, price: number, reason: string,
): void {
  const pos = se.positions[coin];
  if (!pos || pos.qty < 0.0000001 || price <= 0) return;
  const qty      = pos.qty * fraction;
  const costPart = pos.totalCost * fraction;
  const proceeds = qty * price;
  const pnl      = proceeds - costPart;
  const pnlPct   = costPart > 0 ? (pnl / costPart) * 100 : 0;
  se.usdt += proceeds;
  se.trades.push({ ts: Date.now(), coin, side: "sell", price, qty, cost: proceeds, pnl, pnlPct, reason });
  try { recordShadowTuneTrade({ coin, pnl, pnlPct, reason }); } catch { /* non-critical */ }
  try {
    const holdMs = pos.buyTimestamp > 0 ? Date.now() - pos.buyTimestamp : 0;
    const mode   = getEffectiveShadowMode();
    recordAnalyticsTrade({
      symbol:       `${coin}USDT`,
      buyPrice:     pos.avgEntry,
      sellPrice:    price,
      amount:       qty,
      buyTimestamp: new Date(pos.buyTimestamp > 0 ? pos.buyTimestamp : Date.now()).toISOString(),
      regime:       _shadowRegime,
      exitReason:   reason,
      qualityScore: pos.qualityScore ?? 52,
      entryReason:  `SHADOW PARTIAL: ${coin}`,
    });
    recordStrategyTrade({
      mode,
      side:       "shadow",
      coin,
      pnl,
      pnlPct,
      durationMs: holdMs,
      regime:     _shadowRegime,
      hour:       new Date().getHours(),
      reason,
    });
  } catch { /* non-critical */ }
  se.positions[coin] = { ...pos, qty: pos.qty - qty, totalCost: pos.totalCost - costPart };
  se.lastCheckAt = Date.now();
  persist();
}

// ── Bağımsız Karar Döngüsü ────────────────────────────────────────────────────
// scanActiveMarkets() çıktısıyla çalışan minimum sinyal arayüzü

export interface ShadowSignalInput {
  symbol:        string;
  signal:        string;   // "buy" | "sell" | "hold"
  currentPrice:  number;
  qualityScore:  number;
  dynamicSlPct:  number;
  dynamicTpPct:  number;
  atr?:          number;
  reason?:       string;
}

export interface ShadowEvaluateCtx {
  maxPositions: number;
  amountUsdt:   number;
  minQuality?:  number;  // default 55
}

/**
 * Ana sinyal motorundan (scanActiveMarkets) gelen sinyalleri shadow engine'in
 * kendi pozisyonları üzerinde bağımsız olarak değerlendirir.
 *
 * Akış:
 *  1. Fiyat cache'ini güncelle
 *  2. Mevcut pozisyonlar için SL/TP çıkışlarını kontrol et
 *  3. Satış sinyali olan coinleri kapat (varsa shadow pozisyonu)
 *  4. En iyi alım sinyalini değerlendirerek sanal emir ver
 */
export function shadowEngineEvaluate(
  signals: ShadowSignalInput[],
  ctx: ShadowEvaluateCtx,
): void {
  if (!se.active) return;
  se.lastCheckAt = Date.now();

  // 1. Fiyat cache güncelle
  for (const s of signals) {
    const coin = s.symbol.split("/")[0] ?? s.symbol;
    if (s.currentPrice > 0) priceCache[coin] = s.currentPrice;
  }

  // 2. SL / TP çıkışları
  checkShadowEngineExits();

  // 3. Satış sinyali gelenler için shadow pozisyonunu kapat
  for (const s of signals) {
    if (s.signal !== "sell") continue;
    const coin = s.symbol.split("/")[0] ?? s.symbol;
    const pos  = se.positions[coin];
    if (!pos || pos.qty < 0.0000001) continue;
    shadowEngineSell(coin, s.currentPrice, `📉 SHADOW SELL: ${s.reason ?? s.signal}`);
  }

  // 4. Alım sinyali değerlendirmesi
  const openCount = Object.values(se.positions).filter(p => p.qty > 0.0000001).length;
  if (openCount >= ctx.maxPositions) {
    se.status = `Max pozisyon: ${openCount}/${ctx.maxPositions}`;
    return;
  }

  // %20 rezerv kontrolü
  const totalValue     = getShadowEngineTotalValue();
  const rezerv         = totalValue * 0.20;
  const kullanilabilir = Math.max(0, se.usdt - rezerv);
  if (kullanilabilir < ctx.amountUsdt) {
    se.status = `Shadow rezerv engeli: $${kullanilabilir.toFixed(2)} < $${ctx.amountUsdt.toFixed(2)} (rezerv: $${rezerv.toFixed(2)})`;
    return;
  }

  if (se.usdt < ctx.amountUsdt) {
    se.status = `USDT yetersiz: $${se.usdt.toFixed(2)} < $${ctx.amountUsdt.toFixed(2)}`;
    return;
  }

  const minQ      = ctx.minQuality ?? 55;
  const buySignals = signals
    .filter(s => s.signal === "buy")
    .filter(s => {
      const coin = s.symbol.split("/")[0] ?? s.symbol;
      const pos  = se.positions[coin];
      return !pos || pos.qty < 0.0000001;
    })
    .filter(s => s.qualityScore >= minQ)
    .sort((a, b) => b.qualityScore - a.qualityScore);

  const best = buySignals[0];
  if (!best) {
    const buyCandCount = signals.filter(s => s.signal === "buy").length;
    se.status = `Sinyal yok (${buyCandCount} aday, min kalite ${minQ})`;
    return;
  }

  const coin = best.symbol.split("/")[0] ?? best.symbol;
  // Dynamic Kelly ile shadow slot hesapla
  let shadowAmt = ctx.amountUsdt;
  try {
    const totalShadowValue = getShadowEngineTotalValue();
    const openShadowExp    = totalShadowValue - se.usdt;
    const kellyDec = computeKellySize({
      portfolioUsdt:   se.usdt,
      openExposure:    Math.max(0, openShadowExp),
      regime:          _shadowRegime,
      volatilitySigma: 1.5,
      breadthPct:      50,
      apexConfidence:  55,
      qualityScore:    best.qualityScore,
      strategyMode:    getEffectiveShadowMode(),
      sniperScore:     0,
      side:            "shadow",
    });
    if (kellyDec.finalUsdt >= ctx.amountUsdt * 0.5) {
      shadowAmt = Math.min(kellyDec.finalUsdt, ctx.amountUsdt * 2);
    }
  } catch { /* non-critical */ }

  shadowEngineBuy(coin, shadowAmt, best.currentPrice, best.dynamicSlPct, best.dynamicTpPct);
}

// ── Kontrol ───────────────────────────────────────────────────────────────────


// Shadow Independent Loop
const SHADOW_TICK_MS = 2 * 60_000;
let _shadowLoopHandle: NodeJS.Timeout | null = null;

function computeShadowSlots(c: number): { slots: number; amountPerSlot: number } {
  const s = c < 100 ? 2 : c < 200 ? 3 : c < 500 ? 5 : c < 1000 ? 8 : 10;
  return { slots: s, amountPerSlot: (c * 0.80) / Math.max(1, s) };
}

async function runIndependentShadowTick(): Promise<void> {
  if (!se.active) return;
  try {
    checkShadowEngineExits();
    const { scanActiveMarkets } = await import("./strategy-engine.js");
    const sigs = await scanActiveMarkets();
    const pm: Record<string, number> = {};
    for (const s of sigs) { const c = s.symbol.split("/")[0] ?? s.symbol; if (s.currentPrice > 0) pm[c] = s.currentPrice; }
    updateShadowEnginePrices(pm);
    const { slots, amountPerSlot } = computeShadowSlots(getShadowEngineTotalValue());
    shadowEngineEvaluate(sigs, { maxPositions: slots, amountUsdt: amountPerSlot, minQuality: 48 });
  } catch (err) { logger.warn({ err }, "Shadow independent tick error"); }
}

export function startShadowEngine(initialUsdt: number): void {
  se.initialUsdt  = Math.max(10, initialUsdt);
  se.usdt         = se.initialUsdt;
  se.positions    = {};
  se.trades       = [];
  se.active       = true;
  se.status       = `Shadow başlatıldı: $${se.initialUsdt.toFixed(0)}`;
  se.lastCheckAt  = Date.now();
  // Seed portföy coinleri her başlangıçta otomatik holding olarak işaretle
  se.holdingCoins = [...DEFAULT_HOLDING_COINS];
  logger.info({ initialUsdt: se.initialUsdt, holdingCoins: se.holdingCoins }, "shadow-engine: started");
  persist();
}
  if (!_shadowLoopHandle) {
    _shadowLoopHandle = setInterval(() => { void runIndependentShadowTick(); }, SHADOW_TICK_MS);
    void runIndependentShadowTick();
    logger.info({ intervalMs: SHADOW_TICK_MS }, "Shadow independent loop started");
  }

export function stopShadowEngine(): void {
  se.active = false;
  se.status = "Durduruldu";
  if (_shadowLoopHandle) { clearInterval(_shadowLoopHandle); _shadowLoopHandle = null; }
  persist();
}

export function resetShadowEngine(): void {
  se.active       = false;
  se.usdt         = se.initialUsdt;
  se.positions    = {};
  se.trades       = [];
  se.status       = "Sıfırlandı";
  se.lastCheckAt  = 0;
  // Sıfırlamada da seed portföy coinleri otomatik holding olarak geri gelir
  se.holdingCoins = [...DEFAULT_HOLDING_COINS];
  persist();
}

export function addShadowEngineBalance(extra: number): void {
  if (!se.active) return;
  se.usdt = Math.max(0, se.usdt + extra);
  se.status = `Bakiye güncellendi: $${se.usdt.toFixed(2)}`;
  persist();
}

// ── Okuma ─────────────────────────────────────────────────────────────────────

export function getShadowEngineTotalValue(): number {
  const openValue = Object.entries(se.positions)
    .filter(([, p]) => p.qty > 0.0000001)
    .reduce((sum, [coin, p]) => sum + (priceCache[coin] ?? p.avgEntry) * p.qty, 0);
  return se.usdt + openValue;
}

export function getShadowEngineRawState() {
  const livePrices: Record<string, number> = {};
  const liveValues: Record<string, { price: number; pnlPct: number; value: number }> = {};
  for (const [coin, pos] of Object.entries(se.positions)) {
    if (pos.qty < 0.0000001) continue;
    const price = priceCache[coin] ?? pos.avgEntry;
    livePrices[coin] = price;
    liveValues[coin] = {
      price,
      pnlPct: pos.avgEntry > 0 ? ((price - pos.avgEntry) / pos.avgEntry) * 100 : 0,
      value:  pos.qty * price,
    };
  }
  // shadow-bot.ts API şekline dönüştür (frontend uyumu)
  const positions: Record<string, { qty: number; avgEntry: number; totalCost: number; buyCount: number; lastSellAt: number }> = {};
  for (const [coin, p] of Object.entries(se.positions)) {
    positions[coin] = { qty: p.qty, avgEntry: p.avgEntry, totalCost: p.totalCost, buyCount: p.buyCount, lastSellAt: p.lastSellAt };
  }
  // Tarama listesindeki tüm coinler (fiyat cache'inden)
  const watchedCoins = Object.entries(priceCache)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([coin, price]) => ({ coin, price }));

  return {
    active: se.active, shadowUsdt: se.usdt, shadowInitialUsdt: se.initialUsdt,
    status: se.status, lastCheckAt: se.lastCheckAt,
    positions, shadowTrades: [...se.trades].sort((a, b) => b.ts - a.ts).slice(0, 200),
    livePrices, liveValues, watchedCoins, holdingCoins: [...se.holdingCoins],
  };
}

export function getShadowEngineStats() {
  const trades  = se.trades;
  const sells   = trades.filter(t => t.side === "sell");
  const buys    = trades.filter(t => t.side === "buy");
  const netPnl  = sells.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const wins    = sells.filter(t => (t.pnl ?? 0) > 0.001).length;
  const losses  = sells.filter(t => (t.pnl ?? 0) < -0.001).length;
  const neutral = sells.length - wins - losses;
  const winRate = sells.length > 0 ? Math.round((wins / sells.length) * 100) : 0;

  const coinMap: Record<string, { buys: number; sells: number; pnl: number }> = {};
  for (const t of sells) { coinMap[t.coin] ??= { buys: 0, sells: 0, pnl: 0 }; coinMap[t.coin].sells++; coinMap[t.coin].pnl += t.pnl ?? 0; }
  for (const t of buys)  { coinMap[t.coin] ??= { buys: 0, sells: 0, pnl: 0 }; coinMap[t.coin].buys++; }

  const holdSet = new Set(se.holdingCoins);

  const openValue = Object.entries(se.positions)
    .filter(([, p]) => p.qty > 0.0000001)
    .reduce((sum, [coin, p]) => sum + (priceCache[coin] ?? p.avgEntry) * p.qty, 0);

  // Açık PnL — holding vs scalping ayrımı
  let holdingOpenPnl = 0;
  let tradingOpenPnl = 0;
  for (const [coin, p] of Object.entries(se.positions)) {
    if (p.qty < 0.0000001) continue;
    const price = priceCache[coin] ?? p.avgEntry;
    const pnl   = (price - p.avgEntry) * p.qty;
    if (holdSet.has(coin)) holdingOpenPnl += pnl;
    else                   tradingOpenPnl += pnl;
  }
  const openPnl = holdingOpenPnl + tradingOpenPnl;

  // Scalping realize PnL: holding olarak işaretlenen coinlerin satışlarını hariç tut
  const scalpingSells = sells.filter(t => !holdSet.has(t.coin));
  const holdingSells  = sells.filter(t =>  holdSet.has(t.coin));
  const scalingNetPnl  = scalpingSells.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const holdingNetPnl  = holdingSells.reduce((s, t) => s + (t.pnl ?? 0), 0);

  // Kümülatif PnL serisi — sadece scalping işlemleri
  const pnlSeries = (() => {
    let cum = 0;
    return [...scalpingSells].sort((a, b) => a.ts - b.ts).map(t => {
      cum += t.pnl ?? 0;
      return { ts: t.ts, cumPnl: parseFloat(cum.toFixed(3)), coin: t.coin, pnl: parseFloat((t.pnl ?? 0).toFixed(3)) };
    });
  })();

  return {
    initialUsdt:      se.initialUsdt,
    currentUsdt:      se.usdt,
    openValue,
    totalValue:       se.usdt + openValue,
    closedPnl:        netPnl,                            // tüm kapatılan işlemler (komisyon dahil)
    openPnl:          parseFloat(openPnl.toFixed(3)),    // tüm açık pozisyonlar unrealized
    holdingOpenPnl:   parseFloat(holdingOpenPnl.toFixed(3)),   // holding coinlerin unrealized PnL
    tradingOpenPnl:   parseFloat(tradingOpenPnl.toFixed(3)),   // scalping botun açık PnL
    holdingClosedPnl: parseFloat(holdingNetPnl.toFixed(3)),    // holding coinlerin kapatılmış PnL
    tradingClosedPnl: parseFloat(scalingNetPnl.toFixed(3)),    // scalping botun kapatılmış PnL
    holdingCoins:     [...se.holdingCoins],
    totalPnl:         netPnl,                            // geriye dönük uyumluluk
    totalReturn:      se.initialUsdt > 0 ? ((se.usdt + openValue - se.initialUsdt) / se.initialUsdt) * 100 : 0,
    totalTrades:      sells.length,
    scalpingTrades:   scalpingSells.length,
    winCount:         wins,
    lossCount:        losses,
    neutralCount:     neutral,
    winRate,
    coinPerformance:  Object.entries(coinMap).map(([coin, v]) => ({ coin, ...v })).sort((a, b) => b.pnl - a.pnl),
    recentTrades:     [...trades].sort((a, b) => b.ts - a.ts),
    pnlSeries,
  };
}

// ── Acil Çıkış — tüm shadow pozisyonları piyasa fiyatından kapat ─────────────

export function emergencyCloseShadow(): {
  ok: boolean;
  closed: string[];
  totalUsdt: number;
} {
  const closed: string[] = [];
  let totalUsdt = 0;
  const now = Date.now();

  for (const [coin, pos] of Object.entries(se.positions)) {
    if (pos.qty <= 0.00001) continue;
    const price    = priceCache[coin] ?? pos.avgEntry;
    const proceeds = price * pos.qty;

    se.trades.push({
      ts: now, coin, side: "sell",
      price, qty: pos.qty, cost: proceeds,
      pnl:    proceeds - pos.totalCost,
      pnlPct: pos.totalCost > 0 ? ((proceeds - pos.totalCost) / pos.totalCost) * 100 : 0,
      reason: "🚨 Acil Çıkış",
    });

    se.usdt           += proceeds;
    se.positions[coin] = { ...pos, qty: 0, lastSellAt: now };

    totalUsdt += proceeds;
    closed.push(coin);
  }

  se.active = false;
  se.status = "Acil çıkış yapıldı";
  persist();

  logger.info({ closed: closed.length, totalUsdt }, "Shadow emergency close executed");
  return { ok: true, closed, totalUsdt };
}

// ── Shadow Coin Listesi Yönetimi ──────────────────────────────────────────────

/** Shadow botun bağımsız coin listesini döndür */
export function getShadowCoinListState(): Array<{
  coin: string;
  manuallyPaused: boolean;
  autoPaused: boolean;
  autoPauseRemainingMin: number;
  hasPosition: boolean;
  positionValue: number;
  positionPnlPct: number;
  tradeCount: number;
  pnl: number;
}> {
  const pauseStatus = getShadowCoinPauseStatus();
  const sells = se.trades.filter(t => t.side === "sell");
  const coinMap: Record<string, { sells: number; pnl: number }> = {};
  for (const t of sells) { coinMap[t.coin] ??= { sells: 0, pnl: 0 }; coinMap[t.coin].sells++; coinMap[t.coin].pnl += t.pnl ?? 0; }

  return se.shadowCoinList.map(coin => {
    const pos = se.positions[coin];
    const hasPos = (pos?.qty ?? 0) > 0.0000001;
    const price = priceCache[coin] ?? 0;
    const posValue = hasPos && pos ? pos.qty * price : 0;
    const posEntry = hasPos && pos ? pos.avgEntry : 0;
    const posPnlPct = hasPos && posEntry > 0 && price > 0 ? ((price - posEntry) / posEntry) * 100 : 0;
    const ps = pauseStatus[coin];
    return {
      coin,
      manuallyPaused: se.manualPausedCoins.includes(coin),
      autoPaused:     !!ps,
      autoPauseRemainingMin: ps?.remainingMin ?? 0,
      hasPosition:    hasPos,
      positionValue:  posValue,
      positionPnlPct: posPnlPct,
      tradeCount:     coinMap[coin]?.sells ?? 0,
      pnl:            coinMap[coin]?.pnl    ?? 0,
    };
  });
}

/** Shadow coin listesine yeni coin ekle */
export function addShadowCoin(coin: string): { ok: boolean; message: string } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  if (se.shadowCoinList.includes(upper)) {
    return { ok: false, message: `${upper} zaten listede` };
  }
  se.shadowCoinList.push(upper);
  persist();
  logger.info({ coin: upper }, "Shadow coin listesine eklendi");
  return { ok: true, message: `${upper} shadow coin listesine eklendi` };
}

/** Shadow coin listesinden coin çıkar */
export function removeShadowCoin(coin: string): { ok: boolean; message: string } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  const idx = se.shadowCoinList.indexOf(upper);
  if (idx < 0) return { ok: false, message: `${upper} listede yok` };
  se.shadowCoinList.splice(idx, 1);
  // Manuel duraklama listesinden de kaldır
  const pidx = se.manualPausedCoins.indexOf(upper);
  if (pidx >= 0) se.manualPausedCoins.splice(pidx, 1);
  persist();
  logger.info({ coin: upper }, "Shadow coin listesinden çıkarıldı");
  return { ok: true, message: `${upper} shadow coin listesinden çıkarıldı` };
}

/** Coin'i manuel durdur veya devam ettir */
export function toggleManualPauseShadowCoin(coin: string): { ok: boolean; paused: boolean; message: string } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  const idx = se.manualPausedCoins.indexOf(upper);
  if (idx >= 0) {
    se.manualPausedCoins.splice(idx, 1);
    persist();
    logger.info({ coin: upper }, "Shadow coin manuel duraklama kaldırıldı");
    return { ok: true, paused: false, message: `${upper} yeniden aktif` };
  } else {
    se.manualPausedCoins.push(upper);
    persist();
    logger.info({ coin: upper }, "Shadow coin manuel olarak durduruldu");
    return { ok: true, paused: true, message: `${upper} durduruldu — yeni alım yok` };
  }
}

/** Bir coinin tüm pozisyonlarını ve işlem geçmişini sıfırla */
export function resetShadowCoinData(coin: string): { ok: boolean; message: string; clearedTrades: number } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  const before = se.trades.length;

  // Açık pozisyonu sıfırla — USDT'yi geri ekle (tasfiye)
  const pos = se.positions[upper];
  if (pos && pos.qty > 0.0000001) {
    const price = priceCache[upper] ?? pos.avgEntry;
    se.usdt += pos.qty * price;
    delete se.positions[upper];
  } else {
    delete se.positions[upper];
  }

  // İşlem geçmişini filtrele
  se.trades = se.trades.filter(t => t.coin !== upper);

  // Otomatik pause'u temizle
  delete shadowCoinPauseMap[upper];
  delete shadowCoinLossCount[`${upper}_${new Date().toISOString().slice(0, 10)}`];
  // Manuel pause'u kaldır
  const midx = se.manualPausedCoins.indexOf(upper);
  if (midx >= 0) se.manualPausedCoins.splice(midx, 1);

  const cleared = before - se.trades.length;
  persist();
  logger.info({ coin: upper, clearedTrades: cleared }, "Shadow coin verisi sıfırlandı");
  return { ok: true, message: `${upper} sıfırlandı (${cleared} işlem silindi)`, clearedTrades: cleared };
}

/** Shadow coin listesini (bulk) güncelle — öneri uygulama için */
export function applyShadowCoinList(coins: string[]): { ok: boolean; applied: string[] } {
  const upper = coins.map(c => c.toUpperCase().replace(/USDT$/i, ""));
  se.shadowCoinList = [...new Set(upper)];
  persist();
  logger.info({ coins: se.shadowCoinList }, "Shadow coin listesi toplu güncellendi");
  return { ok: true, applied: se.shadowCoinList };
}

/** Mevcut shadow coin listesini (ham) döndür */
export function getShadowCoinList(): string[] {
  return [...se.shadowCoinList];
}
