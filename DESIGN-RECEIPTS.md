# Decision receipts with a daily Bitcoin anchor

Design for the lead-intake demo, written 4 Nov 2026 and built since; sections 8, 10 to 12, 17, 20 and 23 (and quoted
page strings elsewhere) were brought in line with the code on 4 Nov 2026, after the /overeni plain-words pass and
the Google Sheets copy. This document
does not record whether it is deployed. Background and risks: the author's research report of 4 Nov 2026 (not in
this repository), section "1. AI decision receipts".

Reviewed the same day against node_modules (n8n 2.45.7), server/, the opentimestamps-client 0.7.2 source and PyPI.
The corrections are applied below; what is still a judgement call is listed in section 21 (items 4 to 9).

The owner's fixed decisions: OpenTimestamps (Bitcoin) is the only anchor (no FreeTSA, no ICP, no paid stamp).
Receipts live 7 days like everything else; the per-day files are kept for good. Nothing personal is published
anywhere: no message text, no IČO, no firm name (a sole trader's firm name is a person's name), no IP address, no
per-lead text hash. The public parts are a verify page `/overeni` (Czech with English) and a "Rozhodnutí / Decision"
box on the visitor's result page.

## 1. In short

- Every run that stores a lead also writes one receipt row to a new Data Table, `uctenky`: receipt number, UTC
  time, Claude or rules (and why the rules took over), model id, whether the server-side fallback model answered,
  category, priority, validation flags, ARES found yes/no, prompt version, workflow version. No hash is computed live.
- Every hour a host cron job (`demo-seal`, Python, its own system user) asks n8n to seal each finished UTC day that
  has no day file yet. n8n's seal webhook sorts and chains that day's receipts with SHA-256 and computes the day's
  root over a header that includes the previous day's root. The cron job recomputes everything in Python, then
  publishes `receipts-<date>.json` (trimmed hourly, nothing older than 7 days) and `day-<date>.json` (kept for good)
  in `/var/lib/demo-overeni/`, which nginx serves under `/overeni/data/`.
- The same job stamps each new day file with OpenTimestamps (`ots stamp`) and runs `ots upgrade` every hour until a
  Bitcoin attestation arrives (usually a few hours), then checks the attested block's Merkle root against two public
  block explorers.
- `/overeni` recomputes in the browser the chain of every day root and the receipt chains of the last 7 days, shows
  each day's anchor state with links to the day file and its `.ots`, and has a tamper test.
- The result page gets the "Rozhodnutí / Decision" box; the privacy notice gets one item and one sentence (CS, EN),
  plus a paragraph on the page's opt-in memory of day codes (section 11).

```
visitor ─▶ form ─▶ … ─▶ Ulož poptávku ─▶ Účtenka ─▶ Zapiš účtenku (Data Table uctenky) ─▶ … ─▶ result page with the box

host cron, hourly at :40 ── POST 127.0.0.1:5678/webhook/pecet-dne {date, prev_root} ──▶ n8n "Poptávky 5: pečeť dne"
     │◀──────────────── receipts + entry hashes + exact day-file text ─────────────────────┘
     ├─ recompute in Python; write receipts-D.json, then day-D.json (create-only)
     ├─ ots stamp day-D.json (public calendars); ots upgrade hourly until Bitcoin block N; check N on 2 explorers
     ├─ drop receipts older than 7 days from the receipts files; rewrite index.json
     ▼
/var/lib/demo-overeni ─▶ nginx /overeni/data/* ─▶ /overeni (overeni.js checks it all in the browser)
```

## 2. Changes to the starting architecture, with reasons

