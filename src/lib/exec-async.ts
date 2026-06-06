// ── execAsync — promisified child_process.exec ────────────────────────────────
import { exec } from "node:child_process";

export function execAsync(
  cmd: string,
  options: { timeout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: options.timeout ?? 30_000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}
