#!/usr/bin/env bash
# Runs on the server as root; deploy.sh copies the kit to /opt/demo/incoming and calls it:
#   bash /opt/demo/incoming/remote-deploy.sh <host name> <old host name> <n8n version> [--agree-le-terms] [--host-only]
#        [--pages=<file>[,<file>]]
# <host name> is the demo's address; <old host name> (its first one, the sslip.io name) only redirects to it.
# It installs the kit into /opt/demo, writes .env (secrets are generated once and never printed), starts n8n,
# imports the Anthropic credential (first run only) and the workflows, restarts n8n, creates the Data Tables,
# gets a Let's Encrypt certificate for each name that has none yet (only with --agree-le-terms) and switches nginx to
# the demo site. It also installs the decision receipts' seal job (its venv and script first, one seal run after the
# backup, the hourly cron file last). Safe to run again.
# --host-only changes the names and nothing else: the certificates, the nginx site and n8n's own address (DEMO_HOST in
# .env, then the n8n container is recreated with it). Workflows, pages, the seal job and the n8n version stay as they
# are; deploy.sh then sends only this script and nginx/.
# --pages=index.html,... replaces only those files of /opt/demo/www (each in one rename) and fetches each served page
# back through nginx to check it; deploy.sh then sends only this script and those files.
set -euo pipefail

HOST=${1:?host name missing}
OLD_HOST=${2:?old host name missing}
VERSION=${3:?n8n version missing}
shift 3
AGREE=""
HOST_ONLY=0
PAGES=""
for arg in "$@"; do
  case $arg in
    --agree-le-terms) AGREE=1 ;;
    --host-only) HOST_ONLY=1 ;;
    --pages=*) PAGES=${arg#--pages=} ;;
    *) echo "remote-deploy: unknown option $arg" >&2; exit 1 ;;
  esac
