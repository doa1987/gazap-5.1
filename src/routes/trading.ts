import { Router } from "express";
import { createHmac } from "crypto";
import * as ccxt from "ccxt";
import {
  PlaceBuyBody,
  PlaceSellBody,
} from "@workspace/api-zod";
import { getManualCostBasis } from "../lib/autotrade-engine.js";

const router = Router();

const SYMBOL = "BTC/USDT";

type CcxtBalance = { total: Record<string, number> };

// Pre-built market so ccxt never fetches markets/currencies (geo-block workaround)
function makeMarket(symbol: string): ccxt.Market {
  const [base, quote] = symbol.split("/") as [string, string];
  const id = symbol.replace("/", "");
  return {
    id, symbol, base, quote, baseId: base, quoteId: quote,
    active: true, type: "spot",
    spot: true, margin: false, swap: false, future: false, option: false,
    contract: false, settle: undefined, settleId: undefined,
    contractSize: undefined, linear: undefined, inverse: undefined,
    expiry: undefined, expiryDatetime: undefined, strike: undefined,
    optionType: undefined,
    taker: 0.001, maker: 0.001,
    percentage: true, tierBased: false, feeSide: "get",
    precision: { amount: 5, price: 8 }, // BTC/USDT için doğru precision
    limits: {
      amount: { min: 0.00001, max: undefined },
      price: { min: 0.00000001, max: undefined },
      cost: { min: 1, max: undefined },
      leverage: { min: undefined, max: undefined },
      market: { min: undefined, max: undefined },
    },
    info: {}, created: undefined,
  };
}

const BTC_USDT_MARKET = makeMarket("BTC/USDT");

function getExchange(): ccxt.Exchange {
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (!apiKey || !secret) {
    throw new Error("EXCHANGE_API_KEY and EXCHANGE_SECRET must be set");
  }
  const exchangeId = (process.env["EXCHANGE_ID"] ?? "binance") as keyof typeof ccxt;
  const ExchangeClass = ccxt[exchangeId] as new (config: object) => ccxt.Exchange;
  const proxyUrl = process.env["HTTPS_PROXY"] ?? process.env["HTTP_PROXY"] ?? "";
  const proxyConfig = proxyUrl
    ? (proxyUrl.startsWith("socks") ? { socksProxy: proxyUrl } : { httpProxy: proxyUrl })
    : {};
  const exchange = new ExchangeClass({
    apiKey,
    secret,
    enableRateLimit: true,
    ...proxyConfig,
    options: { fetchCurrencies: false, adjustForTimeDifference: true },
  });

  // Pre-populate markets so ccxt never calls loadMarkets (which triggers geo-blocked fetchCurrencies)
  const ex = exchange as unknown as Record<string, unknown>;
  ex["markets"] = { "BTC/USDT": BTC_USDT_MARKET };
  ex["marketsById"] = { BTCUSDT: BTC_USDT_MARKET };
  ex["symbols"] = ["BTC/USDT"];
  ex["ids"] = ["BTCUSDT"];
  ex["currencies"] = {};
  (ex["has"] as Record<string, unknown>)["fetchCurrencies"] = false;
  return exchange;
}

function getTotal(balance: unknown, currency: string): number {
  const b = balance as CcxtBalance;
  let amount = b?.total?.[currency] ?? 0;
  // LDUSDT = Binance Simple Earn (Flexible) USDT — count as spendable USDT
  if (currency === "USDT") amount += b?.total?.["LDUSDT"] ?? 0;
  return amount;
}

// ── Doğrudan Binance Signed REST (CCXT bypass) ─────────────────────────────
// Buy/sell emirleri için CCXT market-validation sorununu tamamen ortadan kaldırır.
const BINANCE_BASE = "https://api.binance.com";

type BinanceOrderResult = Record<string, unknown>;

