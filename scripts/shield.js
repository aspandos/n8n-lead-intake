// npm run shield: the personal-data filter (server/shield/server.py, DESIGN-SHIELD.md 4.2) on http://127.0.0.1:8077
// with the system python, until Ctrl+C. Without it every AI lead goes to the rules with filter_down. Extra arguments
// go to server.py (npm run shield -- --port 8078). Stop only a shield you started.
// The flags: -X utf8 reads and writes UTF-8 on every system, -B writes no bytecode into the repo, and -I keeps the
// script's folder, the working folder and PYTHON* variables out of the import path (server.py adds its vendor/
// folder itself), so nothing next to it can stand in for a module.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT } from "./env.js";

export const SHIELD_PORT = 8077;
export const SHIELD_URL = `http://127.0.0.1:${SHIELD_PORT}`;
export const SHIELD_SERVER = join(ROOT, "server", "shield", "server.py");
export const SHIELD_FLAGS = ["-X", "utf8", "-B", "-I"];

/** [command, args] of the service: the system python with the production flags. */
export function shieldCommand(extra = ["--port", String(SHIELD_PORT)]) {
  return ["python", [...SHIELD_FLAGS, SHIELD_SERVER, ...extra]];
}

/** { ok: true, filter } when a shield answers its health call at `url`, else { ok: false }. */
export async function shieldHealth(url = SHIELD_URL, ms = 1000) {
  try {
    const res = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(ms) });
    const body = await res.json();
    return res.ok && body?.v === 1 && /^[0-9a-f]{64}$/.test(body.filter ?? "") ? { ok: true, filter: body.filter } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Starts the service with its log piped through `log`, line by line. Returns { child, ready }: ready resolves to
 * { url, port, filter } once the service listens (after its hash check and warm-up), and rejects with the reason
 * when it exits first or python cannot be found.
 */
export function startShield({ port = SHIELD_PORT, log = (line) => console.error(line) } = {}) {
  const [command, args] = shieldCommand(["--port", String(port)]);
  const child = spawn(command, args, { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const ready = new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let rest = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      rest += chunk;
      let at;
      while ((at = rest.indexOf("\n")) >= 0) {
        const line = rest.slice(0, at).replace(/\r$/, "");
        rest = rest.slice(at + 1);
        log(line);
        const up = /^shield: listening on (http:\/\/127\.0\.0\.1:(\d+)), filter ([0-9a-f]{64})$/.exec(line);
        if (up && !settled) {
          settled = true;
          resolveReady({ url: up[1], port: Number(up[2]), filter: up[3] });
        }
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(err.code === "ENOENT" ? "python was not found on PATH" : err.message));
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(`server.py exited with ${code ?? signal} before it listened`));
    });
  });
  ready.catch(() => {}); // a caller that only watches the child must not get an unhandled rejection
  return { child, ready };
}

function main(extra) {
  const [command, args] = shieldCommand(extra.length ? extra : undefined);
  const where = extra.length ? "" : ` on ${SHIELD_URL}`;
  console.log(`Starting the personal-data filter${where} (${command} ${args.join(" ")}). It is ready when it prints "listening on". Stop it with Ctrl+C.`);
  const child = spawn(command, args, { cwd: ROOT, stdio: "inherit" });
  child.on("error", (err) => {
    console.error(err.code === "ENOENT" ? "shield: python was not found on PATH (Python 3.11 or newer is needed)" : `shield: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  // Ctrl+C reaches the service itself (same console), which then logs "stopped"; kill it only if it is still there.
  process.on("SIGINT", () => setTimeout(() => child.kill(), 2000).unref());
  process.on("SIGTERM", () => child.kill("SIGTERM"));
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) main(process.argv.slice(2));