done
[ -z "$PAGES" ] || { [ $HOST_ONLY = 0 ] && [ -z "$AGREE" ]; } || { echo "remote-deploy: --pages goes alone" >&2; exit 1; }
for name in "$HOST" "$OLD_HOST"; do
  [[ $name =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { echo "remote-deploy: bad host name: $name" >&2; exit 1; }
done
[ "$HOST" != "$OLD_HOST" ] || { echo "remote-deploy: the old host name is the host name" >&2; exit 1; }
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "remote-deploy: bad n8n version: $VERSION" >&2; exit 1; }
for tool in docker nginx certbot jq curl openssl; do
  command -v "$tool" >/dev/null || { echo "remote-deploy: $tool is missing, run setup.sh first" >&2; exit 1; }
done

APP=/opt/demo
IN=$APP/incoming
log() { echo "remote-deploy: $*"; }

# Replaces a folder's contents (step 1 and the nginx snippets in render below).
replace_dir() {
  mkdir -p "$APP/$1"
  find "$APP/$1" -mindepth 1 -delete
  cp -r "$2/." "$APP/$1/"
  chmod -R u=rwX,go=rX "$APP/$1"
}

wait_ready() {
  for _ in $(seq 90); do
    curl -fsS -o /dev/null http://127.0.0.1:5678/healthz/readiness 2>/dev/null && return 0
    sleep 2
  done
  echo "remote-deploy: n8n did not get ready in 3 minutes; docker compose logs --tail 80 n8n" >&2
  return 1
}

# A certificate for each name that has none yet, through Let's Encrypt's HTTP check. The check's own small site
# (bootstrap.conf.template) runs next to the live demo site, which stays up meanwhile, and goes again right after.
certificates() {
  local name missing=() rc=0 acme=/etc/nginx/sites-available/demo-acme
  for name in "$HOST" "$OLD_HOST"; do
    [ -f "/etc/letsencrypt/live/$name/fullchain.pem" ] || missing+=("$name")
  done
  if [ ${#missing[@]} = 0 ]; then return 0; fi
  if [ "$AGREE" != 1 ]; then
    echo "remote-deploy: no certificate for ${missing[*]} yet. Getting one accepts Let's Encrypt's subscriber agreement" >&2
    echo "(https://letsencrypt.org/repository/); run deploy.sh again with --agree-le-terms once that is agreed." >&2
    exit 2
  fi
  sed "s/\${CERT_HOSTS}/${missing[*]}/g" "$IN/nginx/bootstrap.conf.template" > "$acme"
  ln -sf "$acme" /etc/nginx/sites-enabled/demo-acme
  if ! nginx -t -q; then
    rm -f /etc/nginx/sites-enabled/demo-acme "$acme"
    echo "remote-deploy: nginx -t failed with bootstrap.conf.template; nothing changed" >&2
    exit 1
  fi
  systemctl reload nginx
  for name in "${missing[@]}"; do
    # No e-mail is registered (so none goes to Let's Encrypt); the certbot timer renews on its own.
    certbot certonly --webroot -w /var/www/certbot -d "$name" --agree-tos --register-unsafely-without-email --non-interactive || { rc=$?; break; }
    log "certificate for $name"
  done
  rm -f /etc/nginx/sites-enabled/demo-acme "$acme"
  systemctl reload nginx
  [ $rc = 0 ] || { echo "remote-deploy: certbot failed for $name (exit $rc); the demo site is as it was" >&2; exit 1; }
}

# The demo site and the snippets it includes (/opt/demo/nginx) go in together; if nginx -t fails, both are put back,
# so a later nginx restart or reboot never meets a broken configuration.
render() {
  local site=/etc/nginx/sites-available/demo
  rm -rf "$APP/nginx.prev" "$site.prev"
  if [ -d "$APP/nginx" ]; then cp -a "$APP/nginx" "$APP/nginx.prev"; fi
  if [ -f "$site" ]; then cp "$site" "$site.prev"; fi
  replace_dir nginx "$IN/nginx"
  sed -e "s/\${DEMO_HOST}/$HOST/g" -e "s/\${DEMO_OLD_HOST}/$OLD_HOST/g" "$IN/nginx/$1" > "$site"
  ln -sf "$site" /etc/nginx/sites-enabled/demo
  if ! nginx -t -q; then
    if [ -d "$APP/nginx.prev" ]; then replace_dir nginx "$APP/nginx.prev"; fi
    if [ -f "$site.prev" ]; then mv "$site.prev" "$site"; else rm -f /etc/nginx/sites-enabled/demo "$site"; fi
    if nginx -t -q; then
      echo "remote-deploy: nginx -t failed on $1; the previous configuration is back" >&2
    else
      echo "remote-deploy: nginx -t failed on $1, and the previous configuration fails too: fix it before nginx restarts" >&2
    fi
    exit 1
  fi
  systemctl reload nginx
}

# Both names as a visitor reaches them: the form through nginx on the demo's address, and the old address as a 301 to
# the same path there. The reload returns before nginx has its new listeners (on the first deploy, port 443), so the
# form check retries.
check_names() {
  local ok=0 got
  for _ in $(seq 15); do
    if curl -fsS -o /dev/null --resolve "$HOST:443:127.0.0.1" "https://$HOST/form/poptavka" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  [ $ok = 1 ] || { echo "remote-deploy: nginx does not pass the form through on $HOST" >&2; exit 1; }
  got=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --resolve "$OLD_HOST:443:127.0.0.1" "https://$OLD_HOST/form/poptavka?x=1" || true)
  [ "$got" = "301 https://$HOST/form/poptavka?x=1" ] || { echo "remote-deploy: $OLD_HOST answers '$got', not a 301 to $HOST" >&2; exit 1; }
  log "form live on $HOST, $OLD_HOST redirects there"
}

if [ -n "$PAGES" ]; then
  [ -d "$APP/www" ] || { echo "remote-deploy: no demo in $APP yet; run a full deploy" >&2; exit 1; }
  IFS=, read -ra names <<< "$PAGES"
  for f in "${names[@]}"; do
    [[ $f =~ ^[a-z0-9-]+\.(html|js)$ ]] && [ -f "$IN/www/$f" ] || { echo "remote-deploy: not a page of the kit: '$f'" >&2; exit 1; }
  done
  for f in "${names[@]}"; do
    # A dot file beside the page, then one rename: nginx serves only named locations, never the temporary file.
    install -o root -g root -m 0644 "$IN/www/$f" "$APP/www/.$f.new"
    mv -f "$APP/www/.$f.new" "$APP/www/$f"
    case $f in
      index.html) path=/ ;;
      busy.html|offline.html) log "$f replaced (nginx serves it only as an error page, so it is not fetched)"; continue ;;
      *.html) path=/${f%.html} ;;
      *) path=/$f ;;
    esac
    curl -fsS -o "$IN/fetched" --resolve "$HOST:443:127.0.0.1" "https://$HOST$path" \
      || { echo "remote-deploy: https://$HOST$path did not answer" >&2; exit 1; }
    [ "$(sha256sum < "$IN/fetched")" = "$(sha256sum < "$APP/www/$f")" ] \
      || { echo "remote-deploy: https://$HOST$path does not serve the new $f" >&2; exit 1; }
    log "$f live at https://$HOST$path"
  done
  rm -rf "$IN"
  log "done (pages only): $PAGES"
  exit 0
