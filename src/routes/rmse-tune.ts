// ── RMSE Auto-Tune Routes ─────────────────────────────────────────────────────
import { Router } from "express";
import {
  getLiveTuneState, getShadowTuneState,
  setTuneEnabled, resetTune, runManualTuneCycle,
  promoteShadowToLive, applyPromotionToLive, clearTuneOverride,
  getLiveTuneOverride, getShadowTuneOverride,
  getCurrentScore, getSignalSnapshot, getLiveMicroAdjust,
  getTuneLog, getMarketStabilityStatus,
  type TuneParams,
} from "../lib/rmse-tune-engine.js";
import {
  getLiveParams, getShadowParams, getLiveMode, getShadowMode,
} from "../lib/strategy-mode.js";

const router = Router();

// GET /api/rmse-tune/state
router.get("/rmse-tune/state", (_req, res) => {
  const stability = getMarketStabilityStatus();
  res.json({
    stability,
    live: {
      ...getLiveTuneState(),
      currentScore: getCurrentScore("live"),
      override:     getLiveTuneOverride(),
    },
    shadow: {
      ...getShadowTuneState(),
      currentScore: getCurrentScore("shadow"),
      override:     getShadowTuneOverride(),
    },
  });
});

// POST /api/rmse-tune/enable
// body: { side: "live"|"shadow", enabled: boolean }
router.post("/rmse-tune/enable", (req, res) => {
  const { side, enabled } = req.body as { side: "live" | "shadow"; enabled: boolean };
  if (side !== "live" && side !== "shadow") {
    res.status(400).json({ error: "side must be 'live' or 'shadow'" }); return;
  }
  setTuneEnabled(side, !!enabled);
  res.json({ ok: true, side, enabled: !!enabled });
});

// POST /api/rmse-tune/reset
// body: { side: "live"|"shadow" }
router.post("/rmse-tune/reset", (req, res) => {
  const { side } = req.body as { side: "live" | "shadow" };
  if (side !== "live" && side !== "shadow") {
    res.status(400).json({ error: "side must be 'live' or 'shadow'" }); return;
  }
  resetTune(side);
  res.json({ ok: true, side });
});

// POST /api/rmse-tune/cycle
// body: { side: "live"|"shadow" }
router.post("/rmse-tune/cycle", (req, res) => {
  const { side } = req.body as { side: "live" | "shadow" };
  if (side !== "live" && side !== "shadow") {
    res.status(400).json({ error: "side must be 'live' or 'shadow'" }); return;
  }
  const next = runManualTuneCycle(side);
  res.json({ ok: true, state: next });
});

// POST /api/rmse-tune/promote-shadow
// Applies shadow pendingPromotion → live override
router.post("/rmse-tune/promote-shadow", (_req, res) => {
  const result = promoteShadowToLive();
  res.json(result);
});

// POST /api/rmse-tune/promote-live
// body: params (TuneParams) — directly apply to live override
router.post("/rmse-tune/promote-live", (req, res) => {
  const state = getLiveTuneState();
  if (!state.pendingPromotion) {
    res.json({ ok: false, message: "Bekleyen öneri yok" }); return;
  }
  applyPromotionToLive(state.pendingPromotion as TuneParams);
  resetTune("live");
  res.json({ ok: true, params: state.pendingPromotion });
});

// GET /api/rmse-tune/live-signals
// Returns signal snapshot + micro-adjust + effective params (polled every 3s by UI)
router.get("/rmse-tune/live-signals", (_req, res) => {
  const snap = getSignalSnapshot();
  const ma   = getLiveMicroAdjust();
  const live = getLiveTuneState();
  const shad = getShadowTuneState();
  const lp   = getLiveParams();
  const sp   = getShadowParams();
  res.json({
    snapshot:    snap,
    microAdjust: ma,
    livePhase:   live.phase,
    shadowPhase: shad.phase,
    effectiveParams: {
      live:   { tp1Pct: lp.tp1Pct, tp2Pct: lp.tp2Pct, slPct: lp.slPct },
      shadow: { tp1Pct: sp.tp1Pct, tp2Pct: sp.tp2Pct, slPct: sp.slPct },
    },
    modes: {
      live:   getLiveMode(),
      shadow: getShadowMode(),
    },
  });
});

// GET /api/rmse-tune/log — tune-log.json son N adımı döner
router.get("/rmse-tune/log", (req, res) => {
  const limit = typeof req.query["limit"] === "string" ? Math.min(200, parseInt(req.query["limit"]) || 50) : 50;
  res.json({ log: getTuneLog(limit) });
});

// DELETE /api/rmse-tune/override
// body: { side: "live"|"shadow" }
router.delete("/rmse-tune/override", (req, res) => {
  const { side } = req.body as { side: "live" | "shadow" };
  if (side !== "live" && side !== "shadow") {
    res.status(400).json({ error: "side must be 'live' or 'shadow'" }); return;
  }
  clearTuneOverride(side);
  res.json({ ok: true, side });
});

export default router;
