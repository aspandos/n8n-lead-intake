// The environment every local n8n command runs with: data in ./.n8n (git-ignored), Prague time, no telemetry, and
// reachable from this computer only (n8n's default would listen on every network interface, Wi-Fi included).
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const N8N_BIN = join(ROOT, "node_modules", "n8n", "bin", "n8n");
export const PORT = Number(process.env.N8N_PORT || 5678);
export const HOST = "127.0.0.1";
export const BASE = `http://${HOST}:${PORT}`;

export function n8nEnv(extra = {}) {
  return {
    ...process.env,
    N8N_USER_FOLDER: join(ROOT, ".n8n"),
    N8N_LISTEN_ADDRESS: HOST,
    N8N_PORT: String(PORT),
    // The form has no file field; this caps any upload someone posts to it anyway (MB).
    N8N_FORMDATA_FILE_SIZE_MAX: "1",
    GENERIC_TIMEZONE: "Europe/Prague",
    TZ: "Europe/Prague",
    N8N_DIAGNOSTICS_ENABLED: "false",
    N8N_PERSONALIZATION_ENABLED: "false",
    N8N_VERSION_NOTIFICATIONS_ENABLED: "false",
    N8N_SECURE_COOKIE: "false",
    ...extra,
  };
}
