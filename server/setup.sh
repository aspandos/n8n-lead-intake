#!/usr/bin/env bash
# One-time preparation of a fresh Ubuntu 24.04 server, run as root (`bash server/deploy.sh <ip> --setup` pipes it
# over SSH). Safe to run again. It:
#   - upgrades the system and turns on automatic security updates (with a reboot at 04:00 when one needs it);
#   - allows SSH logins with a key only (no passwords, no X11) and checks that sshd really uses that, bans addresses
#     that keep failing SSH logins (fail2ban), and opens only ports 22, 80 and 443 in the firewall;
#   - installs Docker from Docker's own repository, nginx, certbot, jq and sqlite3;
#   - keeps nginx's logs 7 days, rotated hourly once they pass 50 MB, and reloads nginx after each certificate renewal;
#   - backs up n8n's database every night, without visitor data (/usr/local/sbin/demo-backup), and the sealed day
#     files of the decision receipts, and removes receipts files 8 or more days old if the seal job has stopped;
#   - creates the system user demo-seal and the folders of the hourly seal job (remote-deploy.sh installs the job).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

[ "$(id -u)" = 0 ] || { echo "setup.sh: run as root" >&2; exit 1; }
. /etc/os-release
[ "$ID" = ubuntu ] || { echo "setup.sh: written for Ubuntu, found $ID" >&2; exit 1; }
# Password logins are switched off below, so a key must already work (this script normally arrives over one).
[ -s /root/.ssh/authorized_keys ] || { echo "setup.sh: no key in /root/.ssh/authorized_keys, add one first" >&2; exit 1; }

timedatectl set-timezone Europe/Prague
# A fresh server often runs its daily apt jobs in the first minutes; wait for them instead of failing on the lock.
# DPkg::Lock::Timeout covers install and upgrade; "apt-get update" does not wait for its lock, so it is retried.
systemd-run --quiet --property=After=apt-daily.service --property=After=apt-daily-upgrade.service --wait /bin/true
APT=(apt-get -y -q -o DPkg::Lock::Timeout=600)
apt_update() {
  for _ in $(seq 30); do
    "${APT[@]}" update && return 0
    sleep 10
  done
  return 1
}
apt_update
"${APT[@]}" -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade
# nftables gives fail2ban the nft command it bans with (its own service stays off: its config would flush ufw's and
# Docker's rules); cron runs the nightly backup and the hourly seal. Minimal images can lack either. python3-venv:
# the seal job's OpenTimestamps client lives in a venv (remote-deploy.sh builds it).
"${APT[@]}" install ca-certificates curl ufw nginx certbot jq unattended-upgrades fail2ban python3-systemd sqlite3 nftables cron python3-venv
systemctl enable --now cron

# Docker Engine and the compose plugin (https://docs.docker.com/engine/install/ubuntu/).
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
apt_update
"${APT[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker nginx

# Automatic security updates.
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
cat > /etc/apt/apt.conf.d/52demo-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF

# SSH: keys only, and no X11 forwarding (nothing here has a display). TCP forwarding stays on: the editor is reached
# through an SSH tunnel. The file sorts before cloud-init's 50-cloud-init.conf, and sshd keeps the first value it
# reads. A reload leaves open sessions alone. The effective settings are checked, not just printed: an image that
# set a value earlier in sshd_config would otherwise leave passwords on without anyone noticing.
cat > /etc/ssh/sshd_config.d/01-demo.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
EOF
sshd -t
systemctl try-reload-or-restart ssh
effective=$(sshd -T)
# sshd -T prints prohibit-password under its old name, without-password.
for want in "passwordauthentication no" "kbdinteractiveauthentication no" "permitrootlogin without-password" "x11forwarding no"; do
  grep -qx "$want" <<<"$effective" || { echo "setup.sh: sshd has '$(grep "^${want%% *} " <<<"$effective")', not '$want'" >&2; exit 1; }
done
echo "setup.sh: sshd uses keys only, no X11"

# fail2ban: an address with 5 failed SSH logins in 10 minutes is banned for an hour. Logins need the key anyway; this
# keeps the bots' attempts (hundreds a day) out of the log. Ubuntu 24.04 has no auth.log by default, so the jail
# reads the systemd journal.
cat > /etc/fail2ban/jail.d/demo.local <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable fail2ban
systemctl restart fail2ban
# </dev/null on the client: this script itself arrives on stdin (deploy.sh pipes it to "bash -s").
for _ in $(seq 15); do fail2ban-client status sshd >/dev/null 2>&1 </dev/null && break; sleep 1; done
fail2ban-client status sshd >/dev/null </dev/null || { echo "setup.sh: fail2ban's sshd jail is not running" >&2; exit 1; }
# A running jail can still fail every ban (a ban that fails is only logged), so one real ban is checked, on a
# documentation address (TEST-NET-1) that no client has.
fail2ban-client set sshd banip 192.0.2.1 >/dev/null </dev/null
banned=0
for _ in $(seq 10); do [[ $(nft list ruleset 2>/dev/null </dev/null) == *192.0.2.1* ]] && { banned=1; break; }; sleep 1; done
fail2ban-client set sshd unbanip 192.0.2.1 >/dev/null </dev/null
[ $banned = 1 ] || { echo "setup.sh: fail2ban's test ban did not reach the firewall" >&2; exit 1; }
echo "setup.sh: fail2ban bans work"

