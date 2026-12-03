# Public demo server

The public variant of the lead intake, on a small Linux server (Contabo Cloud VPS, Ubuntu 24.04) so anyone can
try it: <https://demo.aspandos.com/> (since 11 Nov 2026; an A record at Cloudflare, "DNS only", to the server's IPv4).
Its first address, `https://demo.<IP-WITH-DASHES>.sslip.io/`, answers with a 301 to the same path there: links
shared before the move point to it, and at least one large site flags sslip.io names as possibly harmful. Visitors write a message
(no name, no e-mail) and see the triage result on the next screen. Nothing is e-mailed.

## What runs there

| Part | Where | Notes |
|---|---|---|
| n8n + task runner | Docker Compose, `/opt/demo` | `docker-compose.yml`, `n8n.env`; `.env` holds the generated secrets and never leaves the server. n8n listens on the server's 127.0.0.1:5678 only. |
| nginx | host | The one thing the internet reaches, IPv4 only. Passes on only `/form/poptavka` and `/form-waiting/<id>` (checked on the raw request too); serves `www/` (landing page, privacy notice, offline and busy pages, the verify page `/overeni` with its two scripts) and the seal's files under `/overeni/data/` (allowlisted names only, with a sandbox CSP); everything else is 404, and a request for another host name gets the connection closed. Form posts: 4 at once then 1 a minute per address, 6 a minute in all; 20 open connections per address, short timeouts for slow clients. No other site may frame the form. Logs only answers that served something and server errors, without query strings, rotated hourly at 50 MB. |
| Let's Encrypt certificates | certbot (webroot) | One for demo.aspandos.com and one for the old sslip.io name (its redirect needs it); the certbot timer renews both and reloads nginx. |
| Workflows | `server/workflows/` | `node scripts/build.js --public`: the form without contact fields, the result page, Claude Haiku with a daily cap (150 calls, counted in the `ai_volani` Data Table before each call, so bursts cannot slip past it), the hourly clean-up (`4-uklid.json`) that deletes rows older than 7 days (at hh:15 from the Data Tables; at hh:20 and hh:02 from the private and the public Google Sheets copy, when their IDs are set). No morning report (nobody reads it here; `remote-deploy.sh` unpublishes the one an earlier deploy left). |
| SSH, fail2ban | host | Key-only root login, no X11 forwarding (`setup.sh` checks the effective settings); fail2ban bans an address for an hour after 5 failed SSH logins in 10 minutes. A deploy from an address that got banned fails with a timeout for that hour. |
| Backup | `/var/backups/n8n`, 03:30 nightly | `demo-backup` (written by `setup.sh`; each deploy also runs it once, so a broken backup fails the deploy): n8n's database without the Data Tables' rows and run records, seven nights. Restores the owner account, the encrypted credentials (Anthropic, Google Sheets) and the workflows after a bad update or deploy; needs `/opt/demo/.env` (the encryption key), and does not help if the server itself is lost. The same script first removes receipts files 8 or more days old (a backstop for the seal job's trim) and keeps the seal's day files, `.ots` files, `anchors.json` and `journal.jsonl` in `/var/backups/demo-overeni` (below). |
| Decision receipts | host cron, hourly at :40, user `demo-seal` | `/usr/local/sbin/demo-seal` seals each finished UTC day through n8n's `pecet-dne` webhook, publishes the day files in `/var/lib/demo-overeni`, anchors them in Bitcoin through OpenTimestamps and keeps each public receipt 168 hours. nginx serves them on `/overeni`. Details below. |

The editor, n8n's REST API, the test webhooks and `/webhook/setup-tables` are not reachable from outside.

## Deploying (from Git Bash on this PC)

The key is `~/.ssh/automation_demo_vps`; its public half goes into the server's root `authorized_keys` when ordering.

```bash
bash server/deploy.sh <server IPv4> --setup --agree-le-terms
```

`--setup` prepares a fresh server once (`setup.sh`: updates, key-only SSH, fail2ban, firewall 22/80/443, Docker,
nginx, certbot, 7-day logs, the nightly backup). It is safe to run again, which is how a changed `setup.sh` reaches
the server. `--agree-le-terms` accepts Let's Encrypt's subscriber agreement for a new certificate;
add it only after the owner has agreed. Later deploys need just the IP:

```bash
bash server/deploy.sh <server IPv4>
```

Each deploy runs the unit tests, builds and validates the public variant, copies the kit and runs
`remote-deploy.sh`, which re-imports and publishes the workflows and then restarts n8n (an import into a running
n8n can leave its schedules off until a restart).

The site's names are set in `deploy.sh` (`HOST`, and `OLD_HOST` from the IP). To change only them, with no tests,
no build and nothing else replaced on the server:

```bash
bash server/deploy.sh <server IPv4> --host-only --agree-le-terms
```

It sends only `remote-deploy.sh` and `nginx/` over one SSH connection. A certificate for any name that has none comes
through a separate HTTP-only site (`nginx/bootstrap.conf.template`, enabled as `demo-acme` while certbot runs), so
the live site stays up. Then the site is rendered with both names, `DEMO_HOST` in `.env` changes, and the n8n
container is recreated with it: its form and result page build their links from that address (`N8N_WEBHOOK_URL`),
so the form is offline for about half a minute. It ends by checking the form on the new name and the 301 on the old.
Used on 11 Nov 2026 to move the demo to demo.aspandos.com (certificate issued 20:02 UTC, workflows and pages untouched).

To replace only some static pages of `www/` (for a text change), with no tests, no build and nothing else touched:

```bash
bash server/deploy.sh <server IPv4> --pages=index.html
```

It takes plain file names of `www/`, comma-separated, and sends only those and `remote-deploy.sh` over one SSH
connection. Each file is replaced in one rename, then fetched back through nginx and compared with the file (the two
error pages are only replaced). Run `node test/lang-switch.mjs --chrome <chrome.exe> --only <page names>` first. Other
`www/` files that differ from the server (on 11 Nov: `overeni.js`, `overeni-core.js`) stay as they are on the server.

## First-time steps for the owner

1. Open the editor through an SSH tunnel (port 15678 locally, because the local n8n uses 5678):
   `ssh -i ~/.ssh/automation_demo_vps -N -L 15678:127.0.0.1:5678 root@<IP>`, then <http://localhost:15678>.
2. Create the owner account there.
3. In the Anthropic Console, create a separate workspace for the demo, set its monthly spend limit to $5 and create
   an API key in it. Paste the key in n8n: Credentials > Anthropic (demo). Until then the rules sort every message.
4. Optional, the Google Sheets copy (`README.md`, "Google Sheets copy"): fill in Credentials > Google Sheets (demo)
   with the service account's e-mail and private key (the deploy imports it empty, once), share both files with that
   e-mail, set `sheetsPrivateId`, `sheetsPublicId` and `siteUrl` (`https://<the demo's host>`) in `PUBLIC_SETTINGS`
   in `scripts/build.js`, remove the `<!-- sheets-copy:` and `-->` markers in `www/soukromi.html` and `www/index.html`
   (set "Poslední změna" to the deploy date) and deploy again. `deploy.sh` stops at `validate` while the pages and the
   IDs disagree. A failed copy leaves an alert row in `odchozi_posta`; rows whose time cannot be read make the
   clean-up fail every hour, through the error workflow, until they are fixed.

## Running it

- Stop the demo (nginx then shows the offline page): `ssh -i ~/.ssh/automation_demo_vps root@<IP> 'cd /opt/demo && docker compose stop'`; `docker compose start` brings it back. The Google Sheets clean-up stops with n8n: for more than a few hours offline, set the public overview to Restricted first, and before stopping for good delete both files and empty the Drive bin.
- Logs: `docker compose logs --tail 100 n8n` in `/opt/demo`; nginx in `/var/log/nginx/demo.*.log`.
- Updates about every two weeks, sooner (within about 72 h) for an n8n security fix:
  `apt-get update && apt-get -y upgrade` on the server (security updates also install on their own every day), and
  for n8n: `npm install -E n8n@<version>` here, test locally, then deploy (the image tag is the installed version).
  After an n8n update, check that the image is still musl-based (Alpine) and that `docker compose exec n8n cat
  /etc/resolv.conf` still shows `options timeout:10 attempts:5`: `docker-compose.yml` sets them because this
  server's network loses DNS answers in bursts (5 Nov 2026), so musl asks again every 2 s for up to 10 s instead of
  giving up at 5 s. glibc would read the same line as 10 s per try, up to 50 s.
- Data: rows older than 7 days are deleted every hour, in the Google Sheets copies too (their version history keeps
  every deleted row while the file exists, for the controller and the service account only; only deleting the file
  removes it); n8n's run records after 168 hours; nginx logs after 7 days.
- Restore the nightly backup (the Data Tables come back empty):
  `cd /opt/demo && docker compose stop n8n`, then in `$(docker volume inspect -f '{{.Mountpoint}}' demo_n8n_data)`:
  move `database.sqlite`, `database.sqlite-wal` and `database.sqlite-shm` aside,
  `gunzip -c /var/backups/n8n/n8n-<date>.sqlite.gz > database.sqlite`, `chown 1000:1000 database.sqlite`,
  and `docker compose start n8n`.

## Decision receipts (/overeni)

Design: `DESIGN-RECEIPTS.md`. Every stored message gets a receipt in the `uctenky` Data Table (codes, a model id,
version hashes, a row number and a time; no message text, IČO, firm name or IP address). Every hour at :40 the cron
job asks n8n (`POST 127.0.0.1:5678/webhook/pecet-dne`, not routed by nginx) to seal each UTC day whose next day's
00:30 UTC has passed, recomputes every hash itself, and only then publishes. Each day file is stamped with
OpenTimestamps on the public calendars (only its SHA-256 with a random nonce leaves the server), upgraded hourly
until it holds a Bitcoin attestation, and that block's Merkle root is checked on mempool.space and blockstream.info.
The page `/overeni` recomputes the chain in the browser and links each day file and its `.ots` for
opentimestamps.org.

The job keeps a journal of what it does to the public files (`sealed`, `stamped`, `anchored`, `checked`, `mismatch`,
`ots_replaced`, `receipts_trimmed`, `receipts_removed`, `day_changed`; each event only a time, a code and a date) in
`/var/lib/demo-seal/journal.jsonl` (the newest 1000), and `index.json`'s `log` shows the newest 100 on the page. Every
run also checks the files it published (the tripwire): each day file against the SHA-256 the job recorded before it
linked it, each `.ots` against the SHA-256 of the bytes the job published last (and that it parses for its day
file), and that every day file and `.ots` the job published is still there. The job never rewrites a day file, so
only someone with root could change one; the journal cannot stop that person, but it shows everything the job did,
and the tripwire catches a day file or `.ots` changed, swapped, planted or deleted without `anchors.json` being
changed with it. The journal and the recorded digests are the server's own record: with root they can be rewritten
too. The independent proof stays the Bitcoin anchor and copies of the day files made elsewhere.

| Path | Owner, mode | What |
|---|---|---|
| user `demo-seal` | system user, no login shell, no home | runs the job; not in the docker group, no n8n credential |
| `/var/lib/demo-overeni/` | `demo-seal 0755`, files `0644` | public: `index.json`, `day-YYYY-MM-DD.json` and `.json.ots` (kept for good), `receipts-YYYY-MM-DD.json` (each receipt 168 hours) |
| `/var/lib/demo-seal/` | `demo-seal 0700` | `lock`, `work/`, `ots-cache/`, `anchors.json` (last sealed day, `"tripwire": true`; per day the sealed time, anchor state, the day file's SHA-256 `digest`, the published `.ots`'s SHA-256 `ots_sha`, `intact`, and `pending` while a link is under way), `journal.jsonl`, `journal.pending.jsonl` (only while `journal.jsonl` cannot be read), `broken/` (any `.ots` that did not parse, kept for a person); same filesystem as the data folder |
| `/var/backups/demo-overeni/` | `root 0700` | `overeni-<date>.tar.gz`, seven nights: day files, `.ots`, `anchors.json`, `journal.jsonl` (and `journal.pending.jsonl` if there; never the receipts files) |
| `/opt/demo-ots/<hash>/`, `current` | `root 0755` | the venv with `opentimestamps-client` 0.7.2 from `overeni/requirements-ots.txt` (pinned with hashes); one per requirements file, `current` points at the one in use |
| `/usr/local/sbin/demo-seal` | `root 0755` | `overeni/demo-seal.py` |
| `/etc/cron.d/demo-seal` | `root 0644` | `40 * * * * demo-seal timeout 45m /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal 2>&1 \| logger -t demo-seal` |

`setup.sh` makes the user and the folders and installs `python3-venv`; `remote-deploy.sh` stops with a hint when
they are missing (or when `demo-backup` predates the journal), builds the venv (smoke test `ots --version`),
installs the script, runs one seal as `demo-seal` after the backup (`--wait-lock 600`, so a cron run in progress is
waited for; exit 1 fails the deploy, and so does exit 3, a cron run that kept the lock all 10 minutes; a 409 does
not) and installs the cron file last. The first run seals yesterday (UTC) as the genesis day, with `prev_root` all
zeros. Avoid deploying between 00:00 and 00:30 UTC: the day that just ended then waits for the next hourly run.

- Log: `journalctl -t demo-seal` (one line per step; `done` lists the error codes of that run). By hand:
  `runuser -u demo-seal -- /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal`, or
  `/opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal --check /var/lib/demo-overeni` (read-only).
- Exit codes: 0 when everything worked or only a retry is needed (409, calendars down, upgrade pending, lock busy);
  1 on `day_changed`, `data_missing`, `cross_check`, `n8n_error`, `n8n_unreachable`, `write_failed` or
  `run_failed`; 3 when `--wait-lock` ran out (the run did nothing).
- `index.json`'s `last_error` (shown on the page) is the most serious code of the latest run: `day_changed`,
  `data_missing` (a published day file or `.ots` gone, or `anchors.json` unreadable), `cross_check`, `n8n_error`, `n8n_unreachable`, `write_failed` (also when a receipts file had to be
  removed before its receipts were 168 hours old: journal `receipts_removed`), `run_failed` (an exception nobody
  foresaw in a step; its traceback is in the log), `anchor_mismatch` (the explorers contradict every Bitcoin
  attestation of the `.ots`; reported every run until one is confirmed), `stamp_failed` (fewer than two calendars
  answered; retried hourly), `late_receipts` (rows of a day arrived after its seal; they are in no chain). Whatever
  fails, the trim and the index still run, and they run before any OpenTimestamps work.
- `day_changed`: a day file differs from the SHA-256 the job recorded before it linked it, a day file is there that
  the job never linked (no SHA-256 on record), or its `.ots` is not the one the job published last (another file's,
  an older version, a foreign one). The day is marked `"intact": false` in `anchors.json` and in the index for good:
  it is never stamped, upgraded or rewritten again, no new day is chained onto it, and every run reports it (exit 1,
  so a deploy fails too). Find out what changed it (`journalctl -t demo-seal`, `journal.jsonl`, the shell history).
  Then, as `demo-seal` and while no run holds the lock, in `/var/lib/demo-seal/anchors.json`:
  - a changed day file: put the original back from a night's tar from before the change, that file only
    (`tar -C /var/lib -xzf /var/backups/demo-overeni/overeni-<date>.tar.gz demo-overeni/day-<D>.json`), and set the
    day's `"intact"` back to `true`;
  - a changed `.ots`: put the job's one back the same way (`demo-overeni/day-<D>.json.ots`), set its `"ots_sha"` to
    the file's `sha256sum` if it is an older version than the one on record (the job then upgrades it again), and set
    `"intact"` to `true`;
  - a day file the job never linked: remove it and the day's entry; the next run seals that day itself.
  Days sealed before the tripwire existed got their digest on the first run after it (trust on first use, from the
  `.ots` when there was one); only those days, and only on that run.
- A `.ots` that does not parse beside an intact day file (a crash right after the stamp can leave it empty) is moved
  to `/var/lib/demo-seal/broken/` and the day is stamped again (journal `ots_replaced`); the new proof has a later
  block.
- A day file or `.ots` the job published is gone: `data_missing` on every run while it is gone, and the job does not
  stamp the day again behind the page's back (the index keeps a gone day's entry, `"intact": false` meanwhile). Put
  the file back from the newest tar that has it (that member only, as above; for an older `.ots` set `"ots_sha"` as
  above). If a `.ots` cannot be found anywhere, remove the day's `"ots_sha"`: the next run stamps it again (journal
  `stamped`, a later block).
