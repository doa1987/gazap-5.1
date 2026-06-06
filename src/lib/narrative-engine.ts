import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";

const DATA_DIR      = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const NARRATIVE_DIR = join(DATA_DIR, "narrative");
const EVENTS_FILE   = join(NARRATIVE_DIR, "events.jsonl");
const MEMORY_FILE   = join(NARRATIVE_DIR, "memory.json");
const SHADOW_FILE   = join(NARRATIVE_DIR, "shadow-portfolio.json");

export type NarrativeType =
  | "ETF_APPROVAL"
  | "ETF_REJECTION"
  | "REGULATORY_POSITIVE"
  | "REGULATORY_NEGATIVE"
  | "INSTITUTIONAL_BUY"
  | "INSTITUTIONAL_SELL"
  | "FED_HAWKISH"
  | "FED_DOVISH"
  | "CPI_HIGH"
  | "CPI_LOW"
  | "WHALE_ACCUMULATION"
  | "WHALE_DISTRIBUTION"
  | "EXCHANGE_HACK"
  | "PROTOCOL_EXPLOIT"
  | "PANIC_SELL"
  | "FOMO_BUY"
  | "NEUTRAL"
  | "UNKNOWN";

export interface NarrativeEvent {
  id:           string;
  ts:           number;
  coin:         string;
  type:         NarrativeType;
  headline:     string;
  source:       string;
  sentiment:    number;
  volume:       number;
  confidence:   number;
  priceAtEvent: number;
  prediction: {
    direction:  "UP" | "DOWN" | "NEUTRAL";
    magnitude:  number;
    timeframe:  "24h" | "72h" | "7d";
    confidence: number;
  };
  outcome?: {
    price24h:   number;
    price72h:   number;
    price7d:    number;
    change24h:  number;
    change72h:  number;
    change7d:   number;
    correct:    boolean;
    resolvedAt: number;
  };
  generation: number;
}

export interface HumanBehaviorScore {
  fearScore:         number;
  greedScore:        number;
  fomoScore:         number;
  capitulationScore: number;
  euphoriaScore:     number;
  denialScore:       number;
  dominantEmotion:   string;
  panicProbability:  number;
}

export interface NarrativeSignal {
  coin:               string;
  narrativeScore:     number;
  crowdScore:         number;
  priceReactionScore: number;
  historicalAccuracy: number;
  narrativeEdge:      number;
  humanBehavior:      HumanBehaviorScore;
  dominantNarrative:  NarrativeType;
  liveUnlocked:       boolean;
  slotMultiplier:     number;
  reasoning:          string;
}

export interface NarrativeMemory {
  byType: Record<NarrativeType, {
    count:    number;
    correct:  number;
    accuracy: number;
    avgMove:  number;
  }>;
  byCoin: Record<string, {
    count:    number;
    correct:  number;
    accuracy: number;
  }>;
  totalEvents:     number;
  resolvedEvents:  number;
  overallAccuracy: number;
  lastUpdated:     number;
}

export interface ShadowPortfolioEntry {
  id:            string;
  ts:            number;
  coin:          string;
  direction:     "LONG" | "SHORT";
  narrativeType: NarrativeType;
  confidence:    number;
  sanal_usdt:    number;
  entryPrice:    number;
  exitPrice?:    number;
  pnlUsdt?:      number;
  pnlPct?:       number;
  status:        "open" | "closed";
  closedAt?:     number;
  reasoning:     string;
}

let _memory: NarrativeMemory = {
  byType:          {} as NarrativeMemory["byType"],
  byCoin:          {},
  totalEvents:     0,
  resolvedEvents:  0,
  overallAccuracy: 0,
  lastUpdated:     Date.now(),
};

let _shadowPortfolio: ShadowPortfolioEntry[] = [];

export function initNarrativeEngine(): void {
  try {
    mkdirSync(NARRATIVE_DIR, { recursive: true });
    if (existsSync(MEMORY_FILE)) {
      _memory = JSON.parse(readFileSync(MEMORY_FILE, "utf-8")) as NarrativeMemory;
    }
    if (existsSync(SHADOW_FILE)) {
      _shadowPortfolio = JSON.parse(readFileSync(SHADOW_FILE, "utf-8")) as ShadowPortfolioEntry[];
    }
    logger.info("narrative-engine: başlatıldı");
  } catch { /* ilk çalışma */ }
}

