// ── Bot Asistanı v3 — Tam VPS Analiz + Kontrol ───────────────────────────────
import { Router } from "express";
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, extname, relative } from "node:path";
import { execAsync } from "../lib/exec-async.js";
import { getOrchestratorState, getActiveMarketContext } from "../lib/orchestrator.js";
import { getCachedBreadth } from "../lib/market-overview.js";
import { getApexState } from "../lib/apex-engine.js";
import { getGazapState, resetGazapDrift } from "../lib/gazap-engine.js";
import { getMLBridgeCache, getMLStats } from "../lib/ml-data-bridge.js";
import { getBotHealth } from "../lib/bot-health.js";
import { addConversation, getRecentConversations, getMemoryStats, clearMemory } from "../lib/assistant-memory.js";
import { computeMaturityStatus } from "../lib/system-maturity.js";
import { logger } from "../lib/logger.js";

const router   = Router();
const VPS_HOST = process.env["VPS_HOST"] ?? "82.165.180.44";
const VPS_PASS = process.env["VPS_PASS"] ?? "";
const SRC_DIR  = join(process.cwd(), "src");

// ── Session VPS şifresi (restart'a karşı dosyaya kayıt) ───────────────────────
const PASS_FILE = join(process.cwd(), "data", ".vps_session");
let _sessionVpsPass = (() => {
  try { return existsSync(PASS_FILE) ? readFileSync(PASS_FILE, "utf-8").trim() : ""; }
  catch { return ""; }
})();
function saveSessionPass(p: string) {
  try { writeFileSync(PASS_FILE, p, { mode: 0o600 }); } catch { /* ignore */ }
}

// ── Korunan dosyalar ──────────────────────────────────────────────────────────

const PROTECTED_PATTERNS = [
  ".env",
  "data/simple-bot-state.json",
  "data/shadow-state.json",
  "data/closed-trades.json",
  "data/ml-training-data.jsonl",
  "credentials",
  "binance",
  "api-key",
  "secret",
];

function isProtected(path: string): boolean {
  const lower = path.toLowerCase();
  return PROTECTED_PATTERNS.some(p => lower.includes(p));
}

// ── Dosya okuma sistemi ───────────────────────────────────────────────────────

function readSourceFile(filePath: string): string {
  try {
    if (isProtected(filePath)) return "[KORUNAN DOSYA — okunamaz]";
    return readFileSync(filePath, "utf-8");
  } catch {
    return "[Dosya okunamadı]";
  }
}

function listSourceFiles(dir: string, maxDepth = 3, depth = 0): string[] {
  if (depth > maxDepth) return [];
  const files: string[] = [];
  try {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        if (!["node_modules", ".git", "dist", "coverage"].includes(entry)) {
          files.push(...listSourceFiles(full, maxDepth, depth + 1));
        }
      } else {
        const ext = extname(entry);
        if ([".ts", ".tsx", ".js", ".json", ".md"].includes(ext) && !isProtected(full)) {
          files.push(full);
        }
      }
    }
  } catch { /* ignore */ }
  return files;
}

function readFileWithLines(filePath: string, startLine?: number, endLine?: number): string {
  const content = readSourceFile(filePath);
  if (content.startsWith("[")) return content;
  const lines = content.split("\n");
  const start = startLine ?? 1;
  const end   = endLine   ?? lines.length;
  return lines
    .slice(start - 1, end)
    .map((l, i) => `${start + i}: ${l}`)
    .join("\n");
}

function searchInFiles(pattern: string, dir: string): { file: string; line: number; content: string }[] {
  const results: { file: string; line: number; content: string }[] = [];
  const files = listSourceFiles(dir);
  const regex = new RegExp(pattern, "i");

  for (const file of files) {
    const content = readSourceFile(file);
    if (content.startsWith("[")) continue;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i]!)) {
        results.push({ file: relative(SRC_DIR, file), line: i + 1, content: lines[i]!.trim() });
      }
    }
    if (results.length >= 50) break;
  }
  return results;
}

// ── VPS komut ─────────────────────────────────────────────────────────────────

const ALLOWED_COMMANDS = [
  "pm2", "curl", "cat", "ls", "df", "du", "wc", "tail", "head",
  "grep", "find", "python3", "node", "npm", "tar", "systemctl",
  "ps", "top", "free", "uptime", "whoami", "pwd", "echo", "ss",
];

function isCommandAllowed(cmd: string): boolean {
  const firstWord = cmd.trim().split(" ")[0]?.toLowerCase() ?? "";
  return ALLOWED_COMMANDS.some(a => firstWord.startsWith(a));
}

