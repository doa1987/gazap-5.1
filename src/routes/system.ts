import { Router } from "express";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { getBrainStatus } from "../lib/brain-status.js";
import { checkMLService } from "../lib/ml-client.js";
import { getShadowEngineRawState } from "../lib/shadow-engine.js";

const router = Router();
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");

// ── Binance'ten TÜM non-zero bakiyeleri çek ──────────────────────────────────
interface BinanceCoin {
  coin:       string;
  qty:        number;
  price:      number;
  valueUsdt:  number;
  locked:     number;
}

async function fetchAllBinanceBalances(): Promise<{ coins: BinanceCoin[]; totalUsdt: number }> {
  const key = process.env.EXCHANGE_API_KEY ?? "";
  const sec = process.env.EXCHANGE_SECRET  ?? "";
  if (!key || !sec) return { coins: [], totalUsdt: 0 };

  const ts  = Date.now();
  const qs  = `timestamp=${ts}`;
  const sig = createHmac("sha256", sec).update(qs).digest("hex");

  const r = await fetch(
    `https://api.binance.com/api/v3/account?${qs}&signature=${sig}`,
    { headers: { "X-MBX-APIKEY": key }, signal: AbortSignal.timeout(8_000) },
  );
  if (!r.ok) return { coins: [], totalUsdt: 0 };

  const account = await r.json() as {
    balances?: Array<{ asset: string; free: string; locked: string }>;
  };

  const nonZero = (account.balances ?? []).filter(b => {
    const total = parseFloat(b.free) + parseFloat(b.locked);
    return total > 0.000001;
  });

  // Fiyatları paralel çek — USDT = 1, diğerleri = {asset}USDT
  const priceMap: Record<string, number> = { USDT: 1, BUSD: 1, FDUSD: 1, USDC: 1, TUSD: 1 };
  await Promise.allSettled(
    nonZero
      .filter(b => !priceMap[b.asset])
      .map(async b => {
        try {
          const pr = await fetch(
            `https://api.binance.com/api/v3/ticker/price?symbol=${b.asset}USDT`,
            { signal: AbortSignal.timeout(4_000) },
          );
          if (pr.ok) {
            const pd = await pr.json() as { price: string };
            priceMap[b.asset] = parseFloat(pd.price);
          }
        } catch { /* fiyat yoksa 0 */ }
      }),
  );

  const coins: BinanceCoin[] = nonZero.map(b => {
    const qty       = parseFloat(b.free) + parseFloat(b.locked);
    const lockedQty = parseFloat(b.locked);
    const price     = priceMap[b.asset] ?? 0;
    return { coin: b.asset, qty, price, valueUsdt: qty * price, locked: lockedQty };
  }).filter(c => c.valueUsdt >= 0.01)   // dust filtre — 1 cent altı gizle
    .sort((a, b) => b.valueUsdt - a.valueUsdt);

  const totalUsdt = coins.reduce((s, c) => s + c.valueUsdt, 0);
  return { coins, totalUsdt };
}

// GET /api/system/brain-status
router.get("/system/brain-status", async (req, res) => {
  try {
    let portfolioUsdt = 0;
    const todayPnl    = 0;
    const weekPnl     = 0;

    // Fallback: state dosyasından
    try {
      const st = JSON.parse(
        readFileSync(join(DATA_DIR, "simple-bot-state.json"), "utf-8")
      ) as { tradeSlotUsdt?: number };
      portfolioUsdt = st.tradeSlotUsdt ?? 0;
    } catch { /* ignore */ }

    // Binance'ten gerçek toplam (TÜM assets)
    try {
      const { totalUsdt } = await fetchAllBinanceBalances();
      if (totalUsdt > 0) portfolioUsdt = totalUsdt;
    } catch { /* ignore */ }

    const mlOnline = await checkMLService().catch(() => false);

    req.log.debug({ portfolioUsdt, mlOnline }, "brain-status requested");
    res.json(getBrainStatus(portfolioUsdt, todayPnl, weekPnl, mlOnline));
  } catch (err) {
    req.log.error({ err }, "brain-status error");
    res.status(500).json({ error: String(err) });
  }
});

// GET /api/system/open-counts — Live + Shadow açık pozisyon sayısı
router.get("/system/open-counts", (req, res) => {
  try {
    let liveOpen = 0;
    try {
      const st = JSON.parse(
        readFileSync(join(DATA_DIR, "simple-bot-state.json"), "utf-8")
      ) as { coins?: Record<string, { position?: { qty?: number } }> };
      liveOpen = Object.values(st.coins ?? {}).filter(c => (c.position?.qty ?? 0) > 0.000001).length;
    } catch { /* ignore */ }

    const shadowState = getShadowEngineRawState();
    const shadowOpen  = Object.values(shadowState.positions).filter(p => p.qty > 0.0000001).length;

    req.log.debug({ liveOpen, shadowOpen }, "open-counts requested");
    res.json({ live: liveOpen, shadow: shadowOpen });
  } catch (err) {
    req.log.error({ err }, "open-counts error");
    res.status(500).json({ live: 0, shadow: 0 });
  }
});

// GET /api/system/wallet  — Binance'teki tüm coinleri + toplam değer
router.get("/system/wallet", async (req, res) => {
  try {
    const result = await fetchAllBinanceBalances();
    req.log.debug({ total: result.totalUsdt, count: result.coins.length }, "wallet requested");
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "wallet error");
    res.status(500).json({ coins: [], totalUsdt: 0, error: String(err) });
  }
});

export default router;