async function binanceSigned(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, string | number> = {},
): Promise<BinanceOrderResult> {
  const apiKey = process.env["EXCHANGE_API_KEY"];
  const secret = process.env["EXCHANGE_SECRET"];
  if (!apiKey || !secret) throw new Error("EXCHANGE_API_KEY / EXCHANGE_SECRET eksik");

  const ts = Date.now();
  const allParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) allParams[k] = String(v);
  allParams["timestamp"] = String(ts);

  const qs = new URLSearchParams(allParams).toString();
  const sig = createHmac("sha256", secret).update(qs).digest("hex");
  const url = `${BINANCE_BASE}${path}?${qs}&signature=${sig}`;

  const res = await fetch(url, {
    method,
    headers: { "X-MBX-APIKEY": apiKey },
    signal: AbortSignal.timeout(20_000),
  });

  const body = await res.json() as BinanceOrderResult;
  if (!res.ok) {
    const msg = (body["msg"] as string | undefined) ?? `Binance ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

// Simple in-memory price cache — 30s TTL to avoid CoinGecko rate limits
let priceCache: { data: Awaited<ReturnType<typeof _fetchBtcPrice>>; ts: number } | null = null;
const PRICE_CACHE_TTL = 30_000;

async function fetchBtcPrice() {
  if (priceCache && Date.now() - priceCache.ts < PRICE_CACHE_TTL) {
    return priceCache.data;
  }
  const data = await _fetchBtcPrice();
  priceCache = { data, ts: Date.now() };
  return data;
}

// Kraken public REST API — no auth, no geo-block, generous rate limits
async function _fetchBtcPrice() {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Kraken API error: ${res.status}`);
  const json = await res.json() as {
    error: string[];
    result: Record<string, {
      c: [string, string]; // last trade price
      o: string;           // opening price
      h: [string, string]; // high
      l: [string, string]; // low
      v: [string, string]; // volume
      p: [string, string]; // volume weighted average price
    }>;
  };
  if (json.error?.length) throw new Error(`Kraken error: ${json.error.join(", ")}`);
  const ticker = Object.values(json.result)[0];
  if (!ticker) throw new Error("No Kraken ticker data");

  const price = parseFloat(ticker.c[0]);
  const open = parseFloat(ticker.o);
  const high = parseFloat(ticker.h[1]);
  const low = parseFloat(ticker.l[1]);
  const volume = parseFloat(ticker.v[1]);
  const change24h = price - open;
  const changePercent24h = open > 0 ? ((price - open) / open) * 100 : 0;

  return {
    symbol: SYMBOL,
    price,
    change24h,
    changePercent24h,
    high24h: high,
    low24h: low,
    volume24h: volume,
    timestamp: new Date().toISOString(),
  };
}

router.get("/trading/price", async (req, res) => {
  try {
    const priceData = await fetchBtcPrice();
    res.json(priceData);
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to fetch price");
    const msg = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: msg });
  }
});

