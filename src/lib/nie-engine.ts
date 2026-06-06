// ── NIE Engine — News Intelligence Engine ────────────────────────────────────
// Haber kaynağı güven skoru, hashtag manipülasyon tespiti,
// haber güvenilirlik indeksi (NCI) ve öğrenme raporu bağlamı.
//
// Depolama: data/nie/sources.json (kaynak kayıtları)
//           data/nie/events.jsonl (haber olayları — son 500)

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";

const DATA_DIR  = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const NIE_DIR   = join(DATA_DIR, "nie");
const SRC_FILE  = join(NIE_DIR, "sources.json");
const EVT_FILE  = join(NIE_DIR, "events.jsonl");

// ── Tip tanımları ─────────────────────────────────────────────────────────────

export type SourceStatus = "PENDING" | "SHADOW" | "ACCEPTED" | "REJECTED" | "FULL_TRUST";
export type SourceType   = "rss" | "twitter" | "reddit" | "binance" | "manual" | "api";

export interface NewsSource {
  id:               string;
  name:             string;
  type:             SourceType;
  url:              string;
  trustScore:       number;    // 0-100
  manipulationScore:number;    // 0-100 (yüksek = kötü)
  predictivePower:  number;    // 0-100
  historicalAcc:    number;    // 0-100
  spamRate:         number;    // 0-100
  totalTrades:      number;    // bu kaynakta haber olan işlem sayısı
  correctPredicts:  number;    // doğru tahmin (fiyat yönü match)
  status:           SourceStatus;
  shadowStartedAt:  number | null;
  addedAt:          number;
  updatedAt:        number;
  notes:            string;
}

export interface NewsEvent {
  id:              string;
  sourceId:        string;
  sourceName:      string;
  headline:        string;
  rawTags:         string[];    // orijinal hashtag/tag listesi
  validTags:       string[];    // HRS > 0.35 olanlar
  manipulativeTags:string[];   // HRS < 0.35 — manipülatif
  credibilityScore:number;     // NCI 0-100
  sentimentScore:  number;     // -1..+1
  manipulationRisk:number;     // 0-100
  impactPredicted: number;     // -1..+1
  impactActual:    number | null;
  coin:            string;
  ts:              number;
}

export interface HashtagAnalysis {
  tag:             string;
  hrs:             number;    // Hashtag Relevance Score 0-1
  valid:           boolean;
  manipulative:    boolean;
  reason:          string;
}

// ── Sabitler ──────────────────────────────────────────────────────────────────

// Varsayılan güven skorları (hardcoded kaynaklar için)
const DEFAULT_SOURCE_SCORES: Record<string, Partial<NewsSource>> = {
  "CoinTelegraph":  { trustScore: 72, predictivePower: 65, manipulationScore: 12 },
  "CoinDesk":       { trustScore: 78, predictivePower: 68, manipulationScore: 8  },
  "Decrypt":        { trustScore: 70, predictivePower: 62, manipulationScore: 10 },
  "BitcoinMagazine":{ trustScore: 68, predictivePower: 58, manipulationScore: 14 },
  "TheBlock":       { trustScore: 74, predictivePower: 70, manipulationScore: 9  },
  "CryptoSlate":    { trustScore: 65, predictivePower: 55, manipulationScore: 18 },
  "Ambcrypto":      { trustScore: 58, predictivePower: 50, manipulationScore: 22 },
  "Cryptopotato":   { trustScore: 60, predictivePower: 52, manipulationScore: 20 },
  "Reddit":         { trustScore: 42, predictivePower: 38, manipulationScore: 45 },
  "Binance":        { trustScore: 75, predictivePower: 72, manipulationScore: 6  },
  "Twitter":        { trustScore: 38, predictivePower: 35, manipulationScore: 62 },
};

// Kripto ile ilgili anahtar kelimeler (hashtag relevance için)
const CRYPTO_KEYWORDS = new Set([
  "btc","eth","xrp","sol","bnb","doge","bitcoin","ethereum","crypto","defi",
  "nft","dao","web3","layer","blockchain","wallet","exchange","binance","coinbase",
  "etf","sec","fed","rate","inflation","liquidity","funding","leverage","short","long",
  "bull","bear","market","price","rally","dump","pump","breakout","support","resistance",
  "altcoin","token","coin","staking","yield","apy","apr","hodl","fomo","fud",
  "whale","institutional","adoption","regulation","hack","exploit","scam","fraud",
]);

