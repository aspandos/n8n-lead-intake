# n8n lead-intake demo

Aspandiyar Kurman's portfolio demo (they/them): an n8n 2.45.7 lead-intake automation for a Czech company. README.md
explains the flow, the settings and the tests.

## Commands
- `npm start` runs n8n on http://127.0.0.1:5678 with data in ./.n8n. It is ready when the log prints "Editor is now
  accessible" (not /healthz). Stop only an n8n process you started.
- `npm run shield` runs the personal-data filter on http://127.0.0.1:8077 (server/shield/server.py, system `python`
  3.11 or newer; DESIGN-SHIELD.md). `npm start` starts it next to n8n and reuses one already on 8077. The local and
  test builds have the filter on, so without it every AI lead goes to the rules with `filter_down: request_failed`.
  Stop only a filter you started.
- `node scripts/sync-shield.js` copies the filter from ../insurer-assistant-demo/assistant into server/shield/vendor/
  and records the hashes in server/shield/SOURCE.json; review the diff, then build and load. `--check` only compares
  (`npm test` warns on drift, deploy.sh stops). `node scripts/shield-probe.js` (free) lists the test messages the
  filter changes.
- Free local tries of the filter, never written into workflows/ or server/workflows/ (the build refuses):
  `--claude-stub <port>` (Claude posts to a 127.0.0.1 stub without a credential), `--shield-down` (with `--test`:
  the filter address is a closed port), `--shield-local` (with `--public --out test/out/<dir>`: the public variant
  with the filter on; such a build also clears the Sheets IDs). `node scripts/load.js --from test/out/<dir>` loads
  a folder like that, without 4-uklid.json.
- `npm run build` writes workflows/; `npm run build -- --test` writes test/out/workflows/ with the test webhooks on.
- `npm run load` imports and publishes workflows/ (live about 10 s later, no restart); `npm run load:test` builds and
  loads the test variant. Always finish a test session with `npm run load`.
- `node scripts/build.js --public` writes server/workflows/ (the public demo); `node scripts/load.js --public` tries
  it locally, then `node test/public-form.js http://127.0.0.1:5678`. `npm run load` goes back to the normal build
  and unpublishes the public clean-up.
- Public server (server/README.md): `bash server/deploy.sh <ip>` from Git Bash; the site is https://demo.aspandos.com/
  and the old sslip.io name is a 301 to it (`--host-only` changes just the names, `--pages=index.html,…` just those files of server/www). The user approved deploying to
  their Contabo server on 2026-11-02 (its address is in the git-ignored local/server-address.md and is what
  demo.aspandos.com resolves to); `--agree-le-terms` only after their yes to Let's Encrypt's
  terms.
- Offline previews with n8n's own templates, nothing submitted: `node scripts/preview-form-page.mjs` (the public form;
  build `--public` first) and `node scripts/preview-result-page.mjs`, each with `--chrome <chrome.exe>` for PNGs.
  The public pages are black like server/www: src/nodes/form.css styles the form, visitor.css the result page.
