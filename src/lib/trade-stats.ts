import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { logger } from "./logger.js";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const STATS_FILE = join(DATA_DIR, "trade-stats.json");

export type ExitType =
  | "TP"
  | "STOP_LOSS"
  | "SIGNAL"
  | "ROTATION"
  | "CIRCUIT_BREAKER"
  | "PAUSE_BREAKEVEN"
  | "WALLET_SELL"
  | "MANUAL_SELL";

export interface TradeRecord {
  timestamp:  number;
  coin:       string;
  side:       "buy" | "sell";
  price:      number;
  qty:        number;
  cost:       number;    // USDT
  pnl?:       number;
  pnlPct?:    number;
  exitType?:  ExitType;
  reason?:    string;
  // ── Yeni: gerçek USDT akışı bazlı alanlar ────────────────────────────────
  realBuyCost?:      number;   // bu satışla eşleşen alış maliyeti (FIFO)
  realSellProceeds?: number;   // satıştan gelen USDT (komisyon dahil)
  realNetPnl?:       number;   // realSellProceeds - realBuyCost - komisyon
  commissionUsdt?:   number;   // ödenen komisyon ($)
}

export interface HoldLockRecord {
  timestamp: number;
  coin:      string;
  dropPct:   number;
}

interface StatsFile {
  weeklyTarget: number;
  trades:       TradeRecord[];
  holdLocks:    HoldLockRecord[];
  statsResetAt: number;
  // FIFO maliyet kuyruğu — her coin için bekleyen alımlar
  fifoCostQueues: Record<string, Array<{ qty: number; cost: number; ts: number }>>;
}

// ── PeriodStats — gerçek USDT akışı bazlı yeni alanlar eklendi ───────────────
interface PeriodStats {
  totalTrades:    number;
  buys:           number;
  sells:          number;
  tpExits:        number;
  stopLossExits:  number;
  signalExits:    number;
  rotationExits:  number;
  circuitBreaker: number;
  pauseBreakeven: number;
  holdLockEvents: number;
  netPnl:         number;       // eski (bot hesabı) — geriye dönük uyumluluk
  realNetPnl:     number;       // YENİ: gerçek USDT akışı = satış - alış - komisyon
  totalBuyCost:   number;       // YENİ: dönemde harcanan USDT
  totalSellProc:  number;       // YENİ: dönemde gelen USDT
  totalCommission:number;       // YENİ: ödenen toplam komisyon
  winCount:       number;
  lossCount:      number;
  neutralCount:   number;       // YENİ: komisyon yedi, sıfır PnL
  winRate:        number;
}

export interface StatsResult {
  daily:        PeriodStats;
  weekly:       PeriodStats;
  monthly:      PeriodStats;
  yearly:       PeriodStats;
  all:          PeriodStats;
  weeklyTarget: number;
  openPositions: number;
}

const COMMISSION_RATE = 0.00075; // %0.075 — BNB ile komisyon indirimi (%25 indirim)

let data: StatsFile = {
  weeklyTarget:    50,
  trades:          [],
  holdLocks:       [],
  statsResetAt:    0,
  fifoCostQueues:  {},
};

function load() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    if (existsSync(STATS_FILE)) {
      const raw = JSON.parse(readFileSync(STATS_FILE, "utf-8")) as StatsFile;
      data.weeklyTarget    = raw.weeklyTarget    ?? 50;
      data.trades          = raw.trades          ?? [];
      data.holdLocks       = raw.holdLocks       ?? [];
      data.statsResetAt    = raw.statsResetAt    ?? 0;
      data.fifoCostQueues  = raw.fifoCostQueues  ?? {};
    }
  } catch (e) {
    logger.warn({ e }, "trade-stats: yükleme hatası, sıfırdan başlıyor");
  }
}

function save() {
  try {
    writeFileSync(STATS_FILE, JSON.stringify(data), "utf-8");
  } catch (e) {
    logger.error({ e }, "trade-stats: kayıt hatası");
  }
}

load();

// ── FIFO Maliyet Kuyruğu ──────────────────────────────────────────────────────
// Her alımı kuyruğa ekle. Satışta FIFO ile eşleştir, gerçek maliyet hesapla.

function fifoPush(coin: string, qty: number, cost: number, ts: number) {
  data.fifoCostQueues[coin] ??= [];
  data.fifoCostQueues[coin].push({ qty, cost, ts });
}