const NARRATIVE_KEYWORDS: Record<string, string[]> = {
  ETF_APPROVAL:        ["etf approved", "etf approval", "sec approves", "spot etf"],
  ETF_REJECTION:       ["etf rejected", "etf denial", "sec rejects", "denied etf"],
  REGULATORY_POSITIVE: ["legal", "approved", "regulated", "compliance", "clarity"],
  REGULATORY_NEGATIVE: ["ban", "illegal", "crackdown", "lawsuit", "sec charges"],
  INSTITUTIONAL_BUY:   ["blackrock", "fidelity", "buys", "accumulates", "investment"],
  INSTITUTIONAL_SELL:  ["sells", "dumps", "exits", "reduces exposure"],
  FED_HAWKISH:         ["rate hike", "tightening", "hawkish", "inflation fight"],
  FED_DOVISH:          ["rate cut", "dovish", "pivot", "easing", "pause"],
  CPI_HIGH:            ["cpi high", "inflation above", "hot inflation"],
  CPI_LOW:             ["cpi low", "inflation cools", "deflation"],
  WHALE_ACCUMULATION:  ["whale buys", "large transfer to wallet", "accumulation"],
  WHALE_DISTRIBUTION:  ["whale sells", "exchange inflow", "large transfer to exchange"],
  EXCHANGE_HACK:       ["hack", "exploit", "stolen", "security breach", "compromised"],
  PROTOCOL_EXPLOIT:    ["exploit", "vulnerability", "attack", "drain"],
  PANIC_SELL:          ["panic", "crash", "liquidation", "fear"],
  FOMO_BUY:            ["moon", "ath", "all time high", "fomo", "euphoria"],
};

export function classifyNarrative(headline: string, body = ""): NarrativeType {
  const text = (headline + " " + body).toLowerCase();
  let bestMatch: NarrativeType = "UNKNOWN";
  let bestScore = 0;
  for (const [type, keywords] of Object.entries(NARRATIVE_KEYWORDS)) {
    const score = keywords.filter(k => text.includes(k)).length;
    if (score > bestScore) { bestScore = score; bestMatch = type as NarrativeType; }
  }
  return bestScore > 0 ? bestMatch : "UNKNOWN";
}

export function computeHumanBehavior(
  positiveCount:  number,
  negativeCount:  number,
  totalVolume:    number,
  priceChange24h: number,
): HumanBehaviorScore {
  const total    = positiveCount + negativeCount;
  const posRatio = total > 0 ? positiveCount / total : 0.5;
  const negRatio = 1 - posRatio;

  const euphoriaScore     = posRatio > 0.85 ? Math.round(posRatio * 100) : 0;
  const fearScore         = Math.round(
    negRatio * 60 +
    (priceChange24h < -5 ? 30 : priceChange24h < -2 ? 15 : 0) +
    (totalVolume > 100000 ? 10 : 0),
  );
  const fomoScore         = Math.round(
    posRatio * 40 +
    (priceChange24h > 5 ? 40 : priceChange24h > 2 ? 20 : 0),
  );
  const greedScore        = Math.round(posRatio * 70 + (priceChange24h > 0 ? 20 : 0));
  const capitulationScore = priceChange24h < -10 ? Math.round(fearScore * 0.8) : 0;
  const denialScore       = negRatio > 0.6 && priceChange24h > 0 ? 60 : 0;
  const panicProbability  = Math.min(100, Math.round(
    fearScore * 0.5 +
    (totalVolume > 500000 ? 20 : 0) +
    (priceChange24h < -8 ? 30 : 0),
  ));

  const scores = [
    { name: "Korku",      score: fearScore },
    { name: "Açgözlülük", score: greedScore },
    { name: "FOMO",       score: fomoScore },
    { name: "Euphoria",   score: euphoriaScore },
    { name: "Teslimiyet", score: capitulationScore },
    { name: "İnkar",      score: denialScore },
  ];
  const dominant = [...scores].sort((a, b) => b.score - a.score)[0]!;
  const dominantEmotion = dominant.score > 12 ? dominant.name : "Nötr";

  return {
    fearScore:         Math.min(100, fearScore),
    greedScore:        Math.min(100, greedScore),
    fomoScore:         Math.min(100, fomoScore),
    capitulationScore: Math.min(100, capitulationScore),
    euphoriaScore:     Math.min(100, euphoriaScore),
    denialScore:       Math.min(100, denialScore),
    dominantEmotion,
    panicProbability:  Math.min(100, panicProbability),
  };
}

