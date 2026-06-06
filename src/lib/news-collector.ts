// ── news-collector.ts v2 ─────────────────────────────────────────────────────
// - 8 RSS kaynak
// - Twitter bypass (Nitter)
// - Reddit JSON API (ücretsiz)
// - Binance haber feed
// - Her coin ayrı ayrı
// - Eşikler yükseltildi
// - Çözümleme 26 saate uzatıldı
// - price24h / price72h / price7d gerçek ayrı değerler

import { logger } from "./logger.js";
import {
  classifyNarrative, recordNarrativeEvent,
  computeNarrativeSignal, openShadowPosition,
  resolveNarrativeEvent, getUnresolvedOldEvents,
  type NarrativeType,
} from "./narrative-engine.js";
import { recordNewsEvent } from "./nie-engine.js";

const COINS            = ["BTC", "ETH", "XRP", "SOL", "BNB", "DOGE"];
const COLLECT_INTERVAL = 30 * 60_000;
const RESOLVE_AFTER_MS = 26 * 60 * 60_000;

const COIN_KEYWORDS: Record<string, string[]> = {
  BTC:  ["bitcoin", "btc", "sats", "satoshi", "microstrategy", "spot etf", "bitcoin etf"],
  ETH:  ["ethereum", "eth", "vitalik", "layer 2", "l2", "eip", "defi"],
  XRP:  ["xrp", "ripple", "sec ripple"],
  SOL:  ["solana", "sol price", "solana network"],
  BNB:  ["bnb", "binance", "changpeng", " cz "],
  DOGE: ["dogecoin", "doge", "elon musk"],
};

const COINGECKO_ID: Record<string, string> = {
  BTC: "bitcoin", ETH: "ethereum", XRP: "ripple",
  SOL: "solana",  BNB: "binancecoin", DOGE: "dogecoin",
};

const RSS_FEEDS = [
  "https://cointelegraph.com/rss",
  "https://decrypt.co/feed",
  "https://coindesk.com/arc/outboundfeeds/rss/",
  "https://bitcoinmagazine.com/.rss/full/",
  "https://theblock.co/rss.xml",
  "https://cryptoslate.com/feed/",
  "https://ambcrypto.com/feed/",
  "https://cryptopotato.com/feed/",
];

const POS_WORDS = [
  "bullish", "surge", "rally", "gain", "adoption", "approved",
  "positive", "growth", "increase", "record", "high", "milestone",
  "launch", "upgrade", "partnership", "all-time", "breakout", "buy",
  "institutional", "etf", "accumulate", "hodl", "inflow", "rises",
  "jumps", "soars", "recovers", "support", "strong", "pumps",
];
const NEG_WORDS = [
  "bearish", "crash", "drop", "decline", "ban", "hack",
  "negative", "loss", "decrease", "low", "concern", "risk",
  "fear", "sell", "dump", "liquidation", "outflow", "lawsuit",
  "fraud", "exploit", "vulnerability", "collapse", "bankrupt",
  "falls", "tumbles", "plunges", "warning", "crackdown", "scam",
];

interface CacheEntry {
  positive:  number;
  negative:  number;
  total:     number;
  headlines: string[];
  sources:   string[];
  updatedAt: number;
}
const _cache: Record<string, CacheEntry> = {};
let _timer: ReturnType<typeof setInterval> | null = null;
let _allTitles: string[] = [];

const _priceHistory: Record<string, { ts: number; price: number }[]> = {};

function storePriceSnapshot(coin: string, price: number): void {
  if (!_priceHistory[coin]) _priceHistory[coin] = [];
  _priceHistory[coin]!.push({ ts: Date.now(), price });
  const cutoff = Date.now() - 48 * 60 * 60_000;
  _priceHistory[coin] = _priceHistory[coin]!.filter(p => p.ts > cutoff);
}

function getPriceAtAge(coin: string, targetAgeMs: number): number | null {
  const history = _priceHistory[coin];
  if (!history || history.length === 0) return null;
  const targetTs = Date.now() - targetAgeMs;
  const sorted = [...history].sort((a, b) => Math.abs(a.ts - targetTs) - Math.abs(b.ts - targetTs));
  return sorted[0]?.price ?? null;
}

function extractTitlesFromRSS(xml: string): string[] {
  const titles: string[] = [];
  const itemRegex  = /<item[\s>][\s\S]*?<\/item>/gi;
  const titleRegex = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i;
  const items = xml.match(itemRegex) ?? [];
  for (const item of items) {
    const m = item.match(titleRegex);
    if (m?.[1]) {
      const t = m[1]
        .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      if (t && t.length > 5) titles.push(t);
    }
  }
  return titles;
}

