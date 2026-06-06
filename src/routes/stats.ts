/**
 * /api/stats/all — Tüm bot motorlarını tek noktada özetleyen istatistik API'si
 * Ticari kullanım için tasarlandı.
 */
import { Router } from "express";
import { getDcaState, getAutoTradeState, getOpenPositions } from "../lib/autotrade-engine.js";
import { getSimpleBotState, getSimpleBotStats } from "../lib/simple-bot.js";

const router = Router();

router.get("/stats/all", (req, res) => {
  try {
    // ── BTC Scalp (DcaCard) ────────────────────────────────────────────────
    const dca = getDcaState();
    const openPosRaw = dca.openPosition;
    const btcScalp = {
      enabled:       dca.enabled,
      totalCycles:   dca.totalCycles,
      todayCycles:   dca.todayCycles,
      totalProfit:   dca.totalProfit ?? 0,
      todayLossUsdt: dca.todayLossUsdt ?? 0,
      openPosition: openPosRaw
        ? {
            amount:    openPosRaw.amount,
            buyPrice:  openPosRaw.buyPrice,
            tpPrice:   openPosRaw.tpPrice ?? 0,
          }
        : null,
    };

    // ── Auto Mod ───────────────────────────────────────────────────────────
    const autoState = getAutoTradeState();
    const openPos   = getOpenPositions();
    const autoMod = {
      enabled:          autoState.enabled,
      openPositionCount: autoState.openPositionCount,
      totalAutoTrades:   autoState.totalAutoTrades ?? 0,
      openPositions:     openPos.map(p => ({
        symbol:           p.symbol,
        amount:           p.amount,
        buyPrice:         p.buyPrice,
        unrealizedPnl:    p.unrealizedPnl,
        unrealizedPnlPct: p.unrealizedPnlPct,
      })),
    };

    // ── Basit Mod ──────────────────────────────────────────────────────────
    const simpleState = getSimpleBotState();
    const simpleStats = getSimpleBotStats();
    const basicMod = {
      active:        simpleState.active,
      profitPool:    simpleState.profitPool,
      openPositions: simpleStats.openPositions,
      stats:         simpleStats,
    };

    // ── Kombine özet ───────────────────────────────────────────────────────
    const totalRealizedPnl =
      btcScalp.totalProfit +
      basicMod.profitPool;

    const totalOpenPositions =
      (btcScalp.openPosition ? 1 : 0) +
      autoMod.openPositionCount +
      basicMod.openPositions;

    res.json({
      btcScalp,
      autoMod,
      basicMod,
      combined: {
        totalRealizedPnl,
        totalOpenPositions,
        anyActive: dca.enabled || autoState.enabled || simpleState.active,
      },
    });
  } catch (err) {
    req.log.error({ err }, "stats/all failed");
    res.status(500).json({ error: String(err) });
  }
});

export default router;