// ── State ─────────────────────────────────────────────────────────────────────

let _sources: Map<string, NewsSource> = new Map();
let _events:  NewsEvent[] = [];

// ── Init ──────────────────────────────────────────────────────────────────────

export function initNIE(): void {
  try {
    mkdirSync(NIE_DIR, { recursive: true });

    // Kaynak kayıtları
    if (existsSync(SRC_FILE)) {
      const arr = JSON.parse(readFileSync(SRC_FILE, "utf-8")) as NewsSource[];
      for (const s of arr) _sources.set(s.id, s);
    }

    // Mevcut kayıt yoksa hardcoded kaynakları ekle
    if (_sources.size === 0) _seedDefaultSources();

    // Son 500 haber eventi yükle
    if (existsSync(EVT_FILE)) {
      const lines = readFileSync(EVT_FILE, "utf-8").trim().split("\n").filter(Boolean);
      _events = lines.slice(-500).map(l => JSON.parse(l) as NewsEvent);
    }

    logger.info({ sources: _sources.size }, "nie-engine: başlatıldı");
  } catch (err) {
    logger.warn({ err }, "nie-engine: init hatası");
  }
}

function _seedDefaultSources(): void {
  const defaults: Array<{ name: string; type: SourceType; url: string }> = [
    { name: "CoinTelegraph",  type: "rss",     url: "https://cointelegraph.com/rss" },
    { name: "CoinDesk",       type: "rss",     url: "https://coindesk.com/arc/outboundfeeds/rss/" },
    { name: "Decrypt",        type: "rss",     url: "https://decrypt.co/feed" },
    { name: "BitcoinMagazine",type: "rss",     url: "https://bitcoinmagazine.com/.rss/full/" },
    { name: "TheBlock",       type: "rss",     url: "https://theblock.co/rss.xml" },
    { name: "CryptoSlate",    type: "rss",     url: "https://cryptoslate.com/feed/" },
    { name: "Ambcrypto",      type: "rss",     url: "https://ambcrypto.com/feed/" },
    { name: "Cryptopotato",   type: "rss",     url: "https://cryptopotato.com/feed/" },
    { name: "Reddit",         type: "reddit",  url: "https://reddit.com/r/CryptoCurrency" },
    { name: "Binance",        type: "binance", url: "https://www.binance.com" },
    { name: "Twitter",        type: "twitter", url: "https://nitter.net" },
  ];

  for (const d of defaults) {
    const scores = DEFAULT_SOURCE_SCORES[d.name] ?? {};
    const src = _makeSource(d.name, d.type, d.url, scores);
    src.status = computeStatus(src.trustScore);
    _sources.set(src.id, src);
  }
  _saveSources();
}

