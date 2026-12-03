// npm test: the unit tests (test/unit/, and server/overeni/tests/ when it exists), twice: under TZ=UTC and under
// TZ=Europe/Prague. The server's task runner runs in UTC and the local one in Prague time, so a local-time method in
// the receipt or seal code shows up as a difference here. Node honours both zones on Windows too; the check below
// stops if it ever does not. Each pass also runs the personal-data filter's Python tests (server/shield/tests/,
// stdlib unittest) with the system python: n8n's AI path depends on that service, so a broken one fails npm test.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../scripts/env.js";

const dirs = ["test/unit/", "server/overeni/tests/"].filter((d) => existsSync(join(ROOT, d)));
const SHIELD_TESTS = "server/shield/tests";
for (const [tz, offset] of [["UTC", "0"], ["Europe/Prague", "-60"]]) {
  const env = { ...process.env, TZ: tz };
  const probe = spawnSync(process.execPath, ["-e", "process.stdout.write(String(new Date('2026-01-15T12:00:00Z').getTimezoneOffset()))"], { env, encoding: "utf8" });
  if (probe.stdout !== offset) {
    console.error(`TZ=${tz} was not honoured (offset ${probe.stdout}, expected ${offset})`);
    process.exit(1);
  }
  console.log(`\n=== unit tests with TZ=${tz} ===`);
  const run = spawnSync(process.execPath, ["--test", ...dirs], { env, cwd: ROOT, stdio: "inherit" });
  if (run.status !== 0) process.exit(run.status ?? 1);
  if (existsSync(join(ROOT, SHIELD_TESTS))) {
    console.log(`\n=== personal-data filter tests (python, ${SHIELD_TESTS}) with TZ=${tz} ===`);
    // -B: no __pycache__ in the repo. The tests start server.py themselves with the production flags (-I).
    const py = spawnSync("python", ["-X", "utf8", "-B", "-m", "unittest", "discover", "-s", SHIELD_TESTS], { env, cwd: ROOT, stdio: "inherit" });
    if (py.error) {
      console.error(`could not run python for ${SHIELD_TESTS}: ${py.error.code === "ENOENT" ? "python is not on PATH" : py.error.message}`);
      process.exit(1);
    }
    if (py.status !== 0) process.exit(py.status ?? 1);
  }
}
