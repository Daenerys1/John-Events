/**
 * One-time import of hosts, signups, limits and clean titles from the old Event-Manager bot's posts.
 * On the server: `john-events import-old` (preview, changes nothing) and `john-events import-old apply`.
 * Sends no messages, DMs or pings. The only thing it changes on Discord is an event name like "[Full] …" → "…".
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ApplicationFlags, Client, DiscordAPIError, Events, GatewayIntentBits, RESTJSONErrorCodes, Routes, type Guild } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { backupDir, backupTo } from '../src/db/backup.js';
import { openDb, sqliteOf } from '../src/db/client.js';
import { toInfo } from '../src/discord/bot.js';
import { EventStore } from '../src/events/store.js';
import {
  alreadyImported,
  applyEvent,
  describe,
  learnAliases,
  makePlan,
  messageText,
  muteDueReminders,
  parseList,
  parseStarter,
  type LiveEvent,
  type OldEvent,
  type Person,
} from '../src/import/oldBot.js';
import { RsvpService } from '../src/rsvp/service.js';
import { takeInstanceLock } from '../src/util/instanceLock.js';

class Stop extends Error {}

const args = process.argv.slice(2);
const apply = args.includes('apply');
const again = args.includes('--again');
const answers = new Map<string, string>();
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--name') {
    const m = /^(.+)=(\d{15,21})$/.exec(args[++i] ?? '');
    if (!m) throw new Error('--name needs "Name=user ID", for example --name "Ian=123456789012345678"');
    answers.set(m[1], m[2]);
  } else if (args[i] !== 'apply' && args[i] !== '--again') {
    throw new Error(`Unknown option ${args[i]}. Use: apply, --again, --name "Name=user ID"`);
  }
}

const config = loadConfig();
const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });

type RawMessage = { id: string; author: { id: string; bot?: boolean } };

/** The newest `max` messages of a channel, as raw JSON. */
async function history(channelId: string, max = 500): Promise<RawMessage[]> {
  const out: RawMessage[] = [];
  while (out.length < max) {
    const query = new URLSearchParams({ limit: '100', ...(out.length ? { before: out[out.length - 1].id } : {}) });
    const page = (await client.rest.get(Routes.channelMessages(channelId), { query })) as RawMessage[];
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

const isCode = (e: unknown, code: number) => e instanceof DiscordAPIError && e.code === code;

async function readOld(raw: Record<string, unknown>): Promise<OldEvent[]> {
  const me = client.user!.id;
  for (const channelId of [config.managementChannelId, config.eventsChannelId]) {
    if (!channelId) continue;
    const pages = (await history(channelId)).filter((m) => m.author.bot && m.author.id !== me).reverse();
    raw[`channel ${channelId}`] = pages;
    const entries = pages.flatMap((m) => parseList(messageText(m)));
    if (!entries.length) continue;
    const old: OldEvent[] = [];
    for (const e of entries) {
      let starter = null;
      if (e.threadId) {
        // A forum post's first message has the same ID as the post.
        const msg = await client.rest.get(Routes.channelMessage(e.threadId, e.threadId)).catch((err) => {
          if (isCode(err, RESTJSONErrorCodes.UnknownMessage) || isCode(err, RESTJSONErrorCodes.UnknownChannel)) return null;
          throw err;
        });
        raw[`post ${e.title}`] = msg;
        starter = msg ? parseStarter(messageText(msg)) : null;
      }
      old.push({ ...e, starter });
    }
    return old;
  }
  throw new Stop('Couldn’t find the old bot’s event list in #event-management or #events. Is it deleted, or can our bot not see it?');
}

async function readLive(guild: Guild) {
  const found = await guild.scheduledEvents.fetch();
  const live: LiveEvent[] = [];
  for (const e of found.values()) {
    const interested: string[] = [];
    for (let after: string | undefined; ; ) {
      const page = await e.fetchSubscribers({ limit: 100, after });
      for (const s of page.values()) if (!s.user.bot) interested.push(s.user.id);
      if (page.size < 100) break;
      after = page.lastKey();
    }
    live.push({ discordEventId: e.id, title: e.name, startAt: e.scheduledStartTimestamp ?? 0, interested });
  }
  return { found, live };
}

async function main() {
  // Preview may run next to the bot; writing may not.
  if (apply && takeInstanceLock(config.databasePath)) throw new Stop('Our bot is running. Stop it first: john-events stop');
  const ready = new Promise((done) => client.once(Events.ClientReady, done));
  await client.login(config.token);
  await ready;
  const app = await client.application!.fetch();
  if (!app.flags.any(ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited)) {
    throw new Stop(
      'Discord hides other bots’ messages from ours until you allow it:\n' +
        `  1. Open https://discord.com/developers/applications/${app.id}/bot\n` +
        '  2. Under Privileged Gateway Intents turn on Message Content Intent, then Save Changes\n' +
        '  3. Run this again. You can turn it back off after the import.',
    );
  }

  const db = openDb(config.databasePath);
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const guild = await client.guilds.fetch(config.guildId);

  console.log('Reading the old bot’s posts…');
  const raw: Record<string, unknown> = {};
  let old: OldEvent[];
  try {
    old = await readOld(raw);
  } finally {
    const file = join(dirname(resolve(config.databasePath)), 'old-bot-posts.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(raw, null, 1), { mode: 0o600 });
  }
  const { found, live } = await readLive(guild);

  // Look up everyone involved: still in the server, and their server name.
  const names = new Map<string, string>();
  const inServer = new Set<string>();
  const search = new Map<string, Person[]>();
  const note = (id: string, name: string) => {
    names.set(id, name);
    inServer.add(id);
  };
  for (const name of new Set(old.flatMap((o) => o.maybe))) {
    const query = name.match(/[\p{L}\p{N}]+/u)?.[0] ?? name;
    const hits = (await guild.members.search({ query, limit: 100 })).filter((m) => !m.user.bot);
    search.set(name, hits.map((m) => ({ id: m.id, name: m.displayName, globalName: m.user.globalName })));
    for (const m of hits.values()) note(m.id, m.displayName);
  }
  const aliases = learnAliases(old);
  const ids = new Set([
    ...answers.values(),
    ...old.flatMap((o) => [...(o.starter?.hostId ? [o.starter.hostId] : []), ...(o.starter?.going ?? []), ...(o.starter?.waitlist ?? []), ...o.maybe.flatMap((n) => aliases.ids(n))]),
    ...store.open().flatMap((e) => [...(e.hostId ? [e.hostId] : []), ...Object.values(rsvp.roster(e)).flat().map((r) => r.userId)]),
  ]);
  for (const id of ids) {
    if (inServer.has(id)) continue;
    const m = await guild.members.fetch(id).catch((err) => {
      if (isCode(err, RESTJSONErrorCodes.UnknownMember) || isCode(err, RESTJSONErrorCodes.UnknownUser)) return null;
      throw err;
    });
    if (m) note(id, m.displayName);
    else names.set(id, `someone who left (${id})`);
  }
  const nameOf = (id: string) => rsvp.nameOverride(id) ?? names.get(id) ?? id;

  const plan = makePlan({ old, live, timezone: config.timezone, search, inServer, answers });
  console.log(`Found ${old.length} events on the old bot’s list and ${live.length} on Discord.\n`);

  if (apply) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    console.log(`Database backed up to ${await backupTo(sqliteOf(db), join(backupDir(config.databasePath), `before-import-${stamp}.sqlite`))}\n`);
  }

  let done = 0;
  let renameFailed = 0;
  for (const p of plan.events) {
    let row = rsvp.getEventByDiscordId(p.live.discordEventId);
    const imported = !!row && alreadyImported(db, row.id) && !again;
    if (imported) console.log(`■ ${p.title}  already imported, signups left as they are now`);
    else console.log(describe(p, row, rsvp, nameOf, config.timezone));

    if (apply) {
      const discord = found.get(p.live.discordEventId)!;
      if (!imported) {
        // Take over any date the old bot moved while ours was off, so startup doesn't see it as a new occurrence and clear the list.
        const info = toInfo(discord);
        row = row ? store.update(row, info).row : store.create(info, { quiet: true });
        row = applyEvent(db, row, p, names);
        done++;
      }
      if (discord.name !== p.title) {
        await discord.edit({ name: p.title }).catch((err) => {
          renameFailed++;
          console.log(`   ⚠️ Couldn’t rename it on Discord (${err instanceof Error ? err.message : err})`);
        });
      }
    }
    console.log('');
  }
  if (apply) for (const row of store.open()) muteDueReminders(db, row);
  for (const s of plan.skipped) console.log(`⏭️  ${s.title}: left alone, ${s.reason}`);

  const unsure = plan.events.reduce((n, p) => n + p.unsure.length, 0);
  console.log(
    apply
      ? `\n✅ Imported ${done} event(s). Nobody was pinged or messaged.${renameFailed ? ` ${renameFailed} name(s) couldn’t be changed.` : ''}`
      : `\nPREVIEW ONLY, nothing was changed. ${plan.events.length} event(s) ready, ${plan.skipped.length} left alone, ${unsure} Maybe(s) unclear.`,
  );
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  console.error(e instanceof Stop ? `\n❌ ${e.message}` : e);
}
await client.destroy();
process.exit(code);