fi

if [ $HOST_ONLY = 1 ]; then
  [ -f "$APP/.env" ] && [ -f "$APP/docker-compose.yml" ] || { echo "remote-deploy: no demo in $APP yet; run a full deploy" >&2; exit 1; }
  # The certificates first, while the old site still runs; then the site with both names (the old one redirects).
  certificates
  render demo.conf.template
  # n8n's own address: the form's result page and its status checks are built from it (N8N_WEBHOOK_URL), so it has
  # to be the name visitors use. Only DEMO_HOST changes in .env; the n8n version stays.
  (
    umask 077
    grep -v -E '^DEMO_HOST=' "$APP/.env" > "$APP/.env.new" || true
    echo "DEMO_HOST=$HOST" >> "$APP/.env.new"
    mv "$APP/.env.new" "$APP/.env"
  )
  cd "$APP"
  docker compose up -d --remove-orphans
  wait_ready
  # Webhooks and the form come up a moment after readiness.
  for _ in $(seq 30); do
    curl -fsS -o /dev/null http://127.0.0.1:5678/form/poptavka 2>/dev/null && break
    sleep 2
  done
  url=$(docker compose exec -T n8n printenv N8N_WEBHOOK_URL)
  [ "$url" = "https://$HOST/" ] || { echo "remote-deploy: n8n's webhook address is '$url', not https://$HOST/" >&2; exit 1; }
  log "n8n answers on https://$HOST/"
  check_names
  rm -rf "$IN"
  log "done (names only): https://$HOST/"
  exit 0
fi

# The decision receipts (DESIGN-RECEIPTS.md, section 14) need what setup.sh makes: the user demo-seal, its folders
# and python3-venv. A deploy without --setup after that change stops here, before anything is replaced.
SEAL_HINT="run deploy.sh with --setup once (the decision receipts need it)"
id demo-seal >/dev/null 2>&1 || { echo "remote-deploy: no user demo-seal; $SEAL_HINT" >&2; exit 1; }
for d in /var/lib/demo-overeni /var/lib/demo-seal /var/backups/demo-overeni /opt/demo-ots; do
  [ -d "$d" ] || { echo "remote-deploy: $d is missing; $SEAL_HINT" >&2; exit 1; }
done
# The job links and renames from its work folder into the data folder, which only works within one filesystem.
[ "$(stat -c %d /var/lib/demo-overeni)" = "$(stat -c %d /var/lib/demo-seal)" ] || { echo "remote-deploy: /var/lib/demo-overeni and /var/lib/demo-seal are on different filesystems" >&2; exit 1; }
python3 -c "import ensurepip, venv" 2>/dev/null || { echo "remote-deploy: python3-venv is missing; $SEAL_HINT" >&2; exit 1; }
grep -q demo-overeni /usr/local/sbin/demo-backup 2>/dev/null || { echo "remote-deploy: demo-backup has no seal backup step; $SEAL_HINT" >&2; exit 1; }
grep -q trim_backstop /usr/local/sbin/demo-backup 2>/dev/null || { echo "remote-deploy: demo-backup has no receipts backstop; $SEAL_HINT" >&2; exit 1; }
grep -q journal.jsonl /usr/local/sbin/demo-backup 2>/dev/null || { echo "remote-deploy: demo-backup does not back up the seal journal; $SEAL_HINT" >&2; exit 1; }

# 0. The seal job's OpenTimestamps client (DESIGN-RECEIPTS.md, section 7): a venv per requirements file in
# /opt/demo-ots/<first 12 hex of its SHA-256>/, built and smoke-tested before anything else changes, then switched in
# through the "current" symlink (a venv cannot be moved: its scripts carry their own path). pip takes only the
# pinned wheels, each checked against its hash. "ots --version" imports python-bitcoinlib, which loads OpenSSL
# through ctypes, so a missing library shows here. Old venvs go after the seal run in step 10.
REQ="$IN/overeni/requirements-ots.txt"
OTS_DIR="/opt/demo-ots/$(sha256sum "$REQ" | cut -c1-12)"
if [ ! -f "$OTS_DIR/.ready" ]; then
  rm -rf "$OTS_DIR"
  python3 -m venv "$OTS_DIR"
  "$OTS_DIR/bin/pip" install -q --disable-pip-version-check --no-input --no-deps --require-hashes --only-binary :all: -r "$REQ"
  "$OTS_DIR/bin/ots" --version >/dev/null
  "$OTS_DIR/bin/python" -I -c "import opentimestamps.core.timestamp"
  chmod -R u=rwX,go=rX "$OTS_DIR"
  touch "$OTS_DIR/.ready"
  log "built the OpenTimestamps venv $OTS_DIR"
