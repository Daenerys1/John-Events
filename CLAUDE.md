# John-Events: event manager Discord bot

We're rebuilding an existing "Event-Manager" Discord bot (its owner is shutting it down and there's no source) by
reverse engineering its outputs. This file is the locked v1 scope plus working rules. Read it before changing anything.
Original scope doc: https://claude.ai/artifact/SsA1dfA4jG1jMgGFTaWt8T

## Hard rules

- **Never ping @everyone, @here or roles.** One exception (user, Dec 30): the 2-week announcement's fixed first line
  (`ANNOUNCEMENT_INTRO`, sent only from `src/discord/announce.ts`). The client sets `allowedMentions: { parse: [] }` globally. When something
  must ping people (reminders, announcements), pass the RSVP'd user IDs explicitly in `allowedMentions.users`.
- **One server only.** `GUILD_ID` in env. Ignore events from any other guild, and clicks, forms, menus and
  commands too (every running copy with the same token gets them, and button IDs are only row numbers). DMs are allowed.
- **Pacific time by default** (`TIMEZONE=America/Los_Angeles`, via Luxon so DST is right). No language preference.
- **Never commit secrets.** Token and IDs come from env vars; `.env.example` lists them.
- Test in a test server before the main server.
- Bot permissions needed: View Channels, Send Messages, Read Message History, Create Public Threads / Send in Threads,
  Manage Threads (forum tags, rename), Manage Channels on #event-forum (only to create the four tags; or make them by hand), Pin Messages, Create Polls, Add Reactions, Embed Links (event photos), Create Events + Manage Events.

## How it's triggered

- Events are made with **Discord's built-in event creator** (the "Events" tab). No slash commands.
- Marking **Interested** on the Discord event = signing up. The bot DMs:
  "You're on the list for **{event}**. Marking yourself Interested on Discord signed you up. To leave, use the Leave
  button on the signup message — un-marking Interested works too."
