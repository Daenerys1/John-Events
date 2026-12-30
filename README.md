# John-Events

Event manager bot for one Discord server. People create events with Discord's own **Events** tab; marking
**Interested** signs you up. The bot keeps a live board in #events with Join / Maybe / Leave / Details, posts new events
to #new-events, handles caps and a waitlist, and DMs people when they sign up or get promoted off the waitlist.

Full scope and rules: [CLAUDE.md](CLAUDE.md).

## Setup (test server first)

1. **Make the bot.** https://discord.com/developers/applications → New Application → Bot → Reset Token, copy it.
   No privileged intents are needed.
2. **Invite it.** OAuth2 → URL Generator → scopes `bot`; permissions: View Channels, Send Messages,
   Read Message History, Manage Events, Create Events, Send Messages in Threads, Create Public Threads, Manage Threads,
   Pin Messages, Create Polls, Add Reactions, Embed Links (for event photos). Open the URL and pick your **test** server.
3. **Channels.** Make `#events` and `#new-events` (text) and `#event-forum` (a **Forum** channel).
   Make #events read only for @everyone (the bot still needs Send). In #event-forum the bot needs Create Posts,
   Send Messages in Posts, Manage Threads, Add Reactions, and Manage Channels so it can create the
   `open` / `full` / `finished` / `cancelled` tags (or make those four tags yourself and skip Manage Channels).
   Also make `#event-reminders` and `#past-events` (text, read only for @everyone; the bot needs Send Messages).
   Optional: set `ANNOUNCEMENTS_CHANNEL_ID` for a "Hey @everyone" post with the next 2 weeks of events, every 2 weeks from
   `ANNOUNCEMENTS_FIRST` (default Sunday Jan 3, 2027, 7pm). The bot needs Send Messages and **Mention @everyone, @here, and
   All Roles** in that channel. It's the only message that pings @everyone.
   Make `#event-management` (text) for hosts and mods. The buttons check who's clicking (host of that event,
   or a mod), so it's fine if everyone who creates events can see it.
   Give the bot **Manage Events** at server level so it can edit, cancel and move events.
4. **Config.** Turn on Developer Mode (User Settings → Advanced), right click to Copy ID, then:
   ```sh
   cp .env.example .env   # fill in DISCORD_TOKEN, GUILD_ID and the channel IDs
   ```
5. **Run.**
   ```sh
   npm install
   npm run dev          # or: npm run build && npm start
   ```
   The SQLite DB is created at `./data/events.sqlite` and migrated automatically.

## Settings website (optional)

The bot also serves a small site: a month calendar and a view-only page per event for anyone in the server, and for hosts (and mods)
the settings for their events:
details, cap, repeat, signups open/closed, roles, roster, messages, polls, and a log.

1. In the Developer Portal → your app → **OAuth2**: copy the **Client ID** and **Client Secret**, and under
   **Redirects** add `<WEBSITE_URL>/auth/callback` (for local testing: `http://localhost:3000/auth/callback`).
2. In `.env` set `WEBSITE_URL` (e.g. `http://localhost:3000`), `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and
   `SESSION_SECRET` (any random string of 32+ characters; in PowerShell:
   `-join ((48..57)+(97..122) | Get-Random -Count 40 | % {[char]$_})`).
3. Build the site once, then run the bot as usual:
   ```sh
   npm run build:web    # rebuild after pulling changes to web/
   npm run dev
   ```
   Open `WEBSITE_URL`. If any of the four variables is missing the bot runs without the site.
   With `WEBSITE_URL` set, #event-management also shows a **Settings →** link per event.

Only members of your server can log in. Hosts see their own events; mods see everything.

## Potluck sheets (optional)

Turning **Potluck sheet** on for an event (on the website) makes a Google Sheet (Name, Category, Item, Qty) that
anyone with the link can edit, posts it in the event's forum post and pins it. The Details card links it too, and
everyone Going gets one "bring something" reminder the day before. Recurring events get the same sheet emptied for
each new date. The sheets live in **your** Google account (Google's bot accounts have no storage).

One-time setup, about 10 minutes:
1. Go to https://console.cloud.google.com, sign in with the Google account that should own the sheets, and make a
   new project (e.g. "John Events").
2. **APIs & Services → Library**: search for and **Enable** "Google Sheets API", then "Google Drive API".
3. **Google Auth Platform** (or "OAuth consent screen"): Get started. Give it an app name and your email, pick
   **External** for the audience, then finish.
4. **Audience** → **Publish app**. Skip this and Google logs the bot out every 7 days. The bot only asks for access
   to files it made itself, so Google doesn't need to review it.
5. **Clients → Create client**, type **Desktop app**. Copy the Client ID and Client secret into `.env` as
   `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
6. Run `npm run google:auth` (`npm.cmd run google:auth` in PowerShell), open the link it prints, and sign in and
   allow it. If Google says the app isn't verified, click **Advanced → Go to … (unsafe)**. It's your own app.
   Copy the `GOOGLE_REFRESH_TOKEN=…` line it prints into `.env` and restart the bot.

## Running it 24/7

