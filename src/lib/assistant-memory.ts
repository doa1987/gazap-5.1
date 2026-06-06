import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { logger } from "./logger.js";

const DATA_DIR   = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const HIST_FILE  = join(DATA_DIR, "assistant-history.json");
const MAX_ENTRIES = 50;

export interface ConversationEntry {
  id:       string;
  ts:       number;
  title:    string;
  messages: { role: "user" | "assistant"; content: string }[];
}

function ensureDir(): void {
  mkdirSync(DATA_DIR, { recursive: true });
}

export function loadMemory(): ConversationEntry[] {
  try {
    return JSON.parse(readFileSync(HIST_FILE, "utf-8")) as ConversationEntry[];
  } catch { return []; }
}

export function saveMemory(entries: ConversationEntry[]): void {
  ensureDir();
  try {
    writeFileSync(HIST_FILE, JSON.stringify(entries.slice(-MAX_ENTRIES), null, 2));
  } catch (err) {
    logger.warn({ err }, "assistant-memory: kayıt hatası");
  }
}

export function addConversation(
  messages: { role: "user" | "assistant"; content: string }[],
): ConversationEntry {
  const userMsg = messages.find(m => m.role === "user");
  const title   = userMsg ? userMsg.content.slice(0, 60) : "Konuşma";
  const entry: ConversationEntry = {
    id:       randomUUID(),
    ts:       Date.now(),
    title,
    messages,
  };
  const all = loadMemory();
  all.push(entry);
  saveMemory(all);
  return entry;
}

export function getRecentConversations(limit = 10): ConversationEntry[] {
  return loadMemory().slice(-limit).reverse();
}

export function clearMemory(): void {
  saveMemory([]);
}

export function getMemoryStats(): { total: number; oldest: number | null } {
  const entries = loadMemory();
  return {
    total:  entries.length,
    oldest: entries[0]?.ts ?? null,
  };
}