- Un-marking Interested or pressing Leave removes you. (The bot can't un-mark Interested for someone, so a Leave-button
  exit is remembered in `opt_outs` and startup sync won't re-add them.)
- Discord's event form has no RSVP limit field, so the cap is parsed from the description
  (`Limit: 10`, `Max 6`, `12 spots`; see `src/events/cap.ts`) or set on the website / #event-management.

## What the bot posts

**Signup card** (private, from Details): title, description, 🗓️ full date with start–end (Discord timestamps),
📍 location, **Host:** @mention, **Going — N** / "Nobody yet.", buttons **Join** (blue), **Maybe**, **Leave** (red; user, Dec 28).
With the website on: link buttons **🗓️ Calendar** (everyone) and **⚙️ Settings** (host and mods only).

**Private replies** (Events.txt wording; Discord adds "Only you can see this"):
- Going: "You signed up as 'Going' to 'Event Name'!"
- Maybe: "You signed up as 'Maybe' to 'Event Name'! You won't be added to the forum until you select 'Going'"
- Waitlist: "You signed up for the 'Waitlist' to 'Event Name'! You will be added to 'Going' if a spot opens up."
- "You are already signed up — no change." / "You are off the list."

**#events** (read only board): one live-edited list of every upcoming event, separated by lines. Each entry:
**bold title**, 🗓️ `Fri 1/1 8pm`, 📍 location, 💬 forum post link, ✅ **Going** (count or `50/50`), 🙋 **Maybe**,
❌ **Waitlist**. Host listed first and underlined. Buttons on each: Join, Maybe, Leave, Details.
(Built with Components V2; 40 components per message, so 5 events per message, multiple messages if needed.)
Nothing here says an event is happening now (user, Dec 26: #event-reminders is enough).

**#new-events**: one plain message per new event, same lines as #events without buttons (plus a website line), edited live.

**#event-forum** (forum channel): one post per event named `Title — 12/20 10am`; renamed `[Full] Title — …` when full.
Tags: open, full, finished, cancelled. Going people are added to the thread; Maybe people are not.
The thread's first message (`forumStarter`) shows title, description, when, place, **Host**, "**N signed up** — no limit /
X of N spots left / full", then **Going**, **Maybe**, **Waitlist** as mentions (edited with no pings, kept under 2000
chars), with buttons Join, Maybe (user, Dec 30), Leave, Edit (Edit = the #event-management form, host/mods only).
Leaving (Leave button or un-Interested) removes them from the thread; no message of our own (Discord's "removed X from
the thread" line is enough, user Dec 21).
Members can still make their own posts there.

**Discord event description** (what people see under Discord's Events; user, Dec 30): the bot keeps
`💬 Event thread: <link>` as the last line (`src/events/threadLink.ts`, `linkThread` in bot.ts), added when the post opens, at
startup for existing events, and again if an edit on Discord removes it. It exists only on Discord: `toInfo` strips it, so
the database, our posts, the edit forms and the website hold just the host's text. Not added if the description already
links the thread (old bot's "Chat about it") or if it would go over Discord's 1000 characters.

**#event-reminders** (read only): "{title} starts in an hour" and "{title} is starting now". Big title,
🗓️ `11:00 AM · location`, then @mentions of everyone Going.
While an event is on (started on Discord, or between its start and end) it also has a "🟢 Happening now: Title" card with a
green stripe (until-time, place, forum link; no pings), under the start ping, deleted when it ends or is cancelled (timers
`go-live` / `end-live`, `live_reminder_*` on the event row) and edited when its link, title, place or end time changes
(`refreshLive`). #event-management shows `🟢 Happening now · until 10pm` on the event. A card an older version left in
#events is taken down (`remove-events-card`, `live_message_id`).

**#past-events** (read only): one line per finished event a few hours after it ends:
**Title** - `Sun 12/13 10pm (weekly)` 📍 location 💬 forum link · `7` (or `10/10`) 👥 names, host underlined.

**Announcements** (`src/discord/announce.ts`; user, Dec 30; off unless `ANNOUNCEMENTS_CHANNEL_ID` is set): every 2 weeks from
`ANNOUNCEMENTS_FIRST` (default Sun 2027-01-03 19:00, same local time across DST), "Hey @everyone Here are the upcoming events
for the next 2 weeks:" then the #events cards with buttons, for everything starting before the next post. A repeating event
gets one card with "🔁 Also …" for its other dates. The newest post's cards are edited as people sign up (edits never ping).
No events = no post. Bot off at posting time = up to 3 hours late, then skipped. The `announcements` row is written before
posting, so a slot never pings twice. Needs Mention Everyone in that channel.

**#event-management** (visible to hosts for their own events, mods/admins for all): paginated embed ("Page 1 of 5"),
**Create an event** + **🌐 Advanced Settings** buttons at the top of page 1 and the bottom of the last page,
**Settings →** link to the website per event, buttons Edit, 📷 Add a photo, Repeat (shows 🔁 Repeats weekly once set),
Close signups, End (while live) or More…, Cancel (red). Create an event = pop-up form that makes a real Discord event
(hosted by the clicker; needs Create Events or mod). End times: the When box takes an optional end (`7/11 8pm-11pm`,
`8-11pm`, `10pm-2am`, `8pm for 90m`; `parseWhenRange` in `src/util/parseWhen.ts`); no end = 3 hours
(`DEFAULT_LENGTH_HOURS`) for new events, and Edit keeps the current length. The website has an Ends field. Advanced Settings is a normal button that privately
replies with the website link for hosts (of any open event) and mods, and a polite no for everyone else.

**Host**: whoever created the Discord event. If a bot created it (the old event bot), `host_id` is empty (`NO_HOST`):
nobody is Going for it, cards say "Host: not set yet", and the panel and website flag "⚠️ no host yet". **Mods only** can
set or change the host (`EventActions.setHost`): #event-management More… → 👑 Set / Change host, or Host in the website's
Event details (`POST /api/events/:id/host`). The new host goes on Going even if it's full; the old one stays signed up.

**Names**: lists show each person's server name (nickname, else Discord display name, else username), saved on their
RSVP rows and re-read every 15 minutes and whenever they click (`refreshNames` / `noteName` in bot.ts; the bot has no
Server Members intent, so it isn't told about nickname changes). **Only server admins** (Discord Administrator
permission) can rename someone (`name_overrides`, `EventActions.setName`): #event-management More… → ✏️ Rename someone,
or "rename" in the website roster (`POST /api/events/:id/name`, admins see the real server name beside it). Hosts and
mods can't (a rename got abused, Dec 21). Every rename, and every server-name change the bot notices, is in the event's Log. Reminders ping the real accounts.

**Photos** (user, Dec 27; people's own photos, no AI banners): an event's photo *is* the Discord event's cover image, so a
cover picked in Discord's event form shows up by itself (`image_hash` column, `photoUrl` in `src/events/photo.ts`, public
links that don't expire; no files stored). Shown as an embed under the forum starter / pinned roster and #new-events
(needs Embed Links there), a thumbnail on #events (a photo costs 2 more components, so pages are filled by component
count), and on top of the Details card. Hosts and mods change it (`EventActions.setPhoto`, 8 MB, JPG/PNG/GIF) with
📷 Add a photo next to Edit on each event in #event-management with Remove photo beside it once there is one
(user, Dec 27: neither tucked away in More…) or under the "Made it" reply, or in the website's settings page (Add photo in Event details; once there is one, ✏️ Edit photo on the photo, only a small pencil square on phones → Change / Delete; it first shrinks it to a JPG).
The website shows it there, in the calendar pop-up, and as a thumbnail in the My events list (not in the calendar grid).

**Pointing people to the website** (same day; members didn't know it exists): "🌐 See it on the website" button in the forum
post and line in #new-events → `/events/<id>` (`sitePage`; user, Dec 28: the event's own page, not the calendar pop-up). Any
member gets a view-only page there (`EventView.tsx`, `GET /api/events/:id/view`, only what the forum post already shows);
the host and mods get the settings page. The server refuses every change from anyone else (`managed` in server.ts;
`test/web.test.ts` tries every write route as a regular member). Older `/calendar?event=<id>` links go to the same page. New hosts get "More settings on the website" after Create an event. Signing in returns to the page that was opened.

## Waitlist and recurring

- Cap reached → new joins go to the waitlist. When someone leaves Going (or switches to Maybe, or the cap rises),
  the first person on the waitlist moves up and gets a DM: "Hey, a spot opened up! You're off the waitlist and in **{event}**."
- Recurring (weekly, biweekly, monthly): after each occurrence every RSVP is cleared except the host.

## Reply as the bot

Right-click a message → Apps → **Reply as John Events** (`src/discord/replyAs.ts`, the bot's only command, registered per
server at startup): pop-up for the text, posted as the bot in reply to that message. **One person only** (user, Dec 26):
`OWNER_ID`, else the owner of the Discord application. Not mods, not admins; checked on the click and on send. Bots can't
hide a command from everyone but one person, so it's hidden behind a permission the owner has and @everyone lacks: members
don't see it, other mods may, and get a refusal. Pings only the person replied to. Each use is logged with a link.

## Settings website (v1: settings only)

**Look** (user, Dec 28): most people open it on a phone and aren't technical, so clarity beats minimalism. Keep the pure black
background, the green On / grey Off buttons with words, the full settings descriptions, and one scrolling page (no extra tabs).
No stat cards, gradients or dashboard styling. Theme switch (with its words) and Sign out are in the header's profile menu;
the Log is closed until tapped; dates are split into day / time / "Ends the next day" by `web/src/when.ts`. Things people tap are
at least 44px tall on phones. "Saved" / "Sent" / errors are a bar at the bottom of the screen (`Toast`), seen wherever it's scrolled.

Discord OAuth login scoped to the one server, a My events list (admins see everything), and a settings page per event:
- Details (pencil to edit): Title, Picture, When (date, time, tz), Where (+ map link), RSVP limit (cap or "No limit"),
  Repeats (none/weekly/biweekly/monthly), About. Status badge (SIGNUPS OPEN).
- Toggles: Signups open/closed; Potluck sheet on/off; Roles to sign up to on/off; Tell me who joins and leaves (DM the
  host) by DM/off; Cancel event button.
- Roster: Going (sort by signup order or A–Z, host tagged HOST), Waitlist ("Nobody waiting."), Maybe, add/invite
  someone, Log (joins, leaves, edits, with "via"). **Move to Going** on each waitlisted person (`EventActions.letIn`,
  `POST /api/events/:id/people/:userId/let-in`, host/mods; user, Dec 28) works over the limit (9/8) without changing it;
  they get the usual waitlist DM, and nobody else moves up until it's under the limit again.
- **Ask Going to confirm** (`EventActions.askConfirm`, `POST /api/events/:id/confirm`, host/mods): posts "✋ Still coming
  to X? React 👍 or ❤️" in the forum post (or #event-reminders), bot adds both reactions, then pings each Going person by
  ID. Who reacted is read live from Discord (`confirmedIds`, 15s cache; `confirm_*` columns, cleared on rollover) and
  shown as ✅ in the roster with "N of M confirmed". Asking again replaces the request. Nobody is removed automatically.
- Message people: Message or Poll tab. Text up to 1,500 chars + up to 4 images (8 MB total). To: Going, optionally
  Maybe. How: forum thread with pings, or DM each person (no quota). Polls are Discord's native polls
  (answers up to 55 chars, up to 10 answers, open N hours default 24 max 768, multi-answer checkbox).
- Roles: host-defined roles ("Setup (6:00)", "teardown") each with optional cap and a "Counts toward Going" dropdown.
  Turning roles off warns "Take the roles off the event? The roles and who took them are kept, and come back if you
  turn them on again." Data is hidden, never deleted.
- Potluck: a public, anyone-can-edit Google Sheet (Name, Category, Item, Qty) created in the owner's Google account
  (service accounts have no Drive quota), linked and pinned in the event's forum thread. Honor system. v1 sends one
  general "bring something" reminder to everyone Going.

Later (not v1): multi server, AI banners, avatars, potluck per-person
tracking and nudges, replies view, forum chat mirror.

## Stack

TypeScript on Node 20+, discord.js v14, SQLite via Drizzle ORM (better-sqlite3), Luxon, Fastify 5 API + React 19
(Vite) settings site in the same process, Discord OAuth2, DB-backed scheduler loop, Google Sheets/Drive REST (fetch)
with the owner's OAuth refresh token. Hosting: one small always-on box with a persistent disk.

## Build order

1. ✅ Skeleton: project setup, database, bot that listens for scheduled event and Interested changes.
2. ✅ RSVPs: signup card, Join/Maybe/Leave/Details, private replies, signup DM, caps, waitlist, promotion DM.
   (The #events board and #new-events post landed here too.)
3. ✅ Channels: forum post per event with tags and [Full], adding Going people to the thread
   (`src/discord/forum.ts`; optional `FORUM_CHANNEL_ID`). Startup sync opens a post for any upcoming event missing one,
   except events that are over and events imported on the bot's first run (`quiet_import`), so going live in the
   main server posts nothing for existing events. "Over" = past end time (or start + 3h); Discord leaves un-started
   events as scheduled after their time, so status alone isn't trusted (`isOver` in `src/events/store.ts`).
   Thread renames are rate limited by Discord (~2 per 10 min), so forum syncs are queued per event and only edit changes.
   People who leave are told about in the thread and removed from it; switching to Maybe doesn't remove anyone.
4. ✅ Timers (`src/discord/timers.ts`, 30s DB-backed loop; state = `reminder_*_sent` flags + status on the event row):
   - Reminders in `REMINDERS_CHANNEL_ID` 1h before and at start, pinging Going by user ID (chunks of 80).
     Late catch-up rules: hour reminder skipped if <5 min to go, start reminder skipped if >15 min past.
   - #past-events line in `PAST_EVENTS_CHANNEL_ID` 3h after the end (end = start + 3h if no end time). Then a one-off
     event is `finished` (forum tag finished); a recurring one keeps only the host (others go to `opt_outs` so they
     aren't re-added from a stale Interested), moves to the next date (same local wall-clock time), and re-arms reminders.
   - Repeat comes from Discord's own recurring-event rule if set (Discord moves the date; we detect the jump and
     archive/reset first), otherwise from our `repeat` column (we move the Discord event; needs Manage Events).
     The #event-management Repeat button (step 5) will set `repeat`.
   - Host pressing End event on Discord archives it right away (#past-events line, finished / recurring reset).
     Deleting a past event archives it.
5. ✅ #event-management panel (`src/discord/manage.ts`, `MANAGEMENT_CHANNEL_ID`): pages of 3 events with "Page N of M",
   Settings → link when `WEBSITE_URL` is set, buttons Edit / Repeat (🔁 Repeats weekly) / Close·Open signups / Cancel / More….
   - Who: the event's host, or a mod (Administrator, Manage Server, Manage Events, or a role in `MOD_ROLE_IDS`).
     Checked on every click; channel visibility itself is a server setting.
   - Edit = pop-up form (Title, When as casual "7/11 8pm-11pm" via `src/util/parseWhen.ts`, Where, RSVP limit, About); pushes
     the change to the Discord event and re-arms reminders if the time moved.
   - Repeat sets our `repeat` (refused if the Discord event has its own repeat rule). Cancel takes an optional message,
     cancels the Discord event, and posts in the forum post tagging everyone signed up.
   - More… → Announce (tags Going, or Going + Maybe), Add / remove people (bypasses closed signups).
     Posts go to the forum post, or #event-reminders if there's no post.
6. ✅ Website (`src/web/server.ts` Fastify API + `web/` React app built to `dist/site`, served by the bot when
   `WEBSITE_URL`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` are set):
   - Discord OAuth (`identify`), must be a server member; signed cookie session (`src/web/session.ts`). Non-GET `/api`
     calls need the `x-requested-with: john-events` header (CSRF).
   - Same permission rule as the panel: host of the event or a mod. All changes go through `EventActions`
     (`src/discord/actions.ts`), shared with #event-management, so Discord, the board, forum and log stay in sync.
   - Roles: `event_roles` / `role_signups` (`src/events/roles.ts`). When on, the Details card gets a role picker;
     a role that counts toward Going also joins the person. Turning roles off hides them; nothing is deleted.
   - Potluck toggle is stored only; the sheet is step 7.
7. ✅ Potluck (`src/google/sheets.ts`, potluck methods in `src/discord/actions.ts`): turning the toggle on makes a sheet
   (Name, Category, Item, Qty), anyone-with-link can edit, in the owner's account via plain REST + refresh token
   (`GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN`, scope `drive.file`, token from `npm run google:auth`). Posted and pinned in
   the forum post, linked on the Details card and website. Off = unpinned, sheet kept; on again reuses it.
   One "bring something" reminder 24h before (or right away if turned on later), tagging Going (timers `remind-potluck`).
   Recurring rollover empties the sheet rows. The OAuth app must be **published** or Google expires the token in 7 days.
   The forum post's first message also lists what people bring (`potluckLines` in render.ts, like the old bot):
   "🍲 **Potluck**", each category with a count ("🥤 **Drinks** 2", emoji from `src/events/potluck.ts`), then
   "🥤 Name Item ×Qty" (a name matching someone signed up becomes their mention, never pinged). Google doesn't push
   edits, so `EventActions.syncPotluckItems` re-reads open sheets every 2 minutes and redraws only on change
   (`potluck_items` column, cleared on rollover).
8. ✅ Calendar (`/calendar` on the website, `GET /api/calendar?month=YYYY-MM`, `src/events/calendar.ts`): month grid for
   every signed-in member (not just hosts), Sunday first, server timezone. Shows each event's own date, finished and
   cancelled ones (dimmed / struck), plus future dates of repeating events (dashed, no counts; same wall-clock time as
   the rollover). Your Going is highlighted. Click → details with Open in Discord, Forum post, Potluck sheet, and
   Settings for host/mods. Signing up stays in Discord. Phones get a day-by-day list instead of the grid.
9. ✅ Calendar sync + skip a date:
   - **Sync** (`src/events/ics.ts`, `/feed/<userId>/<token>/mine.ics|all.ics`): private iCalendar feed per member,
     token = HMAC of SESSION_SECRET (`feedToken` in `src/web/session.ts`), person must still be in the server. mine =
     events they're Going to (current date) or host (all dates); all = every event. 30 days back to 180 ahead, skipped
     dates left out, cancelled ones marked CANCELLED, UTC times. Calendar page → "📲 Sync to my calendar" (Google
     subscribe link, Apple webcal link, copy link). Details card has an "Add to Google Calendar" link (`googleAddLink`,
     under Discord's 512-char URL limit) and "🗓️ Calendar & sync".
   - **Add to Google Calendar / Add to Apple Calendar** buttons (`calendarButtons` / `calendarRow` in render.ts) on the
     Details card, a second row under the forum starter, the Join/Maybe confirmation and the signup DM (with
     `CALENDAR_HINT`). Apple = the page `/add/<id>/<sig>` (`src/web/addPage.ts`, `eventIcsSig` HMAC so IDs can't be
     guessed; only when the website is on). On iPhone/iPad only Safari shows Calendar's Add sheet for an .ics, so its button
     opens `/ics/<id>/<sig>.ics?file=1` through `x-safari-https://`. Browsers on the older `/ics/….ics` buttons are sent to
     that page. Google's subscribe link needs `webcal://` in `cid` ("Unable to add calendar" with https).
   - Create an event → private "Does it repeat?" select (none / weekly / every 2 weeks / monthly, `create-repeat`);
     picking a repeat explains how to skip a date.
   - **Skip** (`event_skips` table, by local date YYYY-MM-DD; `EventActions.skipDate`): #event-management More… →
     📅 Skip a date (multi-select of the next 10 dates, also brings skipped ones back), and "Coming dates" on the
     website. Skipping the current date moves the Discord event to the next kept date right away (signups stay, note
     in the forum post, reminders re-armed); bringing back an earlier date moves it back. Rollover jumps over skips
     (`nextKeptOccurrence`).
   - Events that use **Discord's own repeat rule**: only that date is cancelled on Discord, through its "exceptions"
     (`src/discord/series.ts`, `setDiscordSkip` in bot.ts; in Discord's OpenAPI spec but not its written docs or
     discord.js). The series and Interested marks aren't touched. Dates cancelled on Discord itself are copied to our skips
     (`EventActions.syncDiscordSkips`: on gateway event, on event update, at startup, every 5 minutes). Discord may keep
     reporting a skipped date as the event's start, so `applyDiscordUpdate` moves it on and `editDiscordEvent` keeps the gap.

10. ✅ Role gate (like Apollo's "allowed roles", `src/events/gate.ts`, `allowed_roles` column = comma list of role IDs):
    a person needs ANY one of the event's roles to Join / Maybe / take a sign-up role / sign up via Interested
    (blocked Interested gets a DM, not added; startup sync skips them quietly). Host, mods and hand-adds always pass;
    people already signed up when a gate is added stay. Max 10 roles. Set from #event-management More… → 🔒 Who can
    sign up (role select) or "Who can sign up" in the website's Settings (`POST /api/events/:id/gate`, `GET /api/roles`).
    Card and thread starter show "🔒 Only @Role can sign up" (role mentions, never pinged).

11. ✅ Pick-your-role signups (upgrade of step 6 roles; poker night = Player 8 + Audience 10):
    - Roles that count toward Going are "what you come as": you hold one at a time, picking another swaps
      (`RsvpService.pickRole`). Roles "separate from Going" are extra jobs and stack.
    - **Waitlist per role** (user, Dec 28; `role_waitlist` table): picking a full role puts you on its waitlist, and you
      keep or can take another role meanwhile (Audience while waiting for Player). When a spot frees up, `promote` swaps
      you in, frees your old role for its own waitlist, and DMs you. One waitlist at a time for roles that count toward
      Going; extra jobs have their own too. Picking the role again leaves its waitlist (and the event, if that was all).
      Someone only waiting for a role is on the event's Waitlist and never moves up into a role-less spot.
      Role waitlists go first; people who pressed Join without a role get what's left of the total.
    - A role with room always lets people in, even if role-less Going people used up the total (13/12 can happen; no role
      goes over its own limit). `isFull` / [Full] = total reached and every counting role full.
    - Switching to Maybe gives up the counting role and the place in line. Host/mods can move someone into a full role from
      its waitlist (`letIn` with `roleId`, website Roles section).
    - Totals (`RsvpService.capOf`): roles off → the RSVP limit. Roles on (with a counting role) → the role limits add
      up (8 + 10 = 18), or no limit if any counting role is unlimited; the RSVP limit is ignored (disabled on the site).
      Role/role-toggle changes promote from the waitlist (`EventActions.promoteAndRefresh`).
    - "🎭 Pick your role" menu (`roleSelect` / `roleRow` in render.ts) under the Join reply and the signup DM (when the
      person hasn't picked), on the Details card, and in the thread starter. The starter shows
      "🎭 **Player** 5/8 · **Audience** 3/10" and groups Going by role, then "Going, no role picked yet".

## Hosting

Free, on a volunteer's always-on Windows PC (`docs/hosting-windows.md`). `deploy/windows/setup.ps1` (admin) builds,
locks `.env`, disables sleep, and registers a `John-Events` scheduled task (SYSTEM, at boot) running `run.ps1`, a
restart loop writing `logs/`. `bot.ps1` = status/logs/start/stop/restart/update/backup/uninstall. Website goes public
through Tailscale Funnel (`tailscale funnel --bg 3000`, owner's tailnet, machine named `john-events`), so
`WEBSITE_URL` survives moving PCs. Daily online DB backups to `data/backups/` (`src/db/backup.ts`, 14 kept);
`npm run backup` for a one-off. Never run two copies with the same token: `src/util/instanceLock.ts` (`data/bot.lock`,
PID + mtime refreshed every minute) makes a second copy exit, and `bot.ps1 status` lists stray copies. `.env` overrides
leftover environment variables (`dotenv` with `override: true`).

**Hetzner / any Ubuntu server** (`docs/hosting-hetzner.md`, decided Dec 21: fixed price, friend pays; US Hetzner got
~3x pricier in June 2026, so the guide recommends an EU CX23): `deploy/linux/setup.sh` (root, `--restore <zip>`,
`--domain <name>`) installs Node 24 + Caddy (auto HTTPS reverse proxy to `127.0.0.1:PORT`, falls back to
`<ip>.sslip.io`), ufw 22/80/443, unattended upgrades, a `johnevents` system user and a `john-events` systemd service
(code in `/opt/john-events`). `john-events` command (`deploy/linux/bot.sh`) = status/logs/start/stop/restart/update/
backup/domain/uninstall. After `domain`, Caddy keeps serving calendar links (`/ics /feed /add`) on old addresses and
redirects the rest, since DMs already sent can't be changed; backup zips use the same layout as `bot.ps1 backup` (`.env` + `events.sqlite`), so they move
both ways (newest 14 zips kept on the server). `deploy/windows/server-backup.ps1` (`setup <ip>` / run / status / remove) runs
on the user's own PC instead of paying for Hetzner Backups: an hourly per-user scheduled task that, once a day, runs
`john-events backup` over SSH and downloads the zip to `~\John-Events-Backups` (30 kept; popup after 3 days without one).

## Moving from the old bot (one-time)

`john-events import-old` previews and `john-events import-old apply` (stops the bot, backs up, imports, starts it) copies
hosts, Going / Maybe / Waitlist, limits, closed signups and clean titles from the old Event-Manager bot's posts
(`scripts/import-old-bot.ts`, logic in `src/import/oldBot.ts`). It needs the **Message Content Intent** switched on in the
Developer Portal (can go off again after). IDs come from the mentions in each old forum post; Maybes are only short names in
the old #event-management list, resolved by lining up both Going lists, else left out and reported (`--name "Name=ID"`).
Sends nothing; Interested people not on the old list go to `opt_outs`; due reminders are marked sent. An event is
imported once (its Log says so); `--again` redoes it and overwrites signups made since.

Startup sync ties those events to the old bot's forum posts by name (`Forum.adoptOldPosts`, only `quiet_import` events
without a post), so 💬 links, renames, tags and adding/removing people work there. It adds nobody when linking. The
first message stays the old bot's (we can't edit it, and its buttons are dead), so the bot posts its own live roster with
buttons there, once, silently and pinned (`Forum.syncOldPost`, `forum_roster_message_id`, wording `OLD_POST_INTRO` in
text.ts), except for events that already started.

The old bot also left its own lines in the Discord descriptions ("— Sign up with **Interested** here…", role counts). The
**website only** hides them (`cleanAbout` in `src/events/about.ts`; user, Dec 26) and shows its "Chat about it" line as a
clickable **Event thread** (`web/src/richText.tsx`, which also links other addresses). Stored descriptions stay as they are.

## Code map

- `src/index.ts` entry. `src/config.ts` env. `src/db/backup.ts` daily backups. `deploy/windows/` hosting scripts.
- `src/db/schema.ts` tables; `drizzle/` migrations (run automatically on start). After changing the schema:
  `npm run db:generate -- --name <change>`.
- `src/rsvp/service.ts` all RSVP rules (pure DB logic, unit tested). `src/events/store.ts` event rows. `src/events/roles.ts` sign-up roles.
- `src/google/sheets.ts` potluck sheets; `scripts/google-auth.ts` one-time Google sign-in.
- `src/events/calendar.ts` month occurrences (incl. future repeats).
- `src/web/` website API + session; `web/` React app (`npm run dev:web`, `npm run build:web`).
- `src/discord/bot.ts` Discord event + button handlers and startup sync. `render.ts` message layouts,
  `text.ts` user-facing wording, `actions.ts` shared event changes (panel + website), `board.ts` the #events board, `forum.ts` #event-forum posts, `timers.ts` reminders/archive/recurring, `manage.ts` #event-management, `announce.ts` 2-week announcement, `checks.ts` startup checklist, `replyAs.ts` Reply as John Events.
- `npm test` (vitest), `npm run typecheck`, `npm run dev` (tsx watch).
