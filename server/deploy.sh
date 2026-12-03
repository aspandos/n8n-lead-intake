#!/usr/bin/env bash
# Deploys the public demo from this PC (Git Bash) to the server, logging in as root with the key
# ~/.ssh/automation_demo_vps. The site's name is demo.aspandos.com (an A record at Cloudflare, "DNS only", to the
# server's IPv4, since 11 Nov 2026); its first name, demo.<ip with dashes>.sslip.io (sslip.io resolves it to the IP),
# stays as a 301 to it because older links point to it.
#   bash server/deploy.sh <server IPv4> --setup        first time: prepares the server (setup.sh), then deploys
#   bash server/deploy.sh <server IPv4>                every later deploy
#   bash server/deploy.sh <server IPv4> --host-only    only the names: certificates, nginx and n8n's address; no tests,
#                                                      no build, and the workflows, pages and seal job stay as they are
#   bash server/deploy.sh <server IPv4> --pages=index.html[,soukromi.html]
#                                                      only those files of server/www, each replaced in one rename and
#                                                      fetched back through nginx; nothing else changes. No tests or
#                                                      build here: run node test/lang-switch.mjs on the pages first.
# Add --agree-le-terms to a deploy that gets a new certificate: it accepts Let's Encrypt's subscriber agreement
# (https://letsencrypt.org/repository/), so only add it once the owner has agreed.
# Each deploy runs the unit tests (the seal job's with .venv-ots, so none is skipped for want of the opentimestamps
# library or the ots client; the POSIX file-mode test runs only on Linux), builds the public variant
# (server/workflows), validates it, copies the kit and runs remote-deploy.sh on the server.
set -euo pipefail
cd "$(dirname "$0")/.."

IP=${1:?usage: bash server/deploy.sh <server IPv4> [--setup] [--agree-le-terms] [--host-only] [--pages=<file>[,<file>]]}
shift
[[ $IP =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "deploy: not an IPv4 address: $IP" >&2; exit 1; }
SETUP=0
AGREE=""
HOST_ONLY=""
PAGES=""
for arg in "$@"; do
  case $arg in
    --setup) SETUP=1 ;;
    --agree-le-terms) AGREE=--agree-le-terms ;;
    --host-only) HOST_ONLY=--host-only ;;
    --pages=*) PAGES=${arg#--pages=} ;;
    *) echo "deploy: unknown option $arg" >&2; exit 1 ;;
  esac
done
[ -z "$HOST_ONLY" ] || [ $SETUP = 0 ] || { echo "deploy: --host-only and --setup do not go together" >&2; exit 1; }
[ -z "$PAGES" ] || { [ $SETUP = 0 ] && [ -z "$HOST_ONLY" ] && [ -z "$AGREE" ]; } \
  || { echo "deploy: --pages goes alone (no --setup, --host-only or --agree-le-terms)" >&2; exit 1; }
PAGE_FILES=()
if [ -n "$PAGES" ]; then
  IFS=, read -ra PAGE_NAMES <<< "$PAGES"
  for f in "${PAGE_NAMES[@]}"; do
    # Plain file names of server/www only, so the list cannot reach outside it.
    [[ $f =~ ^[a-z0-9-]+\.(html|js)$ ]] || { echo "deploy: not a page name: '$f'" >&2; exit 1; }
    [ -f "server/www/$f" ] || { echo "deploy: no server/www/$f" >&2; exit 1; }
    PAGE_FILES+=("www/$f")
  done
fi

HOST=demo.aspandos.com
OLD_HOST="demo.${IP//./-}.sslip.io"
# The image tag is the n8n version installed and tested here (package.json may hold a range like ^2.45.7).
VERSION=$(node -p 'require("n8n/package.json").version')
KEY="$HOME/.ssh/automation_demo_vps"
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new "root@$IP")

