#!/usr/bin/env bash
# Day-to-day control of John-Events on a Linux server (after setup.sh). Installed as the `john-events` command:
#   john-events status | logs | start | stop | restart | update | backup | domain <name> | import-old [apply] | uninstall
. "$(dirname "$(readlink -f "$0")")/common.sh"

cmd="${1:-status}"
case "$cmd" in
  status)
    if systemctl is-active --quiet "$SERVICE"; then ok "Bot:      running (since $(systemctl show -p ActiveEnterTimestamp --value "$SERVICE"))"
    else warn "Bot:      NOT running (john-events logs shows why)"; fi
    systemctl is-enabled --quiet "$SERVICE" 2>/dev/null && echo "Startup:  starts at boot" || warn "Startup:  not set up (run setup.sh)"
    systemctl is-active --quiet caddy && echo "Caddy:    running" || warn "Caddy:    NOT running (journalctl -u caddy -n 50)"
    url="$(get_env WEBSITE_URL)"
    echo "Settings: $ENV_FILE"
    if [ -n "$url" ]; then
      code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$url/" || true)"
      if [ "$code" = 200 ] || [ "$code" = 302 ]; then ok "Website:  $url (answers)"; else warn "Website:  $url (no answer, HTTP $code; DNS or certificate not ready?)"; fi
    fi
    echo "Disk:     $(df -h "$ROOT" | awk 'NR == 2 {print $4 " free of " $2}')"
    echo; echo "Last lines of the log:"
    journalctl -u "$SERVICE" -n 15 --no-pager -o cat
    ;;
  logs)
    echo "Watching the log (Ctrl+C stops watching; the bot keeps running)"
    journalctl -u "$SERVICE" -n 40 -f -o short-iso
    ;;
  start) require_root; systemctl start "$SERVICE"; ok Started ;;
  stop) require_root; systemctl stop "$SERVICE"; ok "Stopped (starts again on reboot; uninstall stops that)" ;;
  restart) require_root; systemctl restart "$SERVICE"; ok Restarted ;;
  update)
    require_root
    say "Backing up first"
    "$0" backup >/dev/null && ok "Backed up"
    say "Getting the newest version"
    old="$(as_bot git rev-parse HEAD)"
    as_bot git pull --ff-only || fail "git pull failed (see above). Nothing changed; the bot is still running."
    if [ "$old" = "$(as_bot git rev-parse HEAD)" ]; then ok "Already up to date"; exit 0; fi
    npm_bot ci --no-audit --no-fund
    npm_bot run build
    chmod +x "$ROOT/deploy/linux/"*.sh
    systemctl restart "$SERVICE"
    ok "Updated to $(as_bot git log -1 --format='%h %s') and restarted"
    ;;
  backup)
    require_root
    mkdir -p "$BACKUPS"; chown "$BOT_USER:$BOT_USER" "$BACKUPS"; chmod 700 "$BACKUPS"
    tmp="$(sudo -u "$BOT_USER" mktemp -d)"
    as_bot npm run --silent backup -- "$tmp/events.sqlite" >/dev/null || fail "Database backup failed (see above)."
    cp "$ENV_FILE" "$tmp/.env" 2>/dev/null || true
    zip_path="$BACKUPS/john-events-backup-$(date +%Y-%m-%d_%H-%M).zip"
    (cd "$tmp" && zip -q -j "$zip_path" events.sqlite .env 2>/dev/null || zip -q -j "$zip_path" events.sqlite)
    rm -rf "$tmp"; chmod 600 "$zip_path"
    # A PC that downloads one daily (deploy/windows/server-backup.ps1) would fill the disk otherwise.
    find "$BACKUPS" -maxdepth 1 -name 'john-events-backup-*.zip' | sort -r | tail -n +15 | xargs -r -d '\n' rm -f
    ok "Backup: $zip_path"
    echo "Copy it to your PC (run in PowerShell on the PC):  scp root@$(public_ipv4):$zip_path ."
    warn "It holds the bot token and other secrets (.env). Keep it private; never post it in Discord."
    ;;
  domain)
    require_root
    d="${2:-}"; d="${d#https://}"; d="${d#http://}"; d="${d%%/*}"
    [ -n "$d" ] || fail "Usage: john-events domain events.example.com"
    check_dns "$d"
    use_domain "$d"
    systemctl restart "$SERVICE"
    warn "Add https://$d/auth/callback in the Discord Developer Portal (your app > OAuth2 > Redirects), or website login fails."
    warn "Anyone who synced their calendar (📲 Sync to my calendar) needs to sync again: the old link stops working."
    ;;
  import-old)
    # One-time: copy hosts and signups from the old Event-Manager bot's posts. Without "apply" it only shows them.
    require_root
    shift
    if [ "${1:-}" = apply ]; then
      systemctl stop "$SERVICE"
      as_bot npm run --silent import-old -- "$@" || fail "Import stopped (see above). The bot is off; john-events start turns it on."
      systemctl start "$SERVICE"
      ok "Bot started"
    else
      as_bot npm run --silent import-old -- "$@" || fail "Nothing was changed (see above)."
    fi
    ;;
  uninstall)
    require_root
    systemctl disable --now "$SERVICE" 2>/dev/null || true
    rm -f "/etc/systemd/system/$SERVICE.service" /usr/local/bin/john-events
    systemctl daemon-reload
    ok "Stopped and removed from startup. $ROOT (with .env, data and backups) is untouched."
    ;;
  *) fail "Unknown command '$cmd'. Use: status | logs | start | stop | restart | update | backup | domain <name> | import-old [apply] | uninstall" ;;
esac
