import { Server as SocketServer } from "socket.io";
import { Client as SSHClient } from "ssh2";
import type { Server } from "node:http";
import { logger } from "./logger.js";

const TERMINAL_TIMEOUT_MS = 8 * 60 * 60_000; // 8 saat
const KEEPALIVE_INTERVAL  = 30_000;           // 30 saniyede bir keepalive
const MAX_SESSIONS        = 3;

interface TerminalSession {
  id:           string;
  ssh:          SSHClient;
  stream:       any;
  createdAt:    number;
  lastActiveAt: number;
}

const sessions = new Map<string, TerminalSession>();

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastActiveAt > TERMINAL_TIMEOUT_MS) {
      logger.info({ id }, "ssh-terminal: timeout — session kapatıldı");
      session.stream?.close();
      session.ssh.end();
      sessions.delete(id);
    }
  }
}, 60_000);

export function initSSHTerminal(httpServer: Server): void {
  const io = new SocketServer(httpServer, {
    path: "/api/terminal/socket",
    cors: { origin: "*" },
  });

  io.on("connection", (socket) => {
    logger.info({ id: socket.id }, "ssh-terminal: bağlantı");
    let sessionId: string | null = null;

    socket.on("ssh:connect", (data: {
      host: string; port: number; username: string; password: string;
    }) => {
      if (sessions.size >= MAX_SESSIONS) {
        socket.emit("ssh:error", "Maksimum bağlantı sayısına ulaşıldı");
        return;
      }

      const ssh = new SSHClient();
      sessionId = socket.id;

      ssh.on("ready", () => {
        logger.info({ id: sessionId }, "ssh-terminal: SSH bağlandı");
        socket.emit("ssh:connected", { host: data.host });

        ssh.shell({ term: "xterm-256color", cols: 80, rows: 24 }, (err, stream) => {
          if (err) {
            socket.emit("ssh:error", err.message);
            return;
          }

          const session: TerminalSession = {
            id:           sessionId!,
            ssh,
            stream,
            createdAt:    Date.now(),
            lastActiveAt: Date.now(),
          };
          sessions.set(sessionId!, session);

          stream.on("data", (d: Buffer) => {
            session.lastActiveAt = Date.now();
            socket.emit("ssh:data", d.toString("utf-8"));
          });

          stream.stderr.on("data", (d: Buffer) => {
            socket.emit("ssh:data", d.toString("utf-8"));
          });

          stream.on("close", () => {
            socket.emit("ssh:disconnected", "Bağlantı kapandı");
            sessions.delete(sessionId!);
          });

          // Keepalive — her 30 saniyede bir boş veri gönder
          const keepalive = setInterval(() => {
            if (sessions.has(sessionId!)) {
              socket.emit("ssh:keepalive", Date.now());
            } else {
              clearInterval(keepalive);
            }
          }, KEEPALIVE_INTERVAL);
        });
      });

      ssh.on("error", (err) => {
        logger.warn({ err: err.message }, "ssh-terminal: SSH hatası");
        socket.emit("ssh:error", `Bağlantı hatası: ${err.message}`);
      });

      ssh.connect({
        host:         data.host,
        port:         data.port || 22,
        username:     data.username,
        password:     data.password,
        readyTimeout: 10_000,
      });
    });

    socket.on("ssh:input", (data: string) => {
      const session = sessionId ? sessions.get(sessionId) : null;
      if (session?.stream) {
        session.lastActiveAt = Date.now();
        session.stream.write(data);
      }
    });

    socket.on("ssh:resize", (data: { cols: number; rows: number }) => {
      const session = sessionId ? sessions.get(sessionId) : null;
      session?.stream?.setWindow(data.rows, data.cols, 0, 0);
    });

    socket.on("ssh:disconnect", () => {
      const session = sessionId ? sessions.get(sessionId) : null;
      if (session) {
        session.stream?.close();
        session.ssh.end();
        sessions.delete(sessionId!);
      }
      socket.emit("ssh:disconnected", "Bağlantı kapatıldı");
    });

    socket.on("disconnect", () => {
      const session = sessionId ? sessions.get(sessionId) : null;
      if (session) {
        session.stream?.close();
        session.ssh.end();
        sessions.delete(sessionId!);
      }
    });
  });

  logger.info("ssh-terminal: WebSocket başlatıldı (/api/terminal/socket)");
}

export function getTerminalSessions() {
  return Array.from(sessions.values()).map(s => ({
    id:           s.id,
    createdAt:    s.createdAt,
    lastActiveAt: s.lastActiveAt,
    ageMs:        Date.now() - s.createdAt,
  }));
}
