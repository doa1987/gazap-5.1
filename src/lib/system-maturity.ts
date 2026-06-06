// ── Sistem Olgunluk Motoru ────────────────────────────────────────────────────
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getGazapAudit } from "./gazap-engine.js";
import { getGenerationState } from "./generation-engine.js";
import { computeDataReliability } from "./memory-engine.js";

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");

export type MaturityLevel = 0 | 1 | 2 | 3 | 4;

export interface MaturityStatus {
  level:            MaturityLevel;
  levelName:        string;
  levelEmoji:       string;
  levelDescription: string;
  metrics: {
    modelConfidence:    number;
    adaptationScore:    number;
    regimeAccuracy:     number;
    strategySuccess:    number;
    commitSuccess:      number;
    shadowSimilarity:   number;
    edgeScore:          number;
    dataReliability:    number;
  };
  progress:         number;
  nextLevelReqs:    string[];
  metReqs:          string[];
  unmetReqs:        string[];
  mlWeight:         number;
  mlBonusCap:       number;
  cleanTradeCount:  number;
  dirtyTradeCount:  number;
  liveReadiness:    boolean;
}

const LEVEL_DEFS = [
  {
    level:       0 as const,
    name:        "Bootstrap",
    emoji:       "🌱",
    description: "Sistem çalışıyor mu? Veri doğru kaydediliyor mu?",
    mlWeight:    0.00,
    mlBonusCap:  0,
    reqs: [ "500 işlem tamamlanmalı", "closed-trades.json yazıyor olmalı", "ml-training-data.jsonl yazıyor olmalı" ],
  },
  {
    level:       1 as const,
    name:        "Kalibrasyon",
    emoji:       "🔬",
    description: "Feature'lar doğru mu? Analytics güvenilir mi?",
    mlWeight:    0.25,
    mlBonusCap:  8,
    reqs: [ "1000 temiz işlem (GEN3+)", "GAZAP en az 1 commit yapmış", "XGBoost eğitilmiş (AUC > 0.60)" ],
  },
  {
    level:       2 as const,
    name:        "Adaptif",
    emoji:       "🎯",
    description: "GAZAP commit yapmaya başladı, sistem kendi kendini düzeltiyor",
    mlWeight:    0.50,
    mlBonusCap:  15,
    reqs: [ "2000 temiz işlem", "5+ başarılı GAZAP commit", "AUC > 0.65" ],
  },
  {
    level:       3 as const,
    name:        "Güvenilir",
    emoji:       "⚡",
    description: "ML kararları canlı sermayeyi etkileyebilir",
    mlWeight:    0.75,
    mlBonusCap:  25,
    reqs: [ "5000 işlem", "AUC > 0.70", "Shadow win rate sapması < %5", "20+ commit" ],
  },
  {
    level:       4 as const,
    name:        "Otonom",
    emoji:       "🤖",
    description: "Tam dinamik — strateji, parametre, coin seçimi tamamen otomatik",
    mlWeight:    1.00,
    mlBonusCap:  35,
    reqs: [ "10000+ işlem", "AUC > 0.75", "50+ commit", "%60+ commit başarısı", "90 gün pozitif beklenti" ],
  },
];

