// ── Generation Engine — Veri Güvenilirliği Sistemi ───────────────────────────
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";

const DATA_DIR  = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const GEN_FILE  = join(DATA_DIR, "generation-state.json");

export interface Generation {
  id:          number;
  name:        string;
  startedAt:   number;
  reason:      string;
  weight:      number;
  tradeCount:  number;
}

export interface GenerationState {
  current:     number;
  generations: Generation[];
  totalTrades: number;
}

let _state: GenerationState = {
  current: 4,
  generations: [
    { id: 1, name: "GEN1 — qualityScore bug",        startedAt: 0, reason: "Başlangıç",           weight: 0.05, tradeCount: 0 },
    { id: 2, name: "GEN2 — analytics fix",           startedAt: 0, reason: "Analytics bağlandı",  weight: 0.15, tradeCount: 0 },
    { id: 3, name: "GEN3 — XGBoost aktif",           startedAt: 0, reason: "ML entegrasyonu",     weight: 0.40, tradeCount: 0 },
    { id: 4, name: "GEN4 — Dynamic Kelly + SNIPER",  startedAt: Date.now(), reason: "Güncel sistem", weight: 1.00, tradeCount: 0 },
  ],
  totalTrades: 1955,
};

function load(): void {
  try {
    const raw = JSON.parse(readFileSync(GEN_FILE, "utf-8")) as GenerationState;
    _state = { ..._state, ...raw };
  } catch { /* ilk çalışma */ }
}

function save(): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(GEN_FILE, JSON.stringify(_state, null, 2), "utf-8");
  } catch { /* ignore */ }
}

load();

export function getCurrentGeneration(): number {
  return _state.current;
}

export function openNewGeneration(name: string, reason: string): void {
  const newId = _state.current + 1;
  for (const g of _state.generations) {
    const genAge = newId - g.id;
    g.weight = Math.pow(0.5, genAge);
  }
  _state.generations.push({
    id:        newId,
    name:      `GEN${newId} — ${name}`,
    startedAt: Date.now(),
    reason,
    weight:    1.0,
    tradeCount: 0,
  });
  _state.current = newId;
  save();
  logger.info({ newId, name, reason }, "generation: yeni nesil açıldı");
}

export function recordGenerationTrade(): void {
  const current = _state.generations.find(g => g.id === _state.current);
  if (current) {
    current.tradeCount++;
    _state.totalTrades++;
  }
  save();
}

export function getTradeWeight(generation: number): number {
  const gen = _state.generations.find(g => g.id === generation);
  return gen?.weight ?? 0.1;
}

export function getGenerationState(): GenerationState {
  return { ..._state };
}
