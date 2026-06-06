import { Router } from "express";
import { getAnalytics, getLossBreakdown, getTuningRecommendations } from "../lib/analytics-engine";
import { getTuningLog, getTuningSummary } from "../lib/auto-tuning-engine";
import { getUtilizationStats, getMovStats } from "../lib/utilization-tracker";
import { getDcaState } from "../lib/autotrade-engine";

const router = Router();

// GET /api/performance/report — full performance report with loss breakdown + tuning
router.get("/performance/report", (req, res) => {
  const analytics      = getAnalytics();
  const lossBreakdown  = getLossBreakdown(30);
  const recommendations = getTuningRecommendations();
  const tuningLog      = getTuningLog();
  const dca            = getDcaState();

  res.json({
    summary: {
      totalTrades:      analytics.totalTrades,
      winRate:          analytics.winRate,
      totalPnlUsdt:     analytics.totalPnlUsdt,
      expectancyUsdt:   analytics.expectancyUsdt,
      profitFactor:     analytics.profitFactor,
      sharpeRatio:      analytics.sharpeRatio,
      maxDrawdownPct:   analytics.maxDrawdownPct,
      avgHoldTimeHours: analytics.avgHoldTimeHours,
    },
    byRegime:     analytics.byRegime,
    bySymbol:     analytics.bySymbol.slice(0, 10),
    recentTrades: analytics.recentTrades.slice(0, 15),
    lossBreakdown,
    recommendations,
    utilization: {
      ...getUtilizationStats(),
      missedOpportunities: getMovStats(),
    },
    autoTuning: {
      summary: getTuningSummary(),
      currentParams: {
        dipPct:          dca.dipPct,
        cooldownMinutes: dca.cooldownMinutes,
        takeProfitPct:   dca.takeProfitPct,
        stopLossPct:     dca.stopLossPct,
      },
      log: tuningLog,
    },
  });
});

export default router;
