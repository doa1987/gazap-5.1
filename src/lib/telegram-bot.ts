import { Bot, InlineKeyboard } from "grammy";
import * as ccxt from "ccxt";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { logger } from "./logger";
import { updateAutoTradeConfig, getAutoTradeState } from "./autotrade-engine";
import { registerTelegramSender, registerChatIdAdder, getRegisteredChatIds } from "./notifier";
import { registerApprovalSender, approveById, rejectById, type PendingApproval } from "./caution-approval";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const CHATS_FILE = join(DATA_DIR, "telegram-chats.json");

function loadChatIds(): Set<number> {
  try {
    const raw = JSON.parse(readFileSync(CHATS_FILE, "utf8")) as number[];
    return new Set(Array.isArray(raw) ? raw : []);
  } catch { return new Set(); }
}

function saveChatIds(ids: Set<number>): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(CHATS_FILE, JSON.stringify([...ids], null, 2));
  } catch { /* sessiz */ }
}

const SYMBOL = "BTC/USDT";

type CcxtBalance = { total: Record<string, number> };
function getTotal(balance: unknown, currency: string): number {
  return (balance as CcxtBalance)?.total?.[currency] ?? 0;
}

const BTC_USDT_MARKET: ccxt.Market = {
  id: "BTCUSDT", symbol: "BTC/USDT", base: "BTC", quote: "USDT",
  baseId: "BTC", quoteId: "USDT", active: true, type: "spot",
  spot: true, margin: false, swap: false, future: false, option: false,
  contract: false, settle: undefined, settleId: undefined,
  contractSize: undefined, linear: undefined, inverse: undefined,
  expiry: undefined, expiryDatetime: undefined, strike: undefined,
  optionType: undefined, taker: 0.001, maker: 0.001,
  percentage: true, tierBased: false, feeSide: "get",
  precision: { amount: 6, price: 2 },
  limits: {
    amount: { min: 0.00001, max: undefined },
    price: { min: 0.01, max: undefined },
    cost: { min: 1, max: undefined },
    leverage: { min: undefined, max: undefined },
    market: { min: undefined, max: undefined },
  },
  info: {}, created: undefined,
};

function getExchange(): ccxt.Exchange {
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (!apiKey || !secret) throw new Error("Exchange credentials not set");
  const exchangeId = (process.env["EXCHANGE_ID"] ?? "binance") as keyof typeof ccxt;
  const ExchangeClass = ccxt[exchangeId] as new (config: object) => ccxt.Exchange;
  const proxyUrl = process.env["HTTPS_PROXY"] ?? process.env["HTTP_PROXY"] ?? "";
  const proxyConfig = proxyUrl
    ? (proxyUrl.startsWith("socks") ? { socksProxy: proxyUrl } : { httpProxy: proxyUrl })
    : {};
  const exchange = new ExchangeClass({ apiKey, secret, enableRateLimit: true, ...proxyConfig, options: { fetchCurrencies: false, adjustForTimeDifference: false } });
  const ex = exchange as unknown as Record<string, unknown>;
  ex["markets"]     = { "BTC/USDT": BTC_USDT_MARKET };
  ex["marketsById"] = { BTCUSDT: BTC_USDT_MARKET };
  ex["symbols"]     = ["BTC/USDT"];
  ex["ids"]         = ["BTCUSDT"];
  ex["currencies"]  = {};
  (ex["has"] as Record<string, unknown>)["fetchCurrencies"] = false;
  return exchange;
}