function fifoMatch(coin: string, sellQty: number): {
  matchedCost: number;
  commission: number;
  netPnl: number;
  sellProceeds: number;
} {
  const queue = data.fifoCostQueues[coin] ?? [];
  let remaining    = sellQty;
  let matchedCost  = 0;

  while (remaining > 0.000001 && queue.length > 0) {
    const head     = queue[0]!;
    // Bu alımdaki birim maliyet
    const unitCost = head.qty > 0 ? head.cost / head.qty : 0;
    const take     = Math.min(remaining, head.qty);
    matchedCost   += take * unitCost;
    head.qty      -= take;
    head.cost      = head.qty * unitCost;
    remaining     -= take;
    if (head.qty < 0.000001) queue.shift();
  }

  data.fifoCostQueues[coin] = queue;
  return { matchedCost, commission: 0, netPnl: 0, sellProceeds: 0 };
}

function exitTypeFromReason(reason: string): ExitType {
  if (/🎯|TP|kâr hedef/i.test(reason))               return "TP";
  if (/🛑|Stop Loss/i.test(reason))                   return "STOP_LOSS";
  if (/🔄.*Rotasyon|rotasyon.*→/i.test(reason))      return "ROTATION";
  if (/Circuit Breaker/i.test(reason))                return "CIRCUIT_BREAKER";
  if (/Kâra döndü|breakeven|duraklatı/i.test(reason)) return "PAUSE_BREAKEVEN";
  if (/cüzdan/i.test(reason))                         return "WALLET_SELL";
  if (/manuel/i.test(reason))                         return "MANUAL_SELL";
  return "SIGNAL";
}

// ── Public Kayıt Fonksiyonları ────────────────────────────────────────────────

export function recordBuy(coin: string, price: number, qty: number, cost: number) {
  fifoPush(coin, qty, cost, Date.now());
  data.trades.push({ timestamp: Date.now(), coin, side: "buy", price, qty, cost });
  save();
}

export function recordSell(
  coin: string, price: number, qty: number, proceeds: number,
  pnl: number, pnlPct: number, reason: string,
) {
  // ── Gerçek USDT akışı hesabı ──────────────────────────────────────────────
  const { matchedCost } = fifoMatch(coin, qty);

  // Komisyon: alışta da satışta da ödendi
  // Alış komisyonu zaten cost'a dahil (Binance quoteOrderQty modunda)
  // Satış komisyonu proceeds'den kesilir
  const sellCommission = proceeds * COMMISSION_RATE;
  const realSellNet    = proceeds - sellCommission; // elime geçen gerçek USDT
  const realNetPnl     = realSellNet - matchedCost; // gerçek kâr/zarar

  // Komisyon tahmini (alış + satış toplam)
  const buyCommission  = matchedCost > 0 ? matchedCost * COMMISSION_RATE : 0;
  const totalCommission = Math.round((buyCommission + sellCommission) * 10000) / 10000;

  data.trades.push({
    timestamp:         Date.now(),
    coin,
    side:              "sell",
    price,
    qty,
    cost:              proceeds,
    pnl,               // bot hesabı (geriye dönük uyumluluk)
    pnlPct,
    exitType:          exitTypeFromReason(reason),
    reason,
    // Yeni gerçek alanlar
    realBuyCost:       Math.round(matchedCost     * 10000) / 10000,
    realSellProceeds:  Math.round(realSellNet      * 10000) / 10000,
    realNetPnl:        Math.round(realNetPnl       * 10000) / 10000,
    commissionUsdt:    totalCommission,
  });
  save();
}

export function recordHoldLock(coin: string, dropPct: number) {
  data.holdLocks.push({ timestamp: Date.now(), coin, dropPct });
  save();
}

export function setWeeklyTarget(target: number) {
  data.weeklyTarget = Math.max(0, target);
  save();
}

export function resetStats(): { resetAt: number } {
  data.statsResetAt    = Date.now();
  data.fifoCostQueues  = {}; // FIFO kuyruğunu da sıfırla
  save();
  return { resetAt: data.statsResetAt };
}

export function getStatsResetAt(): number { return data.statsResetAt ?? 0; }

