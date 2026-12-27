#!/usr/bin/env bash
# Shared helpers for setup.sh / bot.sh. Source it: . "$(dirname "$0")/common.sh"
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVICE=john-events
BOT_USER=johnevents
BOT_HOME=/var/lib/john-events      # the bot user's home (npm cache), not the code
ENV_FILE="$ROOT/.env"
BACKUPS="$ROOT/backups"
CADDYFILE=/etc/caddy/Caddyfile

if [ -t 1 ]; then C=$'\e[36m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else C=; G=; Y=; R=; N=; fi
say()  { echo "${C}==> $*${N}"; }
ok()   { echo "${G} OK $*${N}"; }
warn() { echo "${Y} !! $*${N}"; }
fail() { echo "${R} XX $*${N}"; exit 1; }

require_root() {
  [ "$(id -u)" -eq 0 ] || fail "Run this as root (or put sudo in front)."
}

# Runs a command as the bot user, in the project folder.
as_bot() { (cd "$ROOT" && sudo -u "$BOT_USER" -H env HOME="$BOT_HOME" "$@"); }

npm_bot() { as_bot npm "$@" || fail "npm $* failed (see above)."; }

# Last value of KEY in .env, without quotes or a trailing "# comment".
get_env() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- |
    sed -E 's/[[:space:]]+#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//; s/^"(.*)"$/\1/' || true
}

# Sets KEY=VALUE in .env (replaces every existing KEY= line).
set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  { grep -vE "^[[:space:]]*${key}[[:space:]]*=" "$ENV_FILE" || true; echo "$key=$value"; } > "$tmp"
  cat "$tmp" > "$ENV_FILE"   # keep the file's owner and permissions
  rm -f "$tmp"
}

lock_env() {
  [ -f "$ENV_FILE" ] || return 0
  sed -i 's/\r$//' "$ENV_FILE"   # .env from Windows has CRLF line ends
  chown "$BOT_USER:$BOT_USER" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

# The server's public IPv4 (Hetzner puts it straight on the network card).
public_ipv4() {
  ip -4 -o route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}' || true
}

db_path() {
  local p
  p="$(get_env DATABASE_PATH)"
  [ -n "$p" ] || p=./data/events.sqlite
  case "$p" in /*) echo "$p" ;; *) echo "$ROOT/${p#./}" ;; esac
}

# Addresses the website had before $1. Buttons in old DMs and synced calendars still use them.
old_domains() {
  local ip current
  ip="$(public_ipv4)"; current="$(get_env WEBSITE_URL)"
  case "$current" in https://*) current="${current#https://}"; current="${current%%/*}" ;; *) current= ;; esac
  # Tailscale names (from the Windows PC) never point at this server.
  {
    sed -n 's/^# Old addresses: //p' "$CADDYFILE" 2>/dev/null | tr ' ' '\n' || true
    echo "$current"
    [ -z "$ip" ] || echo "${ip//./-}.sslip.io"
  } | awk -v new="$1" 'NF && $0 != new && $0 !~ /\.ts\.net$/ && !seen[$0]++' | paste -sd ' ' -
}

# Writes the Caddyfile for a domain (HTTPS certificate is automatic) and points WEBSITE_URL at it.
# Old addresses keep serving calendar links; everything else on them goes to the new one (sign-in only works there).
use_domain() {
  local domain="$1" port old
  old="$(old_domains "$domain")"
  port="$(get_env PORT)"; [ -n "$port" ] || port=3000
  cat > "$CADDYFILE" <<CADDY
# Managed by deploy/linux (john-events domain <name> rewrites it).
$domain {
	encode gzip
	reverse_proxy 127.0.0.1:$port
}
CADDY
  if [ -n "$old" ]; then
    cat >> "$CADDYFILE" <<CADDY

# Old addresses: $old
${old// /, } {
	encode gzip
	@calendar path /ics/* /feed/* /add/*
	handle @calendar {
		reverse_proxy 127.0.0.1:$port
	}
	handle {
		redir https://$domain{uri}
	}
}
CADDY
    ok "Calendar links on the old address still work: $old"
  fi
  set_env WEBSITE_URL "https://$domain"
  lock_env
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  ok "Website: https://$domain  (Caddy gets the HTTPS certificate by itself within a minute)"
}

check_dns() {
  local domain="$1" ip want
  want="$(public_ipv4)"
  ip="$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR == 1 {print $1}' || true)"
  if [ -z "$ip" ]; then
    warn "$domain doesn't resolve yet. Add an A record for it pointing to ${want:-the server IP} at your DNS provider. Caddy keeps retrying, so it starts working once DNS catches up."
  elif [ -n "$want" ] && [ "$ip" != "$want" ]; then
    warn "$domain points to $ip, but this server is $want. Fix the A record (and if it's on Cloudflare, set it to 'DNS only', the grey cloud)."
  else
    ok "$domain points to this server ($ip)"
  fi
}