fi
ln -sfn "$OTS_DIR" /opt/demo-ots/current.new
mv -T /opt/demo-ots/current.new /opt/demo-ots/current
# The script, replaced in one rename (a cron run in progress keeps the copy it started with).
install -o root -g root -m 0755 "$IN/overeni/demo-seal.py" /usr/local/sbin/demo-seal.new
mv /usr/local/sbin/demo-seal.new /usr/local/sbin/demo-seal

# 1. The kit. Each folder's contents are replaced, so files removed from the kit disappear here too; .env stays.
# The folders themselves stay: workflows/ and credentials/ are bind-mounted into the running n8n container, which
# would keep seeing a deleted (empty) folder if they were removed and made again. nginx/ is installed in step 8,
# together with the site that includes its snippets, so a failed nginx -t can put both back.
for d in workflows www credentials; do replace_dir "$d" "$IN/$d"; done
cp "$IN/docker-compose.yml" "$IN/n8n.env" "$APP/"
chmod 755 "$APP"
chmod u=rw,go=r "$APP/docker-compose.yml" "$APP/n8n.env"

# 2. .env: the two secrets are made once (a new encryption key would lock n8n out of its stored credential).
(
  umask 077
  if [ ! -f "$APP/.env" ]; then
    {
      echo "N8N_ENCRYPTION_KEY=$(openssl rand -hex 32)"
      echo "N8N_RUNNERS_AUTH_TOKEN=$(openssl rand -hex 32)"
    } > "$APP/.env"
    log "generated new secrets in $APP/.env"
  fi
  grep -v -E '^(DEMO_HOST|N8N_VERSION)=' "$APP/.env" > "$APP/.env.new" || true
  echo "DEMO_HOST=$HOST" >> "$APP/.env.new"
  echo "N8N_VERSION=$VERSION" >> "$APP/.env.new"
  mv "$APP/.env.new" "$APP/.env"
)

cd "$APP"
# The CLI inside the container starts its own task broker; another port keeps it off the running one's.
cli() { docker compose exec -T -e N8N_RUNNERS_BROKER_PORT=5689 n8n n8n "$@"; }

# 3. n8n and its task runner.
docker compose pull -q
docker compose up -d --remove-orphans
wait_ready
log "n8n $VERSION is up"
# Images no container uses any more (the previous n8n version after an update), about 1 GB each time.
docker image prune -af >/dev/null

# 4. The empty credentials (Anthropic, and the Google service account for the optional Sheets copy), each only if
# it is not there yet: importing it again would wipe the key the owner pasted in the editor. Only n8n's own "not
# found" answer counts as missing; any other failure of the probe (a locked database, a busy broker port) stops the
# deploy before the import could overwrite a key.
for CRED_FILE in anthropic-empty.json google-empty.json; do
  [ -f "$APP/credentials/$CRED_FILE" ] || continue
  CRED_ID=$(jq -r '.[0].id' "$APP/credentials/$CRED_FILE")
  if PROBE_OUT=$(cli export:credentials --id="$CRED_ID" --output=/tmp/credential-probe.json 2>&1); then
    log "credential $CRED_ID already there"
  elif grep -qF "No credentials found with specified filters" <<<"$PROBE_OUT"; then
    cli import:credentials --input="/demo/credentials/$CRED_FILE"
    log "imported the empty credential $CRED_ID: fill it in the editor"
  else
    docker compose exec -T n8n rm -f /tmp/credential-probe.json
    log "could not check the credential $CRED_ID (n8n's export failed for another reason); nothing imported, deploy stopped"
    exit 1
  fi
  docker compose exec -T n8n rm -f /tmp/credential-probe.json
done

