// Unified alert system: Email (nodemailer) + Telegram
// Email requires SMTP_USER + SMTP_PASS environment secrets.
// SMTP defaults to Outlook (smtp-mail.outlook.com:587) — works for Hotmail/Outlook senders.

import nodemailer from "nodemailer";
import { logger } from "./logger";

const DEFAULT_RECIPIENT = "dogade@hotmail.com";

// Telegram sender function — injected by telegram-bot.ts on startup
let _telegramSend:    ((msg: string) => Promise<void>) | null = null;
let _chatIdAdder:     ((id: number) => void)           | null = null;
let _chatIdLister:    (() => number[])                  | null = null;
let _telegramEnabled  = false;

export function registerTelegramSender(fn: (msg: string) => Promise<void>): void {
  _telegramSend    = fn;
  _telegramEnabled = true;
}
export function registerChatIdAdder(fn: (id: number) => void): void   { _chatIdAdder  = fn; }
export function getRegisteredChatIds(fn: () => number[]):     void   { _chatIdLister = fn; }
export function addChatId(id: number): void                           { _chatIdAdder?.(id); }
export function listChatIds(): number[]                               { return _chatIdLister?.() ?? []; }
export function isTelegramEnabled(): boolean                          { return _telegramEnabled; }

// ── Email ─────────────────────────────────────────────────────────────────────

async function sendEmail(subject: string, body: string): Promise<void> {
  const user = process.env["SMTP_USER"];
  const pass = process.env["SMTP_PASS"];
  if (!user || !pass) {
    logger.warn("SMTP_USER/SMTP_PASS not set — email alerts disabled. Add secrets to enable.");
    return;
  }
  const host = process.env["SMTP_HOST"] ?? "smtp-mail.outlook.com";
  const port = parseInt(process.env["SMTP_PORT"] ?? "587", 10);
  const to   = process.env["ALERT_EMAIL"] ?? DEFAULT_RECIPIENT;

  const transport = nodemailer.createTransport({ host, port, secure: false, auth: { user, pass } });
  try {
    await transport.sendMail({
      from: `KriptoBot <${user}>`,
      to,
      subject: `[KriptoBot] ${subject}`,
      text: body,
    });
    logger.info({ to, subject }, "Alert email sent");
  } catch (err) {
    logger.error({ err }, "Failed to send alert email");
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Send an alert via all configured channels (email + Telegram).
 * Never throws — failures are logged silently so trading logic isn't interrupted.
 */
/** Send a plain Telegram message (no email). Returns true if sent, false if Telegram not configured. */
export async function sendTelegram(msg: string): Promise<boolean> {
  if (!_telegramSend) return false;
  await _telegramSend(msg).catch((e: unknown) => {
    logger.error({ e }, "Failed to send Telegram message");
  });
  return true;
}

export async function sendAlert(subject: string, detail: string): Promise<void> {
  const ts = new Date().toLocaleString("tr-TR");
  const emailBody = `${ts}\n\n${detail}\n\n— KriptoBot`;
  const telegramMsg = `⚠️ *${subject}*\n\`\`\`\n${detail}\n\`\`\`\n🕐 ${ts}`;

  void sendEmail(subject, emailBody);

  if (_telegramSend) {
    void _telegramSend(telegramMsg).catch((e: unknown) => {
      logger.error({ e }, "Failed to send Telegram alert");
    });
  }
}
