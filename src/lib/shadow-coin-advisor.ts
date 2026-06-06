/**
 * shadow-coin-advisor.ts — Relative Strength tabanlı coin tarama servisi.
 * Formül: 15dk×%40 + 1s×%30 + BTC'ye göre güç×%20 + hacim artışı×%10
 *
 * Filtreler:
 *   - Portföyde (shadow listesi + live açık pozisyon) olan coinler önerilmez
 *   - Son tamamlanan 15dk mumunun gövdesi >%1.5 ise aşırı uzama → geçici engel
 *   - Skor < 60 havuza girmez
 *   - Minimum hacim $20M/24s
 *
 * Çıktı: Top 10 coin
 * Ek: coinQueue (sıraya alınan coinler), autoApply toggle
 */
import { logger } from "./logger.js";
import { sendAlert } from "./notifier.js";
import { getShadowCoinList, addShadowCoin, removeShadowCoin, getShadowCoinListState } from "./shadow-engine.js";
import { listCoins, checkDynamicSlotSwap } from "./simple-bot.js";

// ── Tipler ─────────────────────────────────────────────────────────────────────

export interface CoinSuggestion {
  coin: string;
  score: number;
  change15m: number;
  change1h: number;
  relStrength: number;
  volSpike: number;
  volume24hM: number;
}

export interface ShadowCoinAdvisorState {
  lastRunAt: number | null;
  suggestions: CoinSuggestion[];
  currentListStatus: Array<{
    coin: string;
    status: "in_suggestions" | "not_suggested" | "remove_recommended";
    reason: string;
  }>;
  scanning: boolean;
  error: string | null;
  coinQueue: string[];
  autoApply: boolean;
  queueProcessedAt: number | null;
}

// ── Durum ──────────────────────────────────────────────────────────────────────

let advisorState: ShadowCoinAdvisorState = {
  lastRunAt: null,
  suggestions: [],
  currentListStatus: [],
  scanning: false,
  error: null,
  coinQueue: [],
  autoApply: false,
  queueProcessedAt: null,
};

// ── Kuyruk / Oto-Uygula yönetimi ──────────────────────────────────────────────

export function queueShadowCoin(coin: string): { ok: boolean; message: string } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  if (advisorState.coinQueue.includes(upper)) {
    return { ok: false, message: `${upper} zaten sırada` };
  }
  advisorState.coinQueue = [...advisorState.coinQueue, upper];
  logger.info({ coin: upper }, "Shadow advisor: coin kuyruğa eklendi");
  return { ok: true, message: `${upper} sıraya alındı` };
}

export function dequeueShadowCoin(coin: string): { ok: boolean; message: string } {
  const upper = coin.toUpperCase().replace(/USDT$/i, "");
  if (!advisorState.coinQueue.includes(upper)) {
    return { ok: false, message: `${upper} sırada değil` };
  }
  advisorState.coinQueue = advisorState.coinQueue.filter(c => c !== upper);
  logger.info({ coin: upper }, "Shadow advisor: coin kuyruktan çıkarıldı");
  return { ok: true, message: `${upper} kuyruktan çıkarıldı` };
}

export function setAutoApply(enabled: boolean): void {
  advisorState.autoApply = enabled;
  logger.info({ autoApply: enabled }, "Shadow advisor: autoApply güncellendi");
}

export function getQueuedCoins(): string[] {
  return [...advisorState.coinQueue];
}

// ── Binance API yardımcıları ───────────────────────────────────────────────────

const BINANCE = "https://api.binance.com";

interface KlineData {
  open: number; high: number; low: number; close: number;
  volume: number; quoteVolume: number;
}

