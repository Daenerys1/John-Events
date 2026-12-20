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
   Pin Messages, Create Polls. Open the URL and pick your **test** server.
3. **Channels.** Make `#events` and `#new-events`. Make #events read only for @everyone (the bot still needs Send).
4. **Config.** Turn on Developer Mode (User Settings → Advanced), right click to Copy ID, then:
   ```sh
   cp .env.example .env   # fill in DISCORD_TOKEN, GUILD_ID, EVENTS_CHANNEL_ID, NEW_EVENTS_CHANNEL_ID
   ```
5. **Run.**
   ```sh
   npm install
   npm run dev          # or: npm run build && npm start
   ```
   The SQLite DB is created at `./data/events.sqlite` and migrated automatically.

## Try it

- Create an event from the Events tab. It shows up on #events and in #new-events, with you as host (underlined).
- To set a cap, put a line like `Limit: 3` in the event description.
- Mark Interested from another account → DM + listed as Going. Fill the cap → next person is waitlisted.
  Press Leave → the first waitlisted person moves up and gets a DM.
- Details shows the private signup card.

## Dev

```sh
npm test            # unit tests
npm run typecheck
npm run db:generate -- --name my_change   # after editing src/db/schema.ts
```