function _makeSource(
  name: string, type: SourceType, url: string,
  overrides: Partial<NewsSource> = {}
): NewsSource {
  return {
    id:               `src_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name, type, url,
    trustScore:       overrides.trustScore        ?? 50,
    manipulationScore:overrides.manipulationScore ?? 25,
    predictivePower:  overrides.predictivePower   ?? 40,
    historicalAcc:    overrides.historicalAcc     ?? 50,
    spamRate:         overrides.spamRate          ?? 20,
    totalTrades:      0,
    correctPredicts:  0,
    status:           "PENDING",
    shadowStartedAt:  null,
    addedAt:          Date.now(),
    updatedAt:        Date.now(),
    notes:            "",
  };
}

// ── Source CRUD ───────────────────────────────────────────────────────────────

export function getAllSources(): NewsSource[] {
  return [..._sources.values()].sort((a, b) => b.trustScore - a.trustScore);
}

export function getSourceById(id: string): NewsSource | undefined {
  return _sources.get(id);
}

export function getSourceByName(name: string): NewsSource | undefined {
  const lower = name.toLowerCase();
  for (const s of _sources.values()) {
    if (s.name.toLowerCase() === lower) return s;
  }
  return undefined;
}

export function addManualSource(params: {
  name: string; url: string; type?: SourceType;
}): { ok: boolean; source?: NewsSource; reason?: string } {
  // Çift kontrol
  const existing = getSourceByName(params.name);
  if (existing) return { ok: false, reason: `"${params.name}" zaten kayıtlı` };

  const urlLower = params.url.toLowerCase();
  for (const s of _sources.values()) {
    if (s.url.toLowerCase() === urlLower) return { ok: false, reason: "Bu URL zaten kayıtlı" };
  }

  const src = _makeSource(params.name, params.type ?? "manual", params.url);
  src.status          = "PENDING";
  src.shadowStartedAt = Date.now();
  _sources.set(src.id, src);
  _saveSources();

  logger.info({ name: params.name, url: params.url }, "nie: manuel kaynak eklendi");
  return { ok: true, source: src };
}

export function removeSource(id: string): boolean {
  if (!_sources.has(id)) return false;
  _sources.delete(id);
  _saveSources();
  return true;
}

export function updateSourceNotes(id: string, notes: string): boolean {
  const src = _sources.get(id);
  if (!src) return false;
  src.notes     = notes;
  src.updatedAt = Date.now();
  _saveSources();
  return true;
}

// ── Kaynak güven skoru güncelleme (trade sonrası) ─────────────────────────────

export function updateSourceAfterTrade(
  sourceName: string, tradeWon: boolean, pnlPct: number
): void {
  const src = getSourceByName(sourceName);
  if (!src) return;

  src.totalTrades++;
  if (tradeWon) {
    src.correctPredicts++;
    src.trustScore        = Math.min(100, src.trustScore + 0.5);
    src.predictivePower   = Math.min(100, src.predictivePower + 0.3);
  } else {
    src.trustScore        = Math.max(0, src.trustScore - 0.7);
    src.manipulationScore = Math.min(100, src.manipulationScore + 0.4);
  }

  // historicalAcc = doğru tahmin / toplam
  src.historicalAcc = src.totalTrades > 0
    ? Math.round((src.correctPredicts / src.totalTrades) * 100)
    : 50;

  src.status    = computeStatus(src.trustScore);
  src.updatedAt = Date.now();
  _saveSources();
}

export function computeStatus(trust: number): SourceStatus {
  if (trust >= 80) return "FULL_TRUST";
  if (trust >= 65) return "ACCEPTED";
  if (trust >= 40) return "SHADOW";
  return "REJECTED";
}

// ── Hashtag analizi ───────────────────────────────────────────────────────────

export function analyzeHashtags(headline: string, tags: string[]): HashtagAnalysis[] {
  if (!tags.length) return [];

  // Headline'dan anahtar kelimeleri çıkar
  const headlineWords = headline.toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 2);

  const headlineSet = new Set(headlineWords);

  return tags.map(tag => {
    const cleanTag = tag.replace(/^#/, "").toLowerCase();
    const tagWords = cleanTag.split(/[_\s]+/).filter(Boolean);

    // 1) Doğrudan eşleşme
    const directMatch = tagWords.some(w => headlineSet.has(w));

    // 2) Kripto keyword overlap
    const cryptoRelevant = tagWords.some(w => CRYPTO_KEYWORDS.has(w));
    const headlineCrypto = headlineWords.filter(w => CRYPTO_KEYWORDS.has(w)).length;

    // 3) Ortak kelimeler
    const sharedCount = tagWords.filter(w => headlineSet.has(w)).length;
    const headlineLen = Math.max(headlineWords.length, 1);

    // HRS formülü
    let hrs = 0;
    if (directMatch)     hrs += 0.5;
    if (cryptoRelevant)  hrs += 0.25;
    hrs += Math.min(0.25, (sharedCount / headlineLen) * 0.5);

    // Manipülasyon penaltı: genel engagement kelimeler (MOON, 100X, BULLRUN vs)
    const manipWords = ["moon", "100x", "1000x", "bullrun", "lambo", "ath", "pump", "gem", "airdrop"];
    const isManipulative = tagWords.some(w => manipWords.includes(w)) && !directMatch;
    if (isManipulative) hrs -= 0.2;

    hrs = Math.max(0, Math.min(1, hrs));

    let reason = "";
    if (hrs >= 0.6) reason = "İçerikle güçlü ilişki";
    else if (hrs >= 0.35) reason = "Zayıf ilişki";
    else if (isManipulative) reason = "Engagement manipülasyonu şüphesi";
    else reason = "İçerikle alakasız";

    return {
      tag, hrs,
      valid:       hrs >= 0.35,
      manipulative: hrs < 0.35 || isManipulative,
      reason,
    };
  });
}

// ── News Credibility Index hesapla ───────────────────────────────────────────

export function computeNCI(params: {
  trustScore:       number;
  historicalAcc:    number;
  manipulationScore:number;
  predictivePower:  number;
}): number {
  return Math.round(
    params.trustScore        * 0.40 +
    params.historicalAcc     * 0.20 +
    (100 - params.manipulationScore) * 0.20 +
    params.predictivePower   * 0.20,
  );
}

// ── Impact prediction ─────────────────────────────────────────────────────────

export function predictImpact(params: {
  sentiment:   number;   // -1..+1
  nci:         number;   // 0-100
  liquidity:   number;   // 0-100
}): number {
  const normalized = (params.nci / 100) * 0.4
    + (params.sentiment * 0.5 + 0.5) * 0.35   // convert -1..1 to 0..1
    + (params.liquidity / 100) * 0.25;
  return Math.round((normalized * 2 - 1) * 100) / 100; // -1..+1
}

// ── Haber eventi kaydet ───────────────────────────────────────────────────────

export function recordNewsEvent(params: {
  sourceName:   string;
  headline:     string;
  tags:         string[];
  coin:         string;
  sentiment:    number;
  liquidity?:   number;
}): NewsEvent {
  const src = getSourceByName(params.sourceName);
  const trustScore        = src?.trustScore        ?? 50;
  const historicalAcc     = src?.historicalAcc     ?? 50;
  const manipulationScore = src?.manipulationScore ?? 25;
  const predictivePower   = src?.predictivePower   ?? 40;

  const hashtagResults = analyzeHashtags(params.headline, params.tags);
  const validTags       = hashtagResults.filter(h => h.valid).map(h => h.tag);
  const manipTags       = hashtagResults.filter(h => h.manipulative).map(h => h.tag);

  const nci = computeNCI({ trustScore, historicalAcc, manipulationScore, predictivePower });
  const manipRisk = Math.round(
    (manipTags.length / Math.max(1, params.tags.length)) * 0.5 * 100
    + manipulationScore * 0.5
  );

  const impact = predictImpact({
    sentiment: params.sentiment,
    nci,
    liquidity: params.liquidity ?? 50,
  });

  const event: NewsEvent = {
    id:              `evt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    sourceId:        src?.id ?? "unknown",
    sourceName:      params.sourceName,
    headline:        params.headline,
    rawTags:         params.tags,
    validTags,
    manipulativeTags: manipTags,
    credibilityScore: nci,
    sentimentScore:   params.sentiment,
    manipulationRisk: manipRisk,
    impactPredicted:  impact,
    impactActual:     null,
    coin:             params.coin,
    ts:               Date.now(),
  };

  _events.push(event);
  if (_events.length > 500) _events = _events.slice(-500);

  try {
    mkdirSync(NIE_DIR, { recursive: true });
    appendFileSync(EVT_FILE, JSON.stringify(event) + "\n", "utf-8");
  } catch { /* ignore */ }

  return event;
}

