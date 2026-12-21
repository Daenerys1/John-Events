#!/usr/bin/env bash
# One-command setup of John-Events on a fresh Ubuntu server (Hetzner Cloud etc.). Run as root:
#
#   git clone https://github.com/Daenerys1/John-Events.git /opt/john-events
#   bash /opt/john-events/deploy/linux/setup.sh --restore /root/john-events-backup-XXXX.zip --domain events.example.com
#
# --restore <zip>   backup zip from `bot.ps1 backup` (Windows) or `john-events backup` (Linux): .env + database.
# --domain <name>   the website's address. Point its DNS A record at this server first. Without it the site uses
#                   <ip-with-dashes>.sslip.io, a free name that always points at this server's IP.
#
# What it does: system updates (and automatic security updates), firewall (SSH, HTTP, HTTPS only), Node.js, a
# "johnevents" user the bot runs as, restore, install + build, a systemd service that starts at boot and restarts on
# crashes, Caddy in front of the website with automatic HTTPS, and the `john-events` command. Safe to run again.
. "$(dirname "$0")/common.sh"
require_root

RESTORE=""; DOMAIN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --restore) RESTORE="${2:-}"; shift 2 ;;
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) fail "Unknown option $1 (try --help)" ;;
  esac
done
DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%%/*}"
[ -z "$RESTORE" ] || [ -f "$RESTORE" ] || fail "No file at $RESTORE"
. /etc/os-release
[ "${ID:-}" = ubuntu ] || warn "This was written for Ubuntu; you have ${PRETTY_NAME:-unknown}. Carrying on."

export DEBIAN_FRONTEND=noninteractive
say "System updates and tools (a few minutes the first time)"
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get -y -q install ca-certificates curl gnupg git unzip zip ufw unattended-upgrades build-essential python3 sqlite3
ok "Tools installed"

say "Automatic security updates (reboots at 3 AM Pacific when one needs it; the bot starts again by itself)"
timedatectl set-timezone America/Los_Angeles || true
cat > /etc/apt/apt.conf.d/52john-events <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "03:00";
APT
ok "On"

say "Firewall: only SSH, HTTP and HTTPS in"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null
ok "$(ufw status | head -n 1)"

# Key-only SSH, but only if a key is actually installed (so nobody gets locked out).
if [ -s /root/.ssh/authorized_keys ]; then
  echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/10-john-events.conf
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  ok "SSH: keys only, no passwords"
fi

# Small servers: a swap file so npm builds don't run out of memory.
if [ "$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)" -lt 3000 ] && [ -z "$(swapon --show)" ]; then
  say "Adding 2 GB of swap (this server has little memory)"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "Swap on"
fi

NODE_MAJOR=24
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing Node.js $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_$NODE_MAJOR.x" | bash - >/dev/null
  apt-get -y -q install nodejs
fi
ok "Node $(node -v)"

if ! command -v caddy >/dev/null; then
  say "Installing Caddy (web server with automatic HTTPS)"
  curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get -y -q install caddy
fi
ok "$(caddy version | cut -d' ' -f1)"

say "Bot user and folder"
id "$BOT_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$BOT_HOME" --shell /usr/sbin/nologin "$BOT_USER"
mkdir -p "$BOT_HOME"; chown "$BOT_USER:$BOT_USER" "$BOT_HOME"
systemctl stop "$SERVICE" 2>/dev/null || true
chown -R "$BOT_USER:$BOT_USER" "$ROOT"
ok "Runs as '$BOT_USER' from $ROOT"

if [ -n "$RESTORE" ]; then
  say "Restoring from $RESTORE"
  tmp="$(mktemp -d)"
  unzip -oq "$RESTORE" -d "$tmp"
  if [ -f "$tmp/.env" ]; then
    [ -f "$ENV_FILE" ] && cp -p "$ENV_FILE" "$ENV_FILE.before-restore"
    cp "$tmp/.env" "$ENV_FILE"
    lock_env
    # A Windows path (C:\..., .\data\...) means nothing here: fall back to the default ./data/events.sqlite.
    case "$(get_env DATABASE_PATH)" in *\\*|?:*) set_env DATABASE_PATH ./data/events.sqlite; lock_env ;; esac
    ok "Restored .env"
  fi
  if [ -f "$tmp/events.sqlite" ]; then
    db="$(db_path)"
    mkdir -p "$(dirname "$db")"
    rm -f "$db" "$db-wal" "$db-shm"
    cp "$tmp/events.sqlite" "$db"
    chown -R "$BOT_USER:$BOT_USER" "$(dirname "$db")"
    ok "Restored the database to $db"
  fi
  rm -rf "$tmp"
fi

if [ ! -f "$ENV_FILE" ]; then
  cp "$ROOT/.env.example" "$ENV_FILE"; lock_env
  fail ".env was missing, so I made one from .env.example. Fill it in:  nano $ENV_FILE   (Ctrl+O Enter to save, Ctrl+X to quit), then run this setup again."
fi
lock_env
for k in DISCORD_TOKEN GUILD_ID EVENTS_CHANNEL_ID NEW_EVENTS_CHANNEL_ID; do
  [ -n "$(get_env "$k")" ] || fail "$k is empty in .env. Fill it in:  nano $ENV_FILE   then run this setup again."
done
# The website is only reached through Caddy, so the bot listens on this machine only.
set_env HOST 127.0.0.1; lock_env

say "Installing packages and building (a couple of minutes)"
npm_bot ci --no-audit --no-fund
npm_bot run build
ok "Built"

say "Service that starts at boot and restarts if it crashes"
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=John-Events Discord bot
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=$BOT_USER
WorkingDirectory=$ROOT
Environment=NODE_ENV=production HOME=$BOT_HOME
ExecStart=$(command -v node) $ROOT/dist/index.js
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT
ln -sf "$ROOT/deploy/linux/bot.sh" /usr/local/bin/john-events
chmod +x "$ROOT/deploy/linux/"*.sh
systemctl daemon-reload
systemctl enable --now caddy >/dev/null 2>&1 || true

say "Website address"
if [ -z "$DOMAIN" ]; then
  current="$(get_env WEBSITE_URL)"; current="${current#https://}"; current="${current%%/*}"
  ip="$(public_ipv4)"
  if [ -f "$CADDYFILE" ] && grep -q 'Managed by deploy/linux' "$CADDYFILE" && [ -n "$current" ]; then
    DOMAIN="$current"   # re-run: keep the address set last time
  elif [ -n "$ip" ]; then
    DOMAIN="${ip//./-}.sslip.io"
    warn "No --domain given, so using $DOMAIN (always points at $ip). Switch to your own later with:  john-events domain events.example.com"
  else
    fail "This server has no public IPv4, so pass --domain with a name whose AAAA record points here."
  fi
fi
case "$DOMAIN" in *.sslip.io) ;; *) check_dns "$DOMAIN" ;; esac
use_domain "$DOMAIN"

systemctl enable --now "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
sleep 5
if systemctl is-active --quiet "$SERVICE"; then ok "Bot is running"; else warn "Bot didn't stay up. See:  john-events logs"; fi

cat <<DONE

${G}All set.${N}
  Website:    https://$DOMAIN
  Day to day: john-events status | logs | restart | update | backup | domain <name>

${Y}Do these once in the Discord Developer Portal${N} (your app > OAuth2 > Redirects > Add Redirect):
  https://$DOMAIN/auth/callback
Then make sure the old PC is NOT running the bot anymore (bot.ps1 uninstall), or two copies will answer buttons.
DONE