function periodStart(period: "daily" | "weekly" | "monthly" | "yearly"): number {
  const now = new Date();
  switch (period) {
    case "daily": {
      const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime();
    }
    case "weekly": {
      const d = new Date(now);
      const day = d.getDay();
      d.setDate(d.getDate() - (day === 0 ? 6 : day - 1));
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    case "monthly": {
      return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    }
    case "yearly": {
      return new Date(now.getFullYear(), 0, 1).getTime();
    }
  }
}

function computePeriod(since: number): PeriodStats {
  const resetFloor = data.statsResetAt ?? 0;
  const trades     = data.trades.filter(t => t.timestamp >= since && t.timestamp >= resetFloor);
  const holdEvts   = data.holdLocks.filter(h => h.timestamp >= since);

  const buys  = trades.filter(t => t.side === "buy");
  const sells = trades.filter(t => t.side === "sell");

  const tp  = sells.filter(t => t.exitType === "TP").length;
  const sl  = sells.filter(t => t.exitType === "STOP_LOSS").length;
  const sig = sells.filter(t => t.exitType === "SIGNAL").length;
  const rot = sells.filter(t => t.exitType === "ROTATION").length;
  const cb  = sells.filter(t => t.exitType === "CIRCUIT_BREAKER").length;
  const pb  = sells.filter(t => t.exitType === "PAUSE_BREAKEVEN").length;

  // Eski bot PnL (geriye dönük uyumluluk)
  const netPnl = sells.reduce((s, t) => s + (t.realNetPnl ?? t.pnl ?? 0), 0);

  // ── Gerçek USDT akışı bazlı hesap ────────────────────────────────────────
  const totalBuyCost    = buys.reduce((s, t)  => s + (t.cost ?? 0), 0);
  const totalSellProc   = sells.reduce((s, t) => s + (t.cost ?? 0), 0);
  const totalCommission = sells.reduce((s, t) => s + (t.commissionUsdt ?? 0), 0);

  // realNetPnl: kaydedilmişse kullan, yoksa fallback hesapla
  const realNetPnl = sells.reduce((s, t) => {
    if (t.realNetPnl !== undefined) return s + t.realNetPnl;
    // Eski kayıtlar için fallback: proceeds - tahmini maliyet - komisyon
    const estComm = (t.cost ?? 0) * COMMISSION_RATE * 2;
    return s + (t.pnl ?? 0) - estComm;
  }, 0);

  // Kazanan / kaybeden / nötr (gerçek PnL bazlı)
  const wins     = sells.filter(t => (t.realNetPnl ?? t.pnl ?? 0) > 0.001).length;
  const losses   = sells.filter(t => (t.realNetPnl ?? t.pnl ?? 0) < -0.001).length;
  const neutral  = sells.length - wins - losses;
  const winRate  = sells.length > 0 ? Math.round((wins / sells.length) * 100) : 0;

  return {
    totalTrades:     trades.length,
    buys:            buys.length,
    sells:           sells.length,
    tpExits:         tp,
    stopLossExits:   sl,
    signalExits:     sig,
    rotationExits:   rot,
    circuitBreaker:  cb,
    pauseBreakeven:  pb,
    holdLockEvents:  holdEvts.length,
    netPnl:          Math.round(netPnl    * 100) / 100,
    realNetPnl:      Math.round(realNetPnl * 100) / 100,
    totalBuyCost:    Math.round(totalBuyCost  * 100) / 100,
    totalSellProc:   Math.round(totalSellProc * 100) / 100,
    totalCommission: Math.round(totalCommission * 100) / 100,
    winCount:        wins,
    lossCount:       losses,
    neutralCount:    neutral,
    winRate,
  };
}

export function getStats(openPositions: number): StatsResult {
  return {
    daily:         computePeriod(periodStart("daily")),
    weekly:        computePeriod(periodStart("weekly")),
    monthly:       computePeriod(periodStart("monthly")),
    yearly:        computePeriod(periodStart("yearly")),
    all:           computePeriod(0),
    weeklyTarget:  data.weeklyTarget,
    openPositions,
  };
}

// ── Zarar Teşhisi ─────────────────────────────────────────────────────────────
export interface LossTradeDetail {
  timestamp:   number;
  coin:        string;
  pnl:         number;
  realNetPnl:  number;   // YENİ: gerçek PnL
  commissionUsdt: number; // YENİ: ödenen komisyon
  pnlPct:      number;
  exitType:    ExitType;
  cause:       string;
  severity:    "minor" | "medium" | "major";
  motorDetail: string;
  price:       number;
}

export interface LossDiagnosis {
  totalLoss:      number;
  totalRealLoss:  number;   // YENİ: gerçek zarar
  totalCommission:number;   // YENİ: toplam komisyon
  lossCount:      number;
  avgLoss:        number;
  worstTrade:     LossTradeDetail | null;
  byExitType:     Array<{ type: string; label: string; count: number; totalLoss: number }>;
  byCoin:         Array<{ coin: string; count: number; totalLoss: number; realLoss: number }>;
  recentLosses:   LossTradeDetail[];
  suggestions:    string[];
  feeEstimate:    number;
  generatedAt:    number;
}

function causeFromTrade(t: TradeRecord): string {
  const pct = t.pnlPct ?? 0;
  const abs = Math.abs(pct);
  switch (t.exitType) {
    case "STOP_LOSS":        return `Stop Loss: fiyat -%${abs.toFixed(2)} düştü`;
    case "CIRCUIT_BREAKER":  return "Circuit Breaker: drawdown limiti aşıldı";
    case "ROTATION":         return "Rotasyon: sermaye başka coinde kullanıldı";
    case "WALLET_SELL":      return "Cüzdan satışı (takip edilmeyen bakiye)";
    case "MANUAL_SELL":      return "Kullanıcı manuel sattı";
    case "PAUSE_BREAKEVEN":  return "Duraklatma / breakeven çıkışı";
    case "SIGNAL":
      if (abs < 0.22) return `Komisyon yedi kârı (net -%${abs.toFixed(2)}%)`;
      return `Micro Stop: fiyat -%${abs.toFixed(2)} düştü`;
    default:
      return abs < 0.22
        ? `Komisyon yedi kârı (net -%${abs.toFixed(2)}%)`
        : `Sinyal çıkışı -%${abs.toFixed(2)}`;
  }
}

function severityOf(realNetPnl: number): "minor" | "medium" | "major" {
  const a = Math.abs(realNetPnl);
  if (a < 0.05) return "minor";
  if (a < 0.5)  return "medium";
  return "major";
}

export function getLossDiagnosis(sinceDays = 30): LossDiagnosis {
  const since  = Date.now() - sinceDays * 86_400_000;
  const sells  = data.trades.filter(t => t.side === "sell" && t.timestamp >= since);

  // Gerçek zarara bak (realNetPnl varsa onu kullan, yoksa eski pnl)
  const losses = sells.filter(t => (t.realNetPnl ?? t.pnl ?? 0) < -0.001);

  const details: LossTradeDetail[] = losses.map(t => {
    const realNetPnl = t.realNetPnl ?? t.pnl ?? 0;
    return {
      timestamp:      t.timestamp,
      coin:           t.coin,
      pnl:            Math.round((t.pnl ?? 0) * 10000) / 10000,
      realNetPnl:     Math.round(realNetPnl   * 10000) / 10000,
      commissionUsdt: t.commissionUsdt ?? 0,
      pnlPct:         Math.round((t.pnlPct ?? 0) * 10000) / 10000,
      exitType:       t.exitType ?? "SIGNAL",
      cause:          causeFromTrade(t),
      severity:       severityOf(realNetPnl),
      motorDetail:    t.reason ?? causeFromTrade(t),
      price:          t.price,
    };
  });

  const totalLoss      = Math.round(details.reduce((s, d) => s + d.pnl,        0) * 100) / 100;
  const totalRealLoss  = Math.round(details.reduce((s, d) => s + d.realNetPnl, 0) * 100) / 100;
  const totalCommission= Math.round(details.reduce((s, d) => s + d.commissionUsdt, 0) * 100) / 100;
  const avgLoss        = details.length > 0 ? Math.round((totalRealLoss / details.length) * 100) / 100 : 0;
  const worst          = details.reduce<LossTradeDetail | null>(
    (min, d) => (!min || d.realNetPnl < min.realNetPnl) ? d : min, null
  );

  // Çıkış tiplerine göre
  const exitMap: Record<string, { label: string; count: number; totalLoss: number }> = {
    SIGNAL:         { label: "Micro Stop / Sinyal", count: 0, totalLoss: 0 },
    STOP_LOSS:      { label: "Stop Loss",            count: 0, totalLoss: 0 },
    ROTATION:       { label: "Rotasyon",             count: 0, totalLoss: 0 },
    CIRCUIT_BREAKER:{ label: "Circuit Breaker",      count: 0, totalLoss: 0 },
    WALLET_SELL:    { label: "Cüzdan Satış",         count: 0, totalLoss: 0 },
    MANUAL_SELL:    { label: "Manuel Satış",         count: 0, totalLoss: 0 },
    PAUSE_BREAKEVEN:{ label: "Breakeven",            count: 0, totalLoss: 0 },
  };
  for (const d of details) {
    const k = d.exitType in exitMap ? d.exitType : "SIGNAL";
    exitMap[k].count++;
    exitMap[k].totalLoss = Math.round((exitMap[k].totalLoss + d.realNetPnl) * 100) / 100;
  }
  const byExitType = Object.entries(exitMap)
    .filter(([, v]) => v.count > 0)
    .map(([type, v]) => ({ type, ...v }))
    .sort((a, b) => a.totalLoss - b.totalLoss);

  // Coine göre
  const coinMap: Record<string, { count: number; totalLoss: number; realLoss: number }> = {};
  for (const d of details) {
    coinMap[d.coin] ??= { count: 0, totalLoss: 0, realLoss: 0 };
    coinMap[d.coin].count++;
    coinMap[d.coin].totalLoss = Math.round((coinMap[d.coin].totalLoss + d.pnl)        * 100) / 100;
    coinMap[d.coin].realLoss  = Math.round((coinMap[d.coin].realLoss  + d.realNetPnl) * 100) / 100;
  }
  const byCoin = Object.entries(coinMap)
    .map(([coin, v]) => ({ coin, ...v }))
    .sort((a, b) => a.realLoss - b.realLoss);

  // Öneriler
  const suggestions: string[] = [];
  const feeLosses   = details.filter(d => Math.abs(d.realNetPnl) < 0.05).length;
  const majorLosses = details.filter(d => d.severity === "major").length;

  if (feeLosses > details.length * 0.4)
    suggestions.push("💸 Kayıpların %40'ı komisyon yiyor — TP1'i en az %0.35'e yükseltin");
  if (majorLosses > 0)
    suggestions.push(`⚠️ ${majorLosses} büyük kayıp var — Circuit Breaker'ı aktive edin`);
  if (byCoin[0] && Math.abs(byCoin[0].realLoss) > Math.abs(totalRealLoss) * 0.6)
    suggestions.push(`📌 Kayıpların %60'ı ${byCoin[0].coin}'den — bu coin'in slot'unu küçültün`);
  if (suggestions.length === 0 && details.length > 0)
    suggestions.push("✅ Kayıp dağılımı normal görünüyor — parametreleri koruyun");
  if (details.length === 0)
    suggestions.push("🎉 Seçilen dönemde kayıp yok!");

  const feeEstimate = Math.round(
    losses.reduce((s, t) => s + (t.commissionUsdt ?? (t.cost ?? 0) * COMMISSION_RATE * 2), 0) * 100
  ) / 100;

  return {
    totalLoss,
    totalRealLoss,
    totalCommission,
    lossCount:    details.length,
    avgLoss,
    worstTrade:   worst,
    byExitType,
    byCoin,
    recentLosses: [...details].sort((a, b) => b.timestamp - a.timestamp).slice(0, 15),
    suggestions,
    feeEstimate,
    generatedAt:  Date.now(),
  };
}

// ── PnL Muhasebe Denetimi ──────────────────────────────────────────────────────
export interface PnlAudit {
  totalBuyCount:      number;
  totalSellCount:     number;
  totalBuyCost:       number;
  totalSellProceeds:  number;
  totalCommission:    number;    // YENİ: toplam komisyon
  netRealizedFlow:    number;    // proceeds - cost - komisyon = gerçek net
  reportedNetPnl:     number;   // eski bot hesabı
  realNetPnl:         number;   // YENİ: FIFO bazlı gerçek PnL
  avgBuyCost:         number;
  avgSellProceeds:    number;
  byCoin: Array<{
    coin:         string;
    buys:         number;
    sells:        number;
    buyCost:      number;
    sellProceeds: number;
    commission:   number;
    netFlow:      number;
    realNetPnl:   number;
  }>;
  firstTradeAt: number | null;
  lastTradeAt:  number | null;
}

export function getPnlAudit(): PnlAudit {
  const resetFloor   = data.statsResetAt ?? 0;
  const activeTrades = data.trades.filter(t => t.timestamp >= resetFloor);
  const buys  = activeTrades.filter(t => t.side === "buy");
  const sells = activeTrades.filter(t => t.side === "sell");

  const totalBuyCost      = buys.reduce((s, t)  => s + (t.cost ?? 0), 0);
  const totalSellProceeds = sells.reduce((s, t) => s + (t.cost ?? 0), 0);
  const totalCommission   = sells.reduce((s, t) => s + (t.commissionUsdt ?? 0), 0);
  const netRealizedFlow   = totalSellProceeds - totalBuyCost - totalCommission;
  const reportedNetPnl    = sells.reduce((s, t) => s + (t.pnl        ?? 0), 0);
  const realNetPnl        = sells.reduce((s, t) => s + (t.realNetPnl ?? t.pnl ?? 0), 0);

  // Coin bazlı breakdown
  const coinMap: Record<string, {
    buys: number; sells: number;
    buyCost: number; sellProceeds: number;
    commission: number; realNetPnl: number;
  }> = {};

  for (const t of buys) {
    coinMap[t.coin] ??= { buys: 0, sells: 0, buyCost: 0, sellProceeds: 0, commission: 0, realNetPnl: 0 };
    coinMap[t.coin].buys++;
    coinMap[t.coin].buyCost += (t.cost ?? 0);
  }
  for (const t of sells) {
    coinMap[t.coin] ??= { buys: 0, sells: 0, buyCost: 0, sellProceeds: 0, commission: 0, realNetPnl: 0 };
    coinMap[t.coin].sells++;
    coinMap[t.coin].sellProceeds += (t.cost ?? 0);
    coinMap[t.coin].commission   += (t.commissionUsdt ?? 0);
    coinMap[t.coin].realNetPnl   += (t.realNetPnl ?? t.pnl ?? 0);
  }

  const byCoin = Object.entries(coinMap).map(([coin, v]) => ({
    coin,
    buys:         v.buys,
    sells:        v.sells,
    buyCost:      Math.round(v.buyCost      * 100) / 100,
    sellProceeds: Math.round(v.sellProceeds * 100) / 100,
    commission:   Math.round(v.commission   * 100) / 100,
    netFlow:      Math.round((v.sellProceeds - v.buyCost - v.commission) * 100) / 100,
    realNetPnl:   Math.round(v.realNetPnl   * 100) / 100,
  })).sort((a, b) => a.realNetPnl - b.realNetPnl);

  const allTs = activeTrades.map(t => t.timestamp);

  return {
    totalBuyCount:     buys.length,
    totalSellCount:    sells.length,
    totalBuyCost:      Math.round(totalBuyCost      * 100) / 100,
    totalSellProceeds: Math.round(totalSellProceeds * 100) / 100,
    totalCommission:   Math.round(totalCommission   * 100) / 100,
    netRealizedFlow:   Math.round(netRealizedFlow   * 100) / 100,
    reportedNetPnl:    Math.round(reportedNetPnl    * 100) / 100,
    realNetPnl:        Math.round(realNetPnl        * 100) / 100,
    avgBuyCost:        buys.length  > 0 ? Math.round((totalBuyCost      / buys.length)  * 100) / 100 : 0,
    avgSellProceeds:   sells.length > 0 ? Math.round((totalSellProceeds / sells.length) * 100) / 100 : 0,
    byCoin,
    firstTradeAt: allTs.length > 0 ? Math.min(...allTs) : null,
    lastTradeAt:  allTs.length > 0 ? Math.max(...allTs) : null,
  };
}

export function getTrades(): TradeRecord[] { return [...data.trades]; }

// ── Per-coin özet istatistikleri ──────────────────────────────────────────────
export interface CoinStatsSummary {
  coin:    string;
  buys:    number;
  sells:   number;
  wins:    number;
  losses:  number;
  netPnl:  number;
  winRate: number;
}

export function getCoinStats(filterCoin?: string): CoinStatsSummary[] {
  const map = new Map<string, { buys: number; sells: number; wins: number; losses: number; netPnl: number }>();
  for (const t of data.trades) {
    if (filterCoin && t.coin !== filterCoin) continue;
    if (!map.has(t.coin)) map.set(t.coin, { buys: 0, sells: 0, wins: 0, losses: 0, netPnl: 0 });
    const e = map.get(t.coin)!;
    if (t.side === "buy") { e.buys++; continue; }
    e.sells++;
    const pnl = t.realNetPnl ?? t.pnl ?? 0;
    e.netPnl  = Math.round((e.netPnl + pnl) * 100) / 100;
    if (pnl >= 0) e.wins++; else e.losses++;
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([c, d]) => ({
      coin: c, ...d,
      winRate: d.sells > 0 ? Math.round((d.wins / d.sells) * 1000) / 10 : 0,
    }));
}