// ── Trade bağlamı — son N saatte hangi haberler aktifti ──────────────────────

export interface TradeNewsContext {
  sources:    Array<{ name: string; sts: number; nci: number; status: SourceStatus }>;
  headlines:  Array<{ text: string; credibility: number; impactPredicted: number; sourceName: string }>;
  avgNCI:     number;
  manipRisk:  number;
  totalValid: number;
  totalManip: number;
}

export function getNewsContextForTrade(
  coin: string, tradeTsMs: number, windowHours = 6
): TradeNewsContext {
  const windowMs = windowHours * 60 * 60_000;
  const from     = tradeTsMs - windowMs;
  const to       = tradeTsMs + 30 * 60_000; // 30 dakika sonrasına kadar

  const relevant = _events.filter(
    e => e.coin === coin && e.ts >= from && e.ts <= to
  );

  // Deduplicate by source
  const seenSources = new Set<string>();
  const sources: TradeNewsContext["sources"] = [];
  for (const e of relevant) {
    if (!seenSources.has(e.sourceName)) {
      seenSources.add(e.sourceName);
      const src = getSourceByName(e.sourceName);
      sources.push({
        name:   e.sourceName,
        sts:    src?.trustScore ?? 50,
        nci:    e.credibilityScore,
        status: src?.status ?? "PENDING",
      });
    }
  }

  const headlines = relevant.slice(-8).map(e => ({
    text:            e.headline,
    credibility:     e.credibilityScore,
    impactPredicted: e.impactPredicted,
    sourceName:      e.sourceName,
  }));

  const avgNCI = relevant.length > 0
    ? Math.round(relevant.reduce((acc, e) => acc + e.credibilityScore, 0) / relevant.length)
    : 50;

  const manipRisk = relevant.length > 0
    ? Math.round(relevant.reduce((acc, e) => acc + e.manipulationRisk, 0) / relevant.length)
    : 0;

  const totalValid = relevant.reduce((acc, e) => acc + e.validTags.length, 0);
  const totalManip = relevant.reduce((acc, e) => acc + e.manipulativeTags.length, 0);

  return { sources, headlines, avgNCI, manipRisk, totalValid, totalManip };
}