async function fetchRSSTitles(url: string): Promise<string[]> {
  try {
    const res = await fetch(url, {
      signal:  AbortSignal.timeout(9_000),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; CryptoBotFeed/1.0)" },
    });
    if (!res.ok) return [];
    return extractTitlesFromRSS(await res.text());
  } catch { return []; }
}

async function fetchRedditTitles(coin: string): Promise<string[]> {
  const subreddits: Record<string, string[]> = {
    BTC:  ["Bitcoin", "CryptoCurrency"],
    ETH:  ["ethereum", "CryptoCurrency"],
    XRP:  ["XRP", "Ripple"],
    SOL:  ["solana", "CryptoCurrency"],
    BNB:  ["binance", "CryptoCurrency"],
    DOGE: ["dogecoin", "CryptoCurrency"],
  };

  const subs = subreddits[coin] ?? ["CryptoCurrency"];
  const titles: string[] = [];

  for (const sub of subs.slice(0, 2)) {
    try {
      const res = await fetch(
        `https://www.reddit.com/r/${sub}/hot.json?limit=25`,
        {
          signal:  AbortSignal.timeout(8_000),
          headers: { "User-Agent": "CryptoBotResearch/1.0 (educational)" },
        }
      );
      if (!res.ok) continue;
      const data = await res.json() as {
        data?: { children?: { data?: { title?: string; score?: number } }[] }
      };
      const posts = data.data?.children ?? [];
      for (const post of posts) {
        const title = post.data?.title;
        const score = post.data?.score ?? 0;
        if (title && score > 50) titles.push(title);
      }
      await new Promise(r => setTimeout(r, 500));
    } catch { /* ignore */ }
  }
  return titles;
}

async function fetchBinanceNews(coin: string): Promise<string[]> {
  try {
    const res = await fetch(
      `https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20`,
      {
        signal:  AbortSignal.timeout(8_000),
        headers: { "Content-Type": "application/json" },
      }
    );
    if (!res.ok) return [];
    const data = await res.json() as {
      data?: { articles?: { title?: string; code?: string }[] }
    };
    const articles = data.data?.articles ?? [];
    const keyword = coin.toLowerCase();
    return articles
      .filter(a => a.title?.toLowerCase().includes(keyword))
      .map(a => a.title ?? "")
      .filter(Boolean);
  } catch { return []; }
}

const NITTER_INSTANCES = [
  "https://nitter.net",
  "https://nitter.privacydev.net",
  "https://nitter.poast.org",
];

async function fetchNitterSearch(query: string): Promise<string[]> {
  for (const instance of NITTER_INSTANCES) {
    try {
      const url = `${instance}/search?f=tweets&q=${encodeURIComponent(query)}&src=typed_query`;
      const res = await fetch(url, {
        signal:  AbortSignal.timeout(8_000),
        headers: { "User-Agent": "Mozilla/5.0 (compatible)" },
      });
      if (!res.ok) continue;
      const html  = await res.text();
      const tweetRegex = /<div class="tweet-content[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
      const tweets: string[] = [];
      let m;
      while ((m = tweetRegex.exec(html)) !== null) {
        const text = m[1]!
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (text.length > 10) tweets.push(text.slice(0, 200));
      }
      if (tweets.length > 0) {
        logger.debug({ instance, count: tweets.length, query }, "nitter: tweet çekildi");
        return tweets.slice(0, 30);
      }
    } catch { continue; }
  }
  logger.debug({ query }, "nitter: tüm instance'lar başarısız");
  return [];
}

async function fetchTwitterBypass(coin: string): Promise<string[]> {
  const queries: Record<string, string> = {
    BTC:  "bitcoin OR BTC -filter:retweets",
    ETH:  "ethereum OR ETH -filter:retweets",
    XRP:  "XRP OR ripple -filter:retweets",
    SOL:  "solana OR SOL -filter:retweets",
    BNB:  "BNB OR binance -filter:retweets",
    DOGE: "dogecoin OR DOGE -filter:retweets",
  };
  return fetchNitterSearch(queries[coin] ?? coin);
}

async function fetchAllTitles(): Promise<string[]> {
  const results = await Promise.allSettled(RSS_FEEDS.map(fetchRSSTitles));
  const seen = new Set<string>();
  const all: string[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const t of r.value) {
      const key = t.toLowerCase().slice(0, 60);
      if (!seen.has(key)) { seen.add(key); all.push(t); }
    }
  }
  return all;
}