1. **The cron job drives the seal and owns the files; n8n computes and never touches the disk.** The starting point
   was a scheduled n8n workflow writing the files. Reasons, all checked in node_modules (section 3):
   - n8n 2.45.7's Read/Write Files from Disk node can only read and write. It cannot delete, and the 7-day trim of
     the receipts files needs deletion. Execute Command is excluded on the server and should stay excluded.
   - The public server excludes `n8n-nodes-base.readWriteFile` on purpose (server/n8n.env: "none of the nodes that
     run commands or touch the file system"). Turning it back on with a writable folder that nginx serves would let
     anyone with editor access put files on the demo's own origin.
   - The write operation truncates and rewrites the target in place (`O_TRUNC`, no temporary file and rename). nginx
     or `ots stamp` could read half a file, and nothing guarantees that a day file is never rewritten once stamped.
   - The cron job has to run after the seal anyway, for stamping. One scheduler removes the timing coupling between
     two clocks, retries every hour, catches up after downtime in the same loop, and avoids the known gotcha that
     schedule triggers can stay off after an import until n8n restarts.
   n8n still does the part the demo is about: it holds the receipts, validates them and computes the chain.
2. **Day boundary: UTC days**, sealed at the first hourly run at least 30 minutes after 00:00 UTC (section 6.1).
3. **Receipt time and number come from the Data Table itself** (`createdAt` and `id`), not from a Code node clock.
   SQLite stamps `createdAt` inside the insert statement (UTC, milliseconds), so the day a receipt belongs to is fixed
   at the moment it lands. A late receipt would need an insert to stall for more than 30 minutes (section 6.4).
4. **SHA-256 in n8n is a pure-JS module** (`src/logic/sha256.js`), not `require("crypto")`. Code nodes get no
   crypto by default, and the server's external task runner takes its module allowlist from the `n8nio/runners`
   image's launcher config, which is not in node_modules and was not verified. About 60 lines of FIPS 180-4,
   tested against node:crypto, run the same in the unit tests, the local internal runner and the server's runner,
   and the runner's module allowlist stays empty.
5. **Receipts files are trimmed per receipt every hour** (with a `start_hash`) instead of being deleted whole. Every
   receipt then leaves within 7 days plus at most an hour, like the Data Table clean-up (both count 168 hours, not
   7 calendar days in Prague time, section 12), and the page can still check 7 days' chains. Deleting a whole file when its first receipt turns 7 days old would leave 6
   checkable days; deleting it when its last receipt turns 7 days old would keep some receipts 8 days.
6. **No Claude request ID in the receipt** (the report listed one). It points into Anthropic's logs, which hold the
   message text, and no visitor can check it.
7. **The cron job recomputes every hash before publishing.** A day file and its Bitcoin anchor are permanent, so a
   bug that publishes a root nobody can recompute would be permanent too. The webhook therefore returns the raw rows
   as well, and the cron job derives every receipt from them itself, so a wrong row-to-receipt mapping or a wrong
   `invalid` count is caught too, not only a wrong hash. This also gives a command-line verifier
   (`demo-seal --check <dir>`).
8. **A bad row never stops the seal.** A row that fails validation is left out of the chain and counted in the day
   header (`invalid`), so the omission is itself sealed and shown on the page; otherwise one bad row would stall
   every later day on an unattended server.

## 3. What n8n 2.45.7 can and cannot do here (read in node_modules)

| Question | Finding | Source |
|---|---|---|
| Write files | Read/Write Files from Disk has the operations `read` and `write` only. Write opens `O_WRONLY\|O_CREAT\|O_TRUNC` (or `O_APPEND` with the Append option) and writes in place. | `n8n-nodes-base/dist/nodes/Files/ReadWriteFile/ReadWriteFile.node.js`, `actions/write.operation.js` |
| Delete files | No node outside the excluded ones deletes a local file. | same |
| Where files may go | `N8N_RESTRICT_FILE_ACCESS_TO` (`;`-separated), default `~/.n8n-files`; n8n's own folder is blocked unless `N8N_BLOCK_FILE_ACCESS_TO_N8N_FILES=false`; any symlinked path component is refused. | `@n8n/config/dist/configs/security.config.js`; `n8n-core/dist/execution-engine/node-execution-context/utils/file-system-helper-functions.js` |
| On the server | `readWriteFile` is in `NODES_EXCLUDE`, the restricted path is `/home/node/.n8n-files`, and no volume is mounted there. | `server/n8n.env`, `server/docker-compose.yml` |
| crypto in Code nodes | The vm context gets `Buffer`, timers, `btoa`/`atob`, `TextEncoder`/`TextDecoder` (and streams), `FormData`; no `crypto` global. `require` works only for modules listed in `NODE_FUNCTION_ALLOW_BUILTIN` (default empty). | `@n8n/task-runner/dist/js-task-runner/js-task-runner.js` (`getNativeVariables`, `buildContext`), `require-resolver.js`, `config/js-runner-config.js` |
| The Code node sandbox | Before the node's code runs, the runner replaces `Object.getPrototypeOf` and `Reflect.getPrototypeOf` with `() => ({})`, `Object.defineProperty(ies)` with no-ops, and freezes the built-in constructors. The input items are built outside the vm context, so `instanceof Object` or `instanceof Array` is false for them. The canonical serialisation (`canonical` in `src/logic/receipts.js`) must use only `Array.isArray`, `typeof`, `Number.isSafeInteger` and `Object.keys`; a plain-object check through the prototype throws on every object there and nowhere in the unit tests. The runner also starts with `--disallow-code-generation-from-strings`. | `js-task-runner.js` (`createVmExecutableCode`); `n8n/dist/task-runners/task-runner-process-js.js` |
| Time zone in Code nodes | The internal runner (local `npm start`) is given `GENERIC_TIMEZONE` but not `TZ`, so on Windows it runs in the PC's zone (Prague); the server's runners container sets no `TZ` (UTC, assumed for the image). `getHours`, `setDate`, `toLocaleDateString` without `timeZone` and `$today` therefore differ between the local test and the server. | `task-runner-process-js.js` (`getProcessEnvVars`); `server/docker-compose.yml` |
| Passing that allowlist | The internal runner (local `npm start`) copies `NODE_FUNCTION_ALLOW_BUILTIN` from n8n's environment. The server's external runner is started by the runners image's own launcher; its env rules live in the image. Not verified. | `n8n/dist/task-runners/task-runner-process-js.js` (`getProcessEnvVars`) |
| Receipt number | A Data Table's `id` is `integer PRIMARY KEY` without `AUTOINCREMENT` on SQLite (generation strategy "identity"), so ids grow by one but restart at 1 whenever the table is empty: after a backup restore, and also after any 7 days without a stored message, because the hourly clean-up then deletes every row. | `n8n/dist/modules/data-table/data-table-ddl.service.js`; `@n8n/typeorm/dist/driver/sqlite-abstract/AbstractSqliteQueryRunner.js` |
| Receipt time | `createdAt` defaults to `STRFTIME('%Y-%m-%d %H:%M:%f', 'NOW')` (UTC, ms) and is returned as an ISO string. | `@n8n/db/dist/migrations/dsl/table.js`, `column.js`; `data-table/utils/sql-utils.js` |
| Insert returns the row | Insert without "Optimize Bulk" returns the inserted rows with `id` and `createdAt` (SQLite: insert, then select by id, in one transaction). | `DataTable/actions/row/insert.operation.js`; `data-table/data-table-rows.repository.js` (`insertRows`) |
| Reading one day | Get filters on `createdAt` (`gte`, `lt`), has Return All and an optional Order By; dates come out as ISO strings from node version 1.1 on (`shouldConvertDates`). | `DataTable/actions/row/get.operation.js`, `common/selectMany.js` |
| Two conditions | `matchType` defaults to **Any Condition**: `gte from` OR `lt to` matches every row. The seal must set `allConditions`, as `Volání AI dnes` and the clean-up already do. With "always output data", an empty result is one item `{}` (`tables-test` already filters it out with `r.prijato`). | `common/selectMany.js` (`getSelectFields`, default `ANY_CONDITION`) |
| Filter values | For a date column the node turns the value into a Date with `new Date(value)` in n8n's main process, which runs with `TZ=Europe/Prague` locally and on the server; TypeORM then binds it as `YYYY-MM-DD HH:MM:SS.mmm` UTC, the stored format. A value without `Z` is read as Prague time, one or two hours off. | `DataTable/common/utils.js` (`buildGetManyFilter`); `@n8n/typeorm/dist/driver/sqlite-abstract/AbstractSqliteDriver.js` (`escapeQueryWithParameters`), `util/DateUtils.js` |
| Existing tables | "Reuse Existing Tables" returns a table of that name without comparing its columns: a `uctenky` first created with the current all-string `tableCreate` helper keeps string columns for good. | `DataTable/actions/table/create.operation.js` |
| Column types | boolean, date, number, string; booleans are normalised on read. | `DataTable/actions/table/create.operation.js`; `sql-utils.js` (`normalizeRows`) |
| Answer codes | Respond to Webhook 1.4 has `options.responseCode` (100 to 599). | `RespondToWebhook/RespondToWebhook.node.js` |
| Code node time limit | 300 s per task by default (`N8N_RUNNERS_TASK_TIMEOUT`). | `@n8n/config/dist/configs/runners.config.js` |

Result: `server/n8n.env` and `server/docker-compose.yml` do not change.

## 4. Data contract

This section is the interface between the two implementers. The n8n side, the cron job and the browser verifier
must produce the same bytes; `test/fixtures/receipts/vectors.json` (section 4.9) pins them.

### 4.1 Data Table `uctenky`

Created by `POST /webhook/setup-tables` (create if not exists) in every build. The keys are the public JSON keys,
so no mapping layer can drift. Every value comes from a fixed set or from a build-time hash; nothing the visitor or
the AI typed can reach a receipt.

| Column | Type | Value |
|---|---|---|
| `v` | number | `1` (receipt format) |
| `path` | string | `claude` or `rules` |
| `reason` | string | `""` on the Claude path; a code from 4.3 on the rules path |
| `model` | string | the answering model's id on the Claude path (`""` on rules); anything outside `^[a-z0-9][a-z0-9.-]{0,63}$` is stored as `unknown` |
| `fallback` | boolean | the API's server-side fallback model answered (Claude path only; always false in the public build, Haiku has none) |
| `category` | string | `poptavka`, `reklamace`, `dotaz` or `spam` |
| `priority` | string | `vysoka`, `stredni` or `nizka` |
| `checks` | string | validation flags from the allowlist `ico_invalid`, `ico_missing`, `message_empty`, `message_truncated`, `name_missing`, sorted, comma-joined; `""` when none |
| `ares_found` | boolean | ARES returned a record for the IČO (status `found` or `closed`) |
| `prompt` | string | the prompt version (64 hex) when at least one Messages API request was sent in this run, else `""` |
| `workflow` | string | the workflow version (64 hex) |

Plus n8n's system columns `id`, `createdAt`, `updatedAt`. `receiptRow()` (section 5) maps anything unexpected to an
allowed value, so a strange API answer can never produce a row the seal has to reject.

`id` is the receipt number `n`. It is unique only while the table holds rows: the column is SQLite's
`integer PRIMARY KEY` without AUTOINCREMENT (n8n's `data-table-ddl.service.js` and the TypeORM SQLite driver), so an
empty table (after a backup restore, or after 7 days without a stored message and the clean-up) starts again at 1.
A receipt is therefore named by its UTC date and number, and the box and the page show its time to the second.
`createIfNotExists` never compares columns: a `uctenky` table left from an earlier build with other column types
stays as it is, and every row would then fail 4.2 (section 17 asserts `invalid` 0 for that reason).

### 4.2 Receipt v1 (public)

The seal turns each row into exactly these 13 keys:

| Key | From | Rule |
|---|---|---|
| `ares_found` | `ares_found` | boolean |
| `category` | `category` | enum as above |
| `checks` | `checks`, split on `,` | array of allowlisted codes, ascending, unique; `[]` when none |
| `fallback` | `fallback` | boolean; `false` when `path` is `rules` |
| `model` | `model` | `""` when `path` is `rules`; else the pattern above or `unknown` |
| `n` | `id` | integer, 1 to 2^53 − 1 |
| `path` | `path` | `claude` or `rules` |
| `priority` | `priority` | enum as above |
| `prompt` | `prompt` | `""` or `^[0-9a-f]{64}$` |
| `reason` | `reason` | `""` if and only if `path` is `claude`; else a code from 4.3 |
| `t` | `createdAt` | `new Date(createdAt).toISOString()`: `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, and its first 10 characters are the sealed day |
| `v` | `v` | `1` |
| `workflow` | `workflow` | `^[0-9a-f]{64}$` |

Null in a string column reads as `""`. Before any rule is applied, the rows the webhook read are split by the UTC day of
`createdAt`: day D is sealed, day D − 1 only gives `previous_day_rows`, and a row of any other day means the read
itself was wrong (a filter bug, for example "Any Condition"): the webhook answers 500 and nothing is sealed. Such a
row is never counted as `invalid`, which is permanent. A row of day D that breaks any rule is left out of the chain
and counted in the day header's `invalid`; the cron job logs its `id`. Order within a day: `t` ascending, then `n`
ascending. A receipt also needs `prompt` to be non-empty exactly when `path` is `claude` or `reason` is not one of
`ai_off`, `daily_cap` and `filter_down` (`UNSENT_REASONS`, section 4.3).

### 4.3 Reason codes (the rules took over)

Both implementers copy this table: the n8n side for the result box, the server side for `/overeni`.

| Code | When | CS | EN |
|---|---|---|---|
| `ai_off` | the AI step is off (`aiEnabled: false`) | AI je vypnutá | AI is switched off |
| `daily_cap` | the daily cap was reached (flag `ai_daily_cap`) | denní limit volání AI je vyčerpaný | the daily AI limit is used up |
| `request_failed` | network error or timeout after the retries (the error text is dropped) | spojení s AI selhalo | the connection to the AI failed |
| `http_NNN` | HTTP status NNN after the retries, e.g. `http_401` with no key, `http_529` overloaded | chyba služby AI (HTTP NNN) | AI service error (HTTP NNN) |
| `refusal` | the model declined | AI odpověď odmítla | the AI declined to answer |
| `stop_max_tokens` | cut off at `max_tokens` | odpověď AI byla příliš dlouhá | the AI's answer was too long |
| `stop_other` | any other stop reason | odpověď AI nebyla dokončená | the AI's answer was not finished |
| `bad_json` | the answer did not fit the schema | odpověď AI neměla správný tvar | the AI's answer had the wrong shape |
| `filter_down` | the personal-data filter failed, so no request to Claude was sent (DESIGN-SHIELD.md 4.6): it did not answer (`request_failed`), answered with an HTTP status other than 200 (`http_NNN`, e.g. `http_422` for too many details), in the wrong shape (`bad_answer`) or with another filter version (`version`), or a detail it held was still in the hidden text (`leak_check`) | filtr osobních údajů neodpověděl | the personal-data filter did not answer |
| `other` | anything else | jiná chyba AI | another AI error |

Mapping from `finishLead()`'s result (`src/logic/receipt.js`, `reasonCode(ai, flags)`): Claude answered → `""`;
`ai.reason` starts with `filter_down` → `filter_down`; flags contain `ai_daily_cap` → `daily_cap`; `ai.reason` empty
or `ai_off` → `ai_off`; starts with `request_failed` → `request_failed`; matches `^http_([1-5]\d\d)\b` → `http_` plus
the three digits; starts with `refusal` → `refusal`; `stop_max_tokens` → itself; other `stop_*` → `stop_other`;
`bad_json` → itself; else `other`. Raw reasons such as `request_failed: <error message>`, `refusal <category>` or
`filter_down: <code>` never reach a receipt.

`ai_off`, `daily_cap` and `filter_down` are the reasons of a run that sent no Messages API request, so their receipts
carry `prompt: ""` (`UNSENT_REASONS` in `src/logic/receipts.js`); every other reason needs the prompt version.
`filter_down` was added on 9 Nov 2026 with the personal-data filter. Codes are only ever added, so every receipt
sealed before stays valid; the verifier, `demo-seal.py` and the workflows deploy together, so the server never meets
the new code before it can check it.

### 4.4 Canonical serialisation C(x)

- Objects: keys sorted by code point (all keys are ASCII), written `{"k":v,...}` with no spaces. Arrays keep their
  order, `[a,b]`. Strings: printable ASCII 0x20 to 0x7E except `"` and `\`, so no escape is ever needed. Integers:
  0 to 2^53 − 1 in plain decimal. `true`, `false`. Anything else (null, `undefined`, floats, NaN, other characters,
  keys outside printable ASCII) makes C throw. `undefined` matters: `JSON.stringify` silently drops such a key.
- The output is ASCII, so its UTF-8 bytes are its characters.
- Type checks that work in all three places: JavaScript uses `typeof`, `Array.isArray`, `Number.isSafeInteger` and
  `Object.keys` only, never `instanceof` or a prototype check (the n8n sandbox breaks both, section 3). Python uses
  `type(x) is bool`, `type(x) is int` and `type(x) is str`: `isinstance(True, int)` is true, and `json.loads` accepts
  `NaN` and `Infinity`. A JavaScript `new Date("2026-02-30")` is 2 March, so a date is valid only if it survives the
  round trip `new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d` (Python: `date.fromisoformat`).
- For these types C gives the same bytes as RFC 8785 (JCS), as JavaScript `JSON.stringify` with keys inserted in
  sorted order, and as Python `json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
- C is applied to receipts and day headers only. The receipts files and `index.json` are ordinary JSON in any layout;
  a verifier parses them and applies C to the parsed objects.

### 4.5 Hashes, chain and day file

`H(s)` is the lowercase hex SHA-256 of the UTF-8 bytes of `s`.

- **Entry hash:** `entry_hash(i) = H("uctenka/1\n" + prev(i) + "\n" + C(receipt(i)))`, where `prev(1)` is the day's
  `prev_root` and `prev(i+1) = entry_hash(i)`.
- **Day header:** `{"v":1, "date", "count", "invalid", "prev_root", "head", "paths": {"claude", "rules"},
  "versions": {"prompt": [...], "workflow": [...]}}`. `count` is the number of chained receipts; `invalid` the rows
  left out; `head` the last entry hash, or `prev_root` when `count` is 0; `paths` counts per path; `versions` the
  distinct non-empty prompt and workflow versions of the chained receipts, each sorted ascending.
- **Root:** `root = H("den/1\n" + C(header))`.
- **Day file bytes:** exactly `C(header with "root" added) + "\n"`. These bytes are what OpenTimestamps stamps, so the
  file is written once and never reformatted.
- **Genesis:** the first sealed day has `prev_root` = 64 zeros. Every later day's `prev_root` is the previous
  calendar day's root; days are never skipped, so an empty day still gets a day file.
- The `uctenka/1` and `den/1` prefixes keep a receipt hash and a day root from ever being mistaken for each other.

### 4.6 `receipts-<date>.json`

```json
{
  "v": 1,
  "date": "2026-11-04",
  "prev_root": "<64 hex: the day's prev_root>",
  "start_hash": "<64 hex: prev_root, or the entry hash of the last receipt already dropped>",
  "dropped": 0,
  "receipts": [
    { "receipt": { "...the 13 keys of 4.2...": "" }, "entry_hash": "<64 hex>" }
  ]
}
```

Written only for days with `count > 0`, and already trimmed when it is first written (a day sealed late may hold
receipts that are past 7 days at once). Every hour the cron job drops receipts whose `t` is more than 168 hours old:
`start_hash` becomes the entry hash of the last receipt dropped, `dropped` grows, and the file goes once no receipt
is left. A verifier checks that `prev_root` equals the day file's, that `start_hash` equals `prev_root` when
`dropped` is 0, starts the chain from `start_hash` and checks `dropped + receipts.length == count` and the
recomputed head against the day file's `head`. The kept receipts stay bound: a forged `start_hash` would need a
SHA-256 second preimage to reach the anchored head.

### 4.7 `index.json` (written by the cron job only, not anchored)

```json
{
  "v": 1,
  "updated": "2026-11-05T00:40:09Z",
  "sample": false,
  "keep_days": 7,
  "last_error": null,
  "days": [
    {
      "day": { "...the exact day file object, root included...": "" },
      "sealed": "2026-11-05T00:40:05Z",
      "late": false,
      "intact": true,
      "files": { "day": "day-2026-11-04.json", "ots": "day-2026-11-04.json.ots", "receipts": "receipts-2026-11-04.json" },
      "anchor": { "state": "bitcoin", "stamped": "2026-11-05T00:40:05Z", "block": 921034, "block_time": "2026-11-05T05:12:44Z", "checked": true }
    }
  ],
  "log": [
    { "at": "2026-11-05T00:40:05Z", "code": "sealed", "date": "2026-11-04" },
    { "at": "2026-11-05T00:40:05Z", "code": "stamped", "date": "2026-11-04" },
    { "at": "2026-11-05T05:40:11Z", "code": "anchored", "date": "2026-11-04" },
    { "at": "2026-11-05T05:40:11Z", "code": "checked", "date": "2026-11-04" }
  ]
}
```

- `days` runs oldest first and covers every day file, and every day the job published whose day file is gone (that
  entry stays, with `intact: false`, while the file is missing). `late` is true when the day was sealed more than 6
  days after it ended (its rows may have been partly deleted by then). `files.ots` and `files.receipts` are null when
  absent. `sealed` and `late` are not in the day file, so the cron job records them in `<state>/anchors.json` when it
  links the day file; the index is rebuilt from the day files and that state. With `anchors.json` unreadable nothing
  is invented: each day keeps what the previous `index.json` said (a day it did not list gets `intact: false`).
- `intact` (boolean, every entry): false once the tripwire (6.5) found that the day file differs from the SHA-256
  the job recorded before it linked it, that the job never linked it, or that its `.ots` is not the one the job
  published last. It stays false until a person clears it in the state; while it is false the job never stamps,
  upgrades or rewrites anything of that day. It is also false, without being stored, while the day file is gone or
  cannot be read. An entry that is not intact shows the day object the job last published for it (taken from the
  previous `index.json`), so it never vanishes or changes shape. Nothing else in a `days` entry changes shape.
- `late_receipts` (integer, only when above 0): the most rows of that day that arrived after its seal (6.4), kept in
  the state; the page shows it as a yellow notice under the day. An entry without late rows has no such key.
- `log`: the job's journal (6.5), the newest at most 100 events, oldest first, each exactly
  `{"at": "<UTC, YYYY-MM-DDTHH:MM:SSZ>", "code", "date": "YYYY-MM-DD"}`, with no free text and no other key. `code`
  is one of: `sealed` (the day file was linked), `stamped` (its `.ots` was linked), `anchored` (a Bitcoin
  attestation first appeared in its `.ots`), `checked` (an explorer first confirmed it), `mismatch` (the day was
  judged mismatch), `day_changed` (the tripwire fired; once per day), `ots_replaced` (a `.ots` that did not parse
  was replaced by a new stamp), `receipts_trimmed` (the trim dropped receipts by age; one event per day and run),
  `receipts_removed` (a receipts file was removed or rewritten for any other reason than age, so receipts younger
  than 168 hours went). `at` is the run's clock, so the events of one run share it, but never earlier than the event
  before it: after the clock was stepped back, new events carry the newest `at` already in the journal (and the log
  says so), so "oldest first" holds for both the order and the times. An event the job could not write anywhere is
  not shown.
- An explorer "disagrees" only when it answered with a parsed block whose `merkle_root` differs; a timeout, an
  error status or an unparsable answer leaves the anchor unchecked and is retried.
- `anchor.state`: `none` (not stamped yet), `pending` (calendars hold it, no Bitcoin attestation yet), `bitcoin`
  (attestation for block `block` present), `mismatch` (the explorers contradict every Bitcoin attestation of the
  `.ots`: an alert). `checked` is true when at least one explorer confirmed the Merkle root of block `block` and
  none disagreed. With several attestations `block` is the lowest one confirmed (7).
- `last_error`: null or `{"at", "code", "date"}` with `code` from a fixed set: `day_changed`, `n8n_unreachable`,
  `n8n_error`, `cross_check`, `write_failed`, `run_failed`, `anchor_mismatch`, `stamp_failed`, `late_receipts`,
  `data_missing`. No free text. `run_failed` is any exception nobody foresaw in a step (the tripwire, seal, stamp, a
  day's upgrade): the job logs its traceback, exits 1, and still runs the trim and the index, so no step can keep a
  receipt public past 168 hours. `day_changed` and `anchor_mismatch` are reported by every run while the day is
  marked (not only by the run that found it), already in the run's first index write, so they do not clear on their
  own, not even for the minutes of a run's OpenTimestamps work. `data_missing` covers `anchors.json` unreadable and
  any day file or `.ots` the job published that is gone; it is reported by every run until the file is back.
  `write_failed` also covers a receipts file removed for any reason other than age (journal `receipts_removed`) and a
  journal that cannot be read.
- `sample: true` marks preview data; the page then shows a "UKÁZKOVÁ DATA / SAMPLE DATA" banner.

### 4.8 The seal webhook

`POST http://127.0.0.1:5678/webhook/pecet-dne`, body `{"date": "2026-11-04", "prev_root": "<64 hex>"}`. nginx never
passes `/webhook/` paths, so only processes on the server reach it. It only reads, and what it returns is published
anyway, so it needs no credential (like `/webhook/setup-tables`).

| Status | Body |
|---|---|
| 200 | `{"ok": true, "date", "day": {…day object with root…}, "day_file": "<exact day file text, newline included>", "receipts_file": {…4.6, start_hash = prev_root, dropped 0…}, "rows": [ …the rows of day D exactly as read, system columns included… ], "previous_day_rows": 5, "invalid_ids": [ … ]}` |
| 400 | `{"ok": false, "error": "bad_request"}`: date not `YYYY-MM-DD` or not a real date (round trip, 4.4), `prev_root` not 64 hex |
| 409 | `{"ok": false, "error": "day_not_over"}`: now is earlier than the next day's 00:30 UTC |
| 500 | n8n's own error (the Data Table read failed, or a row of a day other than D and D − 1 came back); the cron job retries next hour |
| any other | for example 404 while a deploy has imported but not yet published the workflow, or 502/503 during a restart: `n8n_unreachable`, retried next hour, nothing published |

`rows` holds only the columns of 4.1 and n8n's system columns, so it is as public as the receipts; the cron job
derives the receipts, `invalid_ids` and the counts from it again (section 2, item 7). `previous_day_rows` is the
number of rows whose `createdAt` falls on the day before (the late-receipt check, 6.4). The output is
deterministic: the same rows and `prev_root` give byte-identical `day_file` and receipts.

The test build adds `POST /webhook/pecet-test` (a disabled node outside `--test`), which also accepts `"rows"` (used
instead of reading the table) and `"now"` (instead of the clock). Test mode is `$('Test (JSON)').isExecuted`, never
the body's shape.

### 4.9 Worked example (seed of `test/fixtures/receipts/vectors.json`)

Example values: `P = H("example prompt")` = `e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f`,
`W = H("example build")` = `151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449`. Day 2026-11-04 is the
genesis day (`prev_root` = 64 zeros). Computed with node:crypto and re-checked with Python hashlib.

Receipt 41, `C(r1)`:
```
{"ares_found":true,"category":"poptavka","checks":[],"fallback":false,"model":"claude-haiku-5-5","n":41,"path":"claude","priority":"stredni","prompt":"e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f","reason":"","t":"2026-11-04T09:12:03.512Z","v":1,"workflow":"151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"}
```
Receipt 42, `C(r2)`:
```
{"ares_found":false,"category":"spam","checks":["ico_missing"],"fallback":false,"model":"","n":42,"path":"rules","priority":"nizka","prompt":"","reason":"daily_cap","t":"2026-11-04T17:40:55.007Z","v":1,"workflow":"151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"}
```

| Value | Hex |
|---|---|
| `entry_hash(1)` | `d3af00bf136cf14609457e65a3a94d6bb339865cab049b184a2e77e3c654f9c3` |
| `entry_hash(2)` = head | `57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9` |
| root of 2026-11-04 | `053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60` |
| root of 2026-11-05 (no receipts) | `3ddc2d77ff7fec96ee7d8b6c03e931efbb61c1536a264102046934aa84d76fb9` |
| tamper: receipt 41 with `priority` `vysoka`, `entry_hash(1)` | `3cc8bddf53dd74ce8fcf4112a0233744cd3fe535f0a547f934d07478373a389b` |
| tamper: `entry_hash(2)` | `0693f8c9b2181572d76a147ab65ead114ae79fbf7fc5e2c8a38942c3922e48bf` |
| tamper: root of 2026-11-04 | `9a7ee795bd8c8038626ac603796d78e487c85c2c81fabef5b24cbe0061d769de` |
| tamper: root of 2026-11-05 | `367b73da35493a6a5b7f0dd1915e6c2c6cd0656f6071dd1292989264c123eded` |

Day file of 2026-11-04 (the stamped bytes, followed by one `\n`):
```
{"count":2,"date":"2026-11-04","head":"57f39543d192921edf6f5bc26e81522f3cd3157ec86dc9ffaaea629dfb3cfba9","invalid":0,"paths":{"claude":1,"rules":1},"prev_root":"0000000000000000000000000000000000000000000000000000000000000000","root":"053f4dd193149d53cd8fd1d33449afe2788df65f9a0377bd3b6ee01b6b971c60","v":1,"versions":{"prompt":["e196fe22e61cfa32d8c38749e0ce348108bb4cae29e2c36cdcce7e77faa9eb5f"],"workflow":["151cb9e20e83955d57791e8ed372897bddf30dfa63c417b835f28cd125f75449"]}}
```
Header of 2026-11-05: `{"count":0,"date":"2026-11-05","head":"053f4dd1…1c60","invalid":0,"paths":{"claude":0,"rules":0},"prev_root":"053f4dd1…1c60","v":1,"versions":{"prompt":[],"workflow":[]}}` (full hex in the vectors file).

The vectors file adds: a three-day chain, a day whose `checks` hold two codes, a pruned receipts file
(`dropped` 1), an invalid row (counted, not chained), shuffled input rows (same output), and inputs C must reject
(`"č"`, `"\""`, `1.5`, `-1`, `null`).

### 4.10 Prompt version and workflow version (computed in `scripts/build.js`)

- **Prompt version** = `H(TRIAGE_SYSTEM + "\n" + JSON.stringify(TRIAGE_SCHEMA))`, both imported from
  `src/logic/claude.js`. The system prompt and the output schema are what a reader means by "the prompt"; the
  message fencing, effort and `max_tokens` are code and count towards the workflow version.
- **Workflow version** (build id) = `H(manifest)`, where the manifest is, joined with `\n` and ending in `\n`:
  `lead-intake-build/1`; `variant=<local|test|public>` (plus `-no-ai` with `--no-ai`); `n8n=<version from
  node_modules/n8n/package.json>` (deploy.sh tags the server's images with the same version, so an n8n update changes
  the workflow version too); `config=<JSON of CONFIG with sorted keys, before versions are added>`; then one line
  `<H(file with CRLF turned into LF)>  <path>` for every file in `src/logic/`, `src/nodes/`, `scripts/build.js` and
  `scripts/inline.js`, sorted by path with forward slashes. `build.js` and `inline.js` are in because they define the
  wiring and the settings: a change there changes behaviour without touching `src/`. A setting changed by hand in
  the editor does not change the version; the README says so.
- `build.js` then puts `versions: {prompt, workflow}` into the `config` of every "Nastavení" node.
  `node scripts/build.js --print-versions [--public|--test]` prints the manifest and both hashes.
- The result box shows the first 12 hex characters; receipts carry all 64.

## 5. Live path (n8n)

New nodes in "Poptávky 1: příjem a třídění":

- Data Tables branch: `Ulož poptávku → Účtenka → Zapiš účtenku → Poslat e-maily? (local)`.
- Google branch: `Zapiš do Google Sheets → Účtenka (Sheets) → Zapiš účtenku (Sheets) → Poslat e-maily? (google)`.
  Receipts always go to the n8n Data Table, whichever store holds the leads.
- `Účtenka` (Code, `src/nodes/receipt.js`, same file in both branches):
  `receiptRow($("Dokonči").first().json, config.versions)` from `src/logic/receipt.js`. The row is exactly the
  columns of 4.1. `path` comes from `source` (`ai` → `claude`), `model` and `fallback` from `ai`, `checks` from the
  allowlisted flags, `ares_found` from `ares.status`, `prompt` only when a request was sent (`ai.ok`, or a reason
  other than `ai_off`, `daily_cap` and `filter_down`).
- `Zapiš účtenku`: Data Table insert into `uctenky` (auto-map, no "Optimize Bulk", so the inserted row with `id` and
  `createdAt` comes back). Default error handling: if the receipt cannot be written, the run fails like a failed
  lead store, and the error workflow reports it.
- Spam is stored, so it gets a receipt. Rejected messages and test-webhook runs never reach the store and get none.
- `Text pro návštěvníka` (public build) reads `$("Zapiš účtenku").first().json` when that node ran and calls
  `visitorPage(result, receipt)`; the box is in section 10.
- `Výsledek testu` adds `receipt` (the row `receiptRow()` would write, without `id` and `createdAt`) and
  `aiEnabled` (boolean). Still no settings, no outbox.
- After `Zapiš účtenku` (Data Tables branch only, added later; README.md "Google Sheets copy"): the gated Google
  Sheets copies, lowest on the canvas so they run last. `Soukromý list?` / `Veřejný list?` (IF, true only when
  `config.sheetsPrivateId` / `sheetsPublicId` is not blank) → `Řádek (soukromý list)` / `Řádek (veřejný list)`
  (Code, `src/nodes/sheets-row.js`) → `Kopie do soukromého listu` / `Kopie do veřejného listu` (Google Sheets
  append, service account, `onError: continueErrorOutput`); error output → `Upozornění (…)` (Code,
  `src/nodes/sheets-error.js`) → `Ulož upozornění (Sheets)` into `odchozi_posta`. The public row is built from the
  stored receipt only (`publicSheetRow` in `src/logic/sheets.js`); the public build's private row has no contact
  columns, no Shrnutí, and an IČO only when ARES found it for a firm (none for a sole trader, and none that is free
  text or unconfirmed). `scripts/google-gate.js` checks the gates in `npm run validate`.

New workflow "Poptávky 5: pečeť dne" (`5-pecet.json`, id `LeadSeal00000001`, error workflow `LeadErrors000001`,
the usual settings: successful runs keep no data):

1. Webhook `Pečeť (cron)`: POST `pecet-dne`, response mode "Respond to Webhook node".
2. Webhook `Test (JSON)`: POST `pecet-test`, a test webhook (disabled outside `--test`).
3. Code `Zkontroluj den` (`src/nodes/seal-check.js`): validates `date` and `prev_root`; the clock, or `now` in test
   mode; the range `[date − 1 day 00:00Z, date + 1 day 00:00Z)`; status 400 or 409 with the error body, or go on.
4. IF `Platný den?`; on false straight to the Respond node.
5. Switch `Odkud účtenky?`: test webhook with `rows` → step 7; otherwise step 6.
6. Data Table get `Účtenky dne` (typeVersion 1.1, which returns dates as ISO strings): `uctenky`, `matchType:
   "allConditions"` set explicitly (the default is Any Condition, section 3), `createdAt gte from` and `createdAt lt
   to`, Return All, execute once, always output data. `from` and `to` are `toISOString()` output with `Z`: the node
   parses them in n8n's main process, which runs in Prague time.
7. Code `Zapečeť den` (`src/nodes/seal.js`): drops the empty `{}` item that "always output data" adds when no row
   matched, then `sealDay({ date, prevRoot, rows })` from `src/logic/seal.js` builds the 200 body of 4.8 (or the
   500 of 4.2 for a row of another day).
8. Respond to Webhook `Odpověď`: JSON `={{ $json.body }}`, `options.responseCode` `={{ $json.status }}`.

New logic modules (inlined by the build like the others): `src/logic/sha256.js` (`sha256Hex(string)`, UTF-8 through
`TextEncoder`), `src/logic/receipts.js` (the shared format, self-contained: `canonical(x)`, which throws on anything
4.4 forbids, the allowlists, `REASON_LABELS` and `reasonLabel`, `createdAtToT`, `rowToReceipt`, `receiptError`, the
chain, header, day file and receipts file helpers, `trimReceiptsFile`, `checkDay`), `src/logic/receipt.js`
(`receiptRow`, `reasonCode`), `src/logic/seal.js` (`checkSealRequest`, `sealDay`). There is no separate `canon.js`.

Rules for all of them, because the same code runs in the unit tests, the local internal runner (Prague time) and
the server's runner (UTC): times only through `Date.now()`, `Date.UTC`, `getUTC*` and `toISOString()`; no `$today`,
no `$now` without `.toUTC()`, no `toLocaleDateString` without `timeZone: "UTC"` (the box's `4. 11. 2026` is built
from `getUTCDate()` and friends); no `instanceof`, no prototype checks, no `Object.defineProperty` (section 3). A
`createdAt` is always turned into `t` inside a Code node with `new Date(x).toISOString()`, never in an expression
field, where an inserted row's Date object would print in local time.

## 6. Nightly seal

### 6.1 Day boundary: UTC

- Receipt times are UTC. A receipt belongs to the day its `t` starts with, which anyone can check in any language
  without time-zone rules, and every day has exactly 24 hours.
- The cron job runs every hour at :40 server time and seals a day only once the next day's 00:30 UTC has passed. The
  first chance is 00:40 UTC, that is 01:40 in winter and 02:40 in summer in Prague. An hourly job has no daylight
  saving edge: a fixed local-time job in the 02:00-03:00 window would be skipped in March and run twice in October.
- The cost: for Czech visitors the receipt day ends at 01:00 or 02:00 local time. The page and the box say "UTC".
- :40 stays clear of the clean-up (hh:15), the backup (03:30) and the reboot window (04:00).
- The server itself runs in Prague time (`setup.sh`: `timedatectl set-timezone Europe/Prague`). At 00:40 Prague
  time in winter it is still 23:40 UTC of the day before, so `date.today()` would name a day that has not ended.
  demo-seal uses `datetime.now(timezone.utc)` for every date and age, and writes every time with `Z`. Debian's cron
  runs a job with `*` in the hour by the new local time on DST days, so `40 * * * *` still runs once an hour in UTC
  terms (checked against the cron man page, not on the server).

### 6.2 One cron run (`/usr/local/sbin/demo-seal`, under an exclusive lock)

0. **Start.** `os.umask(0o022)`; take the lock with `flock(LOCK_EX | LOCK_NB)`: if it is held, log `busy` and
   exit 0. `--wait-lock SECONDS` makes the deploy's run wait instead; if the wait runs out it logs `busy` and exits
   3, because that run did nothing and the deploy must not count it as a seal (14). Remove stale temporary files;
   read the previous `index.json`, the journal (6.5) and `anchors.json`. Any content of `anchors.json` that does not
   load (a cut file, the wrong shape, nesting too deep for the JSON decoder) is `data_missing`, never an exception
   that skips the trim.
1. **Tripwire** (6.5): first the changes a stopped run had announced (`pending`, below) are settled; then every day
   file and `.ots` the job published against its recorded SHA-256, and every published one that is gone. A broken
   `.ots` is moved aside for step 5, a changed day is marked `intact: false`, a gone file is `data_missing`.
2. **Seal.** `last` = the newest day file. If `last` is marked `intact: false`, nothing is chained onto it: the
   loop does not start (the tripwire has reported `day_changed`). The state records `last_sealed` (date and root), written only after a
   day file has been linked. If the state's `last_sealed` is newer than `last`, or there is no day file but the
   state has a `last_sealed`, stop with `data_missing` (the data folder was lost or cut back; restore it from the
   backup, section 12, rather than fork the chain). If neither exists, the genesis is yesterday UTC (or
   `--genesis YYYY-MM-DD`) with `prev_root` = zeros; nothing about it is recorded until its day file exists, so a
   first seal that fails (409 before 00:30 UTC, n8n not ready, a cron run in the middle of a deploy) is simply
   retried. For each day D from `last + 1` up to the newest finished day, in order:
   - POST the webhook with D and the root of D − 1 (zeros for the genesis), with a 120 s timeout. 409 ends the
     loop for this run quietly (exit 0); any other answer than 200 ends it with `last_error` set as listed in 4.8.
   - Recompute in Python (hashlib, `json.dumps` as in 4.4) from the returned `rows`: map and validate every row as
     in 4.2, rebuild every entry hash, the header, the root and the exact day file text, and compare all of it with
     the webhook's `receipts_file`, `invalid_ids` and `day_file`. Any difference: `cross_check`, publish nothing,
     stop.
   - `previous_day_rows` greater than `count + invalid` of `day-(D−1).json`: log `late_receipts` (6.4) and go on.
   - Write `receipts-D.json` (only when receipts younger than 168 hours remain): temporary file in the data folder,
     `os.fchmod(fd, 0o644)`, fsync, `os.replace`, fsync of the folder. A receipts file already there for a day whose
     answer holds no receipts is not the job's (the answer is deterministic): it is removed and reported
     (`receipts_removed`, `write_failed`, 12).
   - Write-ahead: record `sealed`, `late`, the day file's SHA-256 (`digest`, the tripwire's reference), `intact:
     true` and `pending: "sealed"` in the state and save it. Then write `day-D.json` create-only: temporary file in
     the data folder, `os.fchmod(fd, 0o644)`, fsync, `os.link` to the final name (fails if it exists), unlink the
     temporary file, fsync the folder. Then drop `pending`, record `last_sealed` and journal `sealed` (plus
     `receipts_trimmed` when the first write already dropped receipts by age), and save. A run that stops between
     the save and the link leaves `pending` with no file: the next run seals the day again. One that stops after the
     link leaves the file with the announced SHA-256: the next run's tripwire journals `sealed` then. A day file
     already there with other bytes was not linked by the job: `day_changed` and `cross_check`. The day file's
     existence is what marks D as sealed. `tempfile.mkstemp` creates files with mode 0600, which nginx (www-data)
     could not read, hence the explicit mode on every file the job publishes.
   - Any failure stops the loop: no day may be skipped, because the next one needs its root.
3. **Trim** the receipts files (4.6), using the same 168-hour rule as the Data Table clean-up.
4. **Index**, a first time: add the alerts that stay until a person acts (a `mismatch`, a day marked `intact:
   false`) to this run's errors, save the journal and the state, then rebuild `index.json` from the day files, the
   state, the journal and, for what this run cannot read, the previous index; write it only when it changed. Steps
   3 and 4 come before any OpenTimestamps work, so a calendar or explorer that hangs, or the cron line's `timeout
   45m` killing the run, can never keep a receipt public past 168 hours, leave the index stale, or hide a standing
   alert while the run works.
5. **Stamp** every intact day file without `.ots` (section 7), except one whose published `.ots` is gone (it has an
   `ots_sha` on record): that waits for a person (6.5), never a silent new stamp.
6. **Upgrade** every `.ots` without a confirmed Bitcoin attestation, then check the attestations against the
   explorers (7), within `--upgrade-budget` (600 s): no day's upgrade starts after that, and the days least recently
   tried go first, so every day gets its turn over the next runs.
7. **Index** again. A `mismatch` that a confirmation cleared in step 6 is dropped from this run's errors.

Exit code 0 when everything worked or only a later retry is needed (calendars down, upgrade pending, 409, lock
busy); 1 on a hard failure (n8n unreachable or invalid output, cross-check mismatch, a write error, a published file
gone or `anchors.json` unreadable, a day file or `.ots` changed outside the job); 3 when `--wait-lock` ran out. Every network step has its own timeout (webhook 120 s, `ots
stamp` and `ots upgrade` run as subprocesses killed after 60 s and 120 s, each calendar request inside `ots upgrade`
20 s, explorers 15 s), and the upgrades share the 600 s budget, so one run ends within minutes and cannot hold the
lock for good (section 7).

### 6.3 Idempotence and catch-up

- A day file is never rewritten. A re-run skips sealed days; a run that died between the receipts file and the day
  file reseals that day and writes the same bytes, because the webhook's output is deterministic.
- n8n down, the server off or a missed run: the next run seals every missing day in order. A day sealed more than 6
  days after it ended may have lost rows to the clean-up already; it is still sealed (the chain has no gaps) and the
  index marks it `late`.

### 6.4 Late receipts

A row's day is fixed by SQLite when the insert runs; the insert and its read-back commit together milliseconds
later; the seal reads at least 30 minutes after the day ended. A receipt landing in an already sealed day would need
a stalled transaction or the clock going back. As a backstop the webhook reports `previous_day_rows`; if that is
more than `count + invalid` of the sealed D − 1 (the read counts invalid rows too), the cron job logs
`late_receipts` with the number. Those rows stay out of every
chain, and `/overeni` shows the warning.

### 6.5 The journal and the tripwire

The owner asked for a log that shows when the server re-sealed or re-stamped something. The facts it rests on: the
job never rewrites a day file (create-only link, 6.2) and replaces a `.ots` only with its own upgrade of it, so only
a person with root on the server could change one. A journal on the same server cannot stop that person. What it
does: it records everything the job itself does to the public files, and it catches a change to a day file or its
`.ots` (changed, swapped, planted or deleted) that the job did not make, as long as `anchors.json` was not changed
with it.

- **Journal.** `<state>/journal.jsonl`, one event per line, oldest first, each exactly the `{"at", "code", "date"}`
  of 4.7 with a code from its fixed set. Events are only ever appended; the file is rewritten atomically like the
  other state (temporary file, fsync, rename), before `anchors.json` whenever both change, and keeps the newest 1000
  events. `index.json`'s `log` copies the newest 100 of those written. A line that is not such an event, or an event
  dated before the one above it, can only come from someone else: the file is kept beside it
  (`journal.jsonl.bad-<time>`), the run reports `write_failed`, and the valid events go on. A journal that cannot be
  read at all (another owner, an I/O error, or the `.bad-` copy fails) is left as it is: the run reports
  `write_failed`, appends its events to `<state>/journal.pending.jsonl` (fsync), and the index keeps its previous
  log with those events after it. The next run that reads the journal adds the pending events (once: if they are
  already its last lines, a run stopped before removing the pending file) and removes the file. The nightly seal
  backup (12) includes both files.
- **Write-ahead.** Each link the job makes is announced in the state first: the SHA-256 of the file about to be
  published and `pending` (`sealed`, `stamped` or `ots_replaced`), saved before the link (6.2, 7). After a crash the
  next run's tripwire settles it: the file is there with the announced SHA-256, so the event is journaled now; or it
  is not, so the announcement is undone and the step runs again. An upgrade records the new `.ots`'s SHA-256 as
  `ots_next` before its rename, so either file is accepted after a crash in between. A broken `.ots` is marked
  `ots_broken` before it is moved. No event of the job is lost to a crash, and none is journaled twice.
- **Tripwire.** Every run, before the seal, for every day the state says the job published, and every day file
  there:
  - The day file differs from its `digest`, the job never linked it (no `digest` on record), its `.ots` parses with
    a file digest of another file, or its `.ots`'s SHA-256 is not the `ots_sha` the job published last (an older
    version put back, another stamp of the same file, a foreign one): `day_changed`. The day's `intact` becomes false
    in the state for good (sticky until a person sets it back), the journal gets `day_changed` once, and every run
    reports `last_error` `day_changed` (a hard error: exit 1, so a deploy stops too). That day is never stamped,
    upgraded or rewritten again, and no new day is chained onto it while it is the newest. Its index entry stays,
    with `intact: false` and the day object the job published.
  - A day file or `.ots` the job published is gone: `data_missing` on every run while it is gone, not journaled
    (nothing about the file changed; it can be put back with its bytes, which the SHA-256 then proves). A gone day
    keeps its index entry with `intact: false`; a gone `.ots` is not stamped again behind the page's back, and its
    anchor on record stays. A person puts the file back, or removes `ots_sha` to have the day stamped again.
  - The day file is intact and its `.ots` does not parse (a crash before the client's output reached the disk
    could leave it empty, 7): the `.ots` moves to `<state>/broken/` for a person and step 5 stamps the day again;
    the new `.ots` is journaled `ots_replaced` instead of `stamped`. Its block is later than the first one would
    have been, and the journal says why. (Without the opentimestamps library, in local tests only, a `.ots` cut
    after its header cannot be told from a swapped one and counts as `day_changed`.)
  - The anchor on record names a block the `.ots` holds no attestation for (a person put an older `.ots` back and
    recorded its `ots_sha`): the day goes back to `pending` and is upgraded and checked again, so the index never
    claims a block its `.ots` does not show.
- **Trust on first use.** Days sealed before the tripwire existed have no `digest` and no `ots_sha` in the state. The
  first run after this change records them: for the day file, the file digest of the day's `.ots` when it has a
  readable one (that was computed from the file as the job linked it), else the day file's own SHA-256; for the
  `.ots`, the SHA-256 of the file there, if it parses for the day file. It does so only for days the earlier job
  sealed (a `sealed` time on record, or not newer than `last_sealed`), and only on that run: once every day passed,
  the state gets `"tripwire": true`, and from then on a day file or `.ots` with no reference on record is one the
  job never published. A change made before that first run is therefore only caught when the `.ots` shows it, and a
  day file the earlier job linked just before a crash, newer than its `last_sealed`, is reported `day_changed` for a
  person to check.
- **What it does not do.** The journal and the digests live on the same server: someone with root can rewrite them
  together with a day file, and nothing on the server can tell. They make the job's own actions visible and catch
  a change made without also changing the state. The independent proof stays the Bitcoin anchor and copies of the
  day files kept elsewhere (section 20).

## 7. Anchoring with OpenTimestamps

- **Client:** `opentimestamps-client` 0.7.2 (released 31 Dec 2024) in a venv, not 0.8.0 (released 27 Oct 2026, eight
  days ago: too new to pin). Resolved for Python 3.12 (Ubuntu 24.04) with
  `uv pip compile server/overeni/requirements-ots.in --generate-hashes --python-version 3.12 --python-platform <the server's, e.g. x86_64-manylinux_2_28> --exclude-newer 2026-10-21 --no-emit-package gitpython --no-emit-package gitdb --no-emit-package smmap -o server/overeni/requirements-ots.txt`.
  On 4 Nov 2026 that gives opentimestamps-client 0.7.2, opentimestamps 0.4.5, python-bitcoinlib 0.12.2,
  pycryptodomex 3.24.1, appdirs 1.4.4 and PySocks 1.7.1, each with the hashes of all its files (versions, dates and
  wheels checked on PyPI; pycryptodomex has cp37-abi3 manylinux wheels for x86_64 and aarch64). Cross-check: the
  0.7.2 wheel's SHA-256 is `84e604d7f76534da4bab61ab62b211a6559aa988da51438408ae7947b0e8b7ba`.
  GitPython, gitdb and smmap are left out: the client imports `git` only inside `git-extract` and inside a
  `try/except ImportError` in `args.py` (read in the 0.7.2 source), so three packages less run on the server. Whether
  to pin pycryptodomex back to 3.23.0 (3.24.1 is from 11 Oct 2026, native code) is open question 4.
- **Install** (remote-deploy.sh): a venv per requirements hash in `/opt/demo-ots/<first 12 hex>/` with
  `pip install --no-deps --require-hashes --only-binary :all: -r requirements-ots.txt`, then the smoke tests
  `bin/ots --version` and `bin/python -c "import opentimestamps.core.timestamp"`, then `ln -sfn` of
  `/opt/demo-ots/current`. A venv cannot be renamed (its scripts carry their absolute path), hence the symlink.
  python-bitcoinlib loads OpenSSL through ctypes at import time; the `ots --version` smoke test catches a failure.
- **Work folder:** `<state>/work/`, emptied at the start of every run (`ots stamp` opens its output with mode
  `xb`, so a file left by a killed run would make every later stamp fail). It must sit on the same filesystem as
  the data folder, because the results are linked or renamed across (`os.link`, `os.replace`); remote-deploy checks
  that both have the same `st_dev`.
- **Stamp:** copy `day-D.json` into the work folder, run `ots --cache <state>/ots-cache stamp -m 2 --timeout 10
  <copy>` as a subprocess killed after 60 s (the four default calendars, at least two must answer; only the file's
  SHA-256 with a random nonce leaves the server). Then parse the new `.ots` with the opentimestamps library and check
  that its file digest is the SHA-256 of the day file. Write-ahead (6.5): the `.ots`'s SHA-256 (`ots_sha`), the
  anchor `pending` with its `stamped` time and `pending: "stamped"` (or `"ots_replaced"`) are saved in the state.
  Then the bytes just checked are published like every other file (temporary file with mode 0644, fsync,
  create-only `os.link`, fsync of the folder): the client never syncs its own output, so linking that file could
  leave an empty `.ots` after a power cut. A `.ots` that appears at the final name between the check and the link is
  not the job's (the job holds the lock): it is left as it is and the day is `day_changed`. A run that died after its
  own link is told apart by the state (6.5), never by guessing from the file. Journal `stamped`, or `ots_replaced`
  when the day's earlier `.ots` was moved aside as broken (6.5). On failure: state `none`, retry next hour. A day
  whose published `.ots` is gone is not stamped again until a person acts (6.5).
- **Upgrade:** copy the `.ots` and the day file into the work folder, run `ots --cache … upgrade <copy>.ots` as a
  subprocess killed after 120 s (exit 0 = complete, 1 = still pending or an error), delete the `.bak` it leaves,
  and if the file changed, parse and check it as above, record its SHA-256 as `ots_next`, and publish it over the
  old one atomically (temporary file with mode 0644, fsync, `os.replace`, fsync of the folder); `ots_next` then
  becomes `ots_sha`. Working on copies avoids the client's two traps: it writes in place, and it refuses to upgrade
  again while an old `.bak` exists.
- **Calendar timeout inside the client.** 0.7.2 calls `get_timestamp` on each calendar with no timeout and catches
  only `URLError` and `CommitmentNotFoundError` (`cmds.py`, `upgrade_timestamp`): one calendar that accepts the
  connection and never answers holds the whole upgrade until the 120 s kill, and the calendars after it are never
  asked, so a day could stay `pending` for good. The job therefore does not start the `ots` script: it runs
  `python -c` with a short patch and then the client's own `main()`. The patch gives every
  `RemoteCalendar.get_timestamp` call a 20 s timeout and turns any other exception from one calendar (a garbled
  answer that fails to parse, for example) into `URLError`, which the client already treats as "this calendar
  failed, ask the next one". The 120 s kill stays as the outer bound. `ots stamp` already takes `--timeout 10`.
- **Every calendar for a mismatch day.** 0.7.2 asks no calendar at all once the timestamp holds one Bitcoin
  attestation: `upgrade_timestamp` loops `while not is_timestamp_complete(...)`, and that is true for any
  `BitcoinBlockHeaderAttestation` (checked with the real client against a local fake calendar: a `.ots` with one
  attestation and one pending calendar is left unchanged). So if the first calendar's attestation is contradicted
  while the others are not ready yet, their attestations would never be collected and the day would stay `mismatch`
  for good. For a `mismatch` day the job therefore runs the upgrade with `DEMO_SEAL_ASK_ALL=1`, and the patch then
  replaces `otsclient.cmds.is_timestamp_complete` with a function that returns false: one pass over every pending
  attestation (the job never passes `--wait`). The client then exits 1 ("not complete"); the job reads the file, not
  the exit code.
- **Upgrade budget and turns.** The upgrades of one run share `--upgrade-budget` (600 s): no day's upgrade starts
  after it is spent. The days least recently tried (`upgrade_tried` in the state) go first, so a few days that keep
  running into their timeouts can neither make the run outlast the cron line's `timeout 45m` nor keep the other
  days from their turn. The trim and the first index write already happened before this step (6.2).
- **Re-validation.** Every run, the tripwire (6.5) parses every published `.ots`, compares its file digest with
  the day file and the digest in the state, and its own SHA-256 with `ots_sha`. A `.ots` that does not parse beside
  an intact day file is moved to `<state>/broken/` and the day is stamped again (`ots_replaced`); a `.ots` for
  another file, or not the bytes the job published last, marks the day `day_changed`; a gone one is `data_missing`.
- **State:** a `BitcoinBlockHeaderAttestation` present → `bitcoin`. A `.ots` upgraded from several calendars can hold
  several, for different blocks; they are checked lowest height first and the first one an explorer confirms is
  taken, as `ots verify` does. For a height, GET `https://mempool.space/api/block-height/<h>` and then
  `/api/block/<hash>`, and the same on `https://blockstream.info`; compare `merkle_root` with the attested message
  byte-reversed to hex (the order `ots verify` prints for a manual check). Both explorers have the same Esplora API
  (checked on block 800000). A block counts as confirmed when one explorer agrees and none disagrees: state
  `bitcoin` with that block, `checked` true, journal `checked`. A block an explorer contradicts moves the check to
  the next attestation. When the explorers answer for none of the remaining blocks, nothing is decided this hour
  (`bitcoin`, `checked` false, the block of the first unanswered one). `mismatch` only when every attestation is
  contradicted: the lowest block, journal `mismatch` once, `last_error` `anchor_mismatch`. A `mismatch` day is
  upgraded from every calendar (above) and checked again every run, every run reports it again, and only a
  confirmation clears it, never an outage. An explorer disagrees only when it returns a parsed block whose
  `merkle_root` differs; a timeout (15 s), an error status or an unparsable answer counts as no answer, so an outage
  cannot mark a good anchor `mismatch`. `block_time` comes from the explorer. A `checked` anchor is not queried
  again. The first time a day's `.ots` shows a Bitcoin attestation the journal gets `anchored`, and the state gets
  `bitcoin` with the lowest block in the same step, before any explorer is asked, so an explorer step that raises
  cannot make the next run journal `anchored` again.
- The anchor states live in `<state>/anchors.json`; `index.json` copies them.
- The browser does not check the `.ots`: under `connect-src 'self'` it cannot reach Bitcoin data, and parsing the file
  in JavaScript would show the same claim the cron job reads. The page links both files and opentimestamps.org for an
  independent check.

## 8. The /overeni page

Files: `server/www/overeni.html` (the static copy and the CSS), `server/www/overeni-core.js` (pure functions: C,
`crypto.subtle` SHA-256, the receipt and day rules, chain and day checks, the tamper cascade, the built-in sample day;
ES module, also run in Node tests), `server/www/overeni.js` (DOM only: the results in words, the journal, the
memory). No libraries. Every value goes into the page through `textContent` or created elements, never `innerHTML`
(the CSP enforces Trusted Types). A value from the data is shown only when it is a string or a safe integer (else
"?"), and label lookups go through `Object.hasOwn`, so a code named like a prototype key gets no label. A section
that throws while drawing shows "✗ Tuto část stránky se nepodařilo zobrazit. Ostatní části stránky to nemění." in
its own box, never a blank page. Black page, lime and violet, red (`#ff7a7a`) and yellow (`#ffd166`) for warnings,
system font, like `index.html` and `soukromi.html`; fits 390 px with a 16 px gutter (every table becomes cards on
phones, each cell with its own Czech and English label). `<meta name="robots" content="noindex">`, as on every other
page of the demo.

**Plain words** (the owner's ask, 4 Nov 2026): every main line is written for a customer or shop staff with no IT
background. The page says "kontrolní kód" for a hash, "kód dne" for a day's root, "zapsáno v Bitcoinu" and "zápis"
for an anchor, and "razítko (soubor .ots)" for the stamp. Hashes, block numbers and the technical words (SHA-256,
kořen, prev_root, head, OpenTimestamps, blockchain) sit in collapsed "Technické podrobnosti / technical details"
boxes: under the intro (the earlier technical paragraph, with prev_root, head and the .ots named), in the summary
card, under the days tables, in the tamper test and in "Nezávislé ověření"; each receipt has a "Technické údaje"
cell. Each status says what happened, whether it is fine and what the reader can do. Days and times are UTC and
labelled so: "Dny (UTC)", "Den (UTC)", "Čas (UTC)". `test/out/overeni/plain/changes.md` lists every string before
and after.

**States** (agreed with the owner on 4 Nov 2026). Each pill has a sign and a word, so colour is never the only cue:

| Pill | Meaning |
|---|---|
| lime "✓ Ověřeno" (verified) | unchanged since the seal, and the server reports the day in a Bitcoin block it checked against the explorers (`state` `bitcoin`, `checked` exactly `true`) |
| violet "○ Čeká" (waiting) | unchanged since the seal, but the day is not in Bitcoin yet, or its block is not checked yet |
| red "✗ Nesedí" (does not match) | something changed or went missing after the seal, or the day fails; solid red on a receipt whose own link fails |
| red outline "! Nelze potvrdit" (cannot be confirmed) | a receipt whose own code matches, or was never checked, while another receipt of the day does not match or the whole day fails. Its word was "Přerušeno" until the owner approved "Nelze potvrdit" on 4 Nov 2026: "Přerušeno" on an unchanged receipt read as if it were broken |
| "! Nenačteno" (not loaded), yellow text, no row colour | a file did not load |

A fetch that fails or answers anything but 200 (a receipts file trimmed between the index and the fetch, a
rate-limit page, a deploy in progress, a file gone for good) is "Nenačteno" for that day, never ✗: a ✗ means the
bytes arrived and do not match. The day's check cell then says, for example, "! Denní soubor se nepodařilo načíst.
Samo o sobě to chybu v účtenkách neznamená; zkuste stránku za chvíli obnovit. Dokud se soubor nenačte, nelze účtenky
tohoto dne ověřit."

What it does, in the page's order (intro, server notices, "Výsledek kontroly", "Dny (UTC)", "Deník serveru",
"Účtenky posledních 7 dní", "Zkouška podvrhu", "Nezávislé ověření" with the memory, "Co účtenky dokazují a co ne"):

1. Fetches `/overeni/data/index.json` (every fetch with `cache: "no-cache"`, `credentials: "omit"`, `redirect:
   "error"`). For every day: the shape of 4.5; the root recomputed from `day` without `root`; `prev_root` equals the
   previous day's root (zeros for the first); dates follow each other with no gap. A day the index marks
   `intact: false` is red ("server hlásí změnu souboru dne nebo jeho razítka po zapečetění").
2. For each of the newest 7 days: fetch `day-D.json` as text and check that it is exactly `C(day) + "\n"`, so the
   index matches the stamped bytes. If `files.receipts` is not null: start from `start_hash`, recompute every entry
   hash, check the order (`t`, then `n`, then the canonical text), that each `t` falls on D, that `dropped +
   receipts.length == count`, the head, `paths` and `versions` (with receipts dropped, that what is left fits inside
   them), that `prev_root` equals the day file's, and that `start_hash` equals `prev_root` when `dropped` is 0. A
   file with an unexpected key still has its receipts checked one by one, so a changed receipt can be told from
   intact ones. Early deletion: until
   D 00:00 UTC + 162 hours (168 less 6 hours of slack for the visitor's clock), a day with receipts must still have
   its whole receipts file; no file, or `dropped` above 0, makes the day red ("účtenky zmizely dřív než po 7
   dnech"). This holds for sample data too, since the `sample` flag comes from the server.
3. **"Výsledek kontroly / Check result"**: three cells ("Poslední zapečetěný den" with the date and "(UTC)", "Zápis
   v Bitcoinu", "Aktualizováno"), the verdict lines, the legend of the five states, and a "Technické podrobnosti" box
   with the last day's full root ("Kód posledního dne (kořen, SHA-256)") and its anchor with the block. Verdicts, one
   date in the Czech singular, several in the plural:
   - "✗ Den 4. 11. 2026 neprošel kontrolou: něco v něm nesedí, takže se na něj nelze spolehnout. Důvod je v tabulce
     Dny." (several: "✗ Tyto dny neprošly kontrolou: …");
   - a `mismatch` anchor: "✗ Razítko dne 4. 11. 2026 nesedí se zápisem v Bitcoinu. Na jeho zápis v Bitcoinu se nelze
     spolehnout." (the verdict is then never a bare ✓);
   - a day this browser remembers that the index no longer lists: "✗ Tento prohlížeč si pamatuje den 4. 11. 2026,
     který na serveru chybí. Zveřejněné dny se nikdy nemažou, takže to v pořádku není.";
   - a file not loaded: "! Některé soubory se nepodařilo načíst. Samo o sobě to chybu neznamená; zkuste stránku za
     chvíli obnovit. Dokud se soubory nenačtou, nelze dotčené dny ověřit.";
   - otherwise "✓ Všechny dny (3) i účtenky z posledních 7 dní prošly kontrolou. V pořádku, nic dělat nemusíte.",
     lime only while every day is lime. With a day waiting it is violet "○ …", adds "Na zápis do Bitcoinu ještě čeká
     1 den." and ends "Zatím se nenašla žádná změna. Dokud den není v Bitcoinu, chráněný není; podívejte se znovu
     později." With days only in an unchecked block it adds "V Bitcoinu je 1 den, ale jeho zápis zatím nebyl
     zkontrolován." and ends "Zatím v pořádku; podívejte se znovu později."
   - from 02:00 UTC on, when the newest sealed day is older than yesterday (UTC) and the data is not a sample (the
     hourly job has stopped): "! Pečetění se zpozdilo: poslední zapečetěný den je 2. 11. 2026, ale zapečetěný už měl
     být i den 3. 11. 2026. Novější účtenky proto zatím nelze ověřit; podívejte se znovu později."
4. **"Dny (UTC)"**: the newest 7 days, newest first ("Nejnovější den je nahoře. Odkazy ve sloupci Soubory stáhnou
   soubor dne a jeho razítko."), columns "Den (UTC)" · "Účtenky" · "Bitcoin" · "Kontrola" · "Soubory".
   - Bitcoin cell, from the server's anchor: "čeká na razítko" (`none`), "čeká na zápis do Bitcoinu" (`pending`),
     "zapsáno v Bitcoinu 4. 11. 2026" with the block's date (lime only when `checked` is `true` and the day passes;
     "(zápis zatím nezkontrolován)" added when it is not checked), "✗ razítko nesedí se zápisem v Bitcoinu"
     (`mismatch`). When the block came more than 72 hours after the day ended, a warning follows: "! Do Bitcoinu se
     den zapsal až 7 dní po svém konci, běžně je to za pár hodin. Stejně by vypadal den zapečetěný znovu; důvod může
     uvést deník serveru." That is how a re-seal of an anchored day shows: as a later Bitcoin record date (20).
   - Check cell: lime "Beze změny od zapečetění. Den je zapsaný v Bitcoinu. V pořádku."; violet "Beze změny od
     zapečetění. Den je v Bitcoinu, ale zápis zatím nebyl zkontrolován. Zatím v pořádku; podívejte se znovu
     později."; violet for a waiting day, which is described as not yet protected: "Beze změny od zapečetění. Den
     čeká na zápis do Bitcoinu, obvykle to trvá pár hodin. Do té doby chráněný není; podívejte se znovu později.";
     red "Neprošel kontrolou: <reasons>. Na tento den se nelze spolehnout." with the reasons in plain words (for
     example "kód dne nesedí s jeho údaji" for the root, "denní soubor se liší od přehledu dní" for the day file,
     "kód poslední účtenky nesedí" for the head, "první den nezačíná od nuly" for the genesis); red "Razítko nesedí
     se zápisem v Bitcoinu. Na zápis tohoto dne se nelze spolehnout." for a `mismatch` anchor.
   - Receipts cell: the count, plus "N účtenek se nezapočítalo" for `invalid` and "účtenky smazané po 7 dnech" once
     the receipts file is gone in time. Files cell: "soubor dne" and "razítko .ots" (both `download`) or "bez
     razítka .ots", and "účtenky".
   - Older days sit in a collapsed box "Starší dny (N): kontroluje se jen kód dne" ("Účtenky starších dnů už jsou
     smazané, proto se u nich kontroluje jen kód dne a to, že den navazuje na předchozí."); their check reads "Kód
     dne sedí a den navazuje na předchozí. …". A failing older day opens the box, whose summary then carries the red
     "✗ Nesedí" pill with "2 dny neprošly kontrolou" under it.
   - A "Technické podrobnosti" box under the tables lists every day: "Den (UTC)" · "Kód dne (kořen)" (12 hex, the
     full root as the tooltip) · "Ukotvení" (for example "blok 921337 (4. 11. 2026 03:12 UTC), porovnáno s
     blockchainem").
5. **"Deník serveru / Server journal"** (the index's `log`, 4.7; hidden while it is empty). Intro: "Deník si vede
   server: zapisuje do něj, co se zveřejněnými soubory udělal (zapečetění, razítka, zápisy do Bitcoinu a jejich
   kontrolu, mazání účtenek po 7 dnech), a každou změnu, kterou u nich zjistí. Je to ale záznam téhož serveru: s
   plným přístupem k serveru lze změnit i deník. Nezávislým důkazem je Bitcoin a paměť ve vašem prohlížeči." Then a
   collapsed table of the last 100 events, newest first ("Posledních N záznamů"), columns "Kdy" · "Den" · "Co se
   stalo", one plain sentence per code:
   - `sealed` "Účtenky dne byly uzavřeny (zapečetěny) a den byl zveřejněn. V pořádku, nic dělat nemusíte.",
     `stamped` "Den dostal razítko a čeká na zápis do Bitcoinu, ten obvykle trvá pár hodin. …" and `receipts_trimmed`
     "Účtenky starší než 7 dní byly smazány, jak uvádějí zásady ochrany údajů. Soubor dne zůstává. …" (neutral, "·");
   - `anchored` "Den je zapsaný v Bitcoinu. …" and `checked` "Server porovnal zápis dne s veřejnými údaji Bitcoinu:
     zápis sedí. …" (lime ✓);
   - `ots_replaced` (yellow "!", the server's own claim): "Razítko dne bylo poškozené, proto ho server nahradil
     novým. Podle serveru se soubor dne nezměnil. Do Bitcoinu se tak den zapíše později než obvykle. Stejně by ale
     vypadal i den zapečetěný znovu: jistotu dá kód dne zapamatovaný v tomto prohlížeči nebo kopie souboru dne
     uložená jinde.";
   - `mismatch`, `day_changed` ("Po zapečetění se změnil soubor dne nebo jeho razítko, a to ne programem serveru.
     Není to v pořádku: na tento den se nelze spolehnout.") and `receipts_removed` as red rows (✗);
   - an unknown code (yellow "!"): "Nečekaný záznam, kterému stránka nerozumí. Podívejte se, zda tento den v tabulce
     Dny prošel kontrolou."
   With a red row the box opens and its summary adds "✗ 2 záznamy hlásí problém: projděte červené řádky".
6. **"Účtenky posledních 7 dní"**: one collapsed box per day with a receipts file, or whose receipts went too early
   ("✗ Účtenky tohoto dne zmizely dřív, než smějí: žádná se nesmí smazat před 11. 11. 2026 0:00 UTC (7 dní). …";
   `id="r-D"`, the day's pill in its summary line), columns "Č." · "Čas (UTC)" (to the second, since numbers can repeat across weeks, 4.1) ·
   "Třídění" ("Claude (model)" or "pevná pravidla: <reason label from 4.3>") · "Druh" · "Priorita" · "Upozornění"
   (the checks) · "Firma v registru ARES" · "Záložní model AI" · "Kontrola" · "Technické údaje" ("kód", "verze
   pokynů AI" or "bez volání AI", "verze automatizace", 12 hex each). The check comes before the technical cell, so
   a phone card reads the verdict first. The ARES column shows "–" when the checks hold `ico_missing` or
   `ico_invalid` (ARES was never asked), else "ano / yes" or "ne / no" (not found and no answer are both "no"). A
   trimmed day says "Nejstarší účtenka tohoto dne už je smazaná, protože je starší než 7 dní. To je v pořádku: zbylé
   účtenky se kontrolují od kódu poslední smazané." (2 to 4: "2 nejstarší účtenky tohoto dne už jsou smazané, …";
   5 or more: "5 nejstarších účtenek tohoto dne už je smazaných, …").
   A receipt is backed by the anchored day file only when its own code, computed from the published code before it,
   is its published code and every later link up to the head holds too: the day file commits only to the head, and
   anyone can recompute a prefix from `start_hash`. So each receipt is:
   - on a day that passes: the day's pill, "Beze změny od zapečetění. Den je v Bitcoinu. V pořádku.", "Beze změny od
     zapečetění. Zápis dne v Bitcoinu zatím nebyl zkontrolován." or "Beze změny od zapečetění. Den čeká na zápis do
     Bitcoinu; podívejte se znovu později.";
   - its own link fails: solid red, "Kód nesedí: po zapečetění se změnila tato účtenka, nebo některá před ní." With
     a gap in the numbers before it, one of three: "Kód nesedí: před touto účtenkou chybí č. 4." when the number of
     receipts does not match the day's count and no row was left out; "Kód nesedí: po zapečetění se změnila tato
     účtenka, nebo některá před ní. Chybějící č. 4 může být mezi nezapočítanými účtenkami." when rows were left out
     (`invalid` above 0); else "Kód nesedí: tato účtenka se po zapečetění změnila, nebo před ní chybí č. 4." (several
     read "č. 4–6", with "mohou");
   - a field that breaks 4.2: solid red, "Nesedí: <problem in words>.", for example "Nesedí: čas nepatří do jejího
     dne." (also "chybné číslo účtenky", "účtenky nejsou ve správném pořadí", else "nečekaný tvar nebo hodnota");
   - intact after the break: red outline, "Beze změny, ale některá účtenka před ní nesedí. Proto ji nelze potvrdit.";
   - intact before a break, so it may be the changed one too: red outline, "Její kód sedí, ale některá pozdější
     účtenka tohoto dne nesedí. Změněná může být i tato účtenka, proto ji nelze potvrdit.";
   - intact on a day that fails on its own: red outline, "Její kód sedí, ale její den neprošel kontrolou. Proto ji
     nelze potvrdit.";
   - never checked (the check stopped on the file): red outline, "Soubor s účtenkami neprošel kontrolou, proto tuto
     účtenku nešlo zkontrolovat ani potvrdit.";
   - the day file did not load: no colour, "! Denní soubor se nepodařilo načíst, proto účtenku teď nelze
     zkontrolovat. Zkuste stránku za chvíli obnovit.", except a receipt whose own link fails, which stays solid red
     (its bytes did arrive).
7. **Fragment** `#u-2026-11-04-17` (the result box links it): opens that day and frames receipt 17 in white (it keeps
   its own colour): "Účtenka č. 17 ze dne 4. 11. 2026 je zvýrazněná níže. Její barva ukazuje, jak dopadla kontrola.",
   plus " Tento den ale neprošel kontrolou, takže účtenku nelze potvrdit." on a failing day, or " Denní soubor se ale
   nepodařilo načíst; zkuste stránku za chvíli obnovit." on a day whose day file did not load. Otherwise, by the day's
   state: after the last sealed day and yesterday or later: "Tato účtenka se zapečetí po půlnoci UTC. Pak ji tu
   najdete."; after the last sealed day and older: "! Pečetění se zpozdilo: tento den ještě není zapečetěný. Zkuste
   to později."; before the first sealed day: "Tento den je starší než první zapečetěný den, proto tu není.";
   missing between sealed days: "✗ Tento den mezi zapečetěnými dny chybí."; its receipts file did not load ("!
   Účtenky tohoto dne se nepodařilo načíst; zkuste stránku obnovit za chvíli."), went too early ("✗ Účtenky tohoto
   dne zmizely dřív, než smějí (7 dní). Na tento den se nelze spolehnout.") or does not pass ("✗ Účtenky tohoto dne
   neprošly kontrolou."); trimmed, 168 hours after the day began: "Účtenky se po 7 dnech mažou a tento den je
   starší, proto tu účtenka není. To je v pořádku."; else "Účtenka č. 17 ze dne 4. 11. 2026 tu není." (with "1
   účtenka tohoto dne se nezapočítala; může to být právě ona." on a day with left-out rows).
8. **Tamper test** ("Zkouška podvrhu / Tamper test", reworked on 4 Nov 2026 for a visitor who sees it for the first
   time). It runs on the newest of the last 7 days that passes (lime or violet) and has receipts ("Zkouška běží na
   skutečných účtenkách ze dne 4. 11. 2026 (UTC), nejnovějšího dne, který prošel kontrolou."), otherwise on the
   built-in sample day of 4.9 under a "Ukázková data / sample data" banner that says why (the recent receipts did
   not pass, did not load, or there are none).
   - Three numbered steps: "Vyberte účtenku"; "Vyberte, co v ní změnit" ("údaj": priorita or druh, and "nová
     hodnota"); "Nechte stránku vše přepočítat" ("Změnit a přepočítat", "Vrátit"). The change happens in memory only.
   - The verdict card: "✓ Zatím beze změny" before a change; after it "✗ Podvrh se prozradil" with "Změna: účtenka
     č. 4, priorita „vysoká“ → „nízká“", then the chip chain: each receipt with its category, priority and 6-hex
     "kód" (published → recomputed where it moved), runs of more than 4 receipts in one state folded to "⋯ N", then
     "kód dne", then a Bitcoin chip ("v Bitcoinu", "v Bitcoinu (zápis nezkontrolován)", "čeká na Bitcoin", or
     "Bitcoin (u skutečných dnů)" for the sample), with "≠" before it after a change, since Bitcoin holds the
     original root. Then short bullets: "Z účtenky č. 4 teď vychází jiný kontrolní kód, než jaký byl zveřejněn.
     Změna je tak hned vidět."; the codes of the later receipts changed though they stayed the same; so the day
     code no longer matches; the later days that provably build on this one would change too.
   - The closing paragraph follows the day's anchor. It is yellow (`t-forger warn`) whenever the day is not in
     Bitcoin directly or through a later day that provably builds on it: waiting, an unchecked block and the sample.
     In Bitcoin, directly or through such a later day ("v Bitcoinu" with "přes den 5. 11. 2026"): the change could
     only be covered by sealing again, which would get a later record date, "Pozná se to, když datum zápisu ve
     sloupci Bitcoin nebo na opentimestamps.org porovnáte s datem dne." An unchecked block: "Zkrátka: změnu by šlo
     zakrýt jen tak, že by se přepočítaly všechny kódy a den by se zapečetil znovu. Podle serveru je ale kód dne už v
     Bitcoinu. Tento zápis zatím nebyl zkontrolován; nezávisle ho lze ověřit níže." Waiting: "Pozor: tento den zatím
     na Bitcoin čeká. Dokud v něm není, šlo by ho na serveru zapečetit znovu i se změněnou účtenkou. Tato stránka by
     to nepoznala, ledaže si tento prohlížeč kód dne zapamatoval (níže). Jakmile je den v Bitcoinu (obvykle pár
     hodin po půlnoci UTC), nové zapečetění by neslo pozdější datum a dalo by se poznat podle data zápisu." The
     sample: "Skutečné dny se po půlnoci UTC zapisují do Bitcoinu. Kdyby se den potom zapečetil znovu i se změnou,
     nový zápis by nesl pozdější datum. Podle data zápisu by se tak podvrh dal poznat, i kdyby se přepočítaly všechny
     kódy."
   - A "Technické podrobnosti" box keeps the numbers: a table ("Č." · "Čas (UTC)" · the field · "Přepočtený kód" ·
     "Zveřejněný kód" · "Kontrola"), the head and root lines, the rebuilt later roots, and "Ukotvení v Bitcoinu: blok
     921337 (4. 11. 2026)."
   - Screen readers get one status line: "Podvrh se prozradil: nesedí 4 kontrolní kódy účtenek a kód dne." Example
     numbers in 4.9.
9. **"Nezávislé ověření"**: "Zápis do Bitcoinu lze ověřit i jinde než na této stránce: v tabulce Dny stáhněte soubor
   dne a jeho razítko (.ots) a nahrajte oba na opentimestamps.org. Porovnejte tam datum zápisu s datem dne. Zápis
   bývá z následujícího dne, pár hodin po půlnoci UTC. Výrazně pozdější datum může znamenat, že byl den zapečetěn
   znovu (důvod může uvést deník serveru)." `ots verify day-RRRR-MM-DD.json.ots` sits in its technical box; a link
   to `index.json` follows.
10. **Memory in this browser** ("Paměť v tomto prohlížeči", opt-in, in "Nezávislé ověření"): "Stránka si může
    zapamatovat kontrolní kódy dnů, které tu teď vidíte, a při každé další návštěvě je porovnat. Kdyby se zveřejněný
    den později změnil, uvidíte to, i kdyby to server v deníku neuvedl. Ukládá se jen do tohoto prohlížeče, nic se
    neodesílá."
    - Only after a click on "Zapamatovat kódy dnů" the page stores `{"since": "YYYY-MM-DD", "roots": {"<date>":
      "<root>"}}` in `localStorage` under `overeni-roots-v1`, for every day that passes right now (lime or violet). A
      day shown as changed, with receipts gone early or not loaded is never learned, so a forged root cannot be
      remembered and the genuine one marked red after a restore.
    - Every later visit compares. A remembered root that differs makes that day red ("kód dne se liší od kódu, který
      si pamatuje tento prohlížeč") and says "✗ Kód dne 4. 11. 2026 se liší od kódu, který si tento prohlížeč
      zapamatoval. Zveřejněný den se tedy po zapečetění změnil a na jeho účtenky se nelze spolehnout."; a remembered
      day the index no longer lists shows here and in the summary. New passing days are added; a remembered root is
      never overwritten (trust on first use). All fine: "✓ Tento prohlížeč si od 4. 11. 2026 pamatuje kód u 3 dnů;
      všechny se shodují. V pořádku.", plus " Nově přidáno: 1." when this visit added days.
    - "Zapomenout" removes the key and draws every section again without the memory's red marks. Sample data adds
      nothing, but a memory of real days is still compared, since the `sample` flag comes from the server. With
      nothing remembered, sample data shows only "U ukázkových dat se nic neukládá." and no button; with a memory on,
      it adds "Server teď ukazuje ukázková data; z nich se do paměti nic nepřidává." Storage that is blocked ("! Tento prohlížeč nedovoluje nic uložit (třeba v
      soukromém okně).") or a stored value of another shape gets a yellow line; the latter offers "Zapomenout".
    - This is the one check that can catch a day sealed again while it waited for Bitcoin, for a visitor who looked
      before (20). The privacy notice describes it (11); the button's label is quoted there, so both change together.
11. **Server notices** above the summary: `last_error` as "! Zpráva serveru: <sentence> (zapsáno 5. 11. 2026 00:40
    UTC, týká se dne 4. 11. 2026)" for the ten codes of 4.7, each saying what happened and whether anything needs
    doing (`n8n_unreachable`: "Poslední pečetění se nepovedlo, protože automatizace (n8n) neodpovídá. Server to
    zkusí znovu za hodinu. Nic dělat nemusíte."; `day_changed`: "Server zjistil, že se po zapečetění změnil
    zveřejněný soubor dne nebo jeho razítko. Program soubor dne nikdy nepřepisuje a razítko nahrazuje jen vlastní
    novější verzí, takže tuto změnu neudělal. Na tento den se nelze spolehnout."); an unknown code shows nothing. An
    index entry with `late: true`: "! Den 4. 11. 2026 se zapečetil se zpožděním, víc než 6 dní po svém konci. Část
    jeho účtenek už mohla být smazaná, takže v něm nemusí být všechny."; one with `late_receipts` (the count
    demo-seal records): "! Do dne 4. 11. 2026 přibyly po zapečetění další účtenky (počet: 2). Nepatří do žádného
    zapečetěného dne, takže je nelze ověřit." `sample: true` shows the banner "UKÁZKOVÁ DATA / SAMPLE DATA" ("Tato
    data nepocházejí z provozu ukázky, jen předvádějí, jak stránka vypadá.").
12. Without `crypto.subtle`: "! Tento prohlížeč neumí spočítat kontrolní kódy, proto kontrolu nelze spustit. Zkuste
    novější prohlížeč." (its technical box names `crypto.subtle`). An `index.json` that does not load: "! Data se
    nepodařilo načíst. Zkuste stránku obnovit za chvíli."; one of the wrong shape: "✗ Data mají nečekaný tvar, proto
    je stránka nemůže zkontrolovat."; no day yet: "Zatím tu není žádný zapečetěný den. První den se zapečetí po
    půlnoci UTC, pak se tu objeví."; an error the check itself throws: "✗ Při kontrole nastala chyba, proto nic nelze
    potvrdit. Zkuste stránku obnovit."

Key copy (formal, gender-neutral Czech; English after it in violet, as on the other pages; the English of every
string is in `overeni.html` and `overeni.js`):

- Title "Ověření rozhodnutí (ukázka)"; meta description "Účtenky rozhodnutí ukázky automatizace: kontrolní kódy
  přepočítané přímo ve vašem prohlížeči a denní zápis do Bitcoinu."; tag "Ověření · Bitcoin"; heading "Účtenky
  rozhodnutí", English "Decision receipts".
- "Ke každé zprávě, kterou ukázka uloží, se zapíše účtenka. Účtenka zachycuje, jak byla zpráva roztříděna: jaký
  dostala druh (třeba poptávka nebo reklamace) a prioritu, čím byla roztříděna (AI, nebo pevnými pravidly, a u
  pravidel i proč), kdy, jakým modelem AI a s jakou verzí pokynů pro AI (promptu) a automatizace (workflow). Účtenka
  neobsahuje text zprávy, IČO, název firmy ani IP adresu."
- "Každou noc po půlnoci UTC (v Česku je to 1:00, v letním čase 2:00) se účtenky celého dne uzavřou, neboli
  zapečetí. Dny i časy na této stránce jsou proto v UTC: den trvá od 1:00 do 1:00 českého času (v letním čase od 2:00
  do 2:00) a k časům účtenek přičtěte hodinu, v letním čase dvě. Ke každé účtence se přitom spočítá kontrolní kód:
  krátká řada písmen a číslic vypočtená z jejího obsahu. Jakákoli změna účtenky dá úplně jiný kód. Kód každé účtenky
  počítá i s kódem té předchozí, takže změna jedné účtenky změní kódy všech dalších. Z účtenek vznikne i kód celého
  dne, který navazuje na kód předchozího dne."
- "Kód dne se zveřejní v souboru dne a zapíše se do Bitcoinu, veřejné databáze, v níž zapsané údaje prakticky nelze
  zpětně změnit. Doklad o tomto zápisu je razítko (soubor .ots). Tato stránka všechny kódy přepočítá přímo ve vašem
  prohlížeči a porovná je se zveřejněnými. Zda je den už v Bitcoinu, hlásí server; nezávisle to lze ověřit níže."
  The technical version ("Kontrolní kód je otisk SHA-256, kód dne je kořen. Účtenky dne se seřadí a zřetězí otisky
  SHA-256 …") sits in the box under it.
- Tamper intro: "Vyzkoušejte, jak se podvrh prozradí. Představte si dodatečnou úpravu rozhodnutí, třeba tak, aby
  důležitá poptávka vypadala, jako by dostala nízkou prioritu. Ve třech krocích to lze vyzkoušet přímo tady. Změna
  proběhne jen ve vašem prohlížeči, na serveru se nic nezmění."
- The self-check heading is "Nezávislé ověření" ("Ověřte si to sami" was dropped earlier: "sami" is a gendered form).
- "N účtenek se nezapočítalo" uses the Czech plural forms: 1 "účtenka se nezapočítala", 2 to 4 "účtenky se
  nezapočítaly", 0 and 5 or more "účtenek se nezapočítalo".
- The limits paragraphs from section 20.

## 9. nginx (`server/nginx/demo.conf.template`)

A new zone next to the existing ones (http level, after `zone=pages`), so a visit to the verify page does not use up
the budget of the form and its waiting page (the visitor often arrives from the result page right after polling):

```nginx
limit_req_zone $binary_remote_addr zone=overeni:5m rate=120r/m;
```

New locations, before `location / { return 404; }`:

```nginx
  # The verify page and its two scripts (server/www). Its own header snippet: it runs a same-origin script.
  location = /overeni {
    if ($request_uri !~ "^/overeni(\?|$)") { return 404; }
    limit_except GET { deny all; }
    limit_req zone=overeni burst=40 nodelay;
    include /opt/demo/nginx/overeni-headers.conf;
    try_files /overeni.html =404;
  }
  location ~ ^/overeni(-core)?\.js$ {
    if ($request_uri !~ "^/overeni(-core)?\.js$") { return 404; }
    limit_except GET { deny all; }
    limit_req zone=overeni burst=40 nodelay;
    include /opt/demo/nginx/overeni-headers.conf;
    try_files $uri =404;
  }
  # The published files (/var/lib/demo-overeni, written only by demo-seal): the index, the day files and their
  # OpenTimestamps proofs (kept for good) and the receipts files (7 days). Nothing else in that folder is served.
  # Quoted: an unquoted regex with {4} breaks nginx's config parser ("nginx -t" fails, the deploy rolls back).
  # A NAMED capture: the if's regex left $1 empty on the live nginx (5 Nov 2026, every data URL answered 301), while
  # a named capture is stored as its own variable when the location matches. remote-deploy.sh step 12 checks it.
  location ~ "^/overeni/data/(?<overeni_file>index\.json|day-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json(?:\.ots)?|receipts-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json)$" {
    if ($request_uri !~ "^/overeni/data/[a-z0-9.-]+$") { return 404; }
    limit_except GET { deny all; }
    limit_req zone=overeni burst=40 nodelay;
    alias /var/lib/demo-overeni/$overeni_file;
    include /opt/demo/nginx/overeni-data-headers.conf;
  }
```

`server/nginx/overeni-headers.conf` (page and scripts):
```nginx
add_header Strict-Transport-Security "max-age=31536000" always;
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy no-referrer always;
add_header Content-Security-Policy "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'" always;
add_header Cache-Control "no-cache" always;
```

`server/nginx/overeni-data-headers.conf` (data files):
```nginx
types { application/json json; }
default_type application/octet-stream;
add_header Strict-Transport-Security "max-age=31536000" always;
add_header X-Content-Type-Options nosniff always;
add_header Referrer-Policy no-referrer always;
add_header Content-Security-Policy "default-src 'none'; sandbox; frame-ancestors 'none'" always;
add_header Cache-Control "no-cache" always;
```

- One page visit makes about 18 requests (page, 2 scripts, index, up to 7 day files and 7 receipts files). In the
  shared `pages` zone (60 r/min, burst 30) two quick reloads would already turn the page into `busy.html`; the
  `overeni` zone (2 r/s, burst 40) allows about three visits in a row, and a 429 on a data file shows as "could not
  load" (section 8), never ✗. The numbers are a default (open question 9).
- `error_page 429` and `502 503 504` are server-level and apply here too: during a deploy or a 429 the data URLs
  answer with an HTML page and a non-200 status, which demo-seal never fetches and the page treats as not loaded.
- The existing access log rules apply (shortened addresses, no query strings, 2xx, 3xx and 5xx only).
- `/webhook/pecet-dne` stays unreachable from outside (`location /` answers 404).
- The CLAUDE.md line "nginx passes only …" gains `/overeni`, `/overeni.js`, `/overeni-core.js` and
  `^/overeni/data/(index.json|day-<date>.json(.ots)?|receipts-<date>.json)$`.

## 10. The result page box (`src/logic/visitor.js`)

`decisionBox()`, after the reply draft (or the spam note), built with the existing helpers (`row`, `note`, `link`;
every value escaped). `receiptForBox()` takes the row "Zapiš účtenku" stored (the `uctenky` columns plus `id` and
`createdAt`); without a usable `id` or `createdAt` there is no box. The "Třídění" row moves from the result table into
the box; it stays in the table only for a run without a box.

```
<h2>Rozhodnutí<span>decision</span></h2>
<table>
  Účtenka / receipt                  č. 17, 4. 11. 2026 17:03:12 (UTC)
  Třídění / sorted by                Claude (claude-haiku-5-5)  |  pevná pravidla (fixed rules)
  Důvod / why the rules              <CS label> (<EN label>)          rules path only, labels from 4.3
  Verze promptu / prompt version     e196fe22e61c  |  bez volání AI (no AI call)
  Verze workflow / workflow version  151cb9e20e83
  Záložní model / fallback model     ne (no)  |  ano (yes)
</table>
```

Note under it (`note()`): "Účtenka neobsahuje text zprávy, IČO ani název firmy. Po půlnoci UTC se zapečetí s
ostatními účtenkami dne a otisk dne se ukotví v Bitcoinu; na stránce /overeni zůstane 7 dní." / "The receipt holds
no message text, IČO or firm name. After midnight UTC it is sealed with the day's other receipts and the day's hash
is anchored in Bitcoin; it stays on /overeni for 7 days." It makes no claim about when a change becomes detectable:
stamping starts at 00:40 UTC at the earliest, the Bitcoin attestation comes hours later, and until then the day can be
re-sealed (section 20), which /overeni says.

With the public Google Sheets overview on (`sheetsOn(config, "public")`: the public build, whose `PUBLIC_SETTINGS`
hold both file IDs), a second note follows: "Hodina, druh zprávy, priorita a způsob třídění se za pár sekund objeví i
ve veřejném přehledu v Google Sheets." / "The hour, category, priority and how it was sorted also appear in the public
overview in Google Sheets within seconds."

Then `link("/overeni#u-2026-11-04-17", "Ověřit účtenku", "Check the receipt")`. The date and time are the UTC
date and time of `createdAt`, written as `4. 11. 2026 17:03:12` with `getUTC*` methods only (section 5; the hour is
not padded, so `9:12:03`): the runner on the server runs in UTC and the local one in Prague time, so a local-time
method would show a different day in the two places. No AI text appears in the box: only enum labels, a model id and
hex. Spam gets a box; a rejected message gets none. The existing `src/nodes/visitor.css` rules for `h2 span`, `table`,
`th span` and `p i` already style it.

After the box, every result page of a stored message (box or not; the rejected page has its own) closes with "Na
serveru ukázky se zprávy i účtenky mažou po 7 dnech; zůstávají jen denní souhrny bez obsahu zpráv." and the link "Jak se zpracovávají údaje" (`/soukromi`); with either Google Sheets copy
on, "Řádky v Google Sheets se mažou také po 7 dnech, v historii verzí souborů ale zůstávají." comes before the link
(English: "The demo server deletes messages and receipts after 7 days; only daily summaries without message content
stay. The Google Sheets rows are deleted after 7 days too, but stay in the files' version history."). Then "Poslat
další zprávu / Send another message".

## 11. Privacy notice and landing page

`server/www/soukromi.html` ("Poslední změna: 4. 11. 2026"; update it to the deploy date):

- New item under "Co se zpracovává" (as on the page):
  "ke každé uložené zprávě účtenka rozhodnutí: číslo, čas, způsob třídění (AI, nebo pevná pravidla a proč), model AI,
  druh zprávy, priorita, výsledek kontroly, zda ARES firmu našel, a verze promptu a workflow. Účtenka neobsahuje text
  zprávy, IČO, název firmy ani IP adresu. Účtenky jsou 7 dní veřejně na stránce <a href="/overeni">/overeni</a>,
  pak se ze serveru smažou (kopie uložené mezitím mimo server smazat nelze). Z účtenek každého dne vznikne denní
  soubor: datum, počet účtenek, kolik z nich roztřídila AI a kolik pravidla, kolik se jich nezapočítalo, verze
  promptu a workflow a otisky SHA-256. Zveřejní se na téže stránce, přes službu OpenTimestamps se ukotví v
  blockchainu Bitcoinu a zůstává trvale i se svým razítkem, protože se o něj opírá ověření. Neobsahuje žádný údaj o
  odesílateli;"
- "Jak dlouho", added after the first sentence: "Výjimkou jsou denní soubory účtenek a jejich razítka, které
  zůstávají trvale."
- (Review, 4 Nov 2026: the first wording, "one SHA-256 hash per day … kept because it is written into the Bitcoin
  blockchain", named less than what is kept. The whole day file and its `.ots` stay, with the daily counts; Bitcoin
  holds only a commitment derived through the calendars' Merkle tree, and the files stay because the chain check
  needs them, which is the owner's choice.)
- English paragraph, added after "the triage result and the time sent;": "each stored message also gets a decision
  receipt (number, time, AI or rules and why, model, category, priority, validation result, whether ARES found the
  firm, prompt and workflow versions; no message text, IČO, firm name or IP address), public on /overeni for 7 days
  and then deleted from the server (copies someone saved meanwhile cannot be deleted); each day's receipts also give
  a day file (the date, the number of receipts, how many the AI and how many the rules sorted, how many were left
  out, the prompt and workflow versions and SHA-256 hashes), published on the same page, anchored in the Bitcoin
  blockchain through OpenTimestamps and kept for good with its stamp, because the check relies on it; it holds no
  data about the sender;" and the retention sentence: "except the receipts' day files and their stamps, which stay
  for good;"
- Processors: none added for the receipts. The calendars get only a hash of a public file with a random nonce, and
  the explorers get only a block number.
- The memory on /overeni (section 8), under "Cookies": "Stránka /overeni si může v prohlížeči (localStorage)
  zapamatovat kódy dnů, ale jen po kliknutí na „Zapamatovat kódy dnů“. Uloží se jen data a kódy dnů, nic o vás, a
  nikam se neodesílají. Smažete je tlačítkem „Zapomenout“ nebo vymazáním dat stránky v prohlížeči." English: "Only
  after a click on “Zapamatovat kódy dnů” does /overeni keep the day codes in your browser (localStorage): dates and
  day codes, nothing about you, never sent anywhere; “Zapomenout” or clearing the site's data removes them." The two
  labels are the page's buttons (a comment at the remember button in overeni.js says to change both together).
- The Google Sheets passages (added with the copy, section 5 and README.md "Google Sheets copy"; `npm run validate`
  fails when the pages show them and the public build has the copy off, or the other way round):
  - the purpose item adds "zapíše se i do tabulek Google Sheets";
  - a new item under "Co se zpracovává": the private file ("<b>Soukromou tabulku</b> vidí jen správce": time
    received, IČO (none for a sole trader), the ARES data, category, priority, how it was sorted, status and the
    receipt number; no message text or summary) and the public overview ("<b>Veřejný přehled</b> si může prohlédnout
    kdokoli s odkazem": the hour in Prague time, category, priority, AI or the rules and why, the receipt number and
    its check link), ending "Obsahuje jen údaje, které ukazují i účtenky na stránce /overeni. Řádek se v něm ale
    objeví hned po odeslání, kdežto na /overeni až po zapečetění dne po půlnoci UTC;";
  - "Komu se údaje předávají": Google Ireland Limited (Irsko) and Google LLC (USA). The files belong to the
    controller's free Google account, so Google signs no DPA and is not the controller's processor; it processes the
    data under its own terms, possibly outside the EU, and a visitor of the public overview views it on Google's site;
  - "Jak dlouho": the automation deletes rows older than 7 days (168 hours) from both files every hour, "Smazané
    řádky ale zůstávají v historii verzí obou souborů, dokud soubory existují: Google ji po žádné pevné době nemaže a
    vyčistit ji nelze."; only the controller and the service account see that history; and "Kopie veřejného
    přehledu, které si mezitím někdo uložil, smazat nelze.";
  - "Vaše práva": "Řádky v Google Sheets správce na požádání smaže hned; z historie verzí je lze odstranit jen
    smazáním celého souboru.";
  - the English section adds a second paragraph with the same.

`server/www/index.html`: no fifth step. Step 4 of "Co se stane po odeslání" ("Výsledek") names the Google Sheets rows
("do soukromé tabulky čas, IČO, údaje o firmě z ARES a výsledek třídění, do veřejného přehledu jen hodina, druh
zprávy, priorita, způsob třídění a číslo účtenky"). Under the list and its English line, one muted line links the
verify page: "Ke každé zprávě se zapíše účtenka rozhodnutí bez textu zprávy, IČO, názvu firmy a IP adresy:
<a href="/overeni">ověření</a>", with "(each message gets a decision receipt without the message text, IČO, firm
name or IP address: verify)" in violet. "Než začnete" adds "Řádky v Google Sheets se mažou také po 7 dnech, v
historii verzí souborů ale zůstávají."

## 12. Retention

| What | Where | Kept | Deleted by |
|---|---|---|---|
| Receipt rows | Data Table `uctenky` | 168 hours | the hourly clean-up (hh:15): new node "Smaž staré účtenky", `deleteRows` where `createdAt` < now − 168 hours |
| Receipts files | `/var/lib/demo-overeni/receipts-*.json` | each receipt 168 hours | the cron job's hourly trim (4.6), also applied before a file's first write and run whatever else in the run failed; n8n cannot delete files. Backstop: `demo-backup` (root, nightly) removes a receipts file whose UTC day lies 8 or more days back, judged by its name, in case the job has stopped |
| Google Sheets rows, private file | the owner's free Google account (`sheetsPrivateId`); in the public build with no contact columns, no Shrnutí, and an IČO only when ARES found it for a firm | 168 hours in the sheet (at most about an hour more); then in the file's version history for as long as the file exists | workflow 4 at hh:20 (public build only, gated by the ID; the local build has no clean-up and its IDs must name other files than the server's): rows whose `Přijato` is older than 168 hours, bottom first, at most 40 deletions a run (the rest an hour later); a row whose time cannot be read, or lies more than a day ahead, is kept and reported. Google keeps the deleted rows in the version history with no fixed end, it cannot be cleared, and only the owner and the service account can open it; only deleting the whole file removes them (soukromi.html, "Jak dlouho" and "Vaše práva") |
| Google Sheets rows, public overview | the same account (`sheetsPublicId`), anyone with the link can view | until its whole hour is 168 hours past; then in the version history, as above | workflow 4 at hh:02, the same rules by "Hodina (Praha) / Hour (Prague)". The row holds only receipt values (the hour, category, priority, Claude or the rules and the reason code, the number, the check link), so after the 7 days those values stay readable to the owner and the service account in the version history; copies a viewer saved meanwhile cannot be deleted |
| Day files, `.ots` | `/var/lib/demo-overeni/day-*` | for good | never; a day file is under 1 KB, a complete `.ots` a few KB (one path per calendar), so a few MB a year |
| `index.json` | same folder | rewritten | the cron job; its `log` holds the journal's newest 100 events |
| Journal | `<state>/journal.jsonl` | the newest 1000 events: 4 a day (`sealed`, `stamped`, `anchored`, `checked`) plus one `receipts_trimmed` for each hourly run in which some of a day's receipts pass 168 hours (up to 24 a day), so about 8 months of days without receipts, down to about 5 weeks if every hour has receipts; the index's 100 cover about 25 days down to 4 | the cron job drops the oldest when it rewrites the file; events hold only a time, a code and a date, never a receipt. A file with a foreign line is kept beside it as `journal.jsonl.bad-<time>` until a person removes it. `journal.pending.jsonl` holds a run's events only while the journal cannot be read, and goes once they are in it |
| Broken `.ots` | `<state>/broken/` | until a person removes it | nobody else; only a `.ots` that did not parse goes there (6.5) |
| Early removal | — | — | a receipts file removed or rewritten for any reason other than age (unreadable, no receipts in it, cannot be rewritten) is journaled `receipts_removed` and reported `write_failed`, so a privacy deletion that was not the 168-hour rule is never silent |
| Seal runs | n8n run records | none, failed runs included (`saveDataErrorExecution: "none"`, as in the clean-up): a failed run would keep the rows it read for 168 hours counted from the run, up to a week past the receipts' own 168 hours | nothing to delete |
| n8n backups | `/var/backups/n8n` | 7 nights | `demo-backup` empties every `data_table_user_*` table in the copy, `uctenky` included: no change |
| Seal backups | `/var/backups/demo-overeni` | 7 nights | new step in `demo-backup`: a tar of the day files, the `.ots` files, `<state>/anchors.json` and `<state>/journal.jsonl` (and `journal.pending.jsonl` when there; never the receipts files). It is the restore source for `data_missing` and `day_changed` (6.5, server/README.md): the day files, `.ots` and `anchors.json` come back together, or one file alone, but the journal never over a readable one (it is append-only and holds the events since that night); it does not survive the loss of the server (open question 2) |

All four purge nodes (the three existing ones and "Smaž staré účtenky") change from `$now.minus({ days: 7 })` to
`$now.minus({ hours: 168 })`. The workflow time zone is Europe/Prague, and Luxon's `days` are calendar days in that
zone, so across a DST change the existing clean-up keeps 167 or 169 hours, not the 168 that n8n's run pruning and
the privacy notice use. demo-seal's trim counts 168 hours in UTC too, and the Google Sheets clean-up counts the same
168 hours (`cleanupPlan` in `src/logic/sheets.js`, which turns the sheets' Prague wall times into instants through
`Intl`). The clean-up's note says "ze všech čtyř tabulek" and names the Sheets runs at hh:20 and hh:02.

The 7 days are therefore not the whole story once the Google Sheets copy is on: the server and the sheets drop every
receipt and row after 168 hours, but the Google files' version history keeps the deleted rows (the private file's
time, IČO, ARES data, triage and receipt number; the public overview's receipt values) for as long as the files exist. The privacy notice, the landing page and the
result page say so (sections 10 and 11).

## 13. What runs in which build

| Piece | normal (`workflows/`) | `--test` | `--public` |
|---|---|---|---|
| `uctenky` in `setup-tables` | yes | yes | yes |
| `Účtenka` and `Zapiš účtenku` (both branches) | yes | yes | yes |
| `versions` in every "Nastavení" | yes | yes | yes |
| `5-pecet.json` with webhook `pecet-dne` | yes | yes | yes |
| Test webhook `pecet-test` | disabled | on | disabled |
| `receipt` and `aiEnabled` in `Výsledek testu` | yes (its webhook is disabled) | yes | yes (disabled) |
| "Smaž staré účtenky" in the clean-up | no clean-up | no clean-up | yes |
| Decision box on the result page | no result page | no result page | yes |
| Google Sheets copies after `Zapiš účtenku` (gated by `sheetsPrivateId` / `sheetsPublicId`) | yes (IDs empty by default) | yes (IDs always empty; `--sheets-fail` points both at a file that does not exist, `--sheets-local` at the owner's two local test files) | yes (`PUBLIC_SETTINGS` holds the owner's two file IDs since 4 Nov 2026) |
| Google Sheets clean-up in workflow 4 (hh:20 private, hh:02 public; gated by the same IDs) | no clean-up | no clean-up | yes |

- New flag `--no-ai` (with `--public` or `--test`) sets `aiEnabled: false` for free local runs of the live path.
  `deploy.sh` always rebuilds plain `--public`, so a `--no-ai` build cannot be deployed by mistake.
- Review of everything after "Ulož poptávku" that the public build ships: the new nodes send nothing outward (no HTTP
  node), write only enum values and hashes, and the only new output a visitor sees is the box. The seal webhook is
  read-only and not routed by nginx. (The Google Sheets copies added later do send rows to Google, only behind their
  ID gates; section 5.)
- `load.js` needs no change: the seal workflow is in every build and has no schedule. `remote-deploy.sh` imports and
  publishes it with the rest.
- Gate in `scripts/validate.js` (it checks node types and parameters today, nothing about test webhooks): in
  `workflows/` and `server/workflows/`, every webhook node built by the test-webhook helper (`pecet-test` among
  them) must have `disabled: true`, and `pecet-dne` must be the only enabled webhook in `5-pecet.json`. `deploy.sh`
  already runs `node scripts/validate.js` right after `build.js --public`, so a public build with an open test
  webhook cannot be deployed.

## 14. Server layout and permissions

| Path | Owner, mode | Notes |
|---|---|---|
| user `demo-seal` | system user, no login shell | runs the cron job; not in the docker group |
| `/var/lib/demo-overeni/` | `demo-seal:demo-seal 0755`, files `0644` | public data; nginx (www-data) reads; not under `/opt/demo/www` because each deploy replaces that folder |
| `/var/lib/demo-seal/` | `demo-seal:demo-seal 0700` | lock, `work/`, `ots-cache/`, `anchors.json` (with `last_sealed`, `"tripwire": true` once trust on first use ran, and per day `sealed`, `late`, `digest`, `ots_sha`, `intact`, the anchor, and `pending`, `ots_next` or `ots_broken` while a change is under way), `journal.jsonl` and, only while that cannot be read, `journal.pending.jsonl` (files `0600`), `broken/` (made when first needed, `0700`); same filesystem as `/var/lib/demo-overeni/` (7) |
| `/var/backups/demo-overeni/` | `root:root 0700` | the nightly tar of day files, `.ots`, `anchors.json`, `journal.jsonl` and `journal.pending.jsonl` if there (12) |
| `/opt/demo-ots/<hash>/`, `/opt/demo-ots/current` | `root:root 0755` | the venv; the job can run it but not change it |
| `/usr/local/sbin/demo-seal` | `root:root 0755` | copied from `server/overeni/demo-seal.py` |
| `/etc/cron.d/demo-seal` | `root:root 0644` | `40 * * * * demo-seal timeout 45m /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal 2>&1 \| logger -t demo-seal`; `timeout` is the outer bound on top of the per-call timeouts (6.2), `-I` keeps the working folder and `PYTHON*` variables out of the import path |

- The job needs `127.0.0.1:5678` (n8n is published there only) and outbound HTTPS to the four calendars and two
  explorers (ufw allows outgoing). It needs no Docker access, no root and no n8n credential.
- n8n gets no new mount, no file access and no new modules.
- `setup.sh` (runs over stdin without the kit): installs `python3-venv`, creates the user and the three folders.
  `remote-deploy.sh` (runs with the kit present): checks `id demo-seal` and the folders (a deploy without `--setup`
  after this change must stop with a hint, not fail half-way), installs the script and the venv, runs one seal
  after the backup step as `runuser -u demo-seal -- /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal
  --wait-lock 600`, and installs the cron file only after that. A hard failure (exit 1) fails the deploy, as a
  broken backup does, and so does exit 3: the lock stayed busy for the whole 600 s, so this run sealed nothing and
  the deploy cannot claim it did. Installing the cron file last means no hourly run can start while n8n is still
  being imported and restarted, and an existing cron run is waited for, not raced. remote-deploy also stops with the
  setup hint when `/usr/local/sbin/demo-backup` does not back up `journal.jsonl` yet (a server set up before the
  journal existed). `deploy.sh` adds `overeni` to its tar list.
- `deploy.sh` runs the seal job's Python tests with the local `.venv-ots` Python (`.venv-ots/Scripts/python.exe` or
  `.venv-ots/bin/python`) and `DEMO_SEAL_REQUIRE_OTS=1`, and stops when that venv is missing or cannot import the
  opentimestamps library or the `otsclient` package: without the library the tests of the code that decides
  `bitcoin`, `checked` and `mismatch` would be skipped, and without the client the real-client calendar tests. With
  `DEMO_SEAL_REQUIRE_OTS=1` the suite itself fails when either is missing, so nothing is skipped for want of them.
  The one test still skipped on this PC is the POSIX file-mode test, which runs only on Linux.
- A run between 00:00 and 00:30 UTC gets 409 for the day that just ended. A deploy in that window seals the days
  before it and leaves the newest to the next hourly run; the deploy step treats 409 as success.

## 15. Failure handling

| Failure | What happens | Visible as |
|---|---|---|
| n8n down or restarting at the seal time | connection refused, a timeout, or any status 4.8 does not list (404 while the workflow is being imported, 502/503); nothing published, retried every hour; missing days sealed in order once it answers | `last_error` `n8n_unreachable`; the day appears later |
| First seal fails (genesis) | nothing is recorded until the genesis day file exists, so the next run simply tries again | the page shows no days yet |
| A calendar or explorer hangs | each calendar request inside `ots upgrade` gives up after 20 s and the client asks the next calendar (7); the subprocess or request is killed after its own timeout (6.2, 7); the upgrades stop at their 600 s budget and the days least recently tried go first next run; the trim and the first index write came before all of it; the cron line's `timeout 45m` is the outer bound | anchor stays `none` or `pending` one hour longer |
| A calendar answers garbage | that calendar counts as failed (the patch turns its exception into `URLError`), the others are still asked | nothing |
| Clock difference (409) | retried next hour | nothing |
| A bad row | left out of the chain, counted in `invalid`, its id logged | "1 účtenka se nezapočítala / 1 receipt was left out" |
| Python disagrees with n8n | nothing published, loop stops, alert in the log | `last_error` `cross_check`; no new days until fixed |
| Calendars down (fewer than 2 answer) | day file published unstamped; retried hourly | anchor `none`: "čeká na razítko" |
| Bitcoin slow | `ots upgrade` hourly until complete; no limit; journal `anchored` when the first attestation arrives | anchor `pending`: "čeká na zápis do Bitcoinu" |
| Explorers down | state `bitcoin`, `checked` false; rechecked hourly; a `mismatch` day stays `mismatch` | "zapsáno v Bitcoinu 4. 11. 2026 (zápis zatím nezkontrolován)", violet |
| An explorer contradicts one attestation of several | the next attestation (next higher block) is checked; the first one confirmed is taken | nothing; journal `checked` |
| The explorers contradict every attestation | state `mismatch` (lowest block), journal `mismatch` once; upgraded from every calendar (the client's "complete" check switched off, 7) and checked again every run; only a confirmation clears it | `last_error` `anchor_mismatch` on every run, already in its first index write, red mark |
| Server off, reboot, missed cron runs | the next run catches up | days appear later; `late` if sealed after more than 6 days |
| Run interrupted between files | the next run reseals the day with identical bytes; a day file already linked is never rewritten | nothing |
| Run stopped between the state save and a link, or between a link and the save after it | write-ahead (6.5): the next run finds the announced file there with its SHA-256 and journals the event then, or not there and runs the step again; an upgrade stopped around its rename leaves either `.ots` accepted (`ots_next`) | each event journaled once; no false `day_changed` |
| Power cut leaves a cut-off or empty `.ots` | every published file is fsynced before its link and its folder after, so this needs a disk that lies about syncs or damage later; the tripwire finds the `.ots` does not parse, moves it to `<state>/broken/` (after recording `ots_broken`) and the day is stamped again | journal `ots_replaced`; the day's block is later than it would have been |
| A day file changed outside the job, a day file the job never linked, or a `.ots` for another file, not the one the job published last, or one that appeared before the job linked its own | the tripwire (6.5): `intact` false for good, journal `day_changed` once, the day is never rewritten, stamped or upgraded again and no new day is chained onto it while it is the newest; its index entry keeps the day object the job published, even if the file no longer parses; a person restores the file from a backup older than the change (that file only) and sets `intact` back, or removes a day file the job never linked with its state entry (server/README.md) | `last_error` `day_changed` on every run (exit 1), the day's `intact: false` |
| A day file or `.ots` the job published is gone | `data_missing` on every run, nothing journaled (the same bytes put back prove themselves); a gone day file keeps its index entry (`intact: false` while gone); a gone `.ots` is not stamped again and its anchor on record stays, until a person puts it back or removes `ots_sha` | `last_error` `data_missing` (exit 1) |
| A day sealed before the tripwire existed | trust on first use, on the first run only and only for days the earlier job sealed: its digest is taken from its `.ots` when that is readable, else from the day file, and the `.ots`'s SHA-256 from the file there | a log line |
| A receipts file unreadable, holding no receipts, or not rewritable | it is removed before its receipts are 168 hours old (privacy first) | journal `receipts_removed`, `last_error` `write_failed` (exit 1) |
| A foreign line in the journal, or an event out of order | the file is copied to `journal.jsonl.bad-<time>` and the valid events kept | `last_error` `write_failed` |
| The journal cannot be read (another owner, an I/O error) | the file is left as it is; this run's events go to `journal.pending.jsonl` and are added the next time the journal can be read; the page keeps its previous log with them after it | `last_error` `write_failed` |
| `anchors.json` unreadable (cut, wrong shape, nesting too deep for the decoder) | `data_missing`; no tripwire, seal or stamp this run; the trim and the index still run, and the index keeps what the previous one said for every day | `last_error` `data_missing` |
| The clock stepped back between runs | new events carry the newest `at` in the journal, so the log stays in order (the log line says so); other times follow the clock | nothing |
| Run killed by the cron line's `timeout 45m` | the trim and the first index write already happened before any OpenTimestamps work (6.2) | the second index write is missed until the next hour |
| Disk full | temporary files fail before any rename or link; nothing half-written is published | `write_failed` |
| Data folder lost or cut back | the job refuses to fork the chain while the state's `last_sealed` is newer than the newest day file | `data_missing` in the log; restore the day files, `.ots` and `anchors.json` from one tar in `/var/backups/demo-overeni`, never the journal over a readable one (12) |
| Data folder and state both lost (server lost) | a new genesis starts a second chain with no link to the first; the old day files and their Bitcoin anchors stay valid wherever a copy exists | open question 2 |
| Backup restored | the Data Tables come back empty: that day's unsealed receipts are lost and ids may start again at 1, so a receipt number can repeat on the same UTC day | documented in server/README.md; a receipt is identified by date, number and time |
| Seven days with no stored message | the clean-up empties `uctenky`; SQLite's `integer PRIMARY KEY` without AUTOINCREMENT then hands out id 1 again, so receipt numbers repeat across weeks (never within one sealed day unless a backup is restored) | the box and the page show the time to the second next to the number (4.1) |
| Two cron runs at once | the lock makes the second one exit 0 with `busy` in the log; the deploy's run waits for the lock instead (`--wait-lock 600`) | nothing |
| The lock stays busy for the deploy's whole wait | the deploy's run exits 3 (`busy`) and remote-deploy fails, since nothing was sealed by it; the cron file stays as it was | the deploy's error message |
| An exception nobody foresaw in a step (for example an explorer's block timestamp out of range, which once raised outside every handler) | logged with its traceback, exit 1; the other steps, the trim and the index still run | `last_error` `run_failed` |
| The job stopped for days (cron gone, the venv broken) | `demo-backup` removes receipts files 8 or more days old | the page's summary warns that sealing is late |
| Clock jumps forward | days up to the wrong date would be sealed empty and could never be redone | open question 6 |

## 16. Privacy and security check

- Public data: receipts hold enum codes, booleans, a model id, build-time hashes, a database row number and a time.
  No message text, IČO, firm name, IP address, request id, execution id or hash of any visitor text. The day file
  holds counts, version hashes and hashes over receipts.
- The argument rests on the receipts holding no personal data, not on their deletion: they are public for 7 days,
  so anyone can archive them, and an archived receipts file still matches its day root for good. Deleting them
  from the server limits what the page shows; it does not make the root unlinkable. (Earlier drafts cited EDPB
  Guidelines 02/2025, para 52, for the deletion argument; that paragraph was not checked and is no longer relied
  on.)
- For 7 days the operator could tie a receipt to a stored message by its time; that is the same operator who holds
  the message, and both go after 7 days. A visitor who knows when they sent a message can find their own receipt
  by its time; that shows only what their own result page already showed them.
- Operational detail does become public for 7 days: the rules-path reason shows, for example, that the API key was
  rejected (`http_401`), that the daily AI cap was reached (`daily_cap`) or that AI was switched off (`ai_off`), and
  the permanent day files show how many messages arrived each day. Nothing personal, but the owner may not expect
  it (open question 7).
- Free text cannot enter: `reason` is mapped from raw API reasons to fixed codes (the raw `request_failed: …` text
  can hold an error message), `model` is pattern-checked, and the seal re-validates every field before chaining.
- The seal webhook is read-only, returns only data that is published anyway, and is not routed by nginx.
- The data folder is served only for allowlisted names, as JSON or octet-stream with `nosniff` and a sandbox CSP, so
  even a planted file could not run as a page. Only `demo-seal` can write there; n8n cannot write anywhere.
- The verify page runs same-origin scripts only (`overeni.js`, which imports `overeni-core.js`) under
  `script-src 'self'`, `connect-src 'self'` and Trusted Types.
- What the anchor does not stop: the operator can change or drop receipts before the seal, and re-seal a day until
  its Bitcoin attestation arrives (hours after the seal). Section 20 says so on the page.

## 17. Tests

n8n implementer (`npm test`, `npm run validate`, then `npm run load:test` and `npm run e2e`, finishing with
`npm run load`; rules path only, nothing billed):

- `test/unit/receipts.test.js`: `sha256Hex` against node:crypto (NIST vectors "", "abc", the 448-bit message, and
  random strings of 0 to 300 bytes around the 55, 56 and 64 byte block edges); `canonical` (key order, nested
  objects, rejects `č`, `"`, `\`, floats, negatives, null); `reasonCode` for every raw reason the code can produce,
  including `request_failed: <text>` and `refusal <category>`; `receiptRow` for every sample lead in
  `test/leads.json` on the rules path and for synthetic Claude results (ok, fallback, each failure); every string in
  every row matches its allowed pattern; the lead's message, IČO and firm never appear in `JSON.stringify(row)`.
- `test/unit/seal.test.js`: `sealDay` against `test/fixtures/receipts/vectors.json`; ordering by `t` then `n`;
  shuffled rows give byte-identical output; empty day; genesis; rows of D − 1 only counted; a row of any other day
  makes it fail (500), never counted `invalid`; invalid rows counted and left out; `createdAt` given as a Date, as
  `"YYYY-MM-DD HH:MM:SS.mmm"` and as an ISO string with `Z` gives the same `t`; `2026-02-30` and `2026-11-4` are
  rejected; the day file text ends in exactly one newline; the `{}` item of an empty read is dropped.
- `test/unit/sandbox.test.js`: runs the Code nodes as the build inlines them (`scripts/inline.js`), the way the task
  runner does: inside `vm.createContext` with the preamble of `@n8n/task-runner`'s `createVmExecutableCode` (patched
  `Object.getPrototypeOf` and `Reflect.getPrototypeOf`, no-op `defineProperty`, frozen built-ins), with the input
  rows created in the outer realm, and compares the output with the plain run: "Účtenka", "Výsledek testu",
  "Zkontroluj den", "Zapečeť den", "Text pro návštěvníka" (the box, UTC date and time), and the Google Sheets nodes
  ("Řádek (soukromý / veřejný list)", "Upozornění", "Staré řádky", "Hlášení"). This is what catches an `instanceof`
  or prototype check that works in Node and fails on n8n.
- `npm test` (`test/run-unit.js`) runs `node --test test/unit/ server/overeni/tests/` twice, under `TZ=UTC` and
  `TZ=Europe/Prague`, and stops if a probe shows the zone was not honoured (Node on Windows honours both;
  `America/New_York` was ignored there), so a local-time method shows up as a difference. That is 102 tests per
  zone: the nine files in `test/unit/` (one test per sample lead in `leads.test.js`) and `verifier.test.mjs`.
- `test/unit/public.test.js`: the box for Claude, each rules reason, spam, and no receipt; escaping, also through
  n8n's own sanitiser; the link fragment; a rejected message has no box; with the Google Sheets copy on, the closing
  note names the rows and the box the public overview.
- `test/unit/sheets.test.js` (the Google Sheets copy, section 5): the private and public rows, the public row's link,
  Prague hours across both time changes, the failed-copy alert (never a value of the lead), the gates and the file
  IDs, and the clean-up's 168-hour boundary, unreadable times (kept and reported), hand-typed times and the 40
  deletions per run.
- Build: the prompt version changes only with `TRIAGE_SYSTEM` or `TRIAGE_SCHEMA`; the workflow version is the same
  for LF and CRLF copies and differs per variant; `--print-versions` matches what the build writes.
- `test/e2e.js`: `lead-test` returns `receipt` with the right shape for every sample lead; `pecet-test` with fixture
  rows returns the vector roots; `pecet-dne` with a past date and no rows returns an empty day; today → 409; a bad
  date → 400; a text body neither crashes nor leaks. New `--receipts`: builds must be `--test --no-ai`, and it
  submits the real form only after `lead-test` reports `aiEnabled: false`, so it can never call Claude. It then finds
  the new `uctenky` row through `tables-test` (which returns receipts too), checks that it holds none of the
  submitted text, and seals today through `pecet-test` with `now` set to tomorrow 00:31 UTC, recomputing the result
  in the test with node:crypto. It asserts `invalid` 0, so a `uctenky` table left with other column types (4.1)
  fails the test instead of sealing empty days. `tables-test` filters `uctenky` by `createdAt` (it has no `prijato`
  column). `--sheets-fail` (a `--test --no-ai --sheets-fail` build, which points both copies at a file that does not
  exist) refuses like `--receipts` and checks that the lead, its receipt and both e-mails are stored as usual and
  that each failed copy left exactly one alert row in `odchozi_posta`, with none of the lead's values.
  `--sheets-local` (a `--test --no-ai --sheets-local` build, whose copies go to the owner's two restricted local test
  files, `LOCAL_TEST_SHEETS` in `scripts/google-gate.js`) refuses the same way, also checks that the loaded build
  points at those files, and expects no alert at all after 15 s; it prints the receipt number and the e-mail to look
  for in the files. It needs the service-account key in the local credential. validate refuses the test files' IDs
  in `server/workflows/`.
- `test/public-form.js` (the local n8n with the public build, or the deployed server): three live form submissions;
  it checks the status, the title and that no unescaped markup reaches the page. It does not look for the box; the
  box is covered by `public.test.js` and `sandbox.test.js`.

Server implementer:

- `server/overeni/tests/test_seal.py` (`python -X utf8 -m unittest discover server/overeni/tests`, stdlib only):
  C and the hashes against the vectors; validation mirrors 4.2; the trim (`start_hash`, `dropped`, delete when
  empty, trim before the first write); create-only day files; a fake n8n (a local `http.server` thread serving
  fixture answers) for a normal run, a rerun (no change), a three-day catch-up, `cross_check` on a tampered answer
  and on a changed `rows` entry, a failed genesis followed by a good run (one chain, no `data_missing`),
  `data_missing` when `last_sealed` is newer than the newest day file, `late_receipts` against `count + invalid`,
  404, 502 and a stalled answer (each `n8n_unreachable`, nothing written), 409 (exit 0); a held lock (exit 0,
  `busy`) and `--wait-lock`; a fake `ots` that sleeps (killed at its timeout, the run ends); a leftover file in
  `work/`; every published file has mode 0644 under a 077 umask; dates under `TZ=Europe/Prague` with the clock at
  23:40 UTC; `index.json`; explorer checks with a stubbed HTTP client (a timeout is not a disagreement); exit
  codes. The `.ots` parsing tests run only when the opentimestamps library is importable. `AlwaysTrims`: explorers
  that agree but answer with a timestamp of 10**20, 1.7e12 or milliseconds, and a seal, stamp, upgrade or explorer
  step that raises, still end with the receipts file trimmed and `index.json` rewritten (`run_failed`, exit 1); a
  receipts file that cannot be rewritten goes (exit 1, `write_failed`, journal `receipts_removed`), and so do an
  unreadable one and one holding no receipts.
  Added with the review of 4 Nov 2026 and the journal:
  - Run order: an upgrade that never returns (`SystemExit` in the step) still leaves the receipts trimmed and
    `index.json` written; the upgrade budget stops later days and the next run starts with them; a `.ots` is
    published through the create-only and the atomic-replace helpers, never moved out of `work/`, and its temp file
    is fsynced before the link or rename and the data folder synced after (recorded call order).
  - Locking: `--wait-lock` that runs out exits 3.
  - Tripwire: a changed day file (`day_changed`, sticky, journaled once, reported every run, cleared only by a
    person; `data_missing` while the file is gone), no day chained onto a changed newest day, a `.ots` for another
    file, a `.ots` cut to 0, 20 and header-minus-one bytes (moved to `broken/`, stamped again, `ots_replaced`), a
    `.ots` cut after its header (library only), a broken `.ots` while the calendars are down, and trust on first use
    with and without a readable `.ots`. Added with the second review: trust on first use only for days the earlier
    job sealed (a day file newer than its last seal, planted before the migration run, is `day_changed`); a day file
    planted after it (nothing chained onto it; sealed for real once a person removes it); a day file deleted in the
    middle of the chain (`data_missing` on every run, its index entry kept with `intact: false`, nothing journaled,
    intact again when the same bytes are put back); a day file changed into bytes that are not strict JSON (a
    duplicate key, cut short, invalid UTF-8, nested too deep for the decoder: `day_changed`, never `run_failed`, the
    index keeps the published day); a deleted `.ots` (`data_missing`, not stamped again until a person removes
    `ots_sha`); the upgraded `.ots` swapped for its own earlier version (`day_changed`, left as it is).
  - Crash windows (`CrashWindows`, a stop raised at the exact call): right after the day file link, right after the
    `.ots` link, right before either link, right after a broken `.ots` was moved, and inside an upgrade before and
    after its rename. Each next run ends with exit 0 and no `day_changed`; `sealed`, `stamped` and `ots_replaced`
    are journaled exactly once, and after the upgrade stop `ots_sha` matches whichever `.ots` is there.
  - Journal: 1100 events in, 1000 kept and 100 in the index, oldest first; every event has exactly `at`, `code` and
    `date`, with codes from the fixed set only; a foreign line (kept as `.bad-`, `write_failed`); the journal
    survives an unreadable state file. Added with the second review: an unreadable journal (the page keeps its log,
    this run's events wait in `journal.pending.jsonl` and join the journal once it is readable, also after a stop
    between that rewrite and the pending file's removal); the clock stepped back (new events take the newest `at`);
    an event out of order is treated as a foreign line.
  - State (`State`): `anchors.json` cut, nested too deep for the decoder, or of the wrong shape (`data_missing`, the
    index keeps what the previous one said for every day, a changed day still `intact: false`); unreadable with no
    earlier index (the day shown with `intact: false`); a deeply nested state still lets the trim run.
  - Attestations (library only): the lowest contradicted and the next confirmed (`bitcoin`, that block); every one
    contradicted (`mismatch`, re-reported on every run, kept through an explorer outage and a `--no-stamp` run, cleared
    by a confirmation); explorers silent on the lowest block. Added with the second review: the index written before
    the OpenTimestamps work already shows a standing `anchor_mismatch`; a mismatch day recovers through a calendar that
    was not ready on the first upgrade (the fake client, like 0.7.2, refuses to ask again once a Bitcoin attestation is
    present unless `DEMO_SEAL_ASK_ALL=1`); a checked day that loses its `.ots` keeps its confirmed block and is not
    stamped again.
  - Calendar timeout (library only): a calendar that hangs, one that answers garbage and one that has no commitment
    become `URLError` or `CommitmentNotFoundError` within the timeout; a real-client upgrade against a fake hanging
    calendar and a fake answering one still reaches the second and gets its Bitcoin attestation; a real-client
    upgrade of a file that already holds a Bitcoin attestation leaves it unchanged without `DEMO_SEAL_ASK_ALL=1` and
    adds the second calendar's block with it.
  - Stamping: a `.ots` that appears between the stamp's check and its link is left as it is and the day marked
    `day_changed`, whether that `.ots` is for this day file or not.
  - Always trims: `anchored` is journaled once over three runs whose explorer step raises after it, and the anchor
    keeps that block.
  - Deploy gate: with `DEMO_SEAL_REQUIRE_OTS=1` and no importable library or `otsclient` package the suite fails
    instead of skipping.
  The fake calendars and explorers are local `http.server` threads; no test reaches a real calendar or explorer.
- `server/overeni/tests/verifier.test.mjs` (`node --test`, 10 tests, run by `npm test`): `overeni-core.js` against
  the worked example of 4.9, its built-in sample and the shared vectors (every day, the trim cases, the tamper case
  and the rejects; Node 24 has `crypto.subtle`); C; the committed sample folder written by demo-seal
  (`server/overeni/tests/fixtures/data`); broken chains (genesis, `prev_root`, a gap, the root, the shape); a day file
  that is not exactly `C(day) + "\n"`; a changed receipt failing with every later one, and the order, count and
  `dropped` checks; the tamper cascade re-chaining the next day from its receipts file; the receipt rules field by
  field against `src/logic/receipts.js`; the small helpers (dates, file names, the fragment, Czech plurals).
- In the browser: `python -X utf8 server/overeni/preview.py --data <dir>` serves the page with the same paths and
  headers (read from `server/nginx/*.conf`) on `http://127.0.0.1:8099/overeni`, from real local seals
  (`demo-seal.py --n8n http://127.0.0.1:5678/webhook/pecet-dne --data test/out/overeni/data --state
  test/out/overeni/state --no-stamp`) or from `demo-seal.py --sample test/out/overeni/sample`. Check it at 390x844
  and on desktop, with no CSP or Trusted Types errors in the console.
- `test/overeni-variants.mjs --chrome <chrome.exe>` (headless Chrome through Playwright, GET only): 35 variants built
  from one local seal (by default `test/out/overeni/integration/data`: 2026-11-03 empty, 2026-11-04 with 7
  receipts, 2026-11-05 empty). The test reads that folder's `index.json` and copies any `.ots`, so it needs a
  folder with an index, as `demo-seal.py --data` writes; `test/seal-local.js`, which the script's header names,
  writes no index and no stamps. No script in the repo records how the default folder was made. Each variant is
  served by `preview.py` with the real headers
  and checked for row colours and their words, the summary, the tamper test, the journal, the memory and the `#u-`
  links. Among them: every state agreed with the owner, a changed receipt and a recomputed prefix, a day file that
  differs or does not load, `mismatch`, an unchecked block, early trims and gaps, `intact: false`, the journal, the
  memory (matching, changed, remembered then forgotten, never learning a changed day, still compared on sample
  data), nine days with failing older ones, a later anchored day that does or does not build on a waiting one, a
  late block, and malformed values (`null`, a prototype key, a `toString` that is not a function). `--shots` writes
  full-page PNGs at 1440 and 390 px; `test/shoot-plain.mjs` shoots the page's parts from the variant data
  (`test/out/overeni/plain/`). Exits 1 when a check fails.
- Optional local stamping: `uv venv .venv-ots` plus the pinned requirements (git-ignored). Stamping a sample day file
  on the public calendars is allowed; never a file built from real rows. On Windows python-bitcoinlib finds no
  OpenSSL through `ctypes.util.find_library` and the client fails at import; `server/overeni/tests/ots_windows.py`
  points that lookup at Python's own libcrypto DLL and starts the real client (`demo-seal.py --ots
  server/overeni/tests/ots_windows.py` with `.venv-ots/Scripts/python.exe`). Local tests only; the server's Linux
  venv needs none of this.
- After a deploy: `nginx -t`; `curl` checks that `/overeni` answers 200 with the CSP; `index.json` is
  `application/json`; `/overeni/data/x.bak`, `/overeni/data/../`, `/overeni/data/index.json?x` and
  `/webhook/pecet-dne` answer 404.

`package.json`'s `test` script is `node test/run-unit.js`, which runs `node --test test/unit/ server/overeni/tests/`
in both time zones (that picks up `verifier.test.mjs`, not `test_seal.py`), and `deploy.sh` has lines after
`npm test` that run
`DEMO_SEAL_REQUIRE_OTS=1 <.venv-ots python> -X utf8 -m unittest discover -s server/overeni/tests`, so a deploy runs
both test suites with nothing skipped for want of the opentimestamps library or the `otsclient` package (14). A
plain `python -X utf8 server/overeni/tests/test_seal.py` still works for a quick local run and skips the
library-only tests. On this PC
the venv's Python is 3.14; the server's 3.12 is what the code targets, so the script and tests avoid anything newer
than 3.12.

## 18. Who owns what

**n8n implementer** (`scripts/build.js`, `src/**`, `test/**`):

- `scripts/build.js`: versions and `--print-versions`; typed columns in the `tableCreate` helper and the `uctenky`
  table; the receipt nodes in both branches; `5-pecet.json`; "Smaž staré účtenky" and the clean-up note; `--no-ai`.
- New: `src/logic/sha256.js`, `src/logic/receipts.js` (the canonical serialisation lives here; there is no separate
  `canon.js`), `src/logic/receipt.js`, `src/logic/seal.js`,
  `src/nodes/receipt.js`, `src/nodes/seal-check.js`, `src/nodes/seal.js`.
- Changed: `src/logic/visitor.js`, `src/nodes/visitor.js`, `src/nodes/test-result.js`, `src/nodes/visitor.css` (only
  if the box needs it).
- New: `test/unit/receipts.test.js`, `test/unit/seal.test.js`, `test/unit/sandbox.test.js`,
  `test/fixtures/receipts/vectors.json`. Changed: `test/unit/public.test.js`, `test/e2e.js` (`--receipts`;
  `tables-test` gains receipts), `test/public-form.js`.
- `scripts/build.js` also: `{ hours: 168 }` in the existing purge nodes (12); `scripts/validate.js`: the
  test-webhook gate (13).
- `README.md`, `package.json` (test script, both time zones), `CLAUDE.md` (with the nginx line the server
  implementer sends).
- Regenerates `workflows/`, `test/out/workflows/` and `server/workflows/` with the build; nobody edits them by hand.

**Server implementer** (`server/**`):

- New: `server/overeni/demo-seal.py` (seal, stamp, upgrade, trim, index; `--check`, `--sample`, `--no-stamp`,
  `--genesis`), `server/overeni/requirements-ots.in`, `server/overeni/requirements-ots.txt`,
  `server/overeni/preview.py`, `server/overeni/tests/test_seal.py`, `server/overeni/tests/verifier.test.mjs`.
- New: `server/www/overeni.html`, `server/www/overeni.js`, `server/www/overeni-core.js`. Changed:
  `server/www/soukromi.html`, `server/www/index.html`.
- `server/nginx/demo.conf.template`; new `server/nginx/overeni-headers.conf`, `server/nginx/overeni-data-headers.conf`.
- `server/setup.sh` (also the seal backup step in `demo-backup`, 12), `server/remote-deploy.sh` (user check, seal,
  then the cron file), `server/deploy.sh` (tar list and the Python tests), `server/README.md`, `.gitignore`
  (`.venv-ots/`). `server/docker-compose.yml` and `server/n8n.env`: checked, no change (the runners container has
  no `TZ` and runs in UTC; the n8n container has `TZ=Europe/Prague`; section 5's rules make both irrelevant).

**Shared contract:** section 4 and the vectors file. The n8n implementer writes `vectors.json` first (about an hour
in) from the reference code in its tests; the server implementer builds against it and against a fake webhook until
the real one exists. A change to section 4 needs both to agree and the vectors regenerated.

## 19. Deploy steps (later, only after the owner's yes)

1. Locally: `npm test`, `npm run validate`, the e2e and preview checks of section 17, then `npm run load`.
2. `bash server/deploy.sh <ip> --setup` (setup.sh changed: `python3-venv`, the user, the folders). It runs
   the tests (Node and Python), builds `--public`, validates it, copies the kit, imports `5-pecet.json`, creates
   `uctenky` through `setup-tables`, installs the venv and the script, renders nginx with the new locations, runs
   the backup, then one seal (genesis = yesterday UTC, an empty day, stamped on the calendars), and installs the
   cron file last. Not between 00:00 and 00:30 UTC (01:00 to 01:30 or 02:00 to 02:30 in Prague): the genesis day
   would get 409 and only be sealed by the first hourly run.
3. Right after: `https://demo.aspandos.com/overeni` shows one day with "čeká na zápis do Bitcoinu" in
   its Bitcoin column; `/overeni/data/index.json` and the genesis day file load; the result page of a test message shows the box (one
   live message through the public form calls Haiku, so it needs the owner's OK like any public test).
4. The next morning: yesterday's day file chains from the genesis root, its `.ots` exists; a few hours later the
   anchor shows a Bitcoin block, checked on the explorers.
5. The privacy notice and the feature go live in the same deploy.

## 20. Limits, said on the page and in the README

On the page ("Co účtenky dokazují a co ne / What the receipts prove and what they do not", `server/www/overeni.html`)
the limits are four short paragraphs since the plain-words pass of 4 Nov 2026 (section 8). CS:

1. "Zápis v Bitcoinu dokazuje jen to, že soubor dne existoval nejpozději v čase zápisu. Nedokazuje, že účtenky
   nebyly upraveny nebo vynechány ještě předtím. „Ověřeno“ a „Čeká“ tedy znamenají „beze změny od zapečetění“, ne
   „pravdivé už v okamžiku zápisu účtenky“."
2. "Dokud den není v Bitcoinu (obvykle několik hodin po půlnoci UTC), lze ho na serveru zapečetit znovu a tato
   stránka to nepozná, ledaže si jeho kód zapamatoval tento prohlížeč. Dnešní den a den čekající na Bitcoin proto
   chráněné nejsou."
3. "Znovu zapečetit lze i den, který už v Bitcoinu je. Nové razítko by ale neslo pozdější datum (pozdější blok),
   proto porovnejte datum zápisu s datem dne (na opentimestamps.org)."
4. "Zda jsou účtenky úplné a kolik jich bylo, nelze nezávisle ověřit. Nejde o úředně uznané (kvalifikované) časové
   razítko podle evropského nařízení eIDAS; ve skutečném provozu by se použilo razítko kvalifikovaného poskytovatele,
   například PostSignum nebo I.CA."

Then, muted: "Účtenky se po 7 dnech mažou; soubory dnů a jejich razítka (.ots) zůstávají natrvalo." with the link
"Jak se zpracovávají údaje".

EN:

1. "The Bitcoin record only proves that the day file existed no later than the time of the record. It does not prove
   that receipts were not changed or left out before that. So “verified” and “waiting” mean “unchanged since
   sealing”, not “true when the receipt was written”."
2. "Until the day is in Bitcoin (usually a few hours after midnight UTC), it can be sealed again on the server and
   this page would not notice, unless this browser remembered its code. So today and a day still waiting for Bitcoin
   are unprotected."
3. "A day already in Bitcoin can be sealed again too. But the new stamp would carry a later date (a later block), so
   compare the date of the record with the day's (on opentimestamps.org)."
4. "Whether the receipts are complete, and how many there were, cannot be checked independently. This is not an
   officially recognised (qualified) time stamp under the EU's eIDAS regulation; real use would take one from a
   qualified provider such as PostSignum or I.CA."

The same limits run through the page: a waiting day's check says "Do té doby chráněný není", the violet legend says
the day "do té doby by ho šlo na serveru zapečetit znovu, aniž by to tato stránka poznala", the Bitcoin column warns
when a block came more than 72 hours after the day ended, and the tamper test's closing paragraph follows the anchor
state (section 8).

The README's "What it proves and what not" keeps the earlier one-paragraph English wording of the same limits: "the
anchor proves that a day file existed no later than its Bitcoin block … so today and a day still waiting for
Bitcoin are unprotected. A rewritten day would get a new stamp with a later block, so compare the block's date with
the day's (on opentimestamps.org); the page shows the anchor state as the server reports it. …"

(Review, 4 Nov 2026: the earlier "a že se od té doby nezměnil" and "před zapečetěním" understated the window. From
the seal until the Bitcoin attestation the owner can delete the day file, its `.ots` and the state entry, re-seal
from changed rows and restamp, and the page would show ✓ because the browser never reads the `.ots`. A later
rewrite gets a new `.ots` with a later block; the page shows that block's date from the server's own `index.json`,
and the late-block warning when it is more than 72 hours after the day ended. Only this browser's memory, for a
visitor who looked before, catches a re-seal while the day waited.)

(Impersonal on purpose: the earlier "nikdo neupravil" and "provozovatel serveru … může" used masculine forms, and
the operator is the owner.)

The journal (added 4 Nov 2026, 6.5) carries its own limit, so nobody reads the page's log as proof. It is not a
paragraph next to the limits any more: the intro of "Deník serveru" (section 8) says it. CS: "Deník si vede server:
zapisuje do něj, co se zveřejněnými soubory udělal (zapečetění, razítka, zápisy do Bitcoinu a jejich kontrolu,
mazání účtenek po 7 dnech), a každou změnu, kterou u nich zjistí. Je to ale záznam téhož serveru: s plným přístupem
k serveru lze změnit i deník. Nezávislým důkazem je Bitcoin a paměť ve vašem prohlížeči."

EN: "The server keeps this journal: what it did to the published files (sealing, stamps, Bitcoin records and their
checks, deleting receipts after 7 days) and any change it finds in them. It is still the same server's record: with
full access to the server the journal can be changed too. The independent proof is Bitcoin and the memory in your
browser."

The tripwire's own facts (the job never rewrites a day file and replaces a stamp only with its own newer version)
are on the page in the `day_changed` server message (section 8), not in this intro; the journal's `day_changed`
entry says only "a to ne programem serveru". The intro
names "paměť ve vašem prohlížeči" where the earlier draft named "kopie denních souborů uložené jinde"; the
`ots_replaced` entry still names such copies.

(Days sealed before the tripwire existed were given their digest on first use, from their `.ots` where it was
readable, and their `.ots` hash from the file there, on the first run of the new job only; for them the comparison
starts from that run. A day file the earlier job never sealed is not trusted that way, 6.5.)

Also in the README: lead triage is not on the AI Act's high-risk list (Annex III), so the receipts are voluntary good
practice; labelling each result "Claude" or "rules" also covers the transparency question the report raised.

## 21. Open questions for the owner

**Decided, 4 Nov 2026.** The owner took every default below: no published prompt
text, no off-server copy, the one modest link from the landing page (question 3, answered earlier the same day),
pycryptodomex 3.24.1, an all-invalid day sealed with `count` 0, no clock check, the exact reasons kept public, row id
and time as the receipt number, and the own `overeni` rate-limit zone. The code already does all of this
(`server/overeni/requirements-ots.txt`, `server/nginx/demo.conf.template`), so nothing changed. The questions stay
below as the record.

1. Publish the prompt text (`/overeni/data/prompt-<12 hex>.txt`) so anyone can recompute the prompt version? Default
   in this design: no; the hash still shows when the prompt changed.
2. Keep a copy of the day files and `.ots` off the server (they are public and tiny, for example a monthly download
   to this PC)? The nightly seal backup (section 12) covers a lost data folder, not a lost server: then a new
   genesis starts a second, unlinked chain, though the old Bitcoin anchors remain valid for any copy. Default: no.
3. Link `/overeni` from the landing page (section 11)? Default: yes.
4. Pin pycryptodomex 3.23.0 instead of 3.24.1? 3.24.1 was released on 11 Oct 2026 (24 days before this review) and
   is native code; the `--exclude-newer 2026-10-21` cut-off lets it in. Default in this design: keep 3.24.1 (the
   cut-off rule), but `--exclude-newer 2026-10-10` would give 3.23.0 if the owner prefers the older one.
5. A day where every row is invalid (for example a `uctenky` table with stale column types, 4.1): seal it with
   `count` 0 and `invalid` N, which is permanent, or stop with a hard error and seal nothing until fixed? Default:
   seal and log every id, as for any invalid row; the e2e test guards the known cause.
6. Check the clock before sealing (compare with the `Date` header of a calendar or explorer answer and refuse to
   seal when it is more than 10 minutes off)? A clock that jumps forward would seal the days up to the wrong date
   empty, for good. Default: no, the server's NTP sync (systemd-timesyncd on Ubuntu 24.04) is trusted, but the
   check is about 20 lines.
7. Keep the exact rules-path reasons public (`http_401`, `daily_cap`, `ai_off`, section 16)? They tell the public
   for 7 days when the API key failed or the cap was hit, and the day files show daily message counts for good.
   Alternative: one public code `ai_unavailable` and the detail only in n8n. Default: keep the detail (it is what
   the receipt is for).
8. Receipt numbers repeat across quiet weeks and after a restore (4.1). Keep the row id with the time to the second
   (this design), or number receipts within the day (1, 2, 3 by `t`) at seal time? The second is cleaner on the page
   but the result box could not show it, because the number is known only after the seal. Default: row id and time.
9. Rate limit for `/overeni`: its own zone at 120 requests a minute, burst 40 (section 9), or the shared `pages`
   zone? Default: its own zone.

## 22. Estimate (AI coding agent time)

- n8n implementer: 5 to 7 hours (logic and vectors 2 h, build and nodes 1.5 h, box 1 h, tests and e2e 2 h).
- Server implementer: 7 to 9 hours (cron script and its tests 3.5 h, page and verifier 3 h, nginx, setup, deploy
  scripts and docs 1.5 h).
- Joint local run and fixes: 1 to 2 hours. No paid service; the calendars and explorers are free and need no
  account.
- The review's corrections add about 1 to 2 hours: the sandbox and two-time-zone test runs, the timeouts and lock
  handling with their tests, the seal backup step and the validate gate. In total 14 to 20 hours.

## 23. Not verified while writing this

- The `n8nio/runners` image's launcher env rules (made irrelevant by the pure-JS SHA-256).
- `opentimestamps-client` 0.7.2 on Ubuntu 24.04 with Python 3.12 and OpenSSL 3 (python-bitcoinlib's ctypes load);
  the deploy smoke test checks it. On Windows the real client runs in the local tests through
  `server/overeni/tests/ots_windows.py` (section 17).
- The server's CPU architecture (`uname -m`); uv writes the hashes of every file of each pinned version, so the
  requirements work on x86_64 and aarch64 alike, but the pycryptodomex wheel choice was not tried there.
- How long the calendars take to reach Bitcoin today (usually a few hours).
- The worked example in 4.9 was first computed with node:crypto and Python hashlib only. The review recomputed every
  vector (all match, the tamper values and both 11-05 roots included), and the implementations now reproduce it:
  `sealDay` in `test/unit/seal.test.js`, `overeni-core.js` in `verifier.test.mjs` and demo-seal in `test_seal.py`
  (`test_design_vectors`, `test_shared_vectors`).
- The /overeni page after the plain-words pass (section 8) was checked in headless Chrome only (Playwright with the
  installed Chrome, `test/overeni-variants.mjs` and `test/shoot-plain.mjs`), not in WebKit, Firefox or on a real
  phone, and nobody without an IT background has read the new copy yet (`test/out/overeni/plain/changes.md`). Its
  sentence "Zápis bývá z následujícího dne, pár hodin po půlnoci UTC" follows from the 00:40 UTC seal and the usual
  few hours, not from live data.
- The Google files' version history (kept with no fixed end, cannot be cleared, seen only by the owner and the
  service account) is described as `soukromi.html` and README.md state it; it was not checked against Google's
  documentation while this document was updated.
- Checked in the review against the installed code: the Data Table SQL (id without AUTOINCREMENT, the `createdAt`
  default, date filter binding, the default `anyCondition`, `alwaysOutputData`, `createIfNotExists`), the task
  runner's sandbox preamble, its 300 s timeout and its env (no `TZ`, no `crypto` global, no built-in modules),
  the Respond to Webhook status range, the Read/Write File node's `O_TRUNC`, and the ots 0.7.2 flags, exit codes,
  `.bak` handling and missing calendar timeout (source from PyPI). Checked live: the four calendars and both
  explorers answer, and the Esplora endpoints return `merkle_root`.
- Not run: `nginx -t` on the new locations (no nginx here; the quoting rule is from the nginx documentation),
  Debian cron's DST behaviour (from the man page), the sandbox test against the real task runner (it copies the
  preamble), `os.link` and the file modes on the server's filesystem, and EDPB Guidelines 02/2025 para 52 (no
  longer relied on, section 16).
