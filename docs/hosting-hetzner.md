# Running John-Events on a Hetzner Cloud server

A small Linux server that's always on, at a fixed monthly price. Setup is one command; after that the bot starts by
itself at boot, restarts if it crashes, installs security updates, backs up the database daily, and serves the
website over HTTPS on your own domain.

**Price (checked Dec 2026, before tax):** Hetzner raised prices in June 2026, and the US is now the expensive part.

| Where | Plan | Specs | Per month |
|---|---|---|---|
| Germany / Finland | **CX23** (recommended) | 2 vCPU, 4 GB RAM, 40 GB disk | about $6.49 + $0.60 IPv4 |
| Germany / Finland | CAX11 (ARM, also works) | 2 vCPU, 4 GB RAM, 40 GB disk | about $6.99 + $0.60 IPv4 |
| US (Hillsboro / Ashburn) | CPX11 | 2 vCPU, 2 GB RAM, 40 GB disk | about $20.49 + $0.60 IPv4 |

A Discord bot doesn't care where it lives: Discord's servers are global, and an extra ~0.15 s on a button click
isn't something anyone notices. So pick Europe unless there's a reason not to. Optional **Backups** add 20%
(about $1.40) and keep 7 daily snapshots of the whole server; skip them if you do the free daily backup to your own
PC (Part 8). Hetzner bills by the hour up to a
fixed monthly cap, so the price never goes over what's listed.

## Part 1: Hetzner account (whoever pays)

1. Go to **https://www.hetzner.com/cloud** → **Sign up** (top right). Use the payer's email and real details.
   Hetzner verifies new accounts: it may ask for an ID photo or a small PayPal/card charge. That can take from a
   few minutes up to a day.
2. Log in at **https://console.hetzner.com**. Add a payment method when asked (card or PayPal).
3. Click **+ New project**, name it `John-Events`, open it.
4. **Give the other person access** (so the payer doesn't have to do the techy bits): inside the project, left
   menu **Security** → **Members** tab → **Add member** → their email → role **Admin** → Add. They get an email,
   click the link, and sign up / log in with their own Hetzner account. The payer stays the Owner and gets the bill.

Everything below can be done by either person.

## Part 2: An SSH key from your Windows PC (once per PC)

An SSH key is how your PC proves who it is to the server, instead of a password. Open **PowerShell** (normal, not
admin):

```powershell
ssh-keygen -t ed25519 -C "john-events"
```

Press **Enter** three times (default file, no passphrase; or type a passphrase if you want one). Then copy the
public half to your clipboard:

```powershell
Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub | Set-Clipboard
```

(Already have a key? Skip `ssh-keygen` and just run the copy line.) The file *without* `.pub` is the private key:
never send it anywhere.

## Part 3: Create the server

In the project: **Servers** (left menu) → **Add Server**. Go down the page:

1. **Location:** **Nuremberg** or **Falkenstein** (Germany) or **Helsinki**. (US is ~3x the price, see above.)
2. **Image:** **Ubuntu**, the newest **LTS** version shown (24.04 or 26.04).
3. **Type:** **Shared vCPU** → **x86** → **CX23** (Cost-Optimized). If it says out of stock, try another location
   or pick **Arm64** → **CAX11**.
4. **Networking:** keep **Public IPv4** and **Public IPv6** both ticked. (IPv4 is the extra $0.60; Discord needs it.)
5. **SSH keys:** **Add SSH key** → paste (Ctrl+V) what you copied in Part 2 → name it after your PC → Add.
   Make sure it's ticked. (With a key, Hetzner doesn't email a root password, which is what we want.)
6. **Volumes:** skip.
7. **Firewalls:** **Create Firewall** → it opens a new tab. Name it `john-events`. Inbound rules:
   - It already has **SSH** (TCP 22) and **ICMP**. Keep them.
   - **Add rule**: TCP, port **80**, sources Any IPv4 + Any IPv6 (Caddy uses it to get the HTTPS certificate).
   - **Add rule**: TCP, port **443**, sources Any IPv4 + Any IPv6 (the website).
   - Outbound: leave empty (everything allowed).
   Click **Create Firewall**, go back to the server tab, refresh the firewall list, tick `john-events`.
8. **Backups:** leave it off if you'll do Part 8 (free daily backup to your PC); otherwise tick it (+20%).
9. **Placement groups, Labels, Cloud config:** skip.
10. **Name:** `john-events`.
11. **Create & Buy now.** About 30 seconds later it shows a green dot and an **IPv4 address** like `5.75.123.45`.
    Copy it; it's `<IP>` in everything below.

## Part 4: Point the domain at the server

Pick a name like `events.yourdomain.com`. At whoever runs the domain's DNS (Cloudflare, Porkbun, Namecheap, ...):

- Add an **A** record: name `events`, value `<IP>`, TTL auto/5 min.
- Optional: an **AAAA** record: name `events`, value the server's IPv6 (on the server page, ends in `::1`).
- **On Cloudflare: set it to "DNS only" (grey cloud)**, not proxied. Caddy handles HTTPS itself.

No domain yet? Skip this; setup gives you a free `5-75-123-45.sslip.io` address and you can switch later with
`john-events domain events.yourdomain.com`.

## Part 5: Bring your data from the Windows PC

On the PC that runs the bot now, in an **admin PowerShell** in `C:\John-Events`:

```powershell
.\deploy\windows\bot.ps1 backup
```

It prints the zip's path, like `C:\John-Events\backups\john-events-backup-2026-12-21_10-30.zip`. Copy it to the
server (replace both paths/IP; type `yes` the first time it asks about the fingerprint):