export function computeNarrativeSignal(
  coin:           string,
  positiveCount:  number,
  negativeCount:  number,
  priceChange24h: number,
  _currentPrice:  number,
  narrativeType:  NarrativeType,
): NarrativeSignal {
  const total         = positiveCount + negativeCount;
  const posRatio      = total > 0 ? positiveCount / total : 0.5;
  const humanBehavior = computeHumanBehavior(positiveCount, negativeCount, total, priceChange24h);

  const narrativeScore     = Math.round((posRatio * 2 - 1) * 100);
  const crowdScore         = humanBehavior.greedScore - humanBehavior.fearScore;
  const expectedDirection  = narrativeScore > 20 ? 1 : narrativeScore < -20 ? -1 : 0;
  const actualDirection    = priceChange24h > 1 ? 1 : priceChange24h < -1 ? -1 : 0;
  const priceReactionScore = expectedDirection === actualDirection ? 30
    : expectedDirection === 0 ? 0 : -30;
  const typeMemory         = _memory.byType[narrativeType];
  const historicalAccuracy = typeMemory?.count >= 10 ? typeMemory.accuracy : 50;

  const narrativeEdge = Math.round(
    narrativeScore     * 0.30 +
    crowdScore         * 0.20 +
    priceReactionScore * 0.25 +
    (historicalAccuracy - 50) * 0.50,
  );

  const liveUnlocked = _memory.resolvedEvents >= 100 && _memory.overallAccuracy >= 65;
  let slotMultiplier = 1.0;
  if (liveUnlocked) {
    if      (narrativeEdge >= 60)  slotMultiplier = 2.0;
    else if (narrativeEdge >= 40)  slotMultiplier = 1.5;
    else if (narrativeEdge >= 20)  slotMultiplier = 1.25;
    else if (narrativeEdge <= -20) slotMultiplier = 0.5;
  }

  const reasoning = [
    `${coin}: ${positiveCount.toLocaleString()} olumlu / ${negativeCount.toLocaleString()} olumsuz haber`,
    `Narrative: ${narrativeType} (${narrativeScore > 0 ? "+" : ""}${narrativeScore})`,
    `Dominant duygu: ${humanBehavior.dominantEmotion} (panik: %${humanBehavior.panicProbability})`,
    `Fiyat tepkisi: ${priceReactionScore > 0 ? "güçlü ✅" : priceReactionScore < 0 ? "zayıf ⚠️" : "nötr"}`,
    `Geçmiş doğruluk: %${historicalAccuracy.toFixed(0)} (${typeMemory?.count ?? 0} olay)`,
    `Narrative Edge: ${narrativeEdge} | Canlı: ${liveUnlocked ? "✅ Açık" : "🔒 Kilitli (%65 gerekli)"}`,
  ].join("\n");

  return {
    coin, narrativeScore, crowdScore, priceReactionScore,
    historicalAccuracy, narrativeEdge, humanBehavior,
    dominantNarrative: narrativeType,
    liveUnlocked, slotMultiplier, reasoning,
  };
}