# Firewall: SSH (rate-limited), HTTP and HTTPS. n8n is published on 127.0.0.1 only, so Docker's own iptables rules,
# which bypass ufw for published ports, open nothing to the internet.
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# nginx: no default site; access and error logs kept 7 days (today's file plus 6 rotated ones). "ifempty" makes
# the chain move on every night even when a log stayed empty; with "notifempty" an old rotated file would stay.
rm -f /etc/nginx/sites-enabled/default
sed -i -E -e 's/^(\s*)rotate [0-9]+/\1rotate 6/' -e 's/^(\s*)notifempty\b/\1ifempty/' /etc/logrotate.d/nginx
grep -qE '^\s*rotate 6' /etc/logrotate.d/nginx
grep -qE '^\s*daily' /etc/logrotate.d/nginx
if grep -qE '^\s*notifempty' /etc/logrotate.d/nginx; then echo "setup.sh: notifempty still in logrotate.d/nginx" >&2; exit 1; fi
# A flood can still grow a log within a day, so logrotate runs hourly and also rotates a log once it passes 50 MB
# (at most 7 files of 50 MB each, about 350 MB, under any flood).
grep -qE '^\s*maxsize' /etc/logrotate.d/nginx || sed -i -E 's/^(\s*)daily\s*$/\1daily\n\1maxsize 50M/' /etc/logrotate.d/nginx
grep -qE '^\s*maxsize 50M' /etc/logrotate.d/nginx
install -d /etc/systemd/system/logrotate.timer.d
cat > /etc/systemd/system/logrotate.timer.d/hourly.conf <<'EOF'
[Timer]
OnCalendar=
OnCalendar=hourly
AccuracySec=1m
EOF
systemctl daemon-reload
systemctl restart logrotate.timer

# certbot: the webroot for Let's Encrypt's HTTP check, and an nginx reload after each renewal (the certbot package's
# systemd timer renews twice a day when a certificate is near its end).
install -d -m 755 /var/www/certbot /opt/demo /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
systemctl reload nginx

# Decision receipts (DESIGN-RECEIPTS.md, section 14). The hourly seal job runs as its own system user: no login
# shell, no home, not in the docker group, no n8n credential. It writes the public data folder (nginx reads it at
# /overeni/data/) and keeps its lock, work folder and anchors.json in a private folder on the same filesystem (it
# links and renames files from one into the other; remote-deploy.sh checks that). The venv folder is root's: the
# job can run the client but not change it. remote-deploy.sh installs the script, the venv and the cron file.
id demo-seal >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin demo-seal
install -d -o demo-seal -g demo-seal -m 0755 /var/lib/demo-overeni
install -d -o demo-seal -g demo-seal -m 0700 /var/lib/demo-seal
install -d -o root -g root -m 0700 /var/backups/demo-overeni
install -d -o root -g root -m 0755 /opt/demo-ots
[ "$(stat -c %d /var/lib/demo-overeni)" = "$(stat -c %d /var/lib/demo-seal)" ] || { echo "setup.sh: /var/lib/demo-overeni and /var/lib/demo-seal are on different filesystems" >&2; exit 1; }

# Nightly backup of n8n's database at 03:30 (before the 04:00 reboot window), seven nights kept in /var/backups/n8n.
# It keeps what a broken update or deploy would cost: the owner account, the stored (encrypted) Anthropic
# credential, the workflows and settings. The Data Tables' rows and the run records are emptied in the copy and the
# file is rebuilt (VACUUM), so no visitor's message outlives the 7 days the privacy notice promises. The copy is of
# no use without /opt/demo/.env (the encryption key), which stays on this server. It protects against a bad deploy
# or update, not against losing the server. Restore: server/README.md.
# The same script first keeps the seal job's permanent files (the day files, their .ots, anchors.json and the
# journal; never the receipts files) seven nights in /var/backups/demo-overeni, whether n8n runs or not. They are what
# to restore when the job reports data_missing or day_changed (server/README.md).
cat > /usr/local/sbin/demo-backup <<'EOF'
#!/bin/sh
set -eu
umask 077
DIR=/var/backups/n8n
WORK="$DIR/.work.sqlite"
OUT="$DIR/n8n-$(date +%F).sqlite.gz"
SEAL_DIR=/var/backups/demo-overeni
SEAL_OUT="$SEAL_DIR/overeni-$(date +%F).tar.gz"
mkdir -p "$DIR" "$SEAL_DIR"
# Until its rows are deleted the working copy holds every visitor's message, so it goes on any exit, failures too.
trap 'rm -f "$WORK" "$WORK-wal" "$WORK-shm" "$WORK-journal" "$OUT.new" "$SEAL_OUT.new" "$SEAL_DIR/.list"' EXIT

