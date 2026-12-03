// npm start: runs the local n8n (editor and webhooks on http://localhost:5678) and the personal-data filter
// (http://127.0.0.1:8077, scripts/shield.js) until Ctrl+C, and stops both together. If the filter cannot start, n8n
// runs anyway and every AI lead goes to the rules with filter_down. A filter that already answers on 8077 (npm run
// shield in another terminal) is used as it is and left running.
import { spawn } from "node:child_process";
import { N8N_BIN, n8nEnv, BASE } from "./env.js";
import { SHIELD_URL, shieldHealth, startShield } from "./shield.js";

const DOWN = "start: without the personal-data filter every AI lead goes to the rules with filter_down (n8n runs anyway). Fix it and run npm run shield in another terminal.";
let stopping = false;
let shield = null; // only a filter this script started; one that was already running is left alone

console.log(`Starting n8n on ${BASE} (data in ./.n8n). The editor is ready when n8n prints "Editor is now accessible".`);
const child = spawn(process.execPath, [N8N_BIN, "start"], { env: n8nEnv(), stdio: "inherit" });
child.on("exit", (code) => {
  stopping = true;
  shield?.kill();
  process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopping = true;
    shield?.kill();
    child.kill(sig);
  });
}

const running = await shieldHealth();
if (running.ok) {
  console.log(`start: a personal-data filter already answers on ${SHIELD_URL} (filter ${running.filter.slice(0, 12)}); using it and leaving it running.`);
} else {
  const started = startShield();
  shield = started.child;
  let up = false;
  started.ready.then(
    (info) => {
      up = true;
      console.log(`start: personal-data filter ready on ${info.url}`);
    },
    (err) => {
      if (stopping) return;
      console.error(`start: the personal-data filter did not start: ${err.message}.`);
      console.error(DOWN);
    },
  );
  shield.on("exit", (code, signal) => {
    if (up && !stopping) {
      console.error(`start: the personal-data filter stopped (${code ?? signal}).`);
      console.error(DOWN);
    }
  });
}
