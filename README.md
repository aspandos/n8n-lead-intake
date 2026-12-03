# Lead intake on autopilot (n8n)

A small, working business automation for a made-up Czech company, built in n8n. A customer fills in the inquiry form;
the flow checks the details, looks the company up in ARES (the Czech business register), sorts the message with
Claude (poptávka, reklamace, dotaz or spam, with a priority, a one-line summary and a reply draft), stores the lead,
sends the team a summary with the draft to review and confirms receipt to the customer. Every morning at 07:30 the
team gets an overview of the leads since the previous morning.

It runs with no accounts at all: by default the leads and the outgoing e-mails go to n8n's built-in Data Tables.
Set `output` to `google` (see Settings) and the same flows write to a Google Sheet and send through Gmail. Next to the
Data Tables, each stored lead can also be copied to two Google Sheets files, a private one for the team and a public
overview (see Google Sheets copy). In the local build each stored lead also becomes a Lead in a Salesforce org,
without the name, e-mail or message text (see Salesforce record).

## What it shows

- **Integration through APIs:** ARES (public REST, no key), the Claude Messages API, Google Sheets and Gmail, and
  Salesforce (n8n's Salesforce node over OAuth 2.0 with PKCE, local build).
- **AI with guard rails:** structured JSON output with a fixed schema, the customer's text fenced off as data,
  retries with `retry-after`, a server-side fallback model on refusals, and a rule-based fallback whenever the AI
  step is off, fails or answers in the wrong shape. Links (bare domains included), e-mail addresses and
  international phone numbers are stripped from the AI's reply draft. The customer never receives AI text; the
  team reviews drafts.
- **Data care:** the name and e-mail fields never go to the AI, only the message text (which the form asks not to
  fill with sensitive data) and the public company data. In the local build the message first passes a local
  personal-data filter (rules and word lists, vendored from the author's insurer demo), which replaces the names,
  phones, e-mails, accounts, addresses and other details it finds with stand-ins such as `[jméno A]`; Claude's
  summary gets the allowed kinds back afterwards, and the reply draft never does. If the filter fails, nothing goes
  to Claude and the rules sort the lead. The filter misses some details (see Personal-data filter). The
  confirmation e-mail never quotes the submitted text, so the form cannot relay spam. n8n deletes the data of
  successful runs within about an hour.
- **Testability:** the logic lives in plain JavaScript modules under `src/logic/` with unit tests; the build pastes
  them into the n8n Code nodes, so the tests and the workflows run the same code.

## The workflows

| File | Name in n8n | What it does |
|---|---|---|
| `workflows/0-tabulky.json` | Poptávky 0: tabulky (příprava a kontrola) | Creates the Data Tables (`poptavky`, `odchozi_posta`, `ai_volani`, `uctenky`). |
| `workflows/1-prijem.json` | Poptávky 1: příjem a třídění | The form, validation, ARES, triage (Claude or rules), storing, the decision receipt, both e-mails. |
| `workflows/2-ranni-prehled.json` | Poptávky 2: ranní přehled | 07:30 Europe/Prague: leads since the previous report, by category and priority, urgent ones listed, and how many leads the rules sorted because the personal-data filter failed (receipts with `filter_down`). |
| `workflows/3-chyby.json` | Poptávky 3: chyby | Error workflow: an alert to the team with the failed node and execution link. |
| `workflows/5-pecet.json` | Poptávky 5: pečeť dne | `POST /webhook/pecet-dne`: one UTC day's receipts sorted, chained with SHA-256 and summed up in a day file (read-only; see Decision receipts). |

The lead intake, step by step:

1. **Form** (n8n Form Trigger, Czech): Jméno a příjmení, E-mail, IČO (optional), Zpráva, consent.
2. **Validate:** an e-mail and consent are required. A malformed address only adds the flag `email_invalid`: the
   lead is kept for the team, and no confirmation is sent (an address over 254 characters is not stored at all). A
   missing or wrong IČO only adds a flag too. The IČO is padded to 8 digits and checked with the mod-11 checksum
   before ARES is called.
3. **ARES:** official name, seat, legal form, liquidation and closure (from the register status, because ARES
   leaves `datumZaniku` out for many closed firms). Not found, closed or unreachable never stops the lead.
4. **Filter, then triage:** in the local build, **Skryj osobní údaje** sends the message to the local filter, and
   only its hidden text goes on. Claude returns category, priority, summary, language and a reply draft as
   schema-checked JSON. 429, 5xx and 529 are retried with the same request (at most twice, honouring
   `retry-after`); anything else falls back to the rules. **Vrať údaje** then puts the allowed details back into
   the summary and replaces any stand-in in the draft with "(vynecháno)" or "(left out)". The public build has no
   filter yet.
5. **Store and notify:** the row goes to the `poptavky` table (or the Google Sheet), the team gets a summary with
   the ARES data, flags and the draft, and the customer, when the address is valid, a fixed confirmation in their
   language. Spam is stored,
   marked `spam`, and gets no e-mails.
6. **Receipt:** every stored lead, spam included, also gets one row in the `uctenky` Data Table (both stores).
7. **Copies:** the Google Sheets copies when their IDs are set, then, in the local build, one Lead in Salesforce
   (`output: local` only, like the copies).

## Decision receipts

Each stored lead gets a receipt of how it was sorted, with no personal data in it: Claude or the rules (and, for the
rules, why: `ai_off`, `daily_cap`, `request_failed`, `http_NNN`, `refusal`, `stop_max_tokens`, `stop_other`,
`bad_json`, `filter_down` or `other`), the model id, whether the server-side fallback model answered, category, priority, the
validation flags from a fixed list, whether ARES found the firm, and the prompt and workflow versions. n8n adds the
receipt number (the row id) and the UTC time. No message text, IČO, firm name or IP address; the raw AI error text
is mapped to a fixed code and the model id is pattern-checked. The full design is `DESIGN-RECEIPTS.md`.

- **Versions:** the build computes the prompt version (SHA-256 of the system prompt and the output schema) and the
  workflow version (SHA-256 of a manifest: the variant, the n8n version, the settings and a hash of every file in
  `src/logic/`, `src/nodes/`, `scripts/build.js` and `scripts/inline.js`) and writes both into every "Nastavení".
  `node scripts/build.js --print-versions [--test|--public]` prints the manifest and both. A setting changed by hand
  in the editor does not change the workflow version.
- **The seal:** `POST /webhook/pecet-dne` with `{"date": "YYYY-MM-DD", "prev_root": "<64 hex>"}` reads that UTC day's
  receipts (and counts the day before's, as a check for late ones), sorts them by time and number, chains them
  (`entry_hash = SHA-256("uctenka/1\n" + previous + "\n" + C(receipt))`, starting from the previous day's root) and
  answers with the day file whose root, `SHA-256("den/1\n" + C(header))`, the next day builds on. `C` is a fixed
  canonical JSON. A day can be sealed from 00:30 UTC of the next day (409 before), a bad date or root gets 400, a row
  that breaks a rule is left out and counted in the day file (`invalid`). The webhook only reads: on the public
  server a cron job calls it every hour, recomputes everything, publishes the files and anchors each day file in
  Bitcoin through OpenTimestamps (`server/`). Here, `node test/seal-local.js <date>` stands in for the publishing
  step (no anchor): it writes `day-<date>.json` and `receipts-<date>.json` to `test/out/receipts-local/`.
- **One format, three places:** `src/logic/receipts.js` (canonical serialisation, the receipt rules, hash inputs,
  day and receipts file shapes, the trim, a checker) and `src/logic/sha256.js` are self-contained ES modules, used
  by the n8n nodes, the unit tests and the browser verifier alike. `test/fixtures/receipts/vectors.json` pins the
  bytes (regenerate it with `node test/fixtures/receipts/make-vectors.js`, which uses only node:crypto).
- **What it proves and what not:** the anchor proves that a day file existed no later than its Bitcoin block. It does
  not prove that receipts were not changed or left out earlier: until the day is anchored in Bitcoin (usually a few
  hours after midnight UTC) it can be sealed again on the server, so today and a day still waiting for Bitcoin are
  unprotected. A rewritten day would get a new stamp with a later block, so compare the block's date with the day's
  (on opentimestamps.org); the page shows the anchor state as the server reports it. Whether the receipts are
  complete, and how many there were, cannot be checked independently. This is not a qualified time stamp under eIDAS; real use would take one
  from a qualified provider such as PostSignum or I.CA.
- Lead triage is not on the AI Act's high-risk list (Annex III), so the receipts are voluntary good practice;
  labelling each result "Claude" or "rules" also answers the transparency question.
- Receipt numbers are SQLite row ids without AUTOINCREMENT: they start again at 1 when the table is empty (after a
  backup restore, or after 7 days with no stored lead on the public demo). A receipt is named by its UTC date,
  number and time.

## Personal-data filter (Filtr osobních údajů)

The local and test builds send the message text through a small Python service before Claude, so Claude reads
stand-ins such as `[jméno A]` or `[telefon B]` instead of the details. The full design and what was built are in
`DESIGN-SHIELD.md` (section 0).

- **The service:** `server/shield/server.py`, standard library only, on http://127.0.0.1:8077. `npm start` starts it
  next to n8n; `npm run shield` starts it alone. It needs `python` 3.11 or newer on the PATH. It stores nothing and
  logs only start, stop and errors, never a message or a detail.
- **The filter:** a copy of `assistant/sensitive.py` and its word lists from the author's insurer demo, in
  `server/shield/vendor/`, with the hash of every file in `server/shield/SOURCE.json`. `node scripts/sync-shield.js`
  takes a new copy; `--check` compares it (`npm test` warns on drift, `server/deploy.sh` stops). The vendored files
  are never edited here.
- **The API:** `POST /v1/hide` `{v, lang, text}` answers the hidden text and the held details; `POST /v1/restore`
  puts details back into Claude's summary; `GET /v1/health` names the filter's hash. One language per message,
  from the same language guess the rules use (English, else Czech).
- **What comes back:** in the summary, names, e-mails, phones, addresses, places and references, unless the value
  looks like an account, card, birth or ID number; passwords, cards, health details and the like stay stand-ins.
  The reply draft never gets a detail back: every stand-in there becomes "(vynecháno)" or "(left out)". The team
  e-mail flags `draft_standin_removed`, `filter_leftover` (a stand-in left in the summary) and
  `filter_restore_failed`.
- **Failing closed:** if the filter does not answer, answers in the wrong shape, names another filter hash, or the
  hidden text still holds a detail it held, nothing goes to Claude. The rules sort the lead, flagged
  `ai_fallback: filter_down: <code>`, and the receipt says `filter_down`. A retry after a 429 or a 5xx sends the
  first request again, never the raw text.
- **When the filter fails:** a stored lead whose receipt says `filter_down` also gets one alert row in
  `odchozi_posta` (kind `chyba`, subject "Filtr osobních údajů neodpověděl: účtenka č. N"), with the receipt's number
  and time, the failure code and what to check, never a value of the lead (local output, like the Sheets and
  Salesforce alerts). The 07:30 report counts those receipts in its subject and text.
- **Rules around the filter:** `server.py` adds four rules to the copied filter, each of which only hides more: a
  9-digit number after an ID cue that the filter filed as a phone gets the ID label (so it stays hidden in the
  summary); later Czech forms of a found name ("pro Pokusnou") are hidden; a few first-person health phrases
  ("jdu do nemocnice", "I'm having surgery") are hidden; and an English address that ran past its postcode is cut
  back to it.
- **Checks:** `npm run validate` refuses a build where any path reaches the Claude node without passing **Skryto?**,
  where a node of the filter chain is missing or disabled, where a checking node is set to continue on error (only
  the two filter calls and Claude may, because the next node reads their error), or where Claude's body is anything
  but the hidden request.
- **What it cannot do:** it is rules and word lists. On the insurer demo's own unseen made-up messages it hid 263 of
  309 details (85.1 %); this demo's messages hold few details and are not measured that way. With the filter on,
  Haiku sorted the 40 test messages as well as without it (40/40 category, 36/40 priority, 9 Nov 2026). An inflected repeat of
  a name, or a 9-digit ID number that looks like a Czech mobile number, can get through. The form still asks people
  not to write personal data in the message.
- **The public demo:** `PUBLIC_SETTINGS.shield` is `false`, so the server runs as before. Switching it on needs a
  container for the service, a line in the privacy notice and a deploy, all waiting for the owner's yes.

## Run it locally

Needs Node.js 24 or newer, and Python 3.11 or newer for the personal-data filter. Everything stays in this folder:
n8n keeps its data in `./.n8n` (git-ignored) and listens on 127.0.0.1 only, so other devices on the network cannot
reach it. The filter listens on 127.0.0.1 too.

```bash
npm install
```

```bash
npm start
```

When n8n prints "Editor is now accessible", open http://127.0.0.1:5678 and create the owner account straight
away (it stays local). Then, in a second terminal:

```bash
npm run load
```

```bash
curl -X POST http://127.0.0.1:5678/webhook/setup-tables
```

`npm run load` imports and publishes the five workflows (re-run it after every `npm run build`) and, the first
time, three empty credentials: "Anthropic (demo)", "Google Sheets (demo)" and "Salesforce (demo)". The `curl` call creates the Data Tables (it is safe to repeat:
existing tables are kept; after this change, run it once more for `uctenky`). It never changes an existing table's
columns, so a `uctenky` left from an earlier try with other column types must be deleted in the editor first (the
e2e receipts check fails on one).

The form is now at http://127.0.0.1:5678/form/poptavka. Submitted leads and the e-mails that would go out show up
in the editor under Data Tables.

### Settings

Flows 1, 2 and 3 each start with a **Nastavení** node holding the same `config`. Change `DEFAULTS` in
`scripts/build.js`, then run `npm run build` and `npm run load`; that keeps the three in step. (Edits made in the
editor work too, but must be made in all three, and the next `npm run load` overwrites them.)

| Key | Default | Meaning |
|---|---|---|
| `company` | `Demo s.r.o.` | Signs the customer confirmation. |
| `teamEmail` | `tym@example.com` | Gets the lead summaries, the morning report and error alerts. |
| `output` | `local` | `local`: Data Tables. `google`: Google Sheets and Gmail. |
| `aiEnabled` | `true` | `false` sorts every lead with the rules only. |
| `model` | `claude-opus-5-5` | Any Claude model with structured output. |
| `sheetUrl` | empty | The Google Sheet for `output: google`. |
| `sheetsPrivateId` | empty | The private Google Sheets copy (see below). Empty: that copy never runs. In `DEFAULTS` only a local test file; the server's file goes in `PUBLIC_SETTINGS`. |
| `sheetsPublicId` | empty | The public overview copy. Empty: that copy never runs. Same rule. |
| `siteUrl` | empty | The public demo's address (`https://...`) for the overview's `/overeni` links; empty: the path alone. |
| `shield` | `true` | Runs the personal-data filter before Claude (see below). The public build has it `false` until the owner switches it on with the privacy notice. |
| `shieldUrl` | `http://127.0.0.1:8077` | The filter's address, written into the two filter nodes at build time (`http://shield:8077` in the public settings, for the planned server container). |
| `salesforceEnabled` | `true` | One Lead per stored lead in Salesforce (see below). The test build sets it to `false` (except `--salesforce` and `--salesforce-fail`), the public build too and leaves the nodes out. |

**Claude:** open Credentials > Anthropic (demo) and paste an API key. Without a key the call fails and every lead
is sorted by the rules, flagged `ai_fallback`. One lead should cost one to two US cents on Opus 5.5; that is an
estimate from the prompt size, not a measured bill. `max_tokens` is 4000 (thinking included), which caps a single
request at about eight cents; an answer cut off there falls back to the rules.

**Google:** set `output` to `google` and `sheetUrl` to the sheet, give the sheet a tab named `Poptávky`, and pick
your Google Sheets and Gmail credentials on the Google nodes (a separate demo account is best). The tab's columns
are Přijato, Jméno, E-mail, IČO, Firma, Sídlo, ARES, Kategorie, Priorita, Shrnutí, Třídění, Stav. The team summary
is sent before the customer confirmation, so a refused customer address cannot cost the team its summary. This
either/or branch is unchanged by the copy below, which runs only with `output: local`.

### Google Sheets copy (Kopie do Google Sheets)

With `output: local`, each stored lead can also be copied to two Google Sheets files. The Data Tables stay the main
store; the copies are extras that can fail without losing anything.

- **Private file**, for example "Poptávky demo (soukromé)": the stored lead row under its Czech headers (Přijato,
  Jméno, E-mail, IČO, Firma, Sídlo, ARES, Kategorie, Priorita, Shrnutí, Třídění, Stav) plus `Účtenka`, the receipt
  number. The public demo's form asks for no name or e-mail, so there the two contact columns are left out, and so is
  Shrnutí, which can hold the visitor's own words (on the rules path it is the message's first sentence, up to 160
  characters) and would outlive the 7 days in the file's version history. The IČO cell is filled there only when ARES
  found the IČO for a firm (`found` or `closed`, not a sole trader): a sole trader's IČO names a person, and the field
  is free text, so a typo, a name or a person's DIČ (which `cleanIco` leaves as typed) stays out too, and so does any
  IČO that ARES could not confirm.
- **Public file**, for example "Poptávky demo (veřejný přehled)", anyone with the link can view: the hour in Prague
  time, category, priority, Claude or the rules, the rules' reason code, the receipt number and, in the public build,
  the link to its check (`<siteUrl>/overeni#u-<UTC date>-<number>`). It is built from the stored receipt alone, so it
  holds no field that `/overeni` does not show (no language, model or versions). It shows each row at once, though,
  while `/overeni` shows a receipt only after its day is sealed; the hour column hides nothing, since `/overeni` later
  shows the second.

**Gate:** each copy sits behind an IF node ("Soukromý list?", "Veřejný list?") that is false while its ID is empty or
blank, so with the defaults no Google node runs and both builds behave as before. `npm run validate` fails if a
Google Sheets node after "Ulož poptávku" or in the clean-up could run without its gate (a disabled gate, or one set
to continue on error, counts as none: both pass the item to their true output), or reads a different setting than its
gate. The test build always empties both IDs, so the e2e leads never reach your files.

**The files' IDs:** the build and `npm run validate` refuse one file for both copies (the private row would land in
the file anyone with the link can view) and a file that the local and the public build both write to. Local rows hold
names and e-mails, the local build has no clean-up, and its receipts never reach `/overeni` (their numbers come from
the local n8n and can repeat the server's), so the server's files go in `PUBLIC_SETTINGS` only.

**The public pages:** `server/www/soukromi.html` and `index.html` describe the copy only while the public build has
it on. Their Google passages wait in `<!-- sheets-copy: ... -->` comments; to switch the copy on, remove those markers
(the text inside stays) in both pages and set "Poslední změna" to the deploy date. `npm run validate` (which
`deploy.sh` runs after the public build) fails when the pages and the public build disagree, and when only one of the
two public IDs is set: the pages describe the two files together.

**Order and failures:** the copies run after the receipt and the e-mails (in the public build, after the visitor's
result page). A Google error goes to the copy's error output: the run stays successful and one alert row lands in
`odchozi_posta` ("Kopie do Google Sheets se nezapsala: soukromý list, účtenka č. 41", with Google's error text,
n8n's message and Google's own reason, and none of the lead's values), next to the error workflow's alerts. A failed
run would keep the lead's data for 7 days (n8n keeps failed runs) and the visitor would get an error after the
result; the alert row avoids both. The missing row can be added by hand: the private one from `poptavky`, the public
one from the receipt in `uctenky`.

**Google's quota:** in n8n 2.45.7 each copy makes three read requests and one write (the append reads the sheet
twice and the tab once), and each call fetches a new sign-in token. Google allows 60 reads a minute per user, here the
service account, so about 10 leads a minute. nginx lets a burst of 20 form posts through, and bot runs that never
open the result page all go on together when their 10-minute wait ends: a burst then brings 429 errors, so some rows
are missing, with two alert rows per lead. Nothing loops and nothing else is lost. A higher quota can be requested in
the Cloud console (APIs & Services > Google Sheets API > Quotas). There is no retry: `retryOnFail` would not help (n8n
retries only a thrown error, and the error output catches it first), and a Wait node would hold the visitor's run.

**Clean-up (public build):** workflow 4 reads each file at hh:20 (private) and hh:02 (public) and deletes the rows
older than 168 hours by the time column (`Přijato`, or `Hodina (Praha) / Hour (Prague)`, where a row goes once its
whole hour is past; just after the full hour, so like the tables a row stays at most about an hour past the 168). It
reads the times the automation writes, ISO dates and times with or without a zone, the Czech "4. 11. 2026 14:30"
and dates typed into the sheet (as Prague time); in the autumn hour that happens twice it takes the later one. A row
whose time it cannot read ("11/4/2026", text, an empty cell), or whose time lies more than a day ahead (a typed 2062
would otherwise never be old), is never deleted: the run fails with the row numbers and the error workflow alerts
the team every hour until the time is fixed or the row is deleted. Runs of old rows are deleted bottom first, at
most 40 a run, so the row numbers of the next run stay right and a second run deletes nothing more. That holds only
if each plan runs once: `npm run validate` refuses `retryOnFail` or `maxTries` on the clean-up's Google nodes, and
"Spustit ručně" (which starts every chain at once) belongs between hh:30 and hh:55 only, away from the runs at hh:02,
hh:15 and hh:20. The clean-up reads only the file's first tab. The local build has no clean-up (like its Data
Tables).

**Switching a copy off:** the clean-up reads the same setting as the copy, so an empty ID stops it too. Before
emptying `sheetsPrivateId` or `sheetsPublicId`, deleting the service account or switching the demo off for good,
delete that file in Google Drive and empty the bin (or delete its rows by hand). While n8n is stopped nothing is
deleted from the files either: for a stop of more than a few hours, set the public file to Restricted first.

Setup, once:

1. In the Google Cloud console (a free Google account is enough), create a project, enable the Google Sheets API,
   create a service account and add a JSON key to it.
2. In the n8n editor (on the server through the SSH tunnel, see `server/README.md`), open Credentials > Google Sheets
   (demo) (type Google Service Account API, imported empty by `npm run load` and the deploy) and fill in Service
   Account Email (`client_email` from the key) and Private Key (`private_key`). Leave "Impersonate a User" off. Then
   delete the downloaded key file; it never goes into this folder.
3. Create the two Google Sheets files. In each: File > Settings > Time zone (GMT+01:00) Prague, and leave the tab
   the file starts with empty (the nodes use it by its id, `gid=0`, so it may be renamed but not deleted; the first
   copy writes the header row; keep the headers as they are). Keep every row on that first tab: the clean-up never
   reads other tabs. Freeze no rows, not even the header: once the spare rows of a new file are used up, Google
   refuses a deletion that would remove every row that is not frozen, so a quiet week with only old rows would make
   the clean-up fail every hour. Share both with the service account's e-mail as Editor. Set the public one to
   "Anyone with the link: Viewer" (optionally switch off download, print and copy for viewers); keep the private one
   restricted.
4. Put the server's file IDs (the part of each address between `/d/` and `/edit`) into `PUBLIC_SETTINGS` in
   `scripts/build.js` as `sheetsPrivateId` and `sheetsPublicId`, both, with `siteUrl: "https://<the demo's host>"`.
   `DEFAULTS` may hold other files for local tries; the build refuses the same file in both, because local rows hold
   names and e-mails, the local build has no clean-up, and its receipts never reach /overeni. Then switch the pages on
   (see "The public pages" above), run `npm run build -- --public` and `npm run validate`, and deploy.

Limits: a free Google account comes with no data processing agreement (a client would use Google Workspace with
Google's DPA), so Google is not the controller's processor; Google keeps every deleted row in the file's version
history for as long as the file exists (the controller and the service account can open it), and neither the editor
nor the Drive API can delete revisions of a Google Sheets file, only deleting the whole file does; for a real bound,
replace each file monthly with File > Make a copy (a copy has no history), new IDs and a deploy, then delete the old
file and empty the bin; viewers can copy the public file; a hand sort of a file in the second between the clean-up's
read and its deletions could shift the rows it deletes, so do not sort at hh:02 or hh:20.

### Salesforce record (Záznam v Salesforce)

With `output: local` and `salesforceEnabled: true` (the default in the local build), each stored lead also becomes one
**Lead** in a Salesforce org, created by n8n's Salesforce node after the e-mails and the Google Sheets copies (the
lowest branch, so n8n runs it last). Local build only: the public build has no Salesforce node, and the test build
switches it off unless it is built with `--salesforce` or `--salesforce-fail`. The logic is `src/logic/salesforce.js`;
`scripts/salesforce-gate.js` holds the gate that `npm run validate` checks.

**Why a Lead:** an inbound inquiry that nobody has qualified yet is what Salesforce's Lead object is for, and ARES
gives the Company field it requires. Every sorted message gets one, complaints and questions included; routing
complaints to a Case would be the next step. Standard fields only, so a new org needs no setup:

| Field | Value |
|---|---|
| Last Name | `Poptávka č. <receipt> (<UTC date>)`. Required. Unique, because a receipt is named by its UTC date and number, so the org's duplicate rules have nothing to match. |
| Company | ARES's name of a firm it found (a closed one too); `podnikající fyzická osoba` for a sole trader; otherwise `Neuvedeno (web)`. |
| Lead Source | `Web` |
| Status | `Open - Not Contacted`; spam `Closed - Not Converted`, so it never sits in the open queue. |
| Rating | `Hot`, `Warm` or `Cold` from the priority. |
| Street, City, Zip/Postal Code | The seat of a firm ARES found, split from ARES's text address (`Jankovcova 1522/53, Holešovice` / `Praha 7` / `170 00`); empty for anyone else, or when the address has another shape. Country stays empty: with State and Country/Territory Picklists on it must match the org's own list. |
| Description | Category, priority, Claude or the rules (with the reason code), the ARES state, the IČO and the seat only for a firm ARES found, the validation checks, the receipt number and time. |

**Never in Salesforce:** the name, the e-mail, the message text and the summary (on the rules path the summary is the
message's first sentence), nor a sole trader's IČO, name or seat. It is the rule of the public demo's private Google
Sheets row; the category, priority, path and checks come from the stored receipt, whose values are all from fixed
lists.

**Failures:** a Salesforce error (an expired sign-in, a picklist value the org does not have, the daily API limit) goes
to the node's error output: one alert row in `odchozi_posta` ("Záznam v Salesforce se nevytvořil: účtenka č. 41", with
n8n's message, Salesforce's text and error code, none of the lead's values), and the run stays successful. n8n merges
the Lead the node tried to write into the error item; the alert reads only the error, its code and its HTTP status.
There is no retry: a create repeated after a timeout, when Salesforce had saved the first one, would make a second Lead
(`npm run validate` refuses `retryOnFail` and `maxTries` there).

**Sign-in:** the OAuth 2.0 web-server flow with PKCE (n8n's "Salesforce OAuth2 API" credential sends the PKCE
challenge and the client secret) through an External Client App: since Spring '26 a new org cannot create a classic
Connected App. n8n keeps the refresh token in the credential "Salesforce (demo)" (`SalesforceDemo01`, imported empty
by `npm run load`); the app's default refresh-token policy keeps it valid until revoked.

Setup, once, in a free Developer Edition org:

1. Sign up at https://developer.salesforce.com/signup. The username has the shape of an e-mail address but does not
   have to exist; the e-mail field must be real, for the verification mail.
2. Setup > Quick Find "External Client App Manager" > New External Client App: a name, the contact e-mail,
   Distribution State "Local". Under API tick Enable OAuth; Callback URL
   `http://localhost:5678/rest/oauth2-credential/callback` (the "OAuth Redirect URL" the n8n credential shows); OAuth
   scopes "Full access (full)" and "Perform requests at any time (refresh_token, offline_access)"; leave PKCE and
   "Require secret for Web Server Flow" on. Create.
3. The app's Settings tab > OAuth Settings > Consumer Key and Secret (Salesforce first e-mails a code). Open the n8n
   editor at http://localhost:5678, not 127.0.0.1: the sign-in comes back to localhost, and n8n's login cookie belongs
   to the address the editor was opened at. Credentials > Salesforce (demo): Environment "Production", Client ID = the
   Consumer Key, Client Secret = the Consumer Secret, Save, then "Connect my account", log in to the org and Allow. A
   new app can take up to 10 minutes before Salesforce accepts it.
4. Check it: `npm run build -- --test --no-ai --salesforce`, `node scripts/load.js --test`,
   `node test/e2e.js --salesforce`, then find the printed Lead in the org's Leads tab. Finish with `npm run load`.

**Workato (the owner's Free account):** the recipe "Hot lead → úkol v Salesforce" in the project "Lead Intake" reads
the same org. Trigger: Salesforce New record, object Lead, with the trigger condition Rating equals `Hot` and Lead
Source equals `Web` (only those make a job; Workato checks every 5 minutes). Action: Salesforce Create record, object
Task: Subject `Zavolat do 24 h: <Last Name>`, Name ID the Lead's ID, Priority High, Status Not Started, Due Date Only
the formula `today + 1.days`. It lives in the Workato account, not in this folder. Tested on 5 Nov 2026 with
`test/salesforce-samples.js`: started with "pick up events from an hour ago", it ran 3 jobs (the Hot Leads č. 26,
27 and 33), 1 Workato task each, none failed, and each of those Leads shows its Task "Zavolat do 24 h: …" due the
next day under Activity.

**The server:** not set up. It would take the owner's yes, a privacy-notice passage (Salesforce as a processor, where
the org's data is kept), a 7-day clean-up of the Leads, and a "Salesforce JWT API" credential (a certificate on the
app) instead of OAuth, because the OAuth sign-in's browser redirect cannot pass nginx.

## Tests

```bash
npm test
```

```bash
npm run validate
```

```bash
npm run load:test
```

```bash
npm run e2e
```

```bash
npm run load
```

- `npm test`: unit tests of the logic with recorded ARES responses (no network, no n8n), run twice, under
  `TZ=UTC` and `TZ=Europe/Prague` (the server's task runner runs in UTC, the local one in Prague time).
  `test/unit/salesforce.test.js` covers the Lead, the alert, the gate in every build and the build flags.
  `test/unit/sandbox.test.js` runs the built receipt and seal Code nodes inside a vm context with the preamble of
  n8n's task runner (patched prototype functions, frozen built-ins, input from another realm), where `instanceof`
  and prototype checks fail. `test/unit/sheets.test.js` covers the Google Sheets rows, the gate and what the
  clean-up deletes (old, new, unreadable, typed by hand, sorted by hand, both Prague time changes).
  `test/unit/shield.test.js` runs the filter service on a free port (never 8077) and checks hiding, restoring and
  every way the chain fails closed; `shield-gate.test.js` checks the validate gate; `claude-stub.test.js` and
  `eval.test.js` check the fake Claude, the e2e checks and the eval helpers. `npm test` also runs the filter's 63
  Python tests (`server/shield/tests/`).
- `npm run validate`: checks every workflow file against the installed n8n's node definitions without starting it,
  that every Code node's code compiles, that the builds that get published keep every test webhook disabled
  (`pecet-dne` is the only open webhook of `5-pecet.json`), that no Google Sheets node of the copy can run
  without its gate and no clean-up deletion retries (`scripts/google-gate.js`), that no build writes both copies to
  one file and the local and public builds share none, and that `server/www` describes the copy exactly when the
  public build has both IDs set. It also checks the intake canvas (`scripts/check-layout.js`, with n8n 2.45.7's own
  node and name sizes): no overlapping nodes or names, no wire through a node or over a note's text, every node
  inside its stage's frame.
- `npm run load:test`: builds the workflows with the test webhooks switched on (into `test/out/workflows/`) and
  loads them. The normal build keeps those webhooks as disabled nodes, because they have no authentication:
  `lead-test` runs a lead and returns the result (with the receipt it would get), `report-test` builds a report
  from given rows, `tables-test` returns every stored row and receipt, `pecet-test` seals a day from given rows
  and time.
- `npm run e2e`: sends the twelve sample leads in `test/leads.json` through the running n8n (real ARES calls, no
  AI) and checks each one's receipt, builds a morning report from given rows, seals the fixture days through
  `pecet-test` (the vector roots, byte for byte) and a past day through `pecet-dne`, and checks 409, 400 and that a
  text body on the test webhooks gets no settings. The closed-firm sample is a real closed company. ARES stopped
  returning the earlier one on 9 Nov 2026; if the current one goes too, that case fails with
  `ares not_found != closed` until `CLOSED` in `test/e2e.js` names another closed company.
  `node test/e2e.js --form` also submits the real form and checks that run's stored row and both e-mails. The form
  is the live path, so with `aiEnabled` on and a key in the credential it calls Claude and is billed.
  `node test/e2e.js --ai` repeats the leads through Claude (needs the key; billed).
  `node test/e2e.js --receipts` submits the real form on a build with AI off (`npm run build -- --test --no-ai`, then
  `node scripts/load.js --test`; it refuses otherwise, so it is never billed), checks the stored receipt row and
  seals today through `pecet-test`, recomputing the result with node:crypto.
  `node test/e2e.js --sheets-fail` does the same on `npm run build -- --test --no-ai --sheets-fail` (then `node
  scripts/load.js --test`), where both Google Sheets copies point at a file that does not exist: the lead, its
  receipt and both e-mails must be stored as usual, with exactly one alert row per copy and no error-workflow alert.
  Free: with the empty credential it fails before any request to Google. `--public --no-ai --sheets-fail` with
  `node scripts/load.js --public` and `node test/public-form.js` does the same for the visitor's page; rebuild
  plain `--public` afterwards (validate refuses the test file in `server/workflows/`).
  `node test/e2e.js --sheets-local` does the same on `npm run build -- --test --no-ai --sheets-local` (then `node
  scripts/load.js --test`), whose copies go to the owner's two restricted local test files ("Poptávky TEST lokální",
  `LOCAL_TEST_SHEETS` in `scripts/google-gate.js`), never the server's. It needs the service-account key in the
  local "Google Sheets (demo)" credential, expects no alert at all and prints the receipt number and the e-mail to
  look for in the files. Free: AI off, and Google Sheets calls cost nothing. The local test files are never cleaned
  up; empty them by hand. validate refuses their IDs in `server/workflows/`.
  `node test/e2e.js --salesforce-fail` does the same on `npm run build -- --test --no-ai --salesforce-fail` (then
  `node scripts/load.js --test`), whose Lead carries a custom field no org has: Salesforce refuses it, or, with the
  credential still empty, the node fails before any request. The lead, its receipt and both e-mails must be stored as
  usual, with exactly one Salesforce alert row holding none of the lead's values. No Lead is created.
  `node test/e2e.js --salesforce` does the same on `--salesforce` with the credential connected: one real Lead in the
  org, no alert, and it prints the Lead's name to look for. Free: AI off, and a Developer Edition org costs nothing.
  Those Leads stay in the org; delete them there by hand.
  `node test/salesforce-samples.js` on the same `--salesforce` build sends the 11 samples of `test/leads.json` that
  have consent through the real form, one after another: 11 Leads (firms ARES finds, a closed firm, no IČO, spam
  closed at once; 2 Hot, 4 Warm, 5 Cold), for filling a demo org and for testing a recipe that reacts to new Leads. It
  fails if a sample gets no receipt within 60 s or a Salesforce alert appears.
  `node test/e2e.js --shield` checks the personal-data filter in the running n8n without calling Claude. Build with
  `node scripts/build.js --test --claude-stub 8091`, load with `node scripts/load.js --test` and start the filter
  (`npm run shield`). The test starts a fake Claude on 127.0.0.1:8091 (`test/claude-stub.js`, port 8091 must be free)
  that records every request it gets. It answers the first one with 429 and the next one that carries the beta
  header with a refusal, so the retry and the step-down run too. Seven made-up leads (six through `lead-test`, one
  through the real form) must reach the stub with stand-ins instead of their details, every retry byte for byte the
  first request and every step-down the same request without `fallbacks`, under the filter build's system prompt.
  Each must come back with the allowed details in the summary, no detail in the draft, and a matching receipt.
  `node test/e2e.js --shield-down` on `--test --claude-stub 8091 --shield-down` points the filter at 127.0.0.1:9. The
  first AI lead meets a filter that never answers (the test listens on port 9 itself, so it must be free): two tries
  of 3 s with 1 s between them, about 7 s. The second meets a closed port. Both must be sorted by the rules with
  `filter_down: request_failed` and a receipt with reason `filter_down` and no prompt, and the stub must get nothing.
  For the visitor's page: `node scripts/build.js --public --shield-local --claude-stub 8091 --out
  test/out/workflows-public-shield`, `node scripts/load.js --from test/out/workflows-public-shield`, the filter and
  `node test/claude-stub.js 8091` in other terminals, then `node test/public-form.js --shield`; stop the filter and run
  `node test/public-form.js --shield-down`. All of these are free.
- Claude against the rules (`test/eval/`): 40 made-up messages with hand-checked labels.
  `node test/eval/run.js --rules-only` (free, any test build loaded) scores the rules; the full run calls Claude and
  is billed (about $0.01, sequence in `CLAUDE.md`). Each Claude answer records what the filter did (kinds and counts,
  no values), and the report gets a filter column and the prompt, filter and workflow versions.
  `--rescore <run>` scores a saved run again. `--compare <earlier run>` lists where Claude's answer changed and
  whether the filter touched that message, failed on it or left it alone, and exits 1 if the rules changed for a
  reason other than ARES. `--set pii` uses `test/eval/messages-pii.json`: 20 made-up messages full of personal
  details (the owner has not checked their labels yet), with a check of which kinds come back in the summary and the
  draft. `node scripts/shield-probe.js --set pii` (free, no n8n) runs the filter alone on that set: it hid 64 of 64
  details after the gap rules of 9 Nov (63 before them, missing one Czech health phrase). That set was written
  knowing the filter, and the gap rules were written after it, so it is no measure of real mail. The fair figure is
  `node scripts/shield-probe.js --set blind`: 30 made-up messages in Czech, English, Slovak, German and mixed
  languages, written by an agent that never saw the filter. On 9 Nov it hid 98 of 132 details (74 %); counting the
  details where only a title or a verb stayed beside the stand-in, 111 (84 %). 18 stayed fully readable, mostly
  order codes with letters, names standing alone in a signature, German text and a few health and court phrases.
  It also hid 3 of 9 business words that should stay visible. Rules were written for those misses the same night,
  so that set is no longer blind. `--set blind2` (`test/eval/messages-blind-2.json`) is a second set written after
  them by another model: 92 of 126 details hidden (73 %) without the new rules and 102 (81 %) with them; 17 stayed
  fully readable, German text again the weakest, and 4 of 9 business words were hidden either way. Rules were
  written for those misses as well, and `--set blind3` (`test/eval/messages-blind-3.json`), written before they were
  final and read only after, measured them: 114 of 132 (86 %) without them, 118 (89 %) with them. 8 details stayed
  fully readable, half of them short order codes, and 5 of 11 business words were hidden either way. Rules were
  written for those misses too, and `--set blind4` (`test/eval/messages-blind-4.json`, read only once they were
  final) measured them: 109 of 139 (78 %) without them, 110 (79 %) with them. 15 details stayed fully readable,
  mostly health in plain words and names with no cue, and 6 of 12 business words were hidden either way. The next
  round went into the insurer filter itself (a first-name list from Wikidata, health and personal phrase rows), and
  `--set blind5` (`test/eval/messages-blind-5.json`, read only once it was final) measured it: 119 of 130 (92 %)
  without it, 122 (94 %) with it. 3 details stayed fully readable, and 3 of 13 business words were hidden either way.
  The insurer filter's round 1b (11 Nov) was measured by `--set blind6` (`test/eval/messages-blind-6.json`, written by
  a local model, Gemma 4 12B, that never saw the filter): 102 of 125 (82 %) without it, 103 with it, and 2 of 44
  business words hidden either way (DESIGN-SHIELD.md, round six).
- `npm run load` afterwards switches the test webhooks off again.
- `--no-ai` (with `--test` or `--public`) builds with `aiEnabled: false`; `server/deploy.sh` always rebuilds plain
  `--public`.

## Before going live

This is a local demo. A company putting it on the internet would still need:

- **Exposure:** a reverse proxy that publishes only `/form/poptavka` (and n8n's form assets), never the editor or
  other webhooks; the owner account claimed before the instance is reachable.
- **Abuse limits:** a rate limit or CAPTCHA on the form and a per-address limit on the customer confirmation.
  Without them a script can make the form send confirmations to someone else's address (the text is fixed, so it
  cannot carry spam, but it can fill an inbox and use up the Gmail sending quota). Not built here.
- **Privacy:** a privacy notice linked from the form (purpose, Anthropic as a processor in the US, retention, legal
  basis), and a record of the consent text and time if consent is the legal basis. Failed runs keep their data for
  n8n's default 14 days so a lost lead can be recovered; successful runs are deleted within about an hour.

## Public demo server

`node scripts/build.js --public` builds a variant for a public try-out page, deployed with Docker Compose behind
nginx on a small server (see `server/README.md`). It answers the points above for that setting: nginx passes on
only the form, with rate limits; the form asks for no name or e-mail, so nothing is e-mailed and the result is
shown on the next screen (every value HTML-escaped) with a "Rozhodnutí / Decision" box that shows the receipt and
links to its check on `/overeni`; Claude Haiku runs with a daily cap and falls back to the rules after it; an hourly
clean-up deletes rows older than 168 hours (7 days) from all four tables and from the Google Sheets copies, when
they are on; a privacy notice is linked from the form.

## Layout

```
src/logic/     the logic: IČO, validation, ARES, Claude request and response, rules, e-mails, report, result page,
               receipts (receipts.js and sha256.js: the shared format), the receipt row, the seal
src/nodes/     the glue code of each n8n Code node
scripts/       build (writes workflows/), load (import and publish), validate, google-gate (the Sheets gate check),
               salesforce-gate (the Salesforce gate check), shield-gate (the filter gate check), check-layout (the
               canvas check), compare-builds (same behaviour after a layout change), start, shield, sync-shield,
               shield-probe
test/          unit tests (run-unit.js runs them in both time zones), ARES fixtures, receipt vectors, sample leads,
               the end-to-end test, the public form test, the fake Claude (claude-stub.js), the Claude-vs-rules
               eval and its eight message sets (eval/), seal-local.js
workflows/     generated n8n workflows: do not edit by hand, edit src/ and run npm run build
server/        the public demo: Docker Compose, nginx, static pages, setup and deploy scripts, its built workflows
server/shield/ the personal-data filter service, its vendored filter (vendor/, SOURCE.json) and its Python tests
.venv-ots/     git-ignored: the local OpenTimestamps client for trying demo-seal's stamping (server/README.md)
```

## How it was built

The workflows and scripts were written by AI coding agents (Claude Code) under the author's direction; Claude Code
also ran the tests and checks. The test messages were written by AI models too (one set by a local model, Gemma 4
12B). The concept, the design of the flow, the privacy and safety rules, the test criteria, the review and the
sign-off are the author's.

## Licences

n8n is used under its Sustainable Use License, which allows this personal, non-commercial demo. This repository's
own files are MIT-licensed.
