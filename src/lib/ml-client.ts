// ── ML Client — Python XGBoost servisine bağlanır ────────────────────────────
// Port 8090'da çalışan Python servisini çağırır
// Servis yoksa graceful fallback yapar

import { logger } from "./logger.js";

const ML_SERVICE_URL = process.env.ML_SERVICE_URL ?? "http://localhost:8090";
const TIMEOUT_MS     = 2000; // 2 sn timeout — bot yavaşlamasın

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface MLPredictInput {
  regime:            string;
  volatility_sigma:  number;
  breadth_pct:       number;
  adx:               number;
  btc_change_1h:     number;
  btc_change_4h:     number;
  hour_of_day:       number;
  quality_score:     number;
  portfolio_usdt:    number;
  open_exposure_pct: number;
  mode?:             string;
  coin?:             string;
}

export interface MLOutcomePrediction {
  win_prob:   number;
  lose_prob:  number;
  confidence: "HIGH" | "LOW";
  source:     "xgboost" | "fallback" | "error";
}

export interface MLBestModePrediction {
  mode:       string;
  confidence: number;
  source:     "xgboost" | "fallback" | "error";
}

export interface MLFullPrediction {
  outcome:     MLOutcomePrediction;
  best_mode:   MLBestModePrediction;
  coin_score?: { score: number; confidence: "HIGH" | "LOW"; source: string };
  ready:       boolean;
}

// ── State ──────────────────────────────────────────────────────────────────────

let _serviceAvailable = false;
let _lastCheckAt      = 0;
const CHECK_INTERVAL  = 60_000;

// ── Health check ──────────────────────────────────────────────────────────────

export async function checkMLService(): Promise<boolean> {
  const now = Date.now();
  if (now - _lastCheckAt < CHECK_INTERVAL) return _serviceAvailable;

  _lastCheckAt = now;

  try {
    const res  = await fetch(`${ML_SERVICE_URL}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    const data = await res.json() as { ok: boolean; models_ready: boolean };
    _serviceAvailable = data.ok && data.models_ready;
    if (_serviceAvailable) logger.debug("ml-client: servis hazır");
  } catch {
    _serviceAvailable = false;
  }

  return _serviceAvailable;
}

// ── İç fetch yardımcısı ───────────────────────────────────────────────────────

async function mlFetch<T>(path: string, body: object): Promise<T | null> {
  try {
    const res = await fetch(`${ML_SERVICE_URL}${path}`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch (err) {
    logger.debug({ err }, "ml-client: servis ulaşılamaz");
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function predictBestMode(
  input: MLPredictInput,
): Promise<MLBestModePrediction | null> {
  if (!await checkMLService()) return null;
  return mlFetch<MLBestModePrediction>("/predict/best-mode", input);
}

export async function predictOutcome(
  input: MLPredictInput,
): Promise<MLOutcomePrediction | null> {
  if (!await checkMLService()) return null;
  return mlFetch<MLOutcomePrediction>("/predict/outcome", input);
}

export async function predictFull(
  input: MLPredictInput,
): Promise<MLFullPrediction | null> {
  if (!await checkMLService()) return null;
  return mlFetch<MLFullPrediction>("/predict/full", input);
}

export async function reloadMLModels(): Promise<boolean> {
  try {
    const res = await fetch(`${ML_SERVICE_URL}/reload`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function isMLServiceAvailable(): boolean {
  return _serviceAvailable;
}