**On a Hetzner Cloud server** (fixed monthly price, own domain with HTTPS): see
[docs/hosting-hetzner.md](docs/hosting-hetzner.md), click-by-click from making the account. Short version, as root on
a fresh Ubuntu server: `git clone https://github.com/Daenerys1/John-Events.git /opt/john-events && bash
/opt/john-events/deploy/linux/setup.sh --domain events.example.com` (add `--restore <backup.zip>` to bring your data),
then `john-events status | logs | update | backup`.

**For free on a Windows PC:**

To host it on an always-on Windows PC (auto start at boot, auto restart, daily backups, free public website link,
moving PCs, keeping the secrets safe), see [docs/hosting-windows.md](docs/hosting-windows.md).
Short version, in an admin PowerShell in the project folder: `powershell -ExecutionPolicy Bypass -File deploy\windows\setup.ps1`.

## Windows notes

- **"running scripts is disabled on this system"** in PowerShell: that's the execution policy blocking `npm.ps1`.
  Either call `npm.cmd` instead (`npm.cmd i`, `npm.cmd run dev`), use Command Prompt, or allow local scripts once:
  `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- **Install scripts (npm 11.16+).** `package.json` has an `allowScripts` list that approves `better-sqlite3`
  (downloads its prebuilt binary) and `esbuild`. If you installed before pulling that, run `npm rebuild better-sqlite3 esbuild`
  (or delete `node_modules` and `npm i` again). Without it the bot fails at start with "Could not locate the bindings file".
- If `better-sqlite3` has no prebuilt binary for your Node version it tries to compile, which needs the
  "Desktop development with C++" workload from Visual Studio Build Tools. Using Node 22 LTS avoids that.
- The two `@esbuild-kit` "deprecated" warnings come from `drizzle-kit` (the migration generator, dev only). They're harmless;
  `overrides` in `package.json` pin them to the same patched esbuild everything else uses, so `npm audit` is clean.

## Try it

- Create an event from the Events tab. It shows up on #events and in #new-events, with you as host (underlined).
- To set a cap, put a line like `Limit: 3` in the event description.
- Mark Interested from another account → DM + listed as Going. Fill the cap → next person is waitlisted.
  Press Leave → the first waitlisted person moves up and gets a DM.
- Details shows the private signup card.
- Each event gets a post in #event-forum named `Title — 1/15 6pm`, tagged `open`. Going people are added to it.
  Fill the cap and it becomes `[Full] …` tagged `full` (Discord only allows about 2 renames per 10 minutes, so a
  quick full/not-full flip can take a few minutes to show). Cancel the event and it gets the `cancelled` tag.
- Events that existed before you set `FORUM_CHANNEL_ID` get their post when the bot restarts.
- When an event starts, #event-reminders gets a green "🟢 Happening now" card (removed when it ends). Nothing about it goes in #events.
- Press **End event** on Discord: the #past-events line comes right away.
- Website from Discord: **Details** on an event has **⚙️ Settings** (host/mods), **Add to Google Calendar** and **🗓️ Calendar & sync** buttons;
  #event-management has a **Settings →** link per event.
- Make an event starting in ~65 minutes: at 1h before, #event-reminders gets "X starts in an hour" pinging everyone
  Going; at the start time, "X is starting now".
- 3 hours after it ends, #past-events gets one line with who went, and the forum post is tagged `finished`.
  Make a short event (e.g. 15 min long) to see this sooner.
- #event-management: **Create an event** (top and bottom; makes a real Discord event), **🌐 Advanced Settings**
  (website link, hosts and mods only), Edit (try `When` = `7/11 8pm`), Repeat, Close signups, End (while it's on),
  Cancel (with a message), and under
  More…: Announce, Add / remove people. Names in lists are people's server nicknames.
- Website: open an event, flip **Roles** on and add e.g. "Setup (6:00)" with a cap. The Details card in Discord gets
  a role picker. Try a Message (forum or DM) and a Poll (posts a native Discord poll in the forum post).
- Potluck: after the Google setup, flip **Potluck sheet** on for an event on the website. A pinned sheet link shows up
  in its forum post. Make the event start within a day to get the "bring something" reminder.
- Calendar: open `/calendar` on the website (any server member can sign in and see it). Repeating events show their
  future dates dashed; click an event for links (and Settings if it's yours).
- Calendar sync: on `/calendar` press **📲 Sync to my calendar** and pick Google or Apple. The website must be
  reachable from the internet (Tailscale Funnel) because Google and Apple fetch the feed themselves.
- Skip a date: on a repeating event, #event-management → More… → **📅 Skip a date**, or **Coming dates** on its
  settings page.
- Recurring: create the event with Discord's repeat option, or press Repeat in #event-management. After each occurrence (archived as above) everyone but the
  host is cleared and the board shows the next date.

## Dev

```sh
npm test            # unit tests
npm run typecheck
npm run backup      # safe copy of the database while the bot runs
npm run dev:web     # live-reload the site on :5173 (run npm run dev alongside)
npm run db:generate -- --name my_change   # after editing src/db/schema.ts
```
