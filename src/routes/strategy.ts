import { Router } from "express";
import {
  getFullState,
  setStrategyMode,
  getRecommendedMode,
  type StrategyModeName,
} from "../lib/strategy-mode.js";
import { getOrchestratorState } from "../lib/orchestrator.js";
import {
  getAllPerformance,
  getStrategyStats,
  resetPerformance,
} from "../lib/strategy-performance.js";

const router = Router();

// GET /api/strategy — mevcut durum + tavsiye
router.get("/strategy", (_req, res) => {
  const full      = getFullState();
  const orch      = getOrchestratorState();
  const scenario  = orch.lastDecision?.scenario ?? "SIDEWAYS";
  const volRegime = "normal";
  const recommended = getRecommendedMode(scenario, volRegime);
  res.json({ ...full, recommended, scenario });
});

// POST /api/strategy/live
router.post("/strategy/live", async (req, res) => {
  const { mode } = req.body as { mode?: StrategyModeName };
  if (!mode) { res.status(400).json({ error: "mode gerekli" }); return; }
  await setStrategyMode("live", mode);
  res.json({ ok: true, live: mode });
});

// POST /api/strategy/shadow
router.post("/strategy/shadow", async (req, res) => {
  const { mode } = req.body as { mode?: StrategyModeName };
  if (!mode) { res.status(400).json({ error: "mode gerekli" }); return; }
  await setStrategyMode("shadow", mode);
  res.json({ ok: true, shadow: mode });
});

// GET /api/strategy/performance — tüm modların istatistikleri
router.get("/strategy/performance", (_req, res) => {
  res.json(getAllPerformance());
});

// GET /api/strategy/performance/:mode — tek mod detayı
router.get("/strategy/performance/:mode", (req, res) => {
  const mode = req.params["mode"] as StrategyModeName;
  const side = (req.query["side"] as "live" | "shadow") ?? "live";
  res.json(getStrategyStats(mode, side));
});

// POST /api/strategy/reset-performance
router.post("/strategy/reset-performance", (req, res) => {
  const { side } = req.body as { side?: "live" | "shadow" };
  resetPerformance(side);
  res.json({ ok: true });
});

export default router;
