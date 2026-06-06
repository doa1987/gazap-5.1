import { Router } from "express";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { logger } from "../lib/logger.js";
import { sendAlert } from "../lib/notifier.js";

const execAsync = promisify(exec);
const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE  = path.resolve(__dirname, "..", "..", "..", "..", "..");
const VPS_HOST   = "82.165.180.44";
const CRED_FILE  = path.join(WORKSPACE, "artifacts/api-server/data/.vps_credentials.json");

const router = Router();

// ── Deploy iş durumu ──────────────────────────────────────────────────────────
type DeployStatus = "idle" | "building" | "uploading" | "restarting" | "done" | "error";

interface DeployJob {
  status:      DeployStatus;
  step:        string;
  log:         string[];
  error:       string | null;
  startedAt:   number | null;
  completedAt: number | null;
}

const job: DeployJob = {
  status: "idle", step: "", log: [],
  error: null, startedAt: null, completedAt: null,
};

function addLog(line: string): void {
  job.log.push(line);
  if (job.log.length > 200) job.log.shift();
}

// ── Deploy adımları ───────────────────────────────────────────────────────────
async function runDeploy(): Promise<void> {
  // Önce env var'dan dene, yoksa kalıcı credentials dosyasından oku
  let VPS_PASS = process.env["VPS_PASS"];
  if (!VPS_PASS && existsSync(CRED_FILE)) {
    try {
      const cred = JSON.parse(readFileSync(CRED_FILE, "utf-8")) as { vpsPass?: string };
      VPS_PASS = cred.vpsPass;
    } catch { /* dosya okunamadı, devam */ }
  }
  if (!VPS_PASS) throw new Error("VPS_PASS env değişkeni tanımlı değil");

  // Env'den geldiyse ileriki VPS taraflı deploylar için dosyaya kaydet
  if (process.env["VPS_PASS"]) {
    try {
      mkdirSync(path.join(WORKSPACE, "artifacts/api-server/data"), { recursive: true });
      writeFileSync(CRED_FILE, JSON.stringify({ vpsPass: VPS_PASS }), "utf-8");
    } catch { /* persist edilemedi, devam */ }
  }

  // Adım 1: Build (esbuild + frontend + snapshot)
  job.status = "building";
  job.step   = "Build ediliyor (esbuild + frontend)…";
  addLog("🔨 Build başlıyor…");

  const { stdout: buildOut, stderr: buildErr } = await execAsync(
    `node artifacts/api-server/build.mjs`,
    {
      cwd:     WORKSPACE,
      timeout: 180_000,
      env:     { ...process.env, PORT: "8080", BASE_PATH: "/", NODE_ENV: "production" },
    },
  );
  for (const l of (buildOut + buildErr).split("\n").filter(l => l.trim())) addLog(l);
  addLog("✅ Build tamamlandı");

  // Adım 2: Paket oluştur (credentials dosyası varsa dahil et)
  job.step = "Arşiv oluşturuluyor…";
  addLog("📦 tar arşivi oluşturuluyor…");
  const credExists = existsSync(CRED_FILE);
  await execAsync(
    `tar czf /tmp/api-deploy.tar.gz dist/ public/ package.json${credExists ? " data/.vps_credentials.json" : ""}`,
    { cwd: path.join(WORKSPACE, "artifacts/api-server"), timeout: 30_000 },
  );
  addLog("✅ Arşiv hazır");

  // Adım 3: SCP ile VPS'e yükle
  job.status = "uploading";
  job.step   = "VPS'e yükleniyor…";
  addLog(`📡 SCP → root@${VPS_HOST}…`);
  await execAsync(
    `sshpass -p '${VPS_PASS}' scp -o StrictHostKeyChecking=no /tmp/api-deploy.tar.gz root@${VPS_HOST}:/tmp/api-deploy.tar.gz`,
    { timeout: 60_000 },
  );
  addLog("✅ Dosya VPS'e yüklendi");

  // Adım 4: VPS'te aç + pm2 yeniden başlat
  job.status = "restarting";
  job.step   = "pm2 yeniden başlatılıyor…";
  addLog("🔄 VPS'te tar aç + pm2 restart…");
  const { stdout: sshOut } = await execAsync(
    `sshpass -p '${VPS_PASS}' ssh -o StrictHostKeyChecking=no root@${VPS_HOST} "cd /root/artifacts/api-server && tar xzf /tmp/api-deploy.tar.gz && pm2 restart api-server"`,
    { timeout: 60_000 },
  );
  for (const l of sshOut.split("\n").filter(l => l.trim())) addLog(l);
  addLog("✅ VPS yeniden başlatıldı");
}

// ── POST /api/admin/deploy ─────────────────────────────────────────────────
router.post("/admin/deploy", (req, res) => {
  if (job.status === "building" || job.status === "uploading" || job.status === "restarting") {
    res.status(409).json({ error: "Deploy zaten devam ediyor", status: job.status });
    return;
  }

  job.status      = "building";
  job.step        = "Başlatılıyor…";
  job.log         = [];
  job.error       = null;
  job.startedAt   = Date.now();
  job.completedAt = null;

  res.json({ ok: true, message: "Deploy başlatıldı" });

  void runDeploy()
    .then(async () => {
      job.status      = "done";
      job.step        = "Tamamlandı ✅";
      job.completedAt = Date.now();
      logger.info("Admin deploy: VPS deploy başarılı");
      await sendAlert("🚀 VPS Deploy Başarılı", "Build + upload + pm2 restart tamamlandı").catch(() => {});
    })
    .catch(async (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      job.status      = "error";
      job.step        = "Hata ❌";
      job.error       = msg;
      job.completedAt = Date.now();
      addLog(`❌ Hata: ${msg}`);
      logger.error({ err }, "Admin deploy: hata");
      await sendAlert("❌ VPS Deploy Hatası", msg).catch(() => {});
    });
});

// ── GET /api/admin/deploy/status ──────────────────────────────────────────
router.get("/admin/deploy/status", (_req, res) => {
  res.json(job);
});

export default router;