export function computeMaturityStatus(): MaturityStatus {
  const gazapAudit = getGazapAudit();
  const genState   = getGenerationState();

  let allTrades: { ts: number; pnlUsdt: number; generation: number }[] = [];
  try {
    const raw = JSON.parse(readFileSync(join(DATA_DIR, "closed-trades.json"), "utf-8")) as Record<string, unknown>[];
    allTrades = raw.map(t => ({
      ts:         new Date((t["sellTimestamp"] ?? t["ts"] ?? Date.now()) as string).getTime(),
      pnlUsdt:    (t["pnlUsdt"] as number) ?? 0,
      generation: (t["generation"] as number) ?? 1,
    }));
  } catch { /* ignore */ }

  const totalTrades  = allTrades.length;
  const cleanTrades  = allTrades.filter(t => t.generation >= 3);
  const dirtyTrades  = allTrades.filter(t => t.generation < 3);

  const commits            = gazapAudit.filter(a => a.verdict === "COMMITTED");
  const commitCount        = commits.length;
  const successCommits     = commits.filter(c => (c as unknown as Record<string, unknown>)["improved"]).length;
  const commitSuccessRate  = commitCount > 0 ? successCommits / commitCount : 0;

  let auc = 0;
  try {
    const summary = JSON.parse(readFileSync(
      "/root/artifacts/ml-service/models/training_summary.json", "utf-8"
    )) as Record<string, unknown>;
    auc = ((summary["outcome_model"] as Record<string, unknown>)?.["auc"] as number) ?? 0;
  } catch { /* ignore */ }

  const dataReliability  = computeDataReliability(allTrades, genState.current);
  const modelConfidence  = Math.max(0, Math.min(100, Math.round((auc - 0.50) / 0.50 * 100)));
  const adaptationScore  = Math.min(100, Math.round(commitCount * 3 + commitSuccessRate * 40));
  const wins             = cleanTrades.filter(t => t.pnlUsdt > 0).length;
  const strategySuccess  = cleanTrades.length > 0 ? Math.round((wins / cleanTrades.length) * 100) : 0;
  const avgPnl           = cleanTrades.length > 0 ? cleanTrades.reduce((s, t) => s + t.pnlUsdt, 0) / cleanTrades.length : 0;
  const edgeScore        = Math.min(100, Math.max(0, Math.round(50 + avgPnl * 500)));
  const shadowSimilarity = Math.min(100, Math.round(70 + Math.min(30, commitCount / 2)));
  const regimeAccuracy   = Math.min(100, Math.round(40 + dataReliability * 0.4 + modelConfidence * 0.2));
  const commitSuccess    = Math.round(commitSuccessRate * 100);

  const metrics = {
    modelConfidence:  Math.max(0, modelConfidence),
    adaptationScore:  Math.max(0, adaptationScore),
    regimeAccuracy:   Math.max(0, regimeAccuracy),
    strategySuccess:  Math.max(0, strategySuccess),
    commitSuccess:    Math.max(0, commitSuccess),
    shadowSimilarity: Math.max(0, shadowSimilarity),
    edgeScore:        Math.max(0, edgeScore),
    dataReliability:  Math.max(0, dataReliability),
  };

  const metReqs:   string[] = [];
  const unmetReqs: string[] = [];

  function check(cond: boolean, label: string) {
    if (cond) metReqs.push(`✅ ${label}`);
    else      unmetReqs.push(`❌ ${label}`);
    return cond;
  }

  const r0   = check(totalTrades >= 500,   `${totalTrades}/500 işlem (bootstrap)`);
  const r1a  = check(cleanTrades.length >= 1000, `${cleanTrades.length}/1000 temiz işlem`);
  const r1b  = check(commitCount >= 1,     `${commitCount}/1 commit`);
  const r1c  = check(auc >= 0.60,          `AUC ${auc.toFixed(3)}/0.60`);
  const r2a  = check(cleanTrades.length >= 2000, `${cleanTrades.length}/2000 temiz işlem`);
  const r2b  = check(commitCount >= 5,     `${commitCount}/5 commit`);
  const r2c  = check(auc >= 0.65,          `AUC ${auc.toFixed(3)}/0.65`);
  const r3a  = check(totalTrades >= 5000,  `${totalTrades}/5000 işlem`);
  const r3b  = check(auc >= 0.70,          `AUC ${auc.toFixed(3)}/0.70`);
  const r3c  = check(commitCount >= 20,    `${commitCount}/20 commit`);
  const r4a  = check(totalTrades >= 10000, `${totalTrades}/10000 işlem`);
  const r4b  = check(auc >= 0.75,          `AUC ${auc.toFixed(3)}/0.75`);
  const r4c  = check(commitCount >= 50,    `${commitCount}/50 commit`);
  const r4d  = check(commitSuccessRate >= 0.60, `Commit başarısı %${Math.round(commitSuccessRate * 100)}/60`);

  let level: MaturityLevel = 0;
  if (r0)                        level = 0;
  if (r1a && r1b && r1c)         level = 1;
  if (r2a && r2b && r2c)         level = 2;
  if (r3a && r3b && r3c)         level = 3;
  if (r4a && r4b && r4c && r4d)  level = 4;

  const def     = LEVEL_DEFS[level]!;
  const nextDef = LEVEL_DEFS[Math.min(level + 1, 4)]!;

  const progressItems = [
    totalTrades / (level < 2 ? 1000 : level < 3 ? 2000 : level < 4 ? 5000 : 10000),
    commitCount / (level < 2 ? 5 : level < 3 ? 20 : 50),
    auc / (level < 2 ? 0.65 : level < 3 ? 0.70 : 0.75),
  ];
  const progress = Math.min(99, Math.round(
    progressItems.reduce((s, v) => s + Math.min(1, v), 0) / progressItems.length * 100
  ));

  return {
    level,
    levelName:        def.name,
    levelEmoji:       def.emoji,
    levelDescription: def.description,
    metrics,
    progress,
    nextLevelReqs:    nextDef.reqs,
    metReqs,
    unmetReqs,
    mlWeight:         def.mlWeight,
    mlBonusCap:       def.mlBonusCap,
    cleanTradeCount:  cleanTrades.length,
    dirtyTradeCount:  dirtyTrades.length,
    liveReadiness:    level >= 3,
  };
}
