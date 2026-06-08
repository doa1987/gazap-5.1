import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { rm, readFile, writeFile, mkdir, copyFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";

// Plugins (e.g. 'esbuild-plugin-pino') may use `require` to resolve dependencies
globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });

  await esbuild({
    entryPoints: [path.resolve(artifactDir, "src/index.ts")],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    // Some packages may not be bundleable, so we externalize them, we can add more here as needed.
    // Some of the packages below may not be imported or installed, but we're adding them in case they are in the future.
    // Examples of unbundleable packages:
    // - uses native modules and loads them dynamically (e.g. sharp)
    // - use path traversal to read files (e.g. @google-cloud/secret-manager loads sibling .proto files)
    external: [
      "*.node",
      "sharp",
      "better-sqlite3",
      "sqlite3",
      "canvas",
      "bcrypt",
      "argon2",
      "fsevents",
      "re2",
      "farmhash",
      "xxhash-addon",
      "bufferutil",
      "utf-8-validate",
      "ssh2",
      "cpu-features",
      "dtrace-provider",
      "isolated-vm",
      "lightningcss",
      "pg-native",
      "oracledb",
      "mongodb-client-encryption",
      "nodemailer",
      "handlebars",
      "knex",
      "typeorm",
      "protobufjs",
      "onnxruntime-node",
      "@tensorflow/*",
      "@prisma/client",
      "@mikro-orm/*",
      "@grpc/*",
      "@swc/*",
      "@aws-sdk/*",
      "@azure/*",
      "@opentelemetry/*",
      "@google-cloud/*",
      "@google/*",
      "googleapis",
      "firebase-admin",
      "@parcel/watcher",
      "@sentry/profiling-node",
      "@tree-sitter/*",
      "aws-sdk",
      "classic-level",
      "dd-trace",
      "ffi-napi",
      "grpc",
      "hiredis",
      "kerberos",
      "leveldown",
      "miniflare",
      "mysql2",
      "newrelic",
      "odbc",
      "piscina",
      "realm",
      "ref-napi",
      "rocksdb",
      "sass-embedded",
      "sequelize",
      "serialport",
      "snappy",
      "tinypool",
      "usb",
      "workerd",
      "wrangler",
      "zeromq",
      "zeromq-prebuilt",
      "grammy",
      "playwright",
      "puppeteer",
      "puppeteer-core",
      "electron",
    ],
    sourcemap: "linked",
    plugins: [
      // pino relies on workers to handle logging, instead of externalizing it we use a plugin to handle it
      esbuildPluginPino({ transports: ["pino-pretty"] })
    ],
    // Make sure packages that are cjs only (e.g. express) but are bundled continue to work in our esm output file
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });
}

// ── Kaynak kodu snapshot'ı ─────────────────────────────────────────────────
async function snapshotSources() {
  const srcDir  = path.resolve(artifactDir, "src");
  const dataDir = path.resolve(artifactDir, "data");
  const outFile = path.resolve(dataDir, "source-snapshot.json");

  if (!existsSync(dataDir)) await mkdir(dataDir, { recursive: true });

  const KEY_FILES = [
    "lib/autotrade-engine.ts",
    "lib/strategy-engine.ts",
    "lib/adaptiveFilterEngine.ts",
    "lib/analytics-engine.ts",
    "lib/auto-tuning-engine.ts",
    "lib/market-regime-engine.ts",
    "lib/decision-engine.ts",
    "lib/breadth-engine.ts",
    "lib/volatility-engine.ts",
    "lib/correlation-engine.ts",
    "lib/telegram-bot.ts",
    "lib/notifier.ts",
    "routes/autotrade.ts",
    "routes/trading.ts",
    "app.ts",
    "index.ts",
  ];

  const snapshot = {};
  for (const rel of KEY_FILES) {
    const full = path.resolve(srcDir, rel);
    try {
      snapshot[rel] = await readFile(full, "utf8");
    } catch {
      snapshot[rel] = "// dosya okunamadı";
    }
  }
  snapshot["_builtAt"] = new Date().toISOString();
  await writeFile(outFile, JSON.stringify(snapshot, null, 2), "utf8");
  console.log(`📦 Kaynak snapshot: ${Object.keys(snapshot).length - 1} dosya → data/source-snapshot.json`);
}

// ── Frontend statik dosyalarını kopyala ────────────────────────────────────
async function copyFrontend() {
  const frontendRoot = path.resolve(artifactDir, "../trading-dashboard");
  const frontendDist = path.resolve(frontendRoot, "dist/public");
  const publicDir    = path.resolve(artifactDir, "public");
  const assetsDir    = path.resolve(publicDir, "assets");

  // Vite frontend'ini her zaman yeniden derle
  console.log("🏗️  Frontend build ediliyor…");
  const { execSync } = await import("child_process");
  try {
    execSync("npm --prefix /root/artifacts/trading-dashboard run build", {
      cwd: path.resolve(artifactDir, "../../"),
      env: { ...process.env, PORT: process.env.PORT ?? "3000", BASE_PATH: "/trading-dashboard/" },
      stdio: "inherit",
    });
  } catch {
    console.warn("⚠️  Frontend build başarısız — mevcut dist kullanılacak");
  }

  if (!existsSync(frontendDist)) {
    console.log("⚠️  Frontend dist bulunamadı, atlıyorum:", frontendDist);
    return;
  }

  await mkdir(assetsDir, { recursive: true });

  // index.html
  await copyFile(
    path.resolve(frontendDist, "index.html"),
    path.resolve(publicDir, "index.html"),
  );

  // assets/
  await cp(
    path.resolve(frontendDist, "assets"),
    assetsDir,
    { recursive: true },
  );

  console.log("🎨 Frontend kopyalandı → public/");
}

buildAll()
  .then(() => copyFrontend())
  .then(() => snapshotSources())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