# Only the names: one SSH connection carries nginx/ and this script over and runs it (ufw allows 6 a 30 s).
if [ -n "$HOST_ONLY" ]; then
  tar --owner=0 --group=0 -czf - -C server remote-deploy.sh nginx \
    | "${SSH[@]}" "rm -rf /opt/demo/incoming && mkdir -p /opt/demo/incoming && tar --no-same-owner -xzf - -C /opt/demo/incoming && bash /opt/demo/incoming/remote-deploy.sh $HOST $OLD_HOST $VERSION --host-only $AGREE"
  echo "deploy: live at https://$HOST/ ($OLD_HOST redirects there)"
  exit 0
fi

# Only the named pages, the same way: one SSH connection carries them and this script over and runs it.
if [ -n "$PAGES" ]; then
  tar --owner=0 --group=0 -czf - -C server remote-deploy.sh "${PAGE_FILES[@]}" \
    | "${SSH[@]}" "rm -rf /opt/demo/incoming && mkdir -p /opt/demo/incoming && tar --no-same-owner -xzf - -C /opt/demo/incoming && bash /opt/demo/incoming/remote-deploy.sh $HOST $OLD_HOST $VERSION --pages=$PAGES"
  echo "deploy: pages replaced on https://$HOST/: $PAGES"
  exit 0
fi

npm test
# The vendored personal-data filter (server/shield/vendor/) must match SOURCE.json and the insurer folder it was
# copied from. npm test only warns when the insurer side has moved on; the deploy stops here instead (exit 1 on any
# drift), so no build goes out with a stale or hand-edited copy (scripts/sync-shield.js, DESIGN-SHIELD.md 4.2).
node scripts/sync-shield.js --check
# The seal job's tests (npm test already ran the verify page's, server/overeni/tests/verifier.test.mjs), with the
# Python of the local OpenTimestamps venv: without the opentimestamps library the tests of the code that decides
# "bitcoin", "checked" and "mismatch" are skipped, and without the ots client the real-client calendar tests are, so
# the deploy stops instead. DEMO_SEAL_REQUIRE_OTS=1 makes the suite itself fail if either is missing. Making the
# venv: server/README.md (decision receipts). (Only the otsclient package is imported here: on Windows its commands
# need the OpenSSL shim, which the tests bring.)
PY=.venv-ots/Scripts/python.exe
[ -x "$PY" ] || PY=.venv-ots/bin/python
[ -x "$PY" ] || { echo "deploy: no .venv-ots here; the seal job's anchor tests need it (server/README.md, decision receipts)" >&2; exit 1; }
"$PY" -X utf8 -c "import opentimestamps.core.timestamp, otsclient" || { echo "deploy: $PY cannot import the opentimestamps library or the ots client" >&2; exit 1; }
DEMO_SEAL_REQUIRE_OTS=1 "$PY" -X utf8 -m unittest discover -s server/overeni/tests
node scripts/build.js --public
node scripts/validate.js

if [ $SETUP = 1 ]; then
  "${SSH[@]}" 'bash -s' < server/setup.sh
fi

tar --owner=0 --group=0 -czf - -C server docker-compose.yml n8n.env remote-deploy.sh workflows nginx www \
    overeni/demo-seal.py overeni/requirements-ots.txt \
    -C .. credentials/anthropic-empty.json credentials/google-empty.json \
  | "${SSH[@]}" 'rm -rf /opt/demo/incoming && mkdir -p /opt/demo/incoming && tar --no-same-owner -xzf - -C /opt/demo/incoming'
"${SSH[@]}" bash /opt/demo/incoming/remote-deploy.sh "$HOST" "$OLD_HOST" "$VERSION" $AGREE

echo "deploy: live at https://$HOST/ ($OLD_HOST redirects there)"
echo "deploy: editor through the tunnel: ssh -i ~/.ssh/automation_demo_vps -N -L 15678:127.0.0.1:5678 root@$IP, then http://localhost:15678"