- `journal.jsonl` unreadable (`write_failed`): the page keeps its log, and each run's events wait in
  `journal.pending.jsonl` until a run can read the journal again and adds them. Give the file back to `demo-seal`
  (`chown demo-seal:demo-seal`, `chmod 600`).
- `cross_check`: n8n and the job disagree, so nothing is published and no later day is sealed until it is fixed. Compare
  the n8n side (`src/logic/receipts.js`, `src/logic/seal.js`) with `demo-seal.py` against
  `test/fixtures/receipts/vectors.json`; both test suites use it.
- `data_missing`: `anchors.json` says a day is sealed that has no day file (the data folder was lost or cut back; a
  single file: see above), or `anchors.json` itself is unreadable (the index then keeps what it said, and calls no
  day intact that it did not list). The job refuses to start a second chain. Restore the day files, the `.ots` and
  `anchors.json` from the same tar, so they match each other, but never the journal over a readable one: it is
  append-only and holds the events since that night, `day_changed` among them:
  `tar -C /var/lib -xzf /var/backups/demo-overeni/overeni-<date>.tar.gz --exclude=demo-seal/journal.jsonl --exclude=demo-seal/journal.pending.jsonl`
  (drop the two `--exclude` only if `journal.jsonl` is lost too), then
  `chown -R demo-seal:demo-seal /var/lib/demo-overeni /var/lib/demo-seal`; the next run seals the days after it and
  journals them again. If both folders and the backups are gone, a new genesis starts a chain with no link to the
  old one (the old day files and their Bitcoin anchors stay valid wherever a copy exists).
