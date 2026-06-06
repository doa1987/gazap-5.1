// ── NIE Routes — News Intelligence Engine API ─────────────────────────────────
import { Router } from "express";
import {
  getAllSources, getSourceById, addManualSource, removeSource,
  updateSourceNotes, analyzeHashtags, computeNCI, getNIEStats,
  getRecentEvents, getNewsContextForTrade,
} from "../lib/nie-engine.js";

const router = Router();

// ── GET /api/nie/sources — tüm kaynaklar ─────────────────────────────────────
router.get("/nie/sources", (_req, res) => {
  res.json({ sources: getAllSources() });
});

// ── GET /api/nie/sources/:id ──────────────────────────────────────────────────
router.get("/nie/sources/:id", (req, res) => {
  const src = getSourceById(req.params["id"] ?? "");
  if (!src) { res.status(404).json({ error: "Kaynak bulunamadı" }); return; }
  res.json(src);
});

// ── POST /api/nie/sources — manuel kaynak ekle ────────────────────────────────
router.post("/nie/sources", (req, res) => {
  const { name, url, type } = req.body as { name?: string; url?: string; type?: string };

  if (!name || !url) {
    res.status(400).json({ error: "name ve url gerekli" }); return;
  }

  // URL formatı kontrol
  try { new URL(url); } catch {
    res.status(400).json({ error: "Geçersiz URL formatı" }); return;
  }

  const result = addManualSource({ name, url, type: type as any });
  if (!result.ok) {
    res.status(409).json({ error: result.reason });
    return;
  }
  res.status(201).json({ ok: true, source: result.source });
});

// ── DELETE /api/nie/sources/:id ───────────────────────────────────────────────
router.delete("/nie/sources/:id", (req, res) => {
  const ok = removeSource(req.params["id"] ?? "");
  if (!ok) { res.status(404).json({ error: "Kaynak bulunamadı" }); return; }
  res.json({ ok: true });
});

// ── PATCH /api/nie/sources/:id/notes ─────────────────────────────────────────
router.patch("/nie/sources/:id/notes", (req, res) => {
  const { notes } = req.body as { notes?: string };
  const ok = updateSourceNotes(req.params["id"] ?? "", notes ?? "");
  if (!ok) { res.status(404).json({ error: "Kaynak bulunamadı" }); return; }
  res.json({ ok: true });
});

// ── POST /api/nie/hashtags/analyze — hashtag manipülasyon testi ───────────────
router.post("/nie/hashtags/analyze", (req, res) => {
  const { headline, tags } = req.body as { headline?: string; tags?: string[] };
  if (!headline || !Array.isArray(tags)) {
    res.status(400).json({ error: "headline ve tags[] gerekli" }); return;
  }
  res.json({ results: analyzeHashtags(headline, tags) });
});

// ── GET /api/nie/events — son haber eventleri ────────────────────────────────
router.get("/nie/events", (req, res) => {
  const coin  = typeof req.query["coin"]  === "string" ? req.query["coin"]  : undefined;
  const limit = Number(req.query["limit"]) || 20;
  res.json({ events: getRecentEvents(coin, limit) });
});

// ── GET /api/nie/stats — özet istatistikler ──────────────────────────────────
router.get("/nie/stats", (_req, res) => {
  res.json(getNIEStats());
});

// ── GET /api/nie/trade-context?coin=ETH&ts=1234567890 ────────────────────────
router.get("/nie/trade-context", (req, res) => {
  const coin = typeof req.query["coin"] === "string" ? req.query["coin"] : "BTC";
  const ts   = Number(req.query["ts"]) || Date.now();
  res.json(getNewsContextForTrade(coin, ts));
});

// ── GET /api/nie/coin-news/:coin — gerçek internet haberleri ─────────────────
// CoinTelegraph + CoinDesk RSS beslemelerini çeker ve coin'e göre filtreler.
// Önbellek 10 dakika (VPS bant genişliği koruması).
const _newsCache = new Map<string, { ts: number; items: CoinNewsItem[] }>();
interface CoinNewsItem {
  title:     string;
  link:      string;
  pubDate:   string;
  source:    string;
  sentiment: "positive" | "negative" | "neutral";
}

function _detectSentiment(title: string): CoinNewsItem["sentiment"] {
  const t = title.toLowerCase();
  const pos = ["surge", "pump", "bull", "rally", "gain", "rise", "soar", "high", "break", "record", "buy", "ath", "moon", "up", "boost", "growth", "profit", "adoption", "positive", "launch"];
  const neg = ["crash", "dump", "bear", "fall", "drop", "plunge", "low", "hack", "ban", "fear", "panic", "sell", "loss", "decline", "risk", "warning", "scam", "fraud", "problem", "down"];
  const ps = pos.filter(w => t.includes(w)).length;
  const ns = neg.filter(w => t.includes(w)).length;
  if (ps > ns) return "positive";
  if (ns > ps) return "negative";
  return "neutral";
}