// ── Actuel etki güncelle (işlem kapandıktan sonra) ────────────────────────────

export function resolveNewsEvents(coin: string, fromTs: number, actualPnlPct: number): void {
  const windowMs = 6 * 60 * 60_000;
  let changed = false;

  for (const e of _events) {
    if (e.coin !== coin || e.impactActual !== null) continue;
    if (e.ts < fromTs - windowMs || e.ts > fromTs + windowMs) continue;
    e.impactActual = actualPnlPct / 100;
    changed = true;

    // Kaynak güven skorunu güncelle
    const predicted = e.impactPredicted;
    const actual    = actualPnlPct / 100;
    const error     = Math.abs(predicted - actual);
    const tradeWon  = actualPnlPct >= 0;
    updateSourceAfterTrade(e.sourceName, tradeWon, actualPnlPct);

    logger.debug({ coin, src: e.sourceName, predicted, actual, error }, "nie: event çözümlendi");
  }

  if (changed) {
    try {
      const lines = _events.map(e => JSON.stringify(e));
      writeFileSync(EVT_FILE, lines.join("\n") + "\n", "utf-8");
    } catch { /* ignore */ }
  }
}

// ── İstatistikler ─────────────────────────────────────────────────────────────

export function getNIEStats(): {
  totalSources:   number;
  acceptedSources:number;
  shadowSources:  number;
  rejectedSources:number;
  pendingSources: number;
  totalEvents:    number;
  avgNCI:         number;
  avgManipRisk:   number;
} {
  const srcs = [..._sources.values()];
  const evts = _events;

  return {
    totalSources:    srcs.length,
    acceptedSources: srcs.filter(s => s.status === "ACCEPTED" || s.status === "FULL_TRUST").length,
    shadowSources:   srcs.filter(s => s.status === "SHADOW").length,
    rejectedSources: srcs.filter(s => s.status === "REJECTED").length,
    pendingSources:  srcs.filter(s => s.status === "PENDING").length,
    totalEvents:     evts.length,
    avgNCI:          evts.length > 0 ? Math.round(evts.reduce((a, e) => a + e.credibilityScore, 0) / evts.length) : 0,
    avgManipRisk:    evts.length > 0 ? Math.round(evts.reduce((a, e) => a + e.manipulationRisk, 0) / evts.length) : 0,
  };
}

export function getRecentEvents(coin?: string, limit = 20): NewsEvent[] {
  const filtered = coin ? _events.filter(e => e.coin === coin) : _events;
  return filtered.slice(-limit).reverse();
}

// ── Kaydet ───────────────────────────────────────────────────────────────────

function _saveSources(): void {
  try {
    mkdirSync(NIE_DIR, { recursive: true });
    writeFileSync(SRC_FILE, JSON.stringify([..._sources.values()], null, 2), "utf-8");
  } catch (err) {
    logger.warn({ err }, "nie: kaynak kayıt hatası");
  }
}