async function fetchKrakenPrice(): Promise<{ price: number; change: number; high: number; low: number }> {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Kraken API error: ${res.status}`);
  const json = await res.json() as {
    error: string[];
    result: Record<string, { c: [string, string]; o: string; h: [string, string]; l: [string, string] }>;
  };
  if (json.error?.length) throw new Error(`Kraken: ${json.error.join(", ")}`);
  const ticker = Object.values(json.result)[0];
  if (!ticker) throw new Error("No Kraken ticker data");
  const price = parseFloat(ticker.c[0]);
  const open  = parseFloat(ticker.o);
  return { price, change: open > 0 ? ((price - open) / open) * 100 : 0, high: parseFloat(ticker.h[1]), low: parseFloat(ticker.l[1]) };
}

export function startTelegramBot() {
  const token = process.env["TELEGRAM_TOKEN"];
  if (!token) { logger.warn("TELEGRAM_TOKEN not set — Telegram bot disabled"); return; }

  const bot = new Bot(token);

  // Track all chat IDs that interact with the bot so we can send proactive alerts
  // chatIds diske persist edilir — VPS restart sonrası otomatik yüklenir
  const chatIds = loadChatIds();

  // TELEGRAM_CHAT_ID env var — /start göndermeden kalıcı kayıt
  const envChatId = parseInt(process.env["TELEGRAM_CHAT_ID"] ?? "", 10);
  if (!isNaN(envChatId) && envChatId > 0) {
    if (!chatIds.has(envChatId)) {
      chatIds.add(envChatId);
      saveChatIds(chatIds);
      logger.info({ id: envChatId }, "Telegram: chatId env'den yüklendi ve kaydedildi");
    }
  }

  if (chatIds.size > 0) logger.info({ count: chatIds.size }, "Telegram: kayıtlı chatId yüklendi");
  else logger.warn("Telegram: kayıtlı chatId YOK — mesaj gönderilemez. TELEGRAM_CHAT_ID env ayarlayın veya bota /start yazın");

  const trackChat = (id: number) => {
    if (!chatIds.has(id)) {
      chatIds.add(id);
      saveChatIds(chatIds);
      logger.info({ id }, "Telegram: yeni chatId kaydedildi");
    }
  };

  // API ile chatId kayıt fonksiyonunu export et
  registerChatIdAdder((id: number) => trackChat(id));
  getRegisteredChatIds(() => [...chatIds]);

  // Register a function with the notifier so autotrade failures reach Telegram
  registerTelegramSender(async (msg: string) => {
    if (chatIds.size === 0) return;
    const sends = [...chatIds].map(id =>
      bot.api.sendMessage(id, msg, { parse_mode: "Markdown" }).catch((e: unknown) => {
        logger.warn({ id, e }, "Telegram alert delivery failed for chat");
      })
    );
    await Promise.allSettled(sends);
  });

  // ── CAUTION mode approval sender ─────────────────────────────────────────
  // Stores (approvalId → list of {chatId, messageId}) so we can edit messages later
  const approvalMsgs = new Map<string, Array<{ chatId: number; messageId: number }>>();

  registerApprovalSender(async (a: PendingApproval) => {
    if (chatIds.size === 0) return;

    const base       = a.symbol.split("/")[0]!;
    const fmtPrice   = a.price >= 1000
      ? `$${a.price.toLocaleString("tr-TR", { maximumFractionDigits: 0 })}`
      : `$${a.price.toFixed(4)}`;
    const expiresMin = Math.round((a.expiresAt - Date.now()) / 60_000);

    const text =
      `🔔 *CAUTION Modu — Alım Onayı*\n\n` +
      `Coin: *${base}/USDT*\n` +
      `Miktar: $${a.amountUsdt.toFixed(2)}\n` +
      `Fiyat: ${fmtPrice}\n` +
      `RSI: ${a.rsi.toFixed(1)}\n` +
      `SL: -%${a.slPct.toFixed(1)}  TP: +%${a.tpPct.toFixed(1)}\n\n` +
      `⚠️ _BTC EMA200 altında — azaltılmış bütçeyle temkinli alım sinyali_\n\n` +
      `⏱ ${expiresMin} dk içinde yanıt vermezsen alım iptal edilir.`;

    const kb = new InlineKeyboard()
      .text("✅ Devam", `ca_approve:${a.id}`)
      .text("⏸ Bekle", `ca_skip:${a.id}`);

    const msgList: Array<{ chatId: number; messageId: number }> = [];
    for (const chatId of chatIds) {
      try {
        const msg = await bot.api.sendMessage(chatId, text, {
          parse_mode:   "Markdown",
          reply_markup: kb,
        });
        msgList.push({ chatId, messageId: msg.message_id });
      } catch (e: unknown) {
        logger.warn({ chatId, e }, "Failed to send CAUTION approval message");
      }
    }
    approvalMsgs.set(a.id, msgList);
  });

  const helpText =
    "✈️ Kaptan hoş geldin! Bot sistemi aktif.\n\n" +
    "📊 Piyasa:\n" +
    "/fiyat — Anlık Bitcoin fiyatı\n" +
    "/bakiye — Cüzdan bakiyesi\n" +
    "/istatistik — İşlem istatistikleri\n\n" +
    "💰 Manuel İşlem:\n" +
    "/al <miktar> — USDT miktarında BTC alır\n" +
    "/sat — Tüm BTC'yi satar\n\n" +
    "🤖 Otomatik Bot (RSI+SMA+MACD — 7 coin):\n" +
    "/oto — Bot durumu\n" +
    "/oto_baslat — Botu başlat (siz durdurana kadar çalışır)\n" +
    "/oto_durdur — Botu durdur\n\n" +
    "📊 Eşik Modu:\n" +
    "/esik <alim> <satis> <usdt> — Örnek: /esik 75000 80000 50";

  bot.command("start",   ctx => { trackChat(ctx.chat.id); return ctx.reply(helpText); });
  bot.command("yardim",  ctx => { trackChat(ctx.chat.id); return ctx.reply(helpText); });

  bot.command("fiyat", async ctx => {
    trackChat(ctx.chat.id);
    try {
      const { price, change, high, low } = await fetchKrakenPrice();
      const sign = change >= 0 ? "+" : "";
      await ctx.reply(
        `📊 Güncel ${SYMBOL} Fiyatı\n` +
        `💵 Fiyat: $${price.toLocaleString("en-US", { minimumFractionDigits: 2 })}\n` +
        `${change >= 0 ? "📈" : "📉"} 24s Değişim: ${sign}${change.toFixed(2)}%\n` +
        `🔼 24s Yüksek: $${high.toLocaleString("en-US", { minimumFractionDigits: 2 })}\n` +
        `🔽 24s Düşük: $${low.toLocaleString("en-US", { minimumFractionDigits: 2 })}`
      );
    } catch (err) {
      logger.error({ err }, "Telegram /fiyat error");
      await ctx.reply("❌ Fiyat çekilemedi.");
    }
  });

  bot.command("bakiye", async ctx => {
    trackChat(ctx.chat.id);
    try {
      const exchange = getExchange();
      const [balance, { price }] = await Promise.all([exchange.fetchBalance(), fetchKrakenPrice()]);
      const usdt = getTotal(balance, "USDT");
      const btc  = getTotal(balance, "BTC");
      await ctx.reply(
        `💰 Cüzdan Bakiyesi\n` +
        `💵 USDT: $${usdt.toFixed(2)}\n` +
        `₿ BTC: ${btc.toFixed(6)}\n` +
        `📦 BTC Değeri: $${(btc * price).toFixed(2)}\n` +
        `🏦 Toplam: $${(usdt + btc * price).toFixed(2)}`
      );
    } catch (err) {
      logger.error({ err }, "Telegram /bakiye error");
      await ctx.reply("❌ Bakiye okunamadı. API anahtarlarını kontrol et.");
    }
  });

  bot.command("al", async ctx => {
    trackChat(ctx.chat.id);
    try {
      const parts = ctx.message?.text.split(" ") ?? [];
      const amountUsdt = parseFloat(parts[1] ?? "10");
      if (isNaN(amountUsdt) || amountUsdt <= 0) { await ctx.reply("❌ Örnek: /al 50"); return; }
      const exchange = getExchange();
      const { price } = await fetchKrakenPrice();
      const amountBtc = amountUsdt / price;
      const order = await exchange.createMarketBuyOrder(SYMBOL, amountBtc);
      await ctx.reply(
        `✅ Alım Emri Başarılı!\n` +
        `₿ Alınan BTC: ${amountBtc.toFixed(6)}\n` +
        `💵 Harcanan: $${amountUsdt.toFixed(2)} USDT\n` +
        `💹 Fiyat: $${price.toLocaleString("en-US")}\n` +
        `🆔 Emir ID: ${order.id}`
      );
    } catch (err) {
      logger.error({ err }, "Telegram /al error");
      await ctx.reply(`❌ Alım başarısız: ${err instanceof Error ? err.message : "Bilinmeyen hata"}`);
    }
  });

  bot.command("sat", async ctx => {
    trackChat(ctx.chat.id);
    try {
      const exchange = getExchange();
      const balance = await exchange.fetchBalance();
      const btcAmount = getTotal(balance, "BTC");
      if (btcAmount <= 0) { await ctx.reply("❌ Satılacak Bitcoin yok."); return; }
      const { price } = await fetchKrakenPrice();
      const order = await exchange.createMarketSellOrder(SYMBOL, btcAmount);
      await ctx.reply(
        `✅ Satım Emri Başarılı!\n` +
        `₿ Satılan BTC: ${btcAmount.toFixed(6)}\n` +
        `💵 Alınan: $${(btcAmount * price).toFixed(2)} USDT\n` +
        `💹 Fiyat: $${price.toLocaleString("en-US")}\n` +
        `🆔 Emir ID: ${order.id}`
      );
    } catch (err) {
      logger.error({ err }, "Telegram /sat error");
      await ctx.reply(`❌ Satım başarısız: ${err instanceof Error ? err.message : "Bilinmeyen hata"}`);
    }
  });

  bot.command("istatistik", async ctx => {
    trackChat(ctx.chat.id);
    try {
      const exchange = getExchange();
      const [trades, balance, { price }] = await Promise.all([
        exchange.fetchMyTrades(SYMBOL, undefined, 100),
        exchange.fetchBalance(),
        fetchKrakenPrice(),
      ]);
      let totalBought = 0, totalSold = 0;
      for (const t of trades) {
        const cost = t.cost ?? (t.amount ?? 0) * t.price;
        if (t.side === "buy") totalBought += cost; else totalSold += cost;
      }
      const btc = getTotal(balance, "BTC");
      const pnl = totalSold - totalBought + btc * price;
      await ctx.reply(
        `📊 İşlem İstatistikleri\n` +
        `📈 Toplam İşlem: ${trades.length}\n` +
        `💰 Toplam Alım: $${totalBought.toFixed(2)}\n` +
        `💸 Toplam Satım: $${totalSold.toFixed(2)}\n` +
        `📦 BTC Varlık: ${btc.toFixed(6)} ($${(btc * price).toFixed(2)})\n` +
        `${pnl >= 0 ? "✅" : "❌"} Tahmini K/Z: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`
      );
    } catch (err) {
      logger.error({ err }, "Telegram /istatistik error");
      await ctx.reply("❌ İstatistikler alınamadı.");
    }
  });

  bot.command("oto", async ctx => {
    trackChat(ctx.chat.id);
    const s = getAutoTradeState();
    await ctx.reply(
      `🤖 Otomatik Bot: ${s.enabled ? "🟢 AKTİF" : "🔴 KAPALI"}\n\n` +
      `📋 Mod: ${s.mode === "auto" ? "🧠 RSI+SMA+MACD Strateji (7 coin)" : "📊 Eşik"}\n` +
      `📊 Otomatik İşlem: ${s.totalAutoTrades}\n` +
      `🕐 Son Kontrol: ${s.lastChecked ? new Date(s.lastChecked).toLocaleString("tr-TR") : "—"}\n` +
      `📝 Son İşlem: ${s.lastAction ?? "—"}\n\n` +
      `${s.enabled ? "Durdurmak: /oto_durdur" : "Başlatmak: /oto_baslat"}`
    );
  });

  bot.command("oto_baslat", async ctx => {
    trackChat(ctx.chat.id);
    updateAutoTradeConfig({ enabled: true, mode: "auto", buyAmountUsdt: 10, riskPercent: 30 });
    await ctx.reply(
      "🟢 Otomatik Bot Başlatıldı!\n\n" +
      "🧠 Mod: RSI + SMA + MACD Strateji\n" +
      "📡 7 coin: BTC, ETH, SOL, XRP, ADA, DOGE, BNB\n" +
      "⏱ Her 5 dakikada analiz\n" +
      "🛡 Stop-loss: -%4 | Kâr al: +%8\n\n" +
      "Sunucu yeniden başlasa bile devam eder.\n" +
      "Durdurmak: /oto_durdur"
    );
  });

  bot.command("oto_durdur", async ctx => {
    trackChat(ctx.chat.id);
    const s = getAutoTradeState();
    updateAutoTradeConfig({ enabled: false, buyAmountUsdt: s.buyAmountUsdt });
    await ctx.reply("🔴 Otomatik bot durduruldu.\nYeniden başlatmak: /oto_baslat");
  });

  bot.command("esik", async ctx => {
    trackChat(ctx.chat.id);
    const parts = ctx.message?.text.split(" ") ?? [];
    const buyBelow   = parseFloat(parts[1] ?? "");
    const sellAbove  = parseFloat(parts[2] ?? "");
    const amountUsdt = parseFloat(parts[3] ?? "10");
    if (isNaN(buyBelow) || isNaN(sellAbove) || amountUsdt <= 0) {
      await ctx.reply("❌ Kullanım: /esik <alim> <satis> <usdt>\nÖrnek: /esik 75000 80000 50");
      return;
    }
    updateAutoTradeConfig({ enabled: true, mode: "threshold", buyBelowPrice: buyBelow, sellAbovePrice: sellAbove, buyAmountUsdt: amountUsdt });
    await ctx.reply(
      `✅ Eşik Modu Aktif!\n` +
      `📉 Fiyat < $${buyBelow.toLocaleString("en-US")} → $${amountUsdt} USDT BTC alır\n` +
      `📈 Fiyat > $${sellAbove.toLocaleString("en-US")} → Tüm BTC'yi satar\n` +
      `Durdurmak: /oto_durdur`
    );
  });

  // ── CAUTION approval callbacks ────────────────────────────────────────────
  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const chatId = ctx.chat?.id;
    if (chatId) trackChat(chatId);

    if (data.startsWith("ca_approve:")) {
      const id = data.slice("ca_approve:".length);
      const approved = approveById(id);

      if (!approved) {
        await ctx.answerCallbackQuery({ text: "⌛ Süre doldu veya zaten işlendi." });
        return;
      }

      const base = approved.symbol.split("/")[0]!;
      const resultText =
        `✅ *${base} alımı onaylandı!*\n\n` +
        `Miktar: $${approved.amountUsdt.toFixed(2)}\n` +
        `Bir sonraki bot döngüsünde (~5 dk) gerçekleştirilecek.`;

      // Edit all sent messages to show confirmation (remove buttons)
      const msgs = approvalMsgs.get(id) ?? [];
      for (const { chatId: cid, messageId: mid } of msgs) {
        await bot.api.editMessageText(cid, mid, resultText, { parse_mode: "Markdown" }).catch(() => {});
      }
      approvalMsgs.delete(id);
      await ctx.answerCallbackQuery({ text: "✅ Onaylandı — bir sonraki döngüde alım yapılacak." });

    } else if (data.startsWith("ca_skip:")) {
      const id = data.slice("ca_skip:".length);
      const rejected = rejectById(id);

      if (!rejected) {
        await ctx.answerCallbackQuery({ text: "⌛ Süre doldu veya zaten işlendi." });
        return;
      }

      const base = rejected.symbol.split("/")[0]!;
      const resultText =
        `⏸ *${base} alımı bekletildi.*\n\n` +
        `Stop-loss aktif pozisyonlarda korunmaya devam ediyor.\n` +
        `Bir sonraki sinyal geldiğinde tekrar sorulacak.`;

      const msgs = approvalMsgs.get(id) ?? [];
      for (const { chatId: cid, messageId: mid } of msgs) {
        await bot.api.editMessageText(cid, mid, resultText, { parse_mode: "Markdown" }).catch(() => {});
      }
      approvalMsgs.delete(id);
      await ctx.answerCallbackQuery({ text: "⏸ Alım iptal edildi. Pozisyonlar stop-loss korumasında." });
    }
  });

  bot.start().then(() => {
    logger.info("Telegram bot started (grammy)");
  }).catch((err: unknown) => {
    logger.error({ err }, "Failed to start Telegram bot");
  });
}
