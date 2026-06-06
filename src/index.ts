import http from "http";
import https from "https";
import { readFileSync } from "fs";
import app from "./app";
import { logger } from "./lib/logger";
import { startTelegramBot } from "./lib/telegram-bot";
import { startIpMonitor } from "./lib/ip-monitor";
import { initSSHTerminal } from "./lib/ssh-terminal";

const rawPort = process.env["PORT"];
if (!rawPort) throw new Error("PORT environment variable is required but was not provided.");
const port = Number(rawPort);
if (Number.isNaN(port) || port <= 0) throw new Error(`Invalid PORT value: "${rawPort}"`);

// HTTP sunucu (her zaman açık)
const httpServer = http.createServer(app);
httpServer.listen(port, (err?: Error) => {
  if (err) { logger.error({ err }, "Error listening on port"); process.exit(1); }
  logger.info({ port }, "HTTP server listening");
  initSSHTerminal(httpServer);
  startTelegramBot();
  startIpMonitor();
});

// HTTPS sunucu (SSL_CERT + SSL_KEY env var tanımlıysa otomatik açılır)
const certPath = process.env["SSL_CERT"];
const keyPath  = process.env["SSL_KEY"];
const httpsPort = Number(process.env["HTTPS_PORT"] ?? 443);

if (certPath && keyPath) {
  try {
    const cert = readFileSync(certPath);
    const key  = readFileSync(keyPath);
    https.createServer({ cert, key }, app).listen(httpsPort, (err?: Error) => {
      if (err) { logger.error({ err }, "Error starting HTTPS server"); return; }
      logger.info({ port: httpsPort }, "HTTPS server listening");
    });
  } catch (err) {
    logger.warn({ err }, "SSL certs okunamadı — HTTPS devre dışı");
  }
}