- Receipt numbers are database row numbers: after seven days with no stored message, or after a backup restore (the
  Data Tables come back empty), numbering starts at 1 again. A receipt is identified by its date, number and time.
- Retention: receipts and their rows 168 hours (the job trims the public files hourly, also before a file's first
  write; n8n's clean-up deletes the rows; the seal workflow keeps no run data, failed runs included); day files and
  `.ots` for good; `index.json` is rewritten. If the job stops, `demo-backup` removes each receipts file whose UTC
  day lies 8 or more days back (by its name) every night.
- The privacy notice (`www/soukromi.html`) names the receipts. Set its "Poslední změna" to the deploy date when this
  first goes live.
- After a deploy: `curl -sI https://<host>/overeni` (200 with the CSP and `require-trusted-types-for`),
  `curl -sI https://<host>/overeni/data/index.json` (`application/json`), and 404 for `/overeni/data/x.bak`,
  `/overeni/data/../`, `/overeni/data/index.json?x` and `/webhook/pecet-dne`.

Locally, without the server (`test/out` is git-ignored):

```bash
.venv-ots/Scripts/python.exe -X utf8 -m unittest discover -s server/overeni/tests   # the job's tests, all but the Linux file-mode one
python -X utf8 -m unittest discover -s server/overeni/tests     # stdlib only: the anchor tests are skipped
node --test server/overeni/tests/                                # the page's checks (npm test runs it too)
python -X utf8 server/overeni/demo-seal.py --sample test/out/overeni/sample --no-stamp
python -X utf8 server/overeni/preview.py --data test/out/overeni/sample/data
# then http://127.0.0.1:8099/overeni (same paths and headers as nginx; 127.0.0.1 counts as secure for crypto.subtle)
python -X utf8 server/overeni/demo-seal.py --n8n http://127.0.0.1:5678/webhook/pecet-dne \
  --data test/out/overeni/data --state test/out/overeni/state --no-stamp           # against the local n8n
python -X utf8 server/overeni/demo-seal.py --check test/out/overeni/sample/data
```

`--sample` writes three days of made-up receipts (`index.json` says `"sample": true`, and the page says so); without
`--no-stamp` it stamps only the newest sample day file on the public calendars. Never stamp a file built from real
rows. Stamping locally needs the client: `uv venv .venv-ots` and `uv pip install --python .venv-ots
--require-hashes -r server/overeni/requirements-ots.txt` (git-ignored). On Windows python-bitcoinlib cannot find
OpenSSL, so run the client through the shim: `.venv-ots/Scripts/python.exe server/overeni/demo-seal.py --sample
test/out/overeni/sample --ots server/overeni/tests/ots_windows.py`. Run the unit tests with that Python too, to
include the `.ots` parsing tests that need the opentimestamps library; `deploy.sh` does, and stops when `.venv-ots`
is missing or cannot import the library. `server/overeni/tests/fixtures/data/` is a sample written with
`--now 2026-11-07T01:00:00Z`; `test_seal.py` checks that it is reproduced byte for byte.

## Files

| File | Purpose |
|---|---|
| `deploy.sh` | Runs here: tests (the seal job's with `.venv-ots`), build, copy (with the two empty credentials, `credentials/anthropic-empty.json` and `credentials/google-empty.json`), remote deploy. |
| `setup.sh` | Runs on the server as root with `--setup` (first time, and after it changes). |
| `remote-deploy.sh` | Runs on the server on each deploy. |
| `docker-compose.yml`, `n8n.env` | The containers and n8n's settings (no secrets). |
| `nginx/` | The site (`demo.conf.template`), the certificate bootstrap site, and the shared header and proxy snippets (`overeni-headers.conf` for the verify page, `overeni-data-headers.conf` for its data files). |
| `www/` | `index.html`, `soukromi.html` (privacy notice), `offline.html`, `busy.html`, `overeni.html` with `overeni.js` (DOM) and `overeni-core.js` (the checks, also run in Node), and `lang.js`, the Czech / English switch of all of them (each text stands twice, `lang="cs"` and `lang="en"`; its header gives the conventions). After editing any of them: `node test/lang-switch.mjs --chrome <chrome.exe>` (every page in both languages and without JavaScript, at 1440 and 390 px; its header lists the checks). |
| `overeni/demo-seal.py` | The seal job (seal, stamp, upgrade, trim, index; `--check`, `--sample`). |
| `overeni/requirements-ots.in`, `requirements-ots.txt` | The OpenTimestamps client and its pinned, hashed dependencies (the `.in` file has the `uv pip compile` command). |
| `overeni/preview.py` | Serves `/overeni` locally with nginx's paths and headers. |
| `overeni/tests/` | `test_seal.py`, `verifier.test.mjs`, the sample fixture and the Windows shim for the ots client. |
| `workflows/` | Built by `node scripts/build.js --public`; do not edit by hand. |