# 5. The workflows: import (which unpublishes) and publish each one.
for f in "$APP"/workflows/*.json; do
  id=$(jq -r .id "$f")
  cli import:workflow --input="/demo/workflows/$(basename "$f")"
  cli publish:workflow --id="$id"
  log "imported and published $id ($(jq -r .name "$f"))"
done
# Workflows the kit no longer has stay in n8n after an earlier deploy; unpublished, their triggers stop. The morning
# report (LeadReport000001) left the public build: nobody reads it here, and its stored report kept lead summaries
# a day past the promised 7 days.
# The list is read whole first: a failed listing stops the deploy, and grep never closes the pipe on a CLI still
# writing.
active=$(cli list:workflow --active=true --onlyId)
for id in LeadReport000001; do
  if grep -qx "$id" <<<"$active"; then
    cli unpublish:workflow --id="$id"
    log "unpublished $id (no longer in the kit)"
  fi
done

# 6. Restart: after an import into a running n8n its schedule triggers can stay off until the next start.
docker compose restart n8n
wait_ready

# 7. The Data Tables (the webhook skips tables that exist). Webhooks come up a moment after readiness.
ok=0
for _ in $(seq 30); do
  if curl -fsS -o /dev/null -X POST http://127.0.0.1:5678/webhook/setup-tables 2>/dev/null; then ok=1; break; fi
  sleep 2
done
[ $ok = 1 ] || { echo "remote-deploy: POST /webhook/setup-tables kept failing" >&2; exit 1; }
curl -fsS -o /dev/null http://127.0.0.1:5678/form/poptavka || { echo "remote-deploy: the form is not live" >&2; exit 1; }
log "tables ready, form live"

# 8. nginx: a certificate for each name that has none (certificates, above), then the demo site with both names.
certificates
render demo.conf.template
check_names

# 9. One backup now (setup.sh writes the script), so a backup that fails shows here, not at 03:30.
if [ -x /usr/local/sbin/demo-backup ]; then /usr/local/sbin/demo-backup; fi

# 10. One seal run now, as the job's own user, after the backup. A cron run still going is waited for (the lock),
# not raced. Exit 1 (n8n unreachable, a wrong answer, a write error, missing data, a day file changed outside the
# job) fails the deploy; a 409 for the day that just ended (a deploy between 00:00 and 00:30 UTC) is a success, and
# the next hourly run seals it. Exit 3: a cron run kept the lock for all 10 minutes, so the new script and venv never
# ran here; that fails the deploy too (run it again). Then the venvs no run uses any more go.
seal_rc=0
runuser -u demo-seal -- /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal --wait-lock 600 || seal_rc=$?
case $seal_rc in
  0) ;;
  3) echo "remote-deploy: a running seal job kept its lock for 10 minutes, so the new one never ran; deploy again" >&2; exit 1 ;;
  *) echo "remote-deploy: the seal run failed (exit $seal_rc); see its lines above and server/README.md (decision receipts)" >&2; exit 1 ;;
esac
for d in /opt/demo-ots/*; do
  if [ ! -L "$d" ] && [ -d "$d" ] && [ "$d" != "$OTS_DIR" ]; then rm -rf "$d"; log "removed the old venv $d"; fi
done

# 11. The hourly cron file last, so no hourly run starts while n8n is being imported and restarted. cron ignores
# file names with a dot, so the .new file is never read half-written.
cat > /etc/cron.d/demo-seal.new <<'EOF'
40 * * * * demo-seal timeout 45m /opt/demo-ots/current/bin/python -I /usr/local/sbin/demo-seal 2>&1 | logger -t demo-seal
EOF
chmod 644 /etc/cron.d/demo-seal.new
mv /etc/cron.d/demo-seal.new /etc/cron.d/demo-seal
log "seal job installed: hourly at :40 (journalctl -t demo-seal)"

# 12. /overeni's data through nginx, as a visitor gets it: the index as JSON, and a day that cannot exist as 404. A 301
# for both means the alias lost the file name and serves the folder (the 5 Nov 2026 fault), so /overeni loads nothing.
if [ -f /var/lib/demo-overeni/index.json ]; then
  got=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' --resolve "$HOST:443:127.0.0.1" "https://$HOST/overeni/data/index.json" || true)
  none=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$HOST:443:127.0.0.1" "https://$HOST/overeni/data/day-1999-01-01.json" || true)
  case "$got" in
    "200 application/json"*) ;;
    *) echo "remote-deploy: /overeni/data/index.json answers '$got', not 200 application/json: /overeni cannot load its data" >&2; exit 1 ;;
  esac
  [ "$none" = 404 ] || { echo "remote-deploy: a missing /overeni/data file answers $none, not 404" >&2; exit 1; }
  log "/overeni data served (index.json 200, a missing day 404)"
else
  log "no /overeni/data/index.json yet, its check skipped"
fi

rm -rf "$IN"
log "done: https://$HOST/"