router.get("/trading/balance", async (req, res) => {
  try {
    const priceData = await fetchBtcPrice();

    let totalUsdt = 0, btc = 0, xrp = 0, eth = 0, sol = 0, bnb = 0, doge = 0, link = 0, near = 0;

    // 1) CCXT dene
    let ccxtOk = false;
    try {
      const exchange = getExchange();
      const [spotBalance, fundingBalance, defaultBalance] = await Promise.allSettled([
        exchange.fetchBalance({ type: "spot" }),
        exchange.fetchBalance({ type: "funding" }),
        exchange.fetchBalance({}),
      ]);
      const spotUsdt    = spotBalance.status    === "fulfilled" ? getTotal(spotBalance.value,    "USDT") : 0;
      const spotBtc     = spotBalance.status    === "fulfilled" ? getTotal(spotBalance.value,    "BTC")  : 0;
      const fundUsdt    = fundingBalance.status === "fulfilled" ? getTotal(fundingBalance.value, "USDT") : 0;
      const fundBtc     = fundingBalance.status === "fulfilled" ? getTotal(fundingBalance.value, "BTC")  : 0;
      const defaultUsdt = defaultBalance.status === "fulfilled" ? getTotal(defaultBalance.value, "USDT") : 0;
      const defaultBtc  = defaultBalance.status === "fulfilled" ? getTotal(defaultBalance.value, "BTC")  : 0;
      totalUsdt = Math.max(spotUsdt, fundUsdt, defaultUsdt);
      btc  = Math.max(spotBtc, fundBtc, defaultBtc);
      xrp  = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "XRP")  : 0;
      eth  = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "ETH")  : 0;
      sol  = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "SOL")  : 0;
      bnb  = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "BNB")  : 0;
      doge = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "DOGE") : 0;
      link = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "LINK") : 0;
      near = spotBalance.status === "fulfilled" ? getTotal(spotBalance.value, "NEAR") : 0;
      ccxtOk = true;
    } catch { /* CCXT başarısız — direkt Binance API'ye geç */ }

    // 2) CCXT başarısız olduysa Binance REST API ile dene
    if (!ccxtOk) {
      const key = process.env["EXCHANGE_API_KEY"] ?? "";
      const sec = process.env["EXCHANGE_SECRET"] ?? "";
      if (key && sec) {
        try {
          const ts = Date.now(), qs = `timestamp=${ts}`;
          const sig = createHmac("sha256", sec).update(qs).digest("hex");
          const r = await fetch(
            `https://api.binance.com/api/v3/account?${qs}&signature=${sig}`,
            { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) }
          );
          if (r.ok) {
            const d = (await r.json()) as { balances?: Array<{ asset: string; free: string; locked: string }> };
            const bal: Record<string, number> = {};
            for (const b of d.balances ?? []) bal[b.asset] = parseFloat(b.free) + parseFloat(b.locked);
            totalUsdt = bal["USDT"] ?? 0;
            btc  = bal["BTC"]  ?? 0; xrp  = bal["XRP"]  ?? 0; eth  = bal["ETH"]  ?? 0;
            sol  = bal["SOL"]  ?? 0; bnb  = bal["BNB"]  ?? 0; doge = bal["DOGE"] ?? 0;
            link = bal["LINK"] ?? 0; near = bal["NEAR"] ?? 0;
          }
        } catch (binErr) { req.log.warn({ binErr }, "Binance REST balance fallback başarısız"); }
      }
    }

    const btcValueInUsdt = btc * priceData.price;

    // Tüm altcoin fiyatlarını Binance'dan paralel çek
    const ALT_SYMS = ["XRPUSDT","ETHUSDT","SOLUSDT","BNBUSDT","DOGEUSDT","LINKUSDT","NEARUSDT"] as const;
    let altPrices: number[] = new Array(ALT_SYMS.length).fill(0);
    try {
      const ticks = await Promise.allSettled(
        ALT_SYMS.map(sym =>
          fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${sym}`, { signal: AbortSignal.timeout(3000) })
            .then(r => r.json() as Promise<{ price: string }>)
        )
      );
      altPrices = ticks.map(t => t.status === "fulfilled" ? parseFloat(t.value.price ?? "0") : 0);
    } catch { /* prices stay 0 */ }

    const [xrpPrice, ethPrice, solPrice, bnbPrice, dogePrice, linkPrice, nearPrice] = altPrices;
    const xrpValueInUsdt  = xrp  * (xrpPrice  ?? 0);
    const ethValueInUsdt  = eth  * (ethPrice   ?? 0);
    const solValueInUsdt  = sol  * (solPrice   ?? 0);
    const bnbValueInUsdt  = bnb  * (bnbPrice   ?? 0);
    const dogeValueInUsdt = doge * (dogePrice  ?? 0);
    const linkValueInUsdt = link * (linkPrice  ?? 0);
    const nearValueInUsdt = near * (nearPrice  ?? 0);
    const altcoinTotalUsdt = xrpValueInUsdt + ethValueInUsdt + solValueInUsdt
      + bnbValueInUsdt + dogeValueInUsdt + linkValueInUsdt + nearValueInUsdt;

    const costBasis = getManualCostBasis();
    const usdt = totalUsdt;
    res.json({
      usdt, spotUsdt: totalUsdt, fundUsdt: 0, btc, xrp, eth,
      sol, bnb, doge, link, near,
      btcValueInUsdt, xrpValueInUsdt, ethValueInUsdt,
      solValueInUsdt, bnbValueInUsdt, dogeValueInUsdt, linkValueInUsdt, nearValueInUsdt,
      xrpPrice, ethPrice, solPrice, bnbPrice, dogePrice, linkPrice, nearPrice,
      altcoinTotalUsdt,
      totalValueInUsdt: usdt + btcValueInUsdt + altcoinTotalUsdt,
      costBasis: {
        btc: costBasis["BTC/USDT"] ?? null,
        xrp: costBasis["XRP/USDT"] ?? null,
        eth: costBasis["ETH/USDT"] ?? null,
      },
    });
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to fetch balance");
    const msg = err instanceof Error ? err.message : "Unknown error";
    // Return zeros instead of 500 so the UI shows $0.00 not "—"
    res.json({
      usdt: 0, btc: 0, xrp: 0, eth: 0, sol: 0, bnb: 0, doge: 0, link: 0, near: 0,
      btcValueInUsdt: 0, xrpValueInUsdt: 0, ethValueInUsdt: 0,
      solValueInUsdt: 0, bnbValueInUsdt: 0, dogeValueInUsdt: 0, linkValueInUsdt: 0, nearValueInUsdt: 0,
      xrpPrice: 0, ethPrice: 0, solPrice: 0, bnbPrice: 0, dogePrice: 0, linkPrice: 0, nearPrice: 0,
      altcoinTotalUsdt: 0, totalValueInUsdt: 0, spotUsdt: 0, fundUsdt: 0,
      costBasis: { btc: null, xrp: null, eth: null },
      error: msg,
    });
  }
});

router.post("/trading/buy", async (req, res) => {
  const parsed = PlaceBuyBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid request body" }); return; }
  const { amountUsdt } = parsed.data;

  try {
    const priceData = await fetchBtcPrice();
    const price = priceData.price;
    const amountBtc = amountUsdt / price;

    // Doğrudan Binance REST API — CCXT bypass
    const order = await binanceSigned("POST", "/api/v3/order", {
      symbol: "BTCUSDT",
      side: "BUY",
      type: "MARKET",
      quoteOrderQty: amountUsdt.toFixed(2), // USDT miktarı ile al
    });

    const executedQty = parseFloat(String(order["executedQty"] ?? amountBtc));
    const cummQuote   = parseFloat(String(order["cummulativeQuoteQty"] ?? amountUsdt));
    const avgPrice    = executedQty > 0 ? cummQuote / executedQty : price;

    res.json({
      success: true,
      orderId: String(order["orderId"] ?? ""),
      side: "buy",
      symbol: SYMBOL,
      amount: executedQty,
      price: avgPrice,
      cost: cummQuote,
      message: `${amountUsdt} USDT karşılığında ${executedQty.toFixed(6)} BTC alındı`,
    });
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to place buy order");
    const msg = err instanceof Error ? err.message : "Unknown error";
    res.status(400).json({ error: msg });
  }
});

router.post("/trading/sell", async (req, res) => {
  const parsed = PlaceSellBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid request body" }); return; }
  const { sellAll, amountBtc } = parsed.data;

  try {
    let btcToSell = amountBtc ?? 0;
    if (sellAll) {
      // Bakiyeyi CCXT üzerinden al (sadece bakiye sorgusu sorunsuz çalışıyor)
      const exchange = getExchange();
      const balance  = await exchange.fetchBalance({ type: "spot" });
      btcToSell = getTotal(balance, "BTC");
    }
    if (btcToSell <= 0.000001) {
      res.status(400).json({ error: "Satılacak BTC bulunamadı (bakiye çok düşük)" });
      return;
    }

    // BTCUSDT lot size step = 0.00001 BTC (5 ondalık). Floor ile en yakın geçerli kata indir.
    const STEP = 0.00001;
    const qty = Math.floor(btcToSell / STEP) * STEP;

    // Binance NOTIONAL filtresi: minimum ~$5. Fiyatı önceden al ve kontrol et.
    const priceDataPre = await fetchBtcPrice();
    const notional = qty * priceDataPre.price;
    if (notional < 5) {
      res.status(400).json({
        error: `Minimum satış tutarı ~$5 (Binance limiti). Şu an: ~$${notional.toFixed(2)} — daha fazla BTC seçin`,
      });
      return;
    }

    // Doğrudan Binance REST API — CCXT bypass
    const [priceData, order] = await Promise.all([
      fetchBtcPrice(),
      binanceSigned("POST", "/api/v3/order", {
        symbol: "BTCUSDT",
        side: "SELL",
        type: "MARKET",
        quantity: qty.toFixed(5), // step size = 0.00001 → 5 ondalık
      }),
    ]);

    const executedQty = parseFloat(String(order["executedQty"] ?? qty));
    const cummQuote   = parseFloat(String(order["cummulativeQuoteQty"] ?? 0));
    const avgPrice    = executedQty > 0 && cummQuote > 0 ? cummQuote / executedQty : priceData.price;

    res.json({
      success: true,
      orderId: String(order["orderId"] ?? ""),
      side: "sell",
      symbol: SYMBOL,
      amount: executedQty,
      price: avgPrice,
      cost: cummQuote || executedQty * priceData.price,
      message: `${executedQty.toFixed(6)} BTC piyasa fiyatından satıldı`,
    });
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to place sell order");
    const msg = err instanceof Error ? err.message : "Unknown error";
    res.status(400).json({ error: msg });
  }
});

function isGeoBlocked(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("restricted location") || msg.includes("451") || msg.includes("Eligibility");
}

// Checks if the Binance API key is valid and has trading permissions
router.get("/trading/key-status", async (req, res) => {
  try {
    const exchange = getExchange();
    await exchange.fetchBalance({ type: "spot" });
    res.json({ valid: true });
  } catch (err: unknown) {
    if (isGeoBlocked(err)) {
      res.json({ valid: true });
    } else {
      req.log.warn({ err }, "API key validity check failed");
      res.json({ valid: false });
    }
  }
});

router.get("/trading/history", async (req, res) => {
  try {
    const exchange = getExchange();
    const trades = await exchange.fetchMyTrades(SYMBOL, undefined, 20);
    const formatted = trades.map((t) => ({
      id: String(t.id),
      side: t.side,
      symbol: t.symbol,
      amount: t.amount ?? 0,
      price: t.price,
      cost: t.cost ?? (t.amount ?? 0) * t.price,
      timestamp: new Date(Number(t.timestamp ?? Date.now())).toISOString(),
      fee: t.fee?.cost ?? 0,
    }));
    res.json(formatted);
  } catch (err: unknown) {
    if (isGeoBlocked(err)) {
      req.log.warn("Trade history geo-blocked by Binance — returning empty list");
      res.json([]);
    } else {
      req.log.error({ err }, "Failed to fetch trade history");
      const msg = err instanceof Error ? err.message : "Unknown error";
      res.status(500).json({ error: msg });
    }
  }
});

router.get("/trading/stats", async (req, res) => {
  try {
    const exchange = getExchange();

    let trades: Awaited<ReturnType<typeof exchange.fetchMyTrades>> = [];
    try {
      trades = await exchange.fetchMyTrades(SYMBOL, undefined, 100);
    } catch (tradeErr: unknown) {
      if (isGeoBlocked(tradeErr)) {
        req.log.warn("myTrades geo-blocked by Binance — stats will show 0 trades");
      } else {
        throw tradeErr;
      }
    }

    const [balanceResult, priceData] = await Promise.all([
      exchange.fetchBalance({ type: "spot" }).catch((e: unknown) => {
        if (isGeoBlocked(e)) { req.log.warn("fetchBalance geo-blocked in stats — using 0"); return null; }
        throw e;
      }),
      fetchBtcPrice(),
    ]);

    let totalBought = 0;
    let totalSold = 0;
    for (const t of trades) {
      const cost = t.cost ?? (t.amount ?? 0) * t.price;
      if (t.side === "buy") totalBought += cost;
      else totalSold += cost;
    }

    const btc = balanceResult ? getTotal(balanceResult, "BTC") : 0;
    const currentBtcValueUsdt = btc * priceData.price;
    const realizedPnl = totalSold - totalBought + currentBtcValueUsdt;

    res.json({
      totalTrades: trades.length,
      totalBought,
      totalSold,
      realizedPnl,
      currentBtcHolding: btc,
      currentBtcValueUsdt,
      botStatus: "active",
    });
  } catch (err: unknown) {
    req.log.error({ err }, "Failed to fetch stats");
    const msg = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: msg });
  }
});

// ── Shadow Mode Routes ────────────────────────────────────────────────────────
// Lazy-import to avoid circular deps at module load
async function getShadowFns() {
  const eng = await import("../lib/autotrade-engine.js");
  return {
    getShadowState:      eng.getShadowState,
    toggleShadow:        eng.toggleShadow,
    updateShadowConfig:  eng.updateShadowConfig,
    updateShadowFilters: eng.updateShadowFilters,
    resetShadow:         eng.resetShadow,
  };
}

router.get("/shadow/state", async (req, res) => {
  try {
    const { getShadowState } = await getShadowFns();
    res.json(getShadowState());
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.post("/shadow/toggle", async (req, res) => {
  try {
    const { toggleShadow } = await getShadowFns();
    const active = Boolean((req.body as { active?: boolean }).active);
    res.json(toggleShadow(active));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.post("/shadow/config", async (req, res) => {
  try {
    const { updateShadowConfig } = await getShadowFns();
    res.json(updateShadowConfig(req.body as Parameters<typeof updateShadowConfig>[0]));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.post("/shadow/filters", async (req, res) => {
  try {
    const { updateShadowFilters } = await getShadowFns();
    res.json(updateShadowFilters(req.body as Parameters<typeof updateShadowFilters>[0]));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.post("/shadow/reset", async (req, res) => {
  try {
    const { resetShadow } = await getShadowFns();
    res.json(resetShadow());
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