```powershell
scp C:\John-Events\backups\john-events-backup-2026-12-21_10-30.zip root@<IP>:/root/
```

**Then stop the bot on the PC for good**, so two copies don't fight over the buttons:

```powershell
.\deploy\windows\bot.ps1 uninstall
tailscale funnel reset
```

Events created in the few minutes between the backup and the server starting won't be in the copy; the server's
startup sync picks up Discord events and Interested people anyway, but avoid editing things on the website during
the move.

## Part 6: Set it up on the server

Log in from PowerShell:

```powershell
ssh root@<IP>
```

You're now typing on the server (the prompt says `root@john-events`). Paste these two lines (right-click pastes
in PowerShell), with your zip's name and your domain:

```bash
git clone https://github.com/Daenerys1/John-Events.git /opt/john-events
bash /opt/john-events/deploy/linux/setup.sh --restore /root/john-events-backup-2026-12-21_10-30.zip --domain events.yourdomain.com
```

It takes about 5 minutes and ends with **All set** and the website address. It's safe to run again any time.

If it stops with "X is empty in .env": `nano /opt/john-events/.env`, fill it in, **Ctrl+O Enter** to save,
**Ctrl+X** to quit, and run the `setup.sh` line again.

## Part 7: Point Discord at the new address

1. **https://discord.com/developers/applications** → your app → **OAuth2** → **Redirects** → **Add Redirect** →
   `https://events.yourdomain.com/auth/callback` → **Save Changes**. (You can delete the old ts.net one.)
2. Google (potluck sheets): **nothing to change**. The refresh token in `.env` isn't tied to an address.
3. Anyone who used **📲 Sync to my calendar** on the old ts.net link needs to sync again from the new site.

Test it: run `john-events status` on the server, open the website and log in, make a test event in Discord,
and press Join.

## Part 8: Daily backup to your PC (free)

On your own Windows PC (the one whose SSH key the server knows), in PowerShell, in your John-Events folder:

```powershell
git pull
powershell -ExecutionPolicy Bypass -File deploy\windows\server-backup.ps1 setup <IP>
```

It makes the first backup right away and then one a day, in `C:\Users\<you>\John-Events-Backups` (newest 30 kept).
It checks once an hour while you're logged in to Windows, so if the PC was off it catches up later that day or the next. Each download
is checked against the server's copy, and if none has worked for 3 days a message pops up.

Same command with `status`, `run` (one right now) or `remove` instead of `setup <IP>`. If the server's IP changes, run
`setup` again with the new one. The zips hold the bot token (`.env`), so keep that folder out of OneDrive and don't
share it. To restore one, copy it to a server and use `setup.sh --restore` (Parts 5 and 6).

## Day to day

Log in with `ssh root@<IP>`, then:

| Command | What it does |
|---|---|
| `john-events status` | Running or not, website reachable or not, free disk, last log lines |
| `john-events logs` | Live log (Ctrl+C stops watching; the bot keeps running) |
| `john-events update` | Backup, pull the newest version from GitHub, install, build, restart |
| `john-events restart` / `stop` / `start` | What it says |
| `john-events backup` | Zip of the database + `.env` in `/opt/john-events/backups/`, and the `scp` line to copy it to your PC (newest 14 kept) |
| `john-events import-old` / `import-old apply` | One-time: preview, then copy, hosts, signups and limits from the old Event-Manager bot's posts |
| `john-events domain <name>` | Switch the website to another domain (HTTPS is automatic). Calendar links on the old address keep working |

`exit` logs you out of the server.

The bot also copies its database every day to `/opt/john-events/data/backups/` (14 kept). Those live on the same
disk, so the daily backup to your PC (Part 8) or Hetzner's Backups option is what saves you if the server itself dies.

Security updates install by themselves; if one needs a reboot, the server reboots at 3 AM Pacific and the bot comes
back on its own within a minute.

## Moving off the server later

`john-events backup`, copy the zip down with the `scp` line it prints, then `john-events uninstall` (or delete the
server in Hetzner: server → **Delete**). The zip restores on Windows with `setup.ps1 -Restore` or on another Linux
server with `setup.sh --restore`.

## Troubleshooting

- **`ssh` says "Permission denied (publickey)".** The key on your PC isn't one the server was made with. On a
  new server the quickest fix is to delete it and create it again with your key ticked (you pay a few cents).
- **"WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED"** after rebuilding a server on the same IP:
  `ssh-keygen -R <IP>` on your PC, then ssh again.
- **Website doesn't load / certificate error.** `john-events status` says whether the domain points here. DNS can
  take a few minutes (rarely an hour). Check Caddy: `journalctl -u caddy -n 50`. Ports 80 and 443 must be in the
  Hetzner firewall.
- **Website login fails with "Invalid redirect_uri".** Part 7 step 1.
- **Bot not running.** `john-events logs`. A typo in `.env` shows up there; fix it with
  `nano /opt/john-events/.env` and `john-events restart`.
- **Buttons answer twice / weird duplicates.** The old PC is still running the bot. `bot.ps1 uninstall` there.
- **Edit `.env`:** `nano /opt/john-events/.env`, then `john-events restart`.

## Secrets

`.env` (bot token, OAuth secret, session secret, Google token) is readable only by root and the bot's own user.
Anyone with an SSH key on the server or Admin in the Hetzner project can get at it, so only give those to people
you'd trust with the bot. If someone leaves, remove their key (and Hetzner membership) and rotate the secrets as
described in [hosting-windows.md → Secrets](hosting-windows.md#secrets-on-someone-elses-pc).