async function runVPSCommand(cmd: string, timeout = 30_000): Promise<string> {
  const pass = _sessionVpsPass || VPS_PASS;
  if (!pass) return "❌ VPS şifresi yok — sohbette \"vps bağlan: ŞİFRE\" yaz";
  if (!isCommandAllowed(cmd)) return `❌ Güvenlik: "${cmd.split(" ")[0]}" komutu izin listesinde değil`;

  try {
    const { stdout, stderr } = await execAsync(
      `sshpass -p '${pass}' ssh -o StrictHostKeyChecking=no root@${VPS_HOST} "${cmd.replace(/"/g, '\\"')}"`,
      { timeout },
    );
    return (stdout + stderr).trim() || "✅ Tamamlandı (çıktı yok)";
  } catch (err: unknown) {
    return `❌ Hata: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ── Sistem bağlamı ────────────────────────────────────────────────────────────

function buildContext() {
  const orch     = getOrchestratorState();
  const mkt      = getActiveMarketContext();
  const apex     = getApexState();
  const gazap    = getGazapState("live");
  const ml       = getMLBridgeCache();
  const mlStats  = getMLStats();
  const health   = getBotHealth("live");
  const maturity = computeMaturityStatus();

  return {
    regime:          orch.lastDecision?.scenario ?? "SIDEWAYS",
    breadthPct:      Math.round(mkt?.breadthPct ?? getCachedBreadth()),
    btcChange4h:     mkt?.btcDrop4h?.toFixed(2) ?? "0",
    allowNewEntries: orch.lastDecision?.allowNewEntries ?? false,
    apexMode:        apex.lastDecision?.selectedMode ?? "—",
    apexConfidence:  apex.lastDecision?.confidence ?? 0,
    apexActive:      apex.active,
    gazapPhase:      gazap?.phase ?? "stable",
    gazapDrift:      gazap?.driftScore ?? 0,
    gazapCbTier:     gazap?.cb?.tier ?? 0,
    gazapTp1:        gazap?.params?.tp1 ?? 0.25,
    gazapSl:         gazap?.params?.sl ?? 0.40,
    healthOverall:   health.overall,
    healthSummary:   health.summary,
    blocking:        health.checks.filter(c => c.status === "blocking").map(c => `${c.name}: ${c.reason}`),
    mlTrades:        ml.totalTrades,
    mlRecords:       mlStats.recordCount,
    maturityLevel:   maturity.level,
    maturityName:    maturity.levelName,
    cleanTrades:     maturity.cleanTradeCount,
  };
}

// ── Claude API ────────────────────────────────────────────────────────────────

async function callClaude(
  userMessage:    string,
  sessionHistory: { role: string; content: string }[],
  extraContext   = "",
): Promise<string> {

  const apiKey = process.env["ANTHROPIC_API_KEY"];
  if (!apiKey) return "⚠️ ANTHROPIC_API_KEY eksik.";

  const ctx      = buildContext();
  const history  = getRecentConversations(5);
  const maturity = computeMaturityStatus();

  const recentHistory = history.slice(0, 5).reverse()
    .map(h => {
      const u = h.messages.find(m => m.role === "user")?.content ?? "";
      const a = h.messages.find(m => m.role === "assistant")?.content ?? "";
      return `K: ${u}\nA: ${a}`;
    })
    .join("\n\n");

  const system = `Sen KriptoBot'un AI asistanısın. TypeScript/Node.js trading bot sistemini tam olarak anlıyorsun.

GÜNCEL SİSTEM DURUMU:
- Piyasa: ${ctx.regime}, Breadth: %${ctx.breadthPct}, BTC 4s: %${ctx.btcChange4h}
- Alım izni: ${ctx.allowNewEntries ? "AÇIK" : "KAPALI"}
- APEX: ${ctx.apexMode} (%${ctx.apexConfidence} güven), Aktif: ${ctx.apexActive}
- GAZAP: ${ctx.gazapPhase}, Drift: ${ctx.gazapDrift}/100, CB: Tier${ctx.gazapCbTier}
- Sağlık: ${ctx.healthOverall} — ${ctx.healthSummary}
- Engeller: ${ctx.blocking.join(", ") || "yok"}
- ML: ${ctx.mlTrades} işlem, ${ctx.mlRecords} kayıt
- Olgunluk: Lv${maturity.level} ${maturity.levelName}, ${ctx.cleanTrades} temiz işlem

${extraContext ? `DOSYA/KOD İÇERİĞİ:\n${extraContext}\n` : ""}
${recentHistory ? `ÖNCEKİ KONUŞMALAR:\n${recentHistory}\n` : ""}

YETENEKLERİN:
1. Kod analizi — hata, eksik import, mantık sorunu bul
2. Sistem analizi — neden çalışmıyor, ne eksik
3. VPS komutları — pm2, curl, log okuma öner
4. Deploy rehberliği — adım adım açıkla
5. Güvenlik analizi — açık port, auth eksikliği

KURALLAR:
- Türkçe, kısa ve net
- Kod hatası bulunca satır numarası ver
- VPS komutu önerirken backtick içinde yaz
- Emin değilsen "şunu kontrol et" de
- Kritik dosyalara (.env, state) dokunma önerme

ÖZEL KOMUTLAR (kullanıcı yazabilir):
deploy et, restart, log göster, ml eğit, drift sıfırla,
shadow başlat/durdur, durum, bakiye,
"[dosya adı] analiz et", "[pattern] ara", "tüm dosyaları listele"

İNTERAKTİF BUTON FORMAT (ÖNEMLİ):
Yanıtında tıklanabilir aksiyon butonu göstermek istediğinde şu sözdizimini kullan:
  [BTN:Buton Etiketi:komut metni]
Örnek: [BTN:Drift Sıfırla:drift sıfırla] veya [BTN:Log Göster:log göster]
Bu format otomatik olarak tıklanabilir bir chip'e dönüşür.
Maksimum 3 buton öner, sadece gerçekten yararlı aksiyonlar için.`;

  try {
    const messages = [
      ...sessionHistory.slice(-6)
        .filter(m => m.role === "user" || m.role === "assistant")
        .map(m => ({ role: m.role as "user" | "assistant", content: m.content })),
      { role: "user" as const, content: userMessage },
    ];

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method:  "POST",
      headers: {
        "Content-Type":      "application/json",
        "x-api-key":         apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model:      "claude-haiku-4-5-20251001",
        max_tokens: 1000,
        system,
        messages,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      logger.warn({ status: res.status, body: errBody.slice(0, 200) }, "assistant: Claude API hata");
      return `❌ AI servisi hata (${res.status}). Tekrar dene.`;
    }
    const data = await res.json() as { content: { type: string; text: string }[] };
    return data.content.filter(c => c.type === "text").map(c => c.text).join("\n");

  } catch {
    return "❌ Bağlantı hatası. Tekrar dene.";
  }
}

// ── Mesaj işleme ──────────────────────────────────────────────────────────────

async function processMessage(
  message: string,
  sessionHistory: { role: string; content: string }[],
): Promise<{ response: string; command: string }> {

  const m = message.toLowerCase().trim();

  if (m.includes("deploy et") || m === "deploy") {
    try {
      await fetch("http://localhost:8080/api/admin/deploy", { method: "POST" });
      return { response: "🚀 Deploy başlatıldı! Build + upload + pm2 restart çalışıyor.\n~2-3 dakika sürer.", command: "deploy" };
    } catch {
      return { response: "❌ Deploy başlatılamadı.", command: "deploy" };
    }
  }

  if (m === "restart" || m.includes("yeniden başlat")) {
    const result = await runVPSCommand("pm2 restart api-server && sleep 2 && pm2 list | grep api-server");
    return { response: `🔄 Restart:\n\`\`\`\n${result}\n\`\`\``, command: "restart" };
  }

  if (m.includes("log") || m.includes("hata göster")) {
    const result = await runVPSCommand("pm2 logs api-server --lines 20 --nostream 2>&1 | tail -25");
    return { response: `📋 Loglar:\n\`\`\`\n${result}\n\`\`\``, command: "log" };
  }

  if (m.includes("ml eğit") || m.includes("model eğit")) {
    const result = await runVPSCommand("cd /root/artifacts/ml-service && python3 ml-trainer.py 2>&1 | tail -15", 60_000);
    return { response: `🤖 ML eğitim:\n\`\`\`\n${result}\n\`\`\``, command: "ml_train" };
  }

  if (m.includes("drift sıfırla") || m.includes("gözlem modundan çık")) {
    resetGazapDrift("both");
    return { response: "⚡ Drift sıfırlandı! Bot tekrar işlem yapabilir.", command: "drift_reset" };
  }

  if (m.includes("shadow başlat")) {
    await fetch("http://localhost:8080/api/shadow-bot/start", { method: "POST" }).catch(() => {});
    return { response: "👻 Shadow bot başlatıldı!", command: "shadow_start" };
  }

  if (m.includes("shadow durdur")) {
    await fetch("http://localhost:8080/api/shadow-bot/stop", { method: "POST" }).catch(() => {});
    return { response: "⏹️ Shadow bot durduruldu.", command: "shadow_stop" };
  }

  if (m === "durum" || m === "status" || m.includes("sistem durumu")) {
    const ctx      = buildContext();
    const maturity = computeMaturityStatus();
    const response = `📊 **Sistem Durumu**

**Piyasa:** ${ctx.regime} · Breadth %${ctx.breadthPct} · BTC 4s: %${ctx.btcChange4h}
**Alım:** ${ctx.allowNewEntries ? "✅ Açık" : "❌ Engelli"}
**APEX:** ${ctx.apexMode} (%${ctx.apexConfidence}) · ${ctx.apexActive ? "Aktif" : "Pasif"}
**GAZAP:** ${ctx.gazapPhase} · Drift ${ctx.gazapDrift}/100 · Tier${ctx.gazapCbTier}
**Sağlık:** ${ctx.healthOverall} — ${ctx.healthSummary}
**ML:** ${ctx.mlTrades} işlem · ${ctx.mlRecords} kayıt
**Olgunluk:** ${maturity.levelEmoji} Lv${maturity.level} ${maturity.levelName}
${ctx.blocking.length > 0 ? `\n⚠️ **Engel:** ${ctx.blocking.join(", ")}` : "\n✅ Engel yok"}`;
    return { response, command: "status" };
  }

  if (m === "bakiye" || m.includes("balance") || m.includes("portföy")) {
    const r = await fetch("http://localhost:8080/api/simple-bot/balance").catch(() => null);
    if (!r) return { response: "❌ Bakiye alınamadı.", command: "balance" };
    const data = await r.json() as { totalUsdt?: number; openPositions?: number };
    return { response: `💰 USDT: $${data.totalUsdt?.toFixed(2) ?? "?"} · Açık pozisyon: ${data.openPositions ?? 0}`, command: "balance" };
  }

  // "xxx.ts analiz et / oku / incele"
  const fileMatch = message.match(/([a-zA-Z0-9_\-/.]+\.(ts|tsx|js|json|md))\s*(analiz|oku|incele|kontrol)/i);
  if (fileMatch) {
    const fileName = fileMatch[1]!;
    const files    = listSourceFiles(SRC_DIR);
    const found    = files.find(f => f.endsWith(fileName) || f.includes(fileName));

    if (found) {
      const content    = readFileWithLines(found);
      const truncated  = content.slice(0, 8000);
      const extraCtx   = `Dosya: ${relative(SRC_DIR, found)}\n\`\`\`typescript\n${truncated}\n\`\`\``;
      const aiResponse = await callClaude(message, sessionHistory, extraCtx);
      return { response: aiResponse, command: "file_analyze" };
    }
    return { response: `❌ "${fileName}" bulunamadı. "tüm dosyaları listele" ile kontrol et.`, command: "file_not_found" };
  }

  // "'pattern' ara"
  const searchMatch = message.match(/["']([^"']+)["']\s*ara/i) ?? message.match(/(\w+)\s+ara\s*$/i);
  if (searchMatch) {
    const pattern = searchMatch[1]!;
    const results = searchInFiles(pattern, SRC_DIR);
    if (results.length === 0) {
      return { response: `"${pattern}" hiçbir dosyada bulunamadı.`, command: "search" };
    }
    const summary = results.slice(0, 20).map(r => `${r.file}:${r.line} — ${r.content}`).join("\n");
    return { response: `🔍 "${pattern}" için ${results.length} sonuç:\n\`\`\`\n${summary}\n\`\`\``, command: "search" };
  }

  // "tüm dosyaları listele"
  if (m.includes("dosyaları listele") || m.includes("dosya listesi")) {
    const files   = listSourceFiles(SRC_DIR);
    const listing = files.map(f => relative(SRC_DIR, f)).join("\n");
    return { response: `📁 Kaynak dosyalar (${files.length}):\n\`\`\`\n${listing}\n\`\`\``, command: "list_files" };
  }

  // "vps bağlan" / "vps'e bağlan" / "vps e bağlan" — şifresiz bağlantı isteği
  const vpsConnIntent = /^(?:vps|ssh)(?:'?e)?\s+bağlan\s*$/i.test(message.trim())
    || /^(?:vps|ssh)\s+(?:e\s+)?bağlan\s*$/i.test(message.trim());
  if (vpsConnIntent) {
    const test = await runVPSCommand("echo bağlantı_ok", 8_000);
    if (test.includes("bağlantı_ok")) {
      return { response: `✅ VPS bağlantısı zaten aktif (${VPS_HOST}). \`vps: pm2 list\` ile komut çalıştırabilirsin.`, command: "vps_connect" };
    }
    return { response: `🔐 VPS şifresi gerekiyor.\n\nŞifre ile bağlanmak için yaz:\n\`vps bağlan: ŞIFRENIZ\``, command: "vps_needs_pass" };
  }

  // "vps bağlan: ŞİFRE" — session şifresi kaydet
  const vpsConnMatch = message.match(/^(?:vps|ssh)(?:'?e)?\s+bağlan[:\s]+(.+)$/i);
  if (vpsConnMatch) {
    const pass = vpsConnMatch[1]!.trim();
    _sessionVpsPass = pass;
    const test = await runVPSCommand("echo bağlantı_ok", 10_000);
    if (test.includes("bağlantı_ok")) {
      saveSessionPass(pass);
      return { response: `✅ VPS bağlantısı kuruldu (${VPS_HOST}). Artık \`vps: pm2 list\` gibi komutlar çalışır.`, command: "vps_connect" };
    }
    _sessionVpsPass = "";
    saveSessionPass("");
    return { response: `❌ VPS bağlanamadı: ${test}\nŞifreyi kontrol edip tekrar dene: "vps bağlan: ŞİFRE"`, command: "vps_connect" };
  }

  // "vps: komut" veya "terminal: komut" — COLON zorunlu (boşlukla ayrım yok)
  const vpsMatch = message.match(/^(?:vps|terminal|komut)\s*:\s*(.+)$/i);
  if (vpsMatch) {
    const cmd    = vpsMatch[1]!.trim();
    const result = await runVPSCommand(cmd);
    return { response: `💻 \`${cmd}\`:\n\`\`\`\n${result}\n\`\`\``, command: "vps_cmd" };
  }

  // Genel Claude analizi
  let extraContext = "";

  if (m.includes("neden") || m.includes("hata") || m.includes("çalışmıyor") || m.includes("sorun")) {
    const health    = getBotHealth("live");
    const logResult = await runVPSCommand("pm2 logs api-server --lines 10 --nostream 2>&1 | tail -12").catch(() => "");
    extraContext = `Bot sağlık: ${JSON.stringify(health.checks.map(c => ({ name: c.name, status: c.status, reason: c.reason })), null, 2)}\n\nSon loglar:\n${logResult}`;
  }

  if (m.includes("ml") || m.includes("öğren") || m.includes("veri")) {
    const mlStats = getMLStats();
    const mlCache = getMLBridgeCache();
    extraContext += `\nML istatistik: ${JSON.stringify({ recordCount: mlStats.recordCount, totalTrades: mlCache.totalTrades, bannedCombos: mlCache.bannedCombos?.length }, null, 2)}`;
  }

  if (m.includes("güvenlik") || m.includes("saldırı") || m.includes("açık")) {
    const portResult = await runVPSCommand("ss -tlnp | grep -E '8080|8090|22|80|443'").catch(() => "");
    extraContext += `\nAçık portlar:\n${portResult}`;
  }

  const aiResponse = await callClaude(message, sessionHistory, extraContext);
  return { response: aiResponse, command: "chat" };
}

// ── Endpoints ─────────────────────────────────────────────────────────────────

router.get("/context", (_req, res) => {
  try {
    res.json({ ...buildContext(), maturity: computeMaturityStatus(), memory: getMemoryStats() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get("/history", (_req, res) => {
  res.json({ conversations: getRecentConversations(20), stats: getMemoryStats() });
});

router.delete("/history", (_req, res) => {
  clearMemory();
  res.json({ ok: true });
});

router.post("/chat", async (req, res) => {
  const { message, sessionHistory = [] } = req.body as {
    message:        string;
    sessionHistory: { role: string; content: string }[];
  };

  if (!message?.trim()) return res.status(400).json({ error: "Mesaj boş" });

  const { response, command } = await processMessage(message, sessionHistory);

  const ctx = buildContext();
  addConversation([
    { role: "user",      content: message  },
    { role: "assistant", content: response },
  ]);

  return res.json({ response, command, context: ctx });
});

router.get("/files", (_req, res) => {
  try {
    const files = listSourceFiles(SRC_DIR).map(f => relative(SRC_DIR, f));
    res.json({ files, count: files.length });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get("/file", (req, res) => {
  try {
    const { path: filePath, start, end } = req.query as Record<string, string>;
    if (!filePath) return res.status(400).json({ error: "path gerekli" });
    const full = join(SRC_DIR, filePath);
    if (!existsSync(full)) return res.status(404).json({ error: "Dosya bulunamadı" });
    const content = readFileWithLines(full, start ? parseInt(start) : undefined, end ? parseInt(end) : undefined);
    return res.json({ content, path: filePath });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

export default router;