- server/www pages have a Czech / English switch (server/www/lang.js; each text twice, lang="cs" and lang="en"). After
  editing a page: `node test/lang-switch.mjs --chrome <chrome.exe>` (both languages, no-JS view, 1440 and 390 px).
  The n8n form and result page stay two-language (n8n's sanitiser strips scripts there).
- Claude vs rules measurement (test/eval/, 5 Nov 2026): 40 made-up messages with hand-checked labels in
  test/eval/messages.json. `node scripts/build.js --test --haiku` (the public demo's model), `node scripts/load.js
  --test`, then `node test/eval/run.js` (billed, about $0.01 for all 40: $0.0087 on 5 Nov, $0.0095 with the filter on 9 Nov; `--rules-only` is free, `--rescore <file>`
  re-scores a saved run after a label change). Writes test/out/eval-report.md. Finish with `npm run load`. The local
  and test builds have the filter on, so start `npm run shield` first. `--set pii` runs test/eval/messages-pii.json
  (20 made-up messages full of details, labels not yet checked by the owner; $0.0052 billed on 9 Nov; reports go to
  test/out/eval-pii-report.*). `--compare <earlier run json>` lists Claude's changes per message (filter touched,
  failed, or not) and exits 1 on a rules change that ARES does not explain. A fresh run never overwrites a saved one.
  `node scripts/shield-probe.js --set pii` measures the filter alone on that set (free, no n8n; 64 of 64 hidden, 63
  under their own kind, on 9 Nov after the gap rules). That set was written knowing the filter. `--set blind`
  (`test/eval/messages-blind.json`, 30 messages by an agent that never saw the filter, with `keep` words that must
  stay visible) measured the filter blind once: 98 of 132 hidden (74 %) on 9 Nov, DESIGN-SHIELD.md "Known gaps".
  Rules were then written for it, so it is no longer blind. `--set blind2` (`test/eval/messages-blind-2.json`,
  written after those rules by another model) measured them: 92 of 126 before, 102 (81 %) after. Rules were written
  for its misses too, and `--set blind3` (`test/eval/messages-blind-3.json`, read only once they were final) measured
  them: 114 of 132 (86 %) before, 118 (89 %) after. Rules were written for its misses as well, and `--set blind4`
  (`test/eval/messages-blind-4.json`, by Opus, read only once they were final) measured them: 109 of 139 (78 %)
  before, 110 (79 %) after. The next round changed the insurer filter itself (a Wikidata first-name list, health and
  personal phrase rows; synced, filter `d77ddc75…`), and `--set blind5` (`test/eval/messages-blind-5.json`, read only
  once it was final) measured it: 119 of 130 (92 %) before, 122 (94 %) after. The insurer filter's round 1b (synced
  11 Nov, filter `5356bad0…`) was measured by `--set blind6` (written by Gemma 4 12B on the PC, which never saw the
  filter): 102 of 125 (82 %) before, 103 after; DESIGN-SHIELD.md "Round six". Rules written after that need a seventh
  set (`filter_samples.py --leads` in the insurer repo writes one for free); never tune a rule on a set and quote that
  set as blind. A change in the vendored
  filter changes its hash, so rebuild the workflows (`npm run build`, plus any test/out build you load) before
  `npm run validate`, and restart the filter service.
- Filter e2e, free, no Claude: `node scripts/build.js --test --claude-stub 8091`, `node scripts/load.js --test`,
  `npm run shield`, then `node test/e2e.js --shield` (it starts test/claude-stub.js on 8091 itself, so that port must
  be free). `--test --claude-stub 8091 --shield-down`, load, then `node test/e2e.js --shield-down` (it listens on
  127.0.0.1:9 as a filter that never answers, so port 9 must be free; about 7 s for that lead; it also sends one lead
  through the real form and checks the filter alert row in odchozi_posta and report-test's count). The public-page try
  with `--shield-local` and `node test/public-form.js --shield` / `--shield-down` is in README "Tests". Finish with
  `npm run load`.
- Canvas of 1-prijem: positions and the grey stage frames come from `intakeLayout()` and `intakeNotes()` in
  scripts/build.js (`INTAKE_STAGES` lists each frame's nodes). validate runs scripts/check-layout.js on every intake
  build and fails on overlaps, a wire through a node or over a note's text, or a node outside its stage's frame.
  server/workflows has the frames since its local rebuild on 3 Dec 2026 (not deployed yet), so its findings fail
  validate too. After moving nodes, prove nothing else
  changed: build before and after with `--out`, then `node scripts/compare-builds.js <before> <after>` (ignores
  positions, notes, time saved and versions.workflow; compares n8n's child run order). A stale
  test/out/workflows-public* folder fails validate, and so deploy.sh, until it is rebuilt or deleted. Editor drags are
  lost on the next `npm run load`. Time saved is a fixed 5 min per run (an estimate), left out of `--test` builds.
- `npm test` (unit), `npm run validate` (static check of all builds), `npm run e2e` (needs load:test). `--ai`
  calls Claude and is billed; `--form` submits the real form, which calls Claude too once a key is in the
  credential. Both only with the user's OK when a key is set.
- Google Sheets copy (README.md, "Kopie do Google Sheets"): the server's two file IDs go only in `PUBLIC_SETTINGS`
  (scripts/build.js), never in `DEFAULTS`. Free local checks, each on a `--test --no-ai` build loaded with
  `node scripts/load.js --test`: `--sheets-fail` then `node test/e2e.js --sheets-fail` (a file that does not exist),
  and `--sheets-local` then `node test/e2e.js --sheets-local` (the owner's two restricted test files,
  `LOCAL_TEST_SHEETS` in scripts/google-gate.js; needs the key in the local "Google Sheets (demo)" credential).
  Finish with `npm run load`.
- Salesforce record (README.md, "Salesforce record"): local build only, one Lead per stored lead without name, e-mail
  or message text (src/logic/salesforce.js, gate in scripts/salesforce-gate.js; the public build has no Salesforce
  node and validate refuses one there). Free local checks on a `--test --no-ai` build loaded with
  `node scripts/load.js --test`: `--salesforce-fail` then `node test/e2e.js --salesforce-fail` (one alert row, no
  Lead), and `--salesforce` then `node test/e2e.js --salesforce` (a real Lead in the owner's Developer Edition org;
  needs the "Salesforce (demo)" OAuth2 credential connected). Connect it from the editor opened at
  http://localhost:5678 (n8n's OAuth redirect goes to localhost, and the login cookie is per host). The user pastes
  the Consumer Key and Secret; never type or print them. Finish with `npm run load`. `node test/salesforce-samples.js`
  on the same `--salesforce` build sends the 11 consented samples of test/leads.json through the real form: 11 Leads
  (2 Hot) for the owner's demo org and its Workato recipe (Workato Free, "Hot lead → úkol v Salesforce": a new Lead
  with Rating Hot and Lead Source Web gets a Task due the next day). Every run adds Leads.

## Rules
- n8n listens on 127.0.0.1 only (scripts/env.js). Never widen that. The filter also listens on 127.0.0.1 only;
  `--container` is for the planned server container and refuses outside one.
- In a filter build, message text never reaches Claude unfiltered: every path into the Claude node passes
  `Skryto?`, and a retry reuses the first request (validate's shield gate and sandbox.test.js check both). Any
  filter failure sorts the lead by the rules and sends nothing to Claude.
- The reply draft never gets a personal detail back; the summary gets back only the kinds in `POLICY`
  (server/shield/server.py). Widening either is the owner's call.
- Never edit server/shield/vendor/ by hand, and never change the insurer filter for this demo's needs: change it in
  the insurer repo (its own tests and eval rules apply), then sync. Rules around it live in server.py (`_extras`,
  `_after_hide`: IDs filed as phones, Czech name forms, missed health phrases, an address past its postcode); each
  may only hide more or move a detail to a kept kind, with a test for what must stay visible.
- `PUBLIC_SETTINGS.shield` stays false until the owner's yes, together with the notice passage of DESIGN-SHIELD.md
  section 7 and a deploy. Phase 2 (the server container) is not built.
- The test webhooks have no authentication, so they stay disabled nodes in the normal build.
- Edit src/logic and src/nodes, never the generated workflows/*.json; rebuild after every change.
- Never type the Anthropic key, Google or Salesforce credentials; the user pastes them into n8n. Never print
  .n8n/.n8n/config.
- Customer-facing text is Czech (formal, gender-neutral) or English; the customer never receives AI text.
- Pushing, a public repo or a site case study needs the user's yes.

## n8n 2.45.7 gotchas
- A Form Trigger rules out a Respond to Webhook node in the same workflow; the test webhook answers with `lastNode`.
- The served form posts `field-0`..`field-4` as multipart; the checkbox group is a JSON array string.
- `import:workflow` keeps the id and unpublishes; `publish:workflow --id` re-publishes. The CLI needs
  `N8N_RUNNERS_BROKER_PORT=5689` while the server runs (load.js sets it).
- `saveDataSuccessExecution: "none"` soft-deletes successful runs; n8n hard-deletes them about an hour later.
- Test mode is `$('Test (JSON)').isExecuted` (safe on the disabled node), never the body's shape: a text body
  would otherwise run the live path.
- After an import into a running n8n, schedule triggers can stay off until n8n restarts (remote-deploy.sh restarts).
- `n8n execute` cannot run Data Table nodes ("module is disabled"); test those through a running n8n.
- The HTTP Request node guesses the charset of an answer and read some UTF-8 JSON as GB18030, so the filter answers
  in ASCII JSON (`\u` escapes).
- In a build without a node, `$("that node")` throws "Referenced node doesn't exist", even for `.isExecuted`. Shared
  node code guards every filter node with `NODE.shield` (nodeCode() in build.js).
- A node's children run topmost first, so moving nodes up or down can change the run order (compare-builds checks
  it). A sticky note with a node's name takes over that node's wires: note names start with "Popis (".
- ARES stopped returning the first "closed firm" of `npm run e2e` (28220056 answers 404 since 9 Nov 2026). The
  sample is 25085638 since 3 Dec 2026 (test/e2e.js, test/salesforce-samples.js); if rules/closed-firm fails with
  `ares not_found != closed`, that firm is gone too and both files need another closed company.
- A Form node in completion mode waits for the browser; `limitWaitTime` (10 min) ends abandoned runs. Its message
  is sanitised HTML that still allows links and images, so visitor.js escapes every value.

## Public server rules
- nginx passes only `/form/poptavka`, `^/form-waiting/[0-9]+(/n8n-execution-status)?$`, `/` and `/soukromi`, plus GET
  `/overeni`, `/overeni.js`, `/overeni-core.js`, `/lang.js` and `/overeni/data/` for the allowlisted names only (`index.json`,
  `day-YYYY-MM-DD.json`, `day-YYYY-MM-DD.json.ots`, `receipts-YYYY-MM-DD.json`), served from /var/lib/demo-overeni
  with a sandbox CSP. Everything else, `/webhook/pecet-dne` included, stays 404. The editor is reached only through
  the SSH tunnel (local port 15678). n8n stays on the server's 127.0.0.1.
- Never print or copy server/.env values (`/opt/demo/.env` on the server) or the root password; the user pastes the
  Anthropic key and creates the owner account through the tunnel.
- Everything stored is deleted within 7 days (privacy notice server/www/soukromi.html); keep any change in line. Two
  exceptions (DESIGN-RECEIPTS.md, section 12): the daily receipt files (day-*.json and their .ots), kept for good;
  and the version history of the two Google Sheets files, which keeps deleted rows while the files exist (the
  owner's call on 2026-11-04: keep it, no monthly file replacement). So no visitor-typed text ever goes into the
  Google copies: the public build leaves out the summary, and fills the IČO cell only for an IČO that ARES found as
  a firm (the field is free text; src/logic/sheets.js sheetRowFor).
- Decision receipts: the host cron job server/overeni/demo-seal.py seals each finished UTC day through
  `pecet-dne`, recomputes it, publishes and stamps it (OpenTimestamps). Stamp only day files or test files on the
  public calendars, never anything holding a lead's text, IČO or IP. Locally: `demo-seal.py --data … --state …
  --no-stamp`, `--check <dir>`, `--sample <dir>`, and `server/overeni/preview.py --data <dir>` for /overeni on
  127.0.0.1:8099; on Windows the real ots client runs through `--ots server/overeni/tests/ots_windows.py` with
  `.venv-ots/Scripts/python.exe`.
