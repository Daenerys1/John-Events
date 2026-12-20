# Running John-Events 24/7 on a Windows PC (free)

No hosting bill: the bot runs on an always-on Windows PC (yours for testing, a server member's for real), and the
website gets a free public `https://` link from **Tailscale Funnel**.

What you get after setup:
- The bot starts when the PC boots, even before anyone logs in, and restarts by itself if it crashes.
- Logs go in `logs\` (two weeks kept). The database copies itself to `data\backups\` every day (two weeks kept).
- The PC won't go to sleep while plugged in. The screen can still turn off.

> ⚠️ **Only one copy of the bot at a time.** Two PCs running the same token means every post happens twice. Stop the
> old one (`bot.ps1 uninstall`) before you start a new one.

## 1. Install the tools (once per PC)

Open **PowerShell as Administrator**: Start menu → type `PowerShell` → right-click → **Run as administrator**. Then:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
winget install tailscale.tailscale
```

Close that window and open a new admin PowerShell, so it picks up the new programs.

## 2. Get the bot

```powershell
cd C:\
git clone https://github.com/Daenerys1/John-Events.git
cd C:\John-Events
```

Use a plain folder like `C:\John-Events`, not Desktop or OneDrive. OneDrive syncing a live database is a bad time.

## 3. Set it up

**First time ever:** copy your filled-in `.env` from the PC you tested on into `C:\John-Events`. Then:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\windows\setup.ps1
```

**Moving from another PC:** bring the backup zip (see "Moving to another PC" below) and run:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\windows\setup.ps1 -Restore C:\path\to\john-events-backup-....zip
```

If `.env` is missing or empty, setup opens it in Notepad and stops; fill it in and run setup again. It's safe to run
setup as many times as you like.

## 4. Public website link (Tailscale Funnel)

You only need this if you use the website (settings, calendar). Free; the link stays the same after reboots.

1. **Tailscale account.** The bot's owner makes one at https://login.tailscale.com (sign in with Google, GitHub, etc.).
   Use the *owner's* account even on someone else's PC, so the link belongs to you and not the host.
2. **Put this PC on it.**
   - On your own PC: click the Tailscale tray icon → Log in.
   - On a friend's PC: in the Tailscale admin console go to **Settings → Keys → Generate auth key** (one-off key),
     send it to them privately, and they run `tailscale up --auth-key=tskey-auth-...` in an admin PowerShell.
     No password sharing.
3. **Name it.** Admin console → **Machines** → the PC's `...` menu → **Edit machine name** → `john-events`.
   (Optional: **DNS** page → rename the tailnet to something nicer.)
4. **Turn on HTTPS.** Admin console → **DNS** → enable **MagicDNS** and **HTTPS Certificates**.
5. **Open the funnel** (admin PowerShell on the bot's PC):
   ```powershell
   tailscale funnel --bg 3000
   ```
   The first time it prints a link to approve Funnel. Click it, approve, and run the command again. It prints your
   link, like `https://john-events.tail1234.ts.net`. `--bg` keeps it on after reboots.
6. **Tell the bot and Discord about the link.**
   - In `.env`: `WEBSITE_URL=https://john-events.tail1234.ts.net` (your link, no slash at the end).
   - Discord Developer Portal → your app → **OAuth2** → **Redirects** → add
     `https://john-events.tail1234.ts.net/auth/callback` → **Save Changes**. You can keep the localhost one too.
   - Run `.\deploy\windows\bot.ps1 restart`.
7. Open the link on your phone (off Wi-Fi) to check it works from outside.

Check it anytime with `tailscale funnel status`. Turn it off with `tailscale funnel --bg 3000 off`.

## Day to day

From `C:\John-Events` in an admin PowerShell:

| Command | What it does |
| --- | --- |
| `.\deploy\windows\bot.ps1 status` | Is it running, website link, last log lines, recent errors |
| `.\deploy\windows\bot.ps1 logs` | Live log (Ctrl+C stops watching, not the bot) |
| `.\deploy\windows\bot.ps1 restart` | After editing `.env` |
| `.\deploy\windows\bot.ps1 update` | Backs up, pulls the newest version, rebuilds, restarts |
| `.\deploy\windows\bot.ps1 backup` | Zip of the database + `.env` in `backups\` |
| `.\deploy\windows\bot.ps1 stop` / `start` | Stop until next boot / start again |
| `.\deploy\windows\bot.ps1 uninstall` | Stop and remove from startup (files stay) |

If PowerShell says "running scripts is disabled", put `powershell -ExecutionPolicy Bypass -File` in front, e.g.
`powershell -ExecutionPolicy Bypass -File deploy\windows\bot.ps1 status`.

## Moving to another PC

1. **Old PC:** `.\deploy\windows\bot.ps1 backup`. It prints the zip's path (in `backups\`).
2. Move the zip by **USB stick or a private drive**. It holds the bot token and other secrets, so don't post it in
   Discord. Delete extra copies afterwards.
3. **Old PC:** `.\deploy\windows\bot.ps1 uninstall`. Now nothing is running.
4. **New PC:** steps 1 and 2 above, then `setup.ps1 -Restore <zip>` (step 3).
5. **Website:** do step 4 on the new PC. In the Tailscale admin console, **remove the old machine first**, then
   name the new one `john-events`. The link stays the same, so `.env` and Discord need no changes.

Lost the old PC entirely? Use the newest file from its `data\backups\` if you can reach it, or a zip from an earlier
`bot.ps1 backup`. The restore needs your `.env` too; if that's gone, rebuild it from `.env.example` and the
Developer Portal (and rotate secrets, below).

## Secrets on someone else's PC

`.env` holds the Discord bot token, the website's OAuth secret, the session secret, and the Google refresh token.
Be straight about it: **anyone who is an administrator on that PC can read them.** What setup does to limit it:

- `.env` and `backups\` are locked so only Administrators and SYSTEM (and whoever ran setup) can read them.
- The website only listens on the PC itself. The public link goes through Tailscale on your account.

What you can do:
- Only host with someone you'd trust with the bot's keys (they could post as the bot).
- Don't give the bot **Administrator** in the server; it only needs the permissions in the README.
- Use a **separate Google account** for potluck sheets, not your personal one. The bot can only touch files it
  created anyway (`drive.file`).
- **If the host leaves, or something looks off, rotate everything** (takes 5 minutes):
  1. Developer Portal → **Bot** → **Reset Token** → new `DISCORD_TOKEN`.
  2. Developer Portal → **OAuth2** → **Reset Secret** → new `DISCORD_CLIENT_SECRET`.
  3. New `SESSION_SECRET` (any 40 random characters; logs everyone out of the website).
  4. https://myaccount.google.com/permissions → remove the app → `npm run google:auth` again → new `GOOGLE_REFRESH_TOKEN`.
  5. Tailscale admin console → remove their machine.
  Put the new values in `.env` on the new host and restart.

## Troubleshooting

- **`status` says NOT running:** look at the "Errors" part of `status`. A typo in `.env` is the usual cause; fix it
  and `restart`. The bot retries every minute on its own.
- **Website link shows an error:** `tailscale funnel status` should list port 3000. Is the bot running?
- **Discord login says "Invalid OAuth2 redirect_uri":** the Redirects entry must match `WEBSITE_URL` + `/auth/callback` exactly.
- **Buttons still open an old address (like localhost) after changing `.env`:** another copy of the bot is still
  running with the old settings, usually an `npm run dev` window you forgot. Both copies answer, and the old one tends
  to win. `bot.ps1 status` lists any extra copy with its pid; close that window (or `Stop-Process -Id <pid>`), then
  `bot.ps1 restart`. The bot now refuses to start a second copy and says why in its log. Also check you edited the
  `.env` in the folder the service runs from (`status` prints its path).
- **PC rebooted for Windows Update:** nothing to do; the bot comes back by itself.