async function fetchKlines15m(coin: string, limit = 6): Promise<KlineData[]> {
  try {
    const r = await fetch(
      `${BINANCE}/api/v3/klines?symbol=${coin}USDT&interval=15m&limit=${limit}`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (!r.ok) return [];
    const raw = await r.json() as Array<[number, string, string, string, string, string, number, string]>;
    return raw.map(k => ({
      open:        parseFloat(k[1]),
      high:        parseFloat(k[2]),
      low:         parseFloat(k[3]),
      close:       parseFloat(k[4]),
      volume:      parseFloat(k[5]),
      quoteVolume: parseFloat(k[7]),
    }));
  } catch { return []; }
}

async function fetchBulkTicker24h(coins: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const symbols = JSON.stringify(coins.map(c => `${c}USDT`));
    const r = await fetch(
      `${BINANCE}/api/v3/ticker/24hr?symbols=${encodeURIComponent(symbols)}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!r.ok) return result;
    const data = await r.json() as Array<{ symbol: string; quoteVolume: string }>;
    for (const d of data) {
      const coin = d.symbol.replace("USDT", "");
      result.set(coin, parseFloat(d.quoteVolume));
    }
  } catch { /* boş döner */ }
  return result;
}

// ── Yardımcı ──────────────────────────────────────────────────────────────────

function normalize(value: number, min: number, max: number): number {
  if (max === min) return 50;
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
}

/** Mevcut shadow listesindeki en düşük PnL'li coini bul */
function findWorstPerformer(): string | null {
  const states = getShadowCoinListState();
  if (states.length === 0) return null;
  states.sort((a, b) => a.pnl - b.pnl);
  const worst = states[0];
  // Sadece net zararda olan coini swap et
  return worst && worst.pnl < 0 ? worst.coin : null;
}

// ── Tarama evreni ─────────────────────────────────────────────────────────────

const SCAN_UNIVERSE = [
  "BTC","ETH","BNB","SOL","XRP","DOGE","ADA","AVAX","MATIC","DOT",
  "LINK","UNI","ATOM","LTC","ETC","BCH","APT","ARB","OP","FIL",
  "NEAR","INJ","TIA","SUI","SEI","GALA","SAND","MANA","AXS","CRV",
  "AAVE","COMP","MKR","SNX","LDO","RPL","FXS","RUNE","THETA","VET",
  "ALGO","XLM","HBAR","EOS","TRX","ZIL","ONE","FTM","KAVA",
  "GMT","APE","BLUR","IMX","GRT","ENS","YFI","BAL","SUSHI","1INCH",
];

// ── Ana Tarama Fonksiyonu ─────────────────────────────────────────────────────

export async function runShadowCoinScan(): Promise<ShadowCoinAdvisorState> {
  if (advisorState.scanning) {
    logger.info("Shadow advisor: tarama zaten devam ediyor, atlandı");
    return advisorState;
  }

  advisorState = { ...advisorState, scanning: true, error: null };
  logger.info("Shadow coin advisor: RS tabanlı tarama başlıyor");

  try {
    // ── 1. Portföydeki coinleri belirle ───────────────────────────────────────
    const shadowList = new Set(getShadowCoinList());
    const liveWithPosition = new Set(
      listCoins()
        .filter(c => c.hasPosition)
        .map(c => c.coin),
    );
    const portfolioCoins = new Set([...shadowList, ...liveWithPosition]);

    // ── 2. Hacim verisini tek seferde çek ─────────────────────────────────────
    const volumeMap = await fetchBulkTicker24h(SCAN_UNIVERSE);

    // ── 3. BTC referans klines ────────────────────────────────────────────────
    const btcKlines = await fetchKlines15m("BTC", 6);
    if (btcKlines.length < 5) throw new Error("BTC klines alınamadı");

    const btcChange15m = btcKlines[3].close > 0
      ? (btcKlines[4].close - btcKlines[3].close) / btcKlines[3].close * 100
      : 0;

    // ── 4. Her coin için klines çek ve puan ver (batch) ───────────────────────
    const BATCH = 10;
    const scored: CoinSuggestion[] = [];

    for (let i = 0; i < SCAN_UNIVERSE.length; i += BATCH) {
      const batch = SCAN_UNIVERSE.slice(i, i + BATCH);
      const batchResults = await Promise.all(batch.map(async coin => {
        try {
          const quoteVol = volumeMap.get(coin) ?? 0;
          const volume24hM = quoteVol / 1_000_000;
          if (volume24hM < 20) return null;

          const klines = await fetchKlines15m(coin, 6);
          if (klines.length < 5) return null;

          const lastClose = klines[4].close;
          const prevClose = klines[3].close;
          const open1hAgo = klines[1].open;

          if (prevClose <= 0 || open1hAgo <= 0) return null;

          const change15m = (lastClose - prevClose) / prevClose * 100;

          const candleBody = klines[4].open > 0
            ? (klines[4].close - klines[4].open) / klines[4].open * 100
            : 0;
          if (candleBody > 1.5) return null;

          const change1h    = (lastClose - open1hAgo) / open1hAgo * 100;
          const relStrength = change15m - btcChange15m;

          const avgVol   = (klines[1].quoteVolume + klines[2].quoteVolume + klines[3].quoteVolume) / 3;
          const volSpike = avgVol > 0 ? klines[4].quoteVolume / avgVol : 1;

          const s15m  = normalize(change15m,   -3, 3);
          const s1h   = normalize(change1h,     -5, 5);
          const sRS   = normalize(relStrength,  -3, 3);
          const sVol  = normalize(volSpike,     0.5, 2);

          const score = Math.round(s15m * 0.4 + s1h * 0.3 + sRS * 0.2 + sVol * 0.1);

          return {
            coin,
            score,
            change15m:   parseFloat(change15m.toFixed(2)),
            change1h:    parseFloat(change1h.toFixed(2)),
            relStrength: parseFloat(relStrength.toFixed(2)),
            volSpike:    parseFloat(volSpike.toFixed(2)),
            volume24hM:  parseFloat(volume24hM.toFixed(1)),
          } satisfies CoinSuggestion;

        } catch { return null; }
      }));

      for (const r of batchResults) if (r) scored.push(r);
      if (i + BATCH < SCAN_UNIVERSE.length) await new Promise(r => setTimeout(r, 300));
    }

    const allResultsMap = new Map(scored.map(c => [c.coin, c]));

    // ── 5. Filtrele: skor ≥ 60 + portföyde olmayanlar → top 10 ───────────────
    const qualified = scored.filter(c => !portfolioCoins.has(c.coin) && c.score >= 60);
    const top10 = qualified.sort((a, b) => b.score - a.score).slice(0, 10);

    // ── 6. Mevcut shadow liste değerlendirmesi ────────────────────────────────
    const currentList = getShadowCoinList();
    const suggestedSet = new Set(top10.map(c => c.coin));

    const currentListStatus = currentList.map(coin => {
      if (suggestedSet.has(coin)) {
        return { coin, status: "in_suggestions" as const, reason: "Önerilen listede — güçlü momentum" };
      }
      const r = allResultsMap.get(coin);
      if (!r) {
        return { coin, status: "not_suggested" as const, reason: "Geçici engel veya tarama evreni dışı" };
      }
      if (r.score >= 60) {
        return { coin, status: "in_suggestions" as const, reason: `Skor: ${r.score}/100 — iyi performans` };
      }
      return { coin, status: "not_suggested" as const, reason: `Skor: ${r.score}/100 (eşik: 60)` };
    });

    // ── 7. Kuyrukta olan coinleri işle ────────────────────────────────────────
    const stillQueued: string[] = [];
    for (const qCoin of advisorState.coinQueue) {
      const coinData = allResultsMap.get(qCoin);
      if (coinData && coinData.score >= 60) {
        const list = getShadowCoinList();
        if (!list.includes(qCoin)) {
          if (list.length >= 5) {
            const worst = findWorstPerformer();
            if (worst) {
              removeShadowCoin(worst);
              addShadowCoin(qCoin);
              logger.info({ qCoin, worst, score: coinData.score }, "Shadow advisor: kuyruk swap uygulandı");
              void sendAlert(
                "🔄 Shadow Coin Swap (Kuyruk)",
                `Sıradaki coin uygulandı:\n❌ ${worst} çıkarıldı\n✅ ${qCoin} eklendi (${coinData.score}p)`,
              );
            } else {
              stillQueued.push(qCoin); // zararda coin yok, bekle
            }
          } else {
            addShadowCoin(qCoin);
            logger.info({ qCoin, score: coinData.score }, "Shadow advisor: kuyruktan direkt eklendi");
            void sendAlert("✅ Shadow Coin Eklendi", `${qCoin} sıradan listesine eklendi (${coinData.score}p)`);
          }
        }
        // zaten listede → sadece kuyruktan çıkar (dequeue yapılmış)
      } else {
        stillQueued.push(qCoin); // skor düşük → bekle
      }
    }

    // ── 8. Oto-Uygula ─────────────────────────────────────────────────────────
    if (advisorState.autoApply && top10.length > 0) {
      const topCoin = top10[0].coin;
      const list = getShadowCoinList();
      if (!list.includes(topCoin) && top10[0].score >= 70) {
        if (list.length >= 5) {
          const worst = findWorstPerformer();
          if (worst) {
            removeShadowCoin(worst);
            addShadowCoin(topCoin);
            logger.info({ topCoin, worst, score: top10[0].score }, "Shadow advisor: oto-uygula swap");
            void sendAlert(
              "🤖 Oto-Uygula",
              `Otomatik değişim:\n❌ ${worst} → ✅ ${topCoin} (${top10[0].score}p)`,
            );
          }
        } else if (list.length < 5) {
          addShadowCoin(topCoin);
          logger.info({ topCoin, score: top10[0].score }, "Shadow advisor: oto-uygula eklendi");
        }
      }
    }

    advisorState = {
      lastRunAt: Date.now(),
      suggestions: top10,
      currentListStatus,
      scanning: false,
      error: null,
      coinQueue: stillQueued,
      autoApply: advisorState.autoApply,
      queueProcessedAt: Date.now(),
    };

    await sendTelegramSuggestions(top10, currentListStatus);
    logger.info({ top10: top10.map(c => `${c.coin}:${c.score}`) }, "Shadow coin advisor: RS tarama tamamlandı");

    const topSuggestion = top10[0]?.coin ?? null;
    void checkDynamicSlotSwap(topSuggestion).catch(err =>
      logger.error({ err }, "Dynamic slot: checkDynamicSlotSwap hatası"),
    );

    return advisorState;

  } catch (err) {
    advisorState = {
      ...advisorState,
      scanning: false,
      error: err instanceof Error ? err.message : "Bilinmeyen hata",
    };
    logger.error({ err }, "Shadow coin advisor: tarama hatası");
    return advisorState;
  }
}

// ── Telegram Bildirimi ────────────────────────────────────────────────────────

async function sendTelegramSuggestions(
  top10: CoinSuggestion[],
  currentStatus: ShadowCoinAdvisorState["currentListStatus"],
): Promise<void> {
  try {
    const lines: string[] = ["📊 *Shadow Coin Önerisi (RS Skoru)*", ""];
    if (top10.length === 0) {
      lines.push("⚠️ Eşik geçen coin bulunamadı (skor < 60 veya aşırı uzama)");
    } else {
      lines.push(`Top ${top10.length} coin:`);
      top10.slice(0, 5).forEach((c, i) => {
        const c15 = c.change15m >= 0 ? `+${c.change15m}%` : `${c.change15m}%`;
        const c1h = c.change1h  >= 0 ? `+${c.change1h}%`  : `${c.change1h}%`;
        const rs  = c.relStrength >= 0 ? `+${c.relStrength}%` : `${c.relStrength}%`;
        lines.push(`${i + 1}. ${c.coin} — ${c.score}p | 15dk: ${c15} | 1s: ${c1h} | RS: ${rs}`);
      });
    }

    if (currentStatus.length > 0) {
      lines.push("", "Mevcut shadow coinler:");
      for (const s of currentStatus) {
        const emoji = s.status === "in_suggestions" ? "✅" : s.status === "not_suggested" ? "⚠️" : "❌";
        lines.push(`${emoji} ${s.coin} — ${s.reason}`);
      }
    }

    await sendAlert("📊 Shadow Coin Önerisi", lines.join("\n"));
  } catch (err) {
    logger.warn({ err }, "Shadow advisor: Telegram bildirimi gönderilemedi");
  }
}

// ── Zamanlayıcı — uyarlanabilir (kuyruk varsa 3s, yoksa 6s) ──────────────────

const INTERVAL_NORMAL_MS = 6 * 60 * 60 * 1_000; // 6 saat
const INTERVAL_QUEUE_MS  = 3 * 60 * 60 * 1_000; // 3 saat (kuyruk varsa)

let advisorTimerHandle: ReturnType<typeof setTimeout> | null = null;

function scheduleNextScan(): void {
  if (advisorTimerHandle) clearTimeout(advisorTimerHandle);
  const interval = advisorState.coinQueue.length > 0 ? INTERVAL_QUEUE_MS : INTERVAL_NORMAL_MS;
  advisorTimerHandle = setTimeout(() => {
    void runShadowCoinScan().then(() => scheduleNextScan());
  }, interval);
}

export function startShadowCoinAdvisor(): void {
  logger.info("Shadow coin advisor başlatıldı (RS tabanlı, uyarlanabilir zamanlayıcı)");
  setTimeout(() => {
    void runShadowCoinScan().then(() => scheduleNextScan());
  }, 30_000);
}

export function getAdvisorState(): ShadowCoinAdvisorState {
  return { ...advisorState };
}