function filterByCoin(titles: string[], coin: string): string[] {
  const keywords = COIN_KEYWORDS[coin] ?? [coin.toLowerCase()];
  return titles.filter(t => {
    const lower = t.toLowerCase();
    return keywords.some(kw => lower.includes(kw));
  });
}

function scoreSentiment(titles: string[]): { positive: number; negative: number } {
  let positive = 0, negative = 0;
  for (const title of titles) {
    const lower   = title.toLowerCase();
    const posHits = POS_WORDS.filter(w => lower.includes(w)).length;
    const negHits = NEG_WORDS.filter(w => lower.includes(w)).length;
    if      (posHits > negHits) positive++;
    else if (negHits > posHits) negative++;
  }
  return { positive, negative };
}

async function fetchCurrentPrice(coin: string): Promise<number> {
  try {
    const id  = COINGECKO_ID[coin] ?? "bitcoin";
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`,
      { signal: AbortSignal.timeout(5_000) }
    );
    if (!res.ok) return 0;
    const data = await res.json() as Record<string, { usd?: number }>;
    return data[id]?.usd ?? 0;
  } catch { return 0; }
}

async function fetchPriceChange(coin: string): Promise<number> {
  try {
    const id  = COINGECKO_ID[coin] ?? "bitcoin";
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd&include_24hr_change=true`,
      { signal: AbortSignal.timeout(5_000) }
    );
    if (!res.ok) return 0;
    const data = await res.json() as Record<string, { usd_24h_change?: number }>;
    return data[id]?.usd_24h_change ?? 0;
  } catch { return 0; }
}

