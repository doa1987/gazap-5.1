import { logger } from "./logger";

// ── CAUTION-mode buy approval system ─────────────────────────────────────────
// When regime is CAUTION, instead of executing a buy immediately the engine
// calls requestCautionApproval(). The Telegram bot sends a message with
// ✅ Devam / ⏸ Bekle inline buttons. The next strategy cycle picks up any
// approved entries via popApproved() and executes them.

export type PendingApproval = {
  id:           string;
  symbol:       string;
  amountUsdt:   number;
  slPct:        number;
  tpPct:        number;
  price:        number;
  rsi:          number;
  atr:          number;          // ATR at signal time (for trailing stop)
  qualityScore: number;          // signal quality score
  reason:       string;
  expiresAt:    number;
  status:       "pending" | "approved" | "rejected" | "expired";
};

const APPROVAL_TIMEOUT_MS = 10 * 60_000; // 10 minutes

const approvals = new Map<string, PendingApproval>();

// Injected by telegram-bot.ts at startup
let _sendApproval: ((a: PendingApproval) => Promise<void>) | null = null;

export function registerApprovalSender(fn: (a: PendingApproval) => Promise<void>): void {
  _sendApproval = fn;
}

/** True if there's a live pending approval for this symbol already. */
export function hasPendingFor(symbol: string): boolean {
  for (const a of approvals.values()) {
    if (a.symbol === symbol && a.status === "pending" && a.expiresAt > Date.now()) {
      return true;
    }
  }
  return false;
}

/** Create a new approval request and send it to Telegram. */
export async function requestCautionApproval(
  opts: Pick<PendingApproval, "symbol" | "amountUsdt" | "slPct" | "tpPct" | "price" | "rsi" | "atr" | "qualityScore" | "reason">
): Promise<void> {
  // Expire any stale pending for this symbol
  for (const a of approvals.values()) {
    if (a.symbol === opts.symbol && a.status === "pending") {
      a.status = "expired";
    }
  }

  const id = `ca_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const entry: PendingApproval = {
    ...opts, id,
    status:    "pending",
    expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
  };
  approvals.set(id, entry);

  if (_sendApproval) {
    await _sendApproval(entry).catch((e: unknown) => {
      logger.warn({ e }, "Failed to send CAUTION approval request to Telegram");
    });
  }
}

export function approveById(id: string): PendingApproval | null {
  const a = approvals.get(id);
  if (!a || a.status !== "pending") return null;
  if (a.expiresAt <= Date.now()) { a.status = "expired"; return null; }
  a.status = "approved";
  return a;
}

export function rejectById(id: string): PendingApproval | null {
  const a = approvals.get(id);
  if (!a || a.status !== "pending") return null;
  a.status = "rejected";
  return a;
}

/**
 * Returns all approved entries (removes them from the map).
 * Also cleans up expired / rejected stale entries.
 */
export function popApproved(): PendingApproval[] {
  const result: PendingApproval[] = [];
  const now = Date.now();
  for (const [id, a] of approvals.entries()) {
    if (a.status === "approved") {
      result.push(a);
      approvals.delete(id);
    } else if (a.status !== "pending" || a.expiresAt <= now) {
      approvals.delete(id);
    }
  }
  return result;
}