export function recordNarrativeEvent(event: Omit<NarrativeEvent, "id">): string {
  const id   = `nav_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const full: NarrativeEvent = { id, ...event };
  try {
    mkdirSync(NARRATIVE_DIR, { recursive: true });
    appendFileSync(EVENTS_FILE, JSON.stringify(full) + "\n", "utf-8");
    _memory.totalEvents++;
    _saveMemory();
  } catch (err) {
    logger.warn({ err }, "narrative: kayıt hatası");
  }
  return id;
}

export function openShadowPosition(params: {
  coin:          string;
  direction:     "LONG" | "SHORT";
  narrativeType: NarrativeType;
  confidence:    number;
  entryPrice:    number;
  sanal_usdt:    number;
  reasoning:     string;
}): string {
  const id    = `shd_${Date.now()}`;
  const entry: ShadowPortfolioEntry = { id, ts: Date.now(), status: "open", ...params };
  _shadowPortfolio.push(entry);
  _saveShadowPortfolio();
  logger.info({ id, coin: params.coin, direction: params.direction }, "narrative: shadow pozisyon açıldı");
  return id;
}

export function closeShadowPosition(id: string, exitPrice: number): void {
  const pos = _shadowPortfolio.find(p => p.id === id);
  if (!pos || pos.status === "closed") return;
  const pnlPct  = pos.direction === "LONG"
    ? ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100
    : ((pos.entryPrice - exitPrice) / pos.entryPrice) * 100;
  const pnlUsdt = pos.sanal_usdt * (pnlPct / 100);
  pos.exitPrice = exitPrice;
  pos.pnlPct    = Math.round(pnlPct  * 100) / 100;
  pos.pnlUsdt   = Math.round(pnlUsdt * 100) / 100;
  pos.status    = "closed";
  pos.closedAt  = Date.now();
  _saveShadowPortfolio();
}

export function resolveNarrativeEvent(
  id:           string,
  price24h:     number,
  price72h:     number,
  price7d:      number,
  priceAtEvent: number,
): void {
  try {
    const lines   = readFileSync(EVENTS_FILE, "utf-8").trim().split("\n").filter(Boolean);
    let resolved  = false;
    const updated = lines.map(line => {
      try {
        const e = JSON.parse(line) as NarrativeEvent;
        if (e.id !== id) return line;
        const change24h = ((price24h - priceAtEvent) / priceAtEvent) * 100;
        const change72h = ((price72h - priceAtEvent) / priceAtEvent) * 100;
        const change7d  = ((price7d  - priceAtEvent) / priceAtEvent) * 100;
        const predicted = e.prediction.direction;
        const actual    = change24h > 1 ? "UP" : change24h < -1 ? "DOWN" : "NEUTRAL";
        e.outcome = {
          price24h, price72h, price7d,
          change24h: Math.round(change24h * 100) / 100,
          change72h: Math.round(change72h * 100) / 100,
          change7d:  Math.round(change7d  * 100) / 100,
          correct: predicted === actual, resolvedAt: Date.now(),
        };
        _updateMemory(e);
        resolved = true;
        return JSON.stringify(e);
      } catch { return line; }
    });
    if (resolved) {
      writeFileSync(EVENTS_FILE, updated.join("\n") + "\n", "utf-8");
      _memory.resolvedEvents++;
      _memory.lastUpdated = Date.now();
      _saveMemory();
    }
  } catch (err) {
    logger.warn({ err }, "narrative: resolve hatası");
  }
}

function _updateMemory(event: NarrativeEvent): void {
  if (!event.outcome) return;
  if (!_memory.byType[event.type]) {
    _memory.byType[event.type] = { count: 0, correct: 0, accuracy: 0, avgMove: 0 };
  }
  const typeStats = _memory.byType[event.type]!;
  typeStats.count++;
  if (event.outcome.correct) typeStats.correct++;
  typeStats.accuracy = Math.round((typeStats.correct / typeStats.count) * 100);
  typeStats.avgMove  = (typeStats.avgMove * (typeStats.count - 1) + event.outcome.change24h) / typeStats.count;
  if (!_memory.byCoin[event.coin]) {
    _memory.byCoin[event.coin] = { count: 0, correct: 0, accuracy: 0 };
  }
  const coinStats = _memory.byCoin[event.coin]!;
  coinStats.count++;
  if (event.outcome.correct) coinStats.correct++;
  coinStats.accuracy = Math.round((coinStats.correct / coinStats.count) * 100);
  const allTypes   = Object.values(_memory.byType);
  const totalCount = allTypes.reduce((s, t) => s + t.count, 0);
  const totalCorr  = allTypes.reduce((s, t) => s + t.correct, 0);
  _memory.overallAccuracy = totalCount > 0 ? Math.round((totalCorr / totalCount) * 100) : 0;
}

function _saveMemory(): void {
  try { writeFileSync(MEMORY_FILE, JSON.stringify(_memory, null, 2), "utf-8"); } catch { /* ignore */ }
}
function _saveShadowPortfolio(): void {
  try { writeFileSync(SHADOW_FILE, JSON.stringify(_shadowPortfolio.slice(-500), null, 2), "utf-8"); } catch { /* ignore */ }
}

export function getNarrativeMemory(): NarrativeMemory        { return { ..._memory }; }
export function getShadowPortfolio(): ShadowPortfolioEntry[] { return [..._shadowPortfolio]; }
export function getNarrativeAccuracy(): number               { return _memory.overallAccuracy; }
export function isNarrativeLiveUnlocked(): boolean {
  return _memory.resolvedEvents >= 100 && _memory.overallAccuracy >= 65;
}

export function getUnresolvedOldEvents(olderThanMs: number): NarrativeEvent[] {
  try {
    const cutoff = Date.now() - olderThanMs;
    const lines  = readFileSync(EVENTS_FILE, "utf-8").trim().split("\n").filter(Boolean);
    return lines
      .map(l => { try { return JSON.parse(l) as NarrativeEvent; } catch { return null; } })
      .filter((e): e is NarrativeEvent => !!e && !e.outcome && e.ts < cutoff);
  } catch { return []; }
}
export function getRecentNarrativeEvents(limit = 20): NarrativeEvent[] {
  try {
    const lines = readFileSync(EVENTS_FILE, "utf-8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).reverse().map(l => JSON.parse(l) as NarrativeEvent);
  } catch { return []; }
}
export function getShadowStats(): {
  totalTrades: number; openTrades: number; winRate: number;
  totalPnl: number; avgPnl: number;
} {
  const closed   = _shadowPortfolio.filter(p => p.status === "closed");
  const wins     = closed.filter(p => (p.pnlUsdt ?? 0) > 0);
  const totalPnl = closed.reduce((s, p) => s + (p.pnlUsdt ?? 0), 0);
  return {
    totalTrades: closed.length,
    openTrades:  _shadowPortfolio.filter(p => p.status === "open").length,
    winRate:     closed.length > 0 ? Math.round((wins.length / closed.length) * 100) : 0,
    totalPnl:    Math.round(totalPnl * 100) / 100,
    avgPnl:      closed.length > 0 ? Math.round((totalPnl / closed.length) * 100) / 100 : 0,
  };
}
