import { logger } from "./logger.js";
import { getAdvisorState, runShadowCoinScan } from "./shadow-coin-advisor.js";
import { sendAlert } from "./notifier.js";

const SCAN_COOLDOWN_MS = 30 * 60_000;
const MAX_COINS        = 12;
const MIN_SCORE_TO_ADD = 70;

let _lastScanAt: number  = 0;
let _scanning:   boolean = false;

type GetCountFn  = () => number;
type AddCoinFn   = (coin: string) => Promise<{ ok: boolean }>;

export async function tryDynamicCoinExpansion(
  getCurrentCount: GetCountFn,
  addNewCoin: AddCoinFn
): Promise<void> {
  if (_scanning) return;
  if (Date.now() - _lastScanAt < SCAN_COOLDOWN_MS) return;

  const currentCoins = getCurrentCount();
  if (currentCoins >= MAX_COINS) return;

  _scanning   = true;
  _lastScanAt = Date.now();

  try {
    logger.info({ currentCoins }, "dynamic-scanner: 0 sinyal — yeni coin arıyor");

    const advisorState = getAdvisorState();
    const suggestions  = advisorState.suggestions ?? [];

    if (suggestions.length === 0) {
      await runShadowCoinScan();
      return;
    }

    const best = suggestions.find((s: { score: number; coin: string }) =>
      s.score >= MIN_SCORE_TO_ADD
    );

    if (!best) {
      logger.info("dynamic-scanner: uygun yeni coin bulunamadı");
      return;
    }

    const result = await addNewCoin(best.coin);
    if (result.ok) {
      logger.info({ coin: best.coin, score: best.score }, "dynamic-scanner: yeni coin eklendi");
      void sendAlert(
        "🔍 Dinamik Coin Eklendi",
        `${best.coin} listeye eklendi (skor: ${best.score})\nSebep: 0 sinyal — yeni fırsat arayışı`
      );
    }

  } catch (err) {
    logger.warn({ err }, "dynamic-scanner: hata");
  } finally {
    _scanning = false;
  }
}

export function getDynamicScannerState() {
  return {
    lastScanAt: _lastScanAt,
    scanning:   _scanning,
    cooldownMs: Math.max(0, SCAN_COOLDOWN_MS - (Date.now() - _lastScanAt)),
  };
}