async function _fetchRssHeadlines(feedUrl: string, sourceName: string, coin: string): Promise<CoinNewsItem[]> {
  try {
    const coinLower = coin.toLowerCase();
    // Coin adı eşlemeleri (symbol → arama kelimeleri)
    const coinWords: Record<string, string[]> = {
      BTC:  ["bitcoin", "btc"],
      ETH:  ["ethereum", "eth"],
      BNB:  ["binance", "bnb"],
      SOL:  ["solana", "sol"],
      XRP:  ["xrp", "ripple"],
      ADA:  ["cardano", "ada"],
      DOGE: ["dogecoin", "doge"],
      AVAX: ["avalanche", "avax"],
      DOT:  ["polkadot", "dot"],
      LINK: ["chainlink", "link"],
      MATIC:["polygon", "matic"],
      LTC:  ["litecoin", "ltc"],
      UNI:  ["uniswap", "uni"],
      ATOM: ["cosmos", "atom"],
      NEAR: ["near"],
      APT:  ["aptos", "apt"],
      ARB:  ["arbitrum", "arb"],
      OP:   ["optimism"],
      FET:  ["fetch", "fet"],
      SUI:  ["sui"],
    };
    const keywords = coinWords[coin.toUpperCase()] ?? [coinLower, coin.toLowerCase()];

    const r = await fetch(feedUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; CryptoBot/1.0)" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) return [];
    const xml = await r.text();

    // Basit RSS parse — regex ile (xml parser gerektirmez)
    const items: CoinNewsItem[] = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null && items.length < 30) {
      const block = m[1] ?? "";
      const titleM   = /<title><!\[CDATA\[(.*?)\]\]><\/title>|<title>(.*?)<\/title>/s.exec(block);
      const linkM    = /<link>(.*?)<\/link>/s.exec(block);
      const dateM    = /<pubDate>(.*?)<\/pubDate>/s.exec(block);
      const title    = (titleM?.[1] ?? titleM?.[2] ?? "").trim();
      const link     = (linkM?.[1] ?? "").trim();
      const pubDate  = (dateM?.[1] ?? "").trim();
      if (!title) continue;
      const tl = title.toLowerCase();
      if (!keywords.some(kw => tl.includes(kw))) continue;
      items.push({ title, link, pubDate, source: sourceName, sentiment: _detectSentiment(title) });
    }
    return items;
  } catch {
    return [];
  }
}

router.get("/nie/coin-news/:coin", async (req, res) => {
  const coin = (req.params["coin"] ?? "BTC").toUpperCase();
  const cached = _newsCache.get(coin);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    res.json({ coin, items: cached.items, cached: true });
    return;
  }

  const feeds = [
    { url: "https://cointelegraph.com/rss",        name: "CoinTelegraph" },
    { url: "https://www.coindesk.com/arc/outboundfeeds/rss/", name: "CoinDesk"      },
    { url: "https://cryptonews.com/news/feed/",    name: "CryptoNews"    },
  ];

  const results = await Promise.allSettled(
    feeds.map(f => _fetchRssHeadlines(f.url, f.name, coin))
  );

  const items: CoinNewsItem[] = results
    .filter(r => r.status === "fulfilled")
    .flatMap(r => (r as PromiseFulfilledResult<CoinNewsItem[]>).value);

  // Tarihe göre sırala (en yeni önce), maks 10 tane
  items.sort((a, b) => {
    const ta = a.pubDate ? new Date(a.pubDate).getTime() : 0;
    const tb = b.pubDate ? new Date(b.pubDate).getTime() : 0;
    return tb - ta;
  });
  const top = items.slice(0, 10);

  _newsCache.set(coin, { ts: Date.now(), items: top });
  res.json({ coin, items: top, cached: false });
});

// ── POST /api/nie/nci — kaynak NCI hesapla ───────────────────────────────────
router.post("/nie/nci", (req, res) => {
  const { trustScore, historicalAcc, manipulationScore, predictivePower } =
    req.body as { trustScore?: number; historicalAcc?: number; manipulationScore?: number; predictivePower?: number };
  const nci = computeNCI({
    trustScore:        trustScore        ?? 50,
    historicalAcc:     historicalAcc     ?? 50,
    manipulationScore: manipulationScore ?? 25,
    predictivePower:   predictivePower   ?? 40,
  });
  res.json({ nci });
});

export default router;