async function collectAll(): Promise<void> {
  logger.info("news-collector: toplama başlıyor");
  try {
    const allTitles = await fetchAllTitles();
    _allTitles = allTitles;
    logger.info({ count: allTitles.length }, "news-collector: RSS başlıkları");

    for (const coin of COINS) {
      try {
        const rssTitles     = filterByCoin(allTitles, coin);
        const redditTitles  = await fetchRedditTitles(coin);
        const binanceTitles = await fetchBinanceNews(coin);
        const twitterTitles = await fetchTwitterBypass(coin);

        const allCoinTitles = [
          ...rssTitles,
          ...redditTitles,
          ...binanceTitles,
          ...twitterTitles,
        ];

        if (allCoinTitles.length < 5) {
          logger.debug({ coin, count: allCoinTitles.length }, "news-collector: yetersiz başlık");
          continue;
        }

        const { positive, negative } = scoreSentiment(allCoinTitles);
        const total = positive + negative;

        const currentPrice = await fetchCurrentPrice(coin);
        if (currentPrice > 0) storePriceSnapshot(coin, currentPrice);

        const priceChange = await fetchPriceChange(coin);

        _cache[coin] = {
          positive, negative, total,
          headlines: allCoinTitles.slice(0, 8),
          sources: [
            rssTitles.length > 0     ? `RSS:${rssTitles.length}`       : "",
            redditTitles.length > 0  ? `Reddit:${redditTitles.length}` : "",
            binanceTitles.length > 0 ? `Binance:${binanceTitles.length}` : "",
            twitterTitles.length > 0 ? `Twitter:${twitterTitles.length}` : "",
          ].filter(Boolean),
          updatedAt: Date.now(),
        };

        // NIE: her başlığı haber eventi olarak kaydet
        const sentimentScore = total > 0 ? (positive - negative) / total : 0;
        const sourceGroups: Array<{ name: string; titles: string[] }> = [
          { name: "CoinTelegraph",  titles: rssTitles.slice(0, 3)     },
          { name: "Reddit",         titles: redditTitles.slice(0, 2)  },
          { name: "Binance",        titles: binanceTitles.slice(0, 2) },
          { name: "Twitter",        titles: twitterTitles.slice(0, 2) },
        ];
        for (const grp of sourceGroups) {
          for (const headline of grp.titles) {
            if (headline.length < 10) continue;
            // Hashtag benzeri kelimeler tespit et (#word veya ALL_CAPS)
            const hashTags: string[] = headline.match(/#\w+/g) ?? [];
            const capsWords: string[] = (headline.match(/\b[A-Z]{2,8}\b/g) ?? []).map(t => `#${t}`);
            const rawTags = [...hashTags, ...capsWords].slice(0, 8);
            try {
              recordNewsEvent({
                sourceName: grp.name,
                headline,
                tags:       rawTags,
                coin,
                sentiment:  sentimentScore,
                liquidity:  50,
              });
            } catch { /* ignore */ }
          }
        }

        logger.debug({
          coin, positive, negative, total,
          rss: rssTitles.length, reddit: redditTitles.length,
          binance: binanceTitles.length, twitter: twitterTitles.length,
        }, "news-collector: coin güncellendi");

        const firstHeadline = allCoinTitles[0] ?? "";
        const narrativeType = classifyNarrative(firstHeadline);
        const signal        = computeNarrativeSignal(coin, positive, negative, priceChange, currentPrice, narrativeType);

        if (Math.abs(signal.narrativeEdge) >= 40 && total >= 8) {
          const direction  = signal.narrativeEdge > 0 ? "LONG" : "SHORT";
          const confidence = Math.min(100, Math.abs(signal.narrativeEdge));
          openShadowPosition({
            coin, direction,
            narrativeType: narrativeType as NarrativeType,
            confidence, entryPrice: currentPrice,
            sanal_usdt: 1000 * (confidence / 100),
            reasoning: signal.reasoning,
          });
          logger.info({ coin, direction, confidence, total }, "news-collector: shadow pozisyon açıldı");
        }

        if (allCoinTitles.length >= 5) {
          recordNarrativeEvent({
            ts: Date.now(), coin,
            type:      narrativeType as NarrativeType,
            headline:  firstHeadline,
            source:    "multi",
            sentiment: total > 0 ? (positive - negative) / total : 0,
            volume:    total,
            confidence: Math.min(100, allCoinTitles.length * 3),
            priceAtEvent: currentPrice,
            prediction: {
              direction:  signal.narrativeEdge > 10 ? "UP" : signal.narrativeEdge < -10 ? "DOWN" : "NEUTRAL",
              magnitude:  Math.abs(signal.narrativeEdge) * 0.1,
              timeframe:  "24h",
              confidence: Math.abs(signal.narrativeEdge),
            },
            generation: 4,
          });
        }

        await new Promise(r => setTimeout(r, 1_000));

      } catch (err) {
        logger.debug({ err, coin }, "news-collector: coin hatası");
      }
    }

    logger.info({ coins: Object.keys(_cache).length }, "news-collector: tamamlandı");
  } catch (err) {
    logger.warn({ err }, "news-collector: genel hata");
  }
}

async function resolveOldEvents(): Promise<void> {
  const events = getUnresolvedOldEvents(RESOLVE_AFTER_MS);
  if (events.length === 0) return;

  logger.info({ count: events.length }, "news-collector: eventlar çözümleniyor");

  for (const ev of events) {
    try {
      const currentPrice = await fetchCurrentPrice(ev.coin);
      if (currentPrice <= 0 || ev.priceAtEvent <= 0) continue;

      const price24h = currentPrice;
      const price72h = getPriceAtAge(ev.coin, 72 * 60 * 60_000) ?? currentPrice;
      const price7d  = getPriceAtAge(ev.coin, 7 * 24 * 60 * 60_000) ?? currentPrice;

      resolveNarrativeEvent(ev.id, price24h, price72h, price7d, ev.priceAtEvent);

      await new Promise(r => setTimeout(r, 300));
    } catch (err) {
      logger.debug({ err, id: ev.id }, "news-collector: resolve hatası");
    }
  }
}

export function startNewsCollector(): void {
  void collectAll().then(() => void resolveOldEvents());
  _timer = setInterval(
    () => void collectAll().then(() => void resolveOldEvents()),
    COLLECT_INTERVAL
  );
  logger.info({ intervalMs: COLLECT_INTERVAL }, "news-collector: başlatıldı");
}

export function stopNewsCollector(): void {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

export function getNewsCache(): Record<string, CacheEntry> { return { ..._cache }; }
export function getAllHeadlines(): string[] { return [..._allTitles]; }
export function getCoinSentiment(coin: string): {
  positive: number; negative: number; total: number;
  sentimentScore: number; updatedAt: number | null; sources: string[];
} {
  const c = _cache[coin];
  if (!c) return { positive: 0, negative: 0, total: 0, sentimentScore: 50, updatedAt: null, sources: [] };
  const score = c.total > 0
    ? Math.round(50 + (c.positive - c.negative) / c.total * 50)
    : 50;
  return { ...c, sentimentScore: score };
}