# 0. A backstop for the seal job's hourly trim (DESIGN-RECEIPTS.md, section 12), for when demo-seal has stopped or
# keeps failing: a receipts file whose UTC day lies 8 or more days back holds only receipts past 168 hours, so it
# goes, judged by its name alone. Day files and their .ots are never touched. Called after "||" like step 1.
trim_backstop() {
  cut=$(date -u -d '8 days ago' +%Y%m%d) || return 1
  for f in /var/lib/demo-overeni/receipts-*.json; do
    [ -f "$f" ] || continue
    d=${f#/var/lib/demo-overeni/receipts-}
    d=${d%.json}
    case "$d" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) continue ;; esac
    [ "$(printf '%s' "$d" | tr -d -)" -le "$cut" ] || continue
    rm -f -- "$f" || return 1
    echo "demo-backup: removed $f (8 or more days old; demo-seal had not trimmed it)"
  done
}
trim_ok=1
trim_backstop || trim_ok=0

# 1. The seal's files. Called after "||", so "set -e" is off inside: every step checks its own result. A failure is
# reported at the end, after the n8n backup.
seal_backup() {
  if [ -z "$(find /var/lib/demo-overeni -maxdepth 1 -name 'day-*.json' -print 2>/dev/null | head -n 1)" ]; then
    echo "demo-backup: no sealed day yet, no seal backup"
    return 0
  fi
  (cd /var/lib && find demo-overeni -maxdepth 1 -type f \( -name 'day-*.json' -o -name 'day-*.json.ots' \) &&
    find demo-seal -maxdepth 1 -type f \( -name anchors.json -o -name journal.jsonl -o -name journal.pending.jsonl \)) > "$SEAL_DIR/.list" || return 1
  tar -C /var/lib -czf "$SEAL_OUT.new" -T "$SEAL_DIR/.list" || return 1
  mv "$SEAL_OUT.new" "$SEAL_OUT" || return 1
  ls -1t "$SEAL_DIR"/overeni-*.tar.gz | tail -n +8 | xargs -r rm -f
  echo "demo-backup: $SEAL_OUT ($(du -h "$SEAL_OUT" | cut -f1))"
}
seal_ok=1
seal_backup || seal_ok=0

# 2. n8n's database.
SRC="$(docker volume inspect -f '{{.Mountpoint}}' demo_n8n_data)/database.sqlite"
rm -f "$WORK"
# Only while n8n runs: then the database's -wal and -shm files exist and belong to n8n's user. Opened by root when
# they are missing, SQLite would create them owned by root, and n8n could no longer write to its database.
[ -n "$(docker compose -f /opt/demo/docker-compose.yml ps --status running -q n8n)" ] || { echo "demo-backup: n8n is not running, no backup" >&2; exit 1; }
# The online backup API copies a consistent state while n8n keeps running.
sqlite3 -readonly "$SRC" ".timeout 30000" ".backup '$WORK'"
chown --reference="$SRC" "$SRC-wal" "$SRC-shm" 2>/dev/null || true
# The copy leaves WAL mode, so every change below lands in the one file that is kept.
sqlite3 "$WORK" "PRAGMA journal_mode = DELETE" >/dev/null
# A failed or changed table list stops the backup rather than keeping a full copy.
tables=$(sqlite3 "$WORK" "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'data\_table\_user\_%' ESCAPE '\' OR name LIKE 'execution\_%' ESCAPE '\')")
printf '%s\n' $tables | grep -qx execution_entity || { echo "demo-backup: no execution_entity table, no backup" >&2; exit 1; }
for t in $tables; do
  sqlite3 "$WORK" "DELETE FROM \"$t\""
done
sqlite3 "$WORK" "VACUUM"
[ "$(sqlite3 "$WORK" "SELECT count(*) FROM execution_entity")" = 0 ] || { echo "demo-backup: run records left in the copy, no backup" >&2; exit 1; }
gzip -c "$WORK" > "$OUT.new"
mv "$OUT.new" "$OUT"
ls -1t "$DIR"/n8n-*.sqlite.gz | tail -n +8 | xargs -r rm -f
echo "demo-backup: $OUT ($(du -h "$OUT" | cut -f1))"
[ "$seal_ok" = 1 ] || { echo "demo-backup: the seal backup failed (see above)" >&2; exit 1; }
[ "$trim_ok" = 1 ] || { echo "demo-backup: the receipts backstop failed (see above)" >&2; exit 1; }
EOF
chmod 700 /usr/local/sbin/demo-backup
cat > /etc/cron.d/demo-backup <<'EOF'
30 3 * * * root /usr/local/sbin/demo-backup 2>&1 | logger -t demo-backup
EOF
chmod 644 /etc/cron.d/demo-backup

echo "setup.sh: done ($(docker --version); $(docker compose version); $(nginx -v 2>&1))"
