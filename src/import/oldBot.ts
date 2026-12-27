/**
 * One-time move from the old Event-Manager bot: reads its posts (as raw message JSON) and works out what each event
 * should look like here. Everything in this file is offline logic; scripts/import-old-bot.ts talks to Discord.
 *
 * Two sources, because neither has everything:
 * - its #event-management list: every event with limit, Going, Maybe and Waitlist, but as short names;
 * - the first message of each forum post: host, Going and Waitlist as real mentions (user IDs), but no Maybe.
 * Both list Going in the same order, so lining them up tells us who each short name is, which is how Maybes get IDs.
 */
import { and, eq, like } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { eventLog, events, optOuts, rsvps, type EventRow, type RsvpStatus } from '../db/schema.js';
import type { RsvpService } from '../rsvp/service.js';
import { boardDate } from '../util/time.js';

// ---------------------------------------------------------------- reading its messages

/** All text in a raw Discord message, whichever way it was built (content, embeds or Components V2). */
export function messageText(msg: unknown): string {
  const out: string[] = [];
  const m = msg as { content?: string; embeds?: any[]; components?: any[] };
  if (m.content) out.push(m.content);
  for (const e of m.embeds ?? []) {
    if (e.title) out.push(e.title);
    if (e.description) out.push(e.description);
    for (const f of e.fields ?? []) out.push(`${f.name}\n${f.value}`);
    if (e.footer?.text) out.push(e.footer.text);
  }
  const walk = (c: any) => {
    if (typeof c?.content === 'string') out.push(c.content);
    for (const child of c?.components ?? []) walk(child);
    if (c?.component) walk(c.component);
  };
  for (const c of m.components ?? []) walk(c);
  return out.join('\n');
}

const unescape = (s: string) => s.replace(/\\([\\_*~`|>#[\]()<:.!-])/g, '$1');

/** "[Full] Title" / "Title [7/15]" → "Title": the old bot wrote those into the Discord event names. */
export function cleanTitle(title: string): string {
  return title
    .replace(/^\s*(?:\[full\]\s*)+/i, '')
    .replace(/\s*\[\d+\/\d+\]\s*$/, '')
    .trim();
}

const titleKey = (title: string) => cleanTitle(unescape(title)).replace(/\uFE0F/g, '').replace(/\s+/g, ' ').toLowerCase();

export interface ListEntry {
  title: string;
  /** As printed: "Sat 12/26 6pm". */
  when: string;
  repeat: string | null;
  threadId: string | null;
  cap: number | null;
  going: string[];
  goingCount: number;
  maybe: string[];
  waitlist: string[];
}

const splitNames = (s: string) =>
  s
    .split(', ')
    .map((n) => unescape(n.trim().replace(/^__(.*)__$/, '$1')))
    .filter(Boolean);

/** Reads one page of the old bot's event list. Returns [] for any other message. */
export function parseList(text: string): ListEntry[] {
  const out: ListEntry[] = [];
  let title: string | null = null;
  let cur: ListEntry | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const plain = line.replace(/\*\*/g, '');
    const date = /\b((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2}\/\d{1,2} \d{1,2}(?::\d{2})?[ap]m)(?:\s*\((\w+)\))?/.exec(plain);
    if (date && title) {
      cur = { title, when: date[1], repeat: date[2] ?? null, threadId: null, cap: null, going: [], goingCount: 0, maybe: [], waitlist: [] };
      out.push(cur);
      title = null;
      continue;
    }
    const bold = /^\*\*(.+?)\*\*/.exec(line);
    if (bold) title = unescape(bold[1]);
    if (!cur) continue;
    const thread = /<#(\d+)>/.exec(line) ?? /discord\.com\/channels\/\d+\/(\d+)/.exec(line);
    // The place can be a channel mention too (voice events), so only the 💬 line or a full link counts.
    if (thread && !cur.threadId && !line.startsWith('📍')) cur.threadId = thread[1];
    const going = /^\W*Going\s*\((\d+)(?:\/(\d+))?\)\s*:?\s*(.*)$/.exec(plain);
    if (going) {
      cur.goingCount = Number(going[1]);
      cur.cap = going[2] ? Number(going[2]) : null;
      cur.going = splitNames(going[3]);
      title = null;
      continue;
    }
    const other = /^\W*(Maybe|Waitlist)(?:\s*\(\d+\))?\s*:\s*(.*)$/.exec(plain);
    if (other) {
      cur[other[1] === 'Maybe' ? 'maybe' : 'waitlist'] = splitNames(other[2]);
      title = null;
    }
  }
  return out;
}

export interface Starter {
  hostId: string | null;
  going: string[];
  waitlist: string[];
  signupsClosed: boolean;
  /** "12 signed up" / "6/6 places taken", when it says. */
  goingCount: number | null;
  /** What people are bringing, for doing by hand. */
  potluck: string[];
}

const mentions = (s: string) => [...s.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]);

/** Reads the first message of an old forum post. Null when there's no Host line (not one of its posts). */
export function parseStarter(text: string): Starter | null {
  const lines = text.split('\n').map((l) => l.trim());
  // The last one: a description could say "Host:" too, and the real line comes after it.
  const at = lines.map((l) => /^\W*Host:\W*<@!?\d+>\s*$/.test(l)).lastIndexOf(true);
  if (at < 0) return null;
  const out: Starter = { hostId: mentions(lines[at])[0] ?? null, going: [], waitlist: [], signupsClosed: false, goingCount: null, potluck: [] };
  let section: string | null = null;
  for (const line of lines.slice(at + 1)) {
    const plain = line.replace(/\*\*/g, '');
    const head = /^[^\w<@]*(Going|Waitlist|Potluck)\b/.exec(plain);
    if (head) section = head[1].toLowerCase();
    else if (!line) section = null;
    if (/^Signups are closed/i.test(plain)) out.signupsClosed = true;
    const count = /^(\d+)(?:\/\d+)? (?:signed up|places? taken)/.exec(plain);
    if (count) out.goingCount = Number(count[1]);
    if (section === 'going' || section === 'waitlist') out[section].push(...mentions(line));
    else if (section === 'potluck' && !head) out.potluck.push(plain);
  }
  out.going = [...new Set(out.going)];
  out.waitlist = [...new Set(out.waitlist)];
  return out;
}

// ---------------------------------------------------------------- who is "David"?

export interface Person {
  id: string;
  /** Server name. */
  name: string;
  globalName?: string | null;
}

/** Letters and digits only, lowercase ("Raf🍚" → "raf"). */
export const nameKey = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Does this server member go by `name`? Whole name, or one part of "Mars/aliencorporation", "Rusty/ Raul", "Krollier(Ryan)". */
export function goesBy(p: Person, name: string): boolean {
  const want = nameKey(name);
  if (!want) return p.name.trim() === name.trim();
  const parts = [p.name, p.globalName ?? '', ...p.name.split(/[/()|]/)];
  return parts.some((x) => nameKey(x) === want || nameKey(x.trim().split(/\s+/)[0] ?? '') === want);
}

/** Short name → user IDs, learned by lining up each event's name list with the mentions in its forum post. */
export class Aliases {
  private readonly byName = new Map<string, Set<string>>();
  private readonly known = new Set<string>();

  learn(names: string[], ids: string[]) {
    if (names.length !== ids.length) return;
    names.forEach((n, i) => {
      if (!this.byName.has(n)) this.byName.set(n, new Set());
      this.byName.get(n)!.add(ids[i]);
      this.known.add(ids[i]);
    });
  }

  ids(name: string): string[] {
    return [...(this.byName.get(name) ?? [])];
  }

  /**
   * Everyone who could be `name`: people the old bot is known to call that, plus server members who go by it and whose
   * old-bot name we don't know (someone it calls "David/The Tower" can't be its "David").
   */
  candidates(name: string, members: Person[]): string[] {
    const extra = members.filter((m) => !this.known.has(m.id) && goesBy(m, name)).map((m) => m.id);
    return [...new Set([...this.ids(name), ...extra])];
  }
}

// ---------------------------------------------------------------- the plan

export interface OldEvent extends ListEntry {
  /** Null when the forum post couldn't be read. */
  starter: Starter | null;
}

/** What Discord says about an event right now. */
export interface LiveEvent {
  discordEventId: string;
  title: string;
  startAt: number;
  /** Everyone marked Interested (no bots). */
  interested: string[];
}

export interface Unsure {
  name: string;
  /** Who it might be. */
  options: string[];
}

export interface EventPlan {
  live: LiveEvent;
  title: string;
  hostId: string;
  cap: number | null;
  signupsOpen: boolean;
  repeat: string | null;
  going: string[];
  maybe: string[];
  waitlist: string[];
  /** Maybe names that fit nobody, or more than one person. Left out. */
  unsure: Unsure[];
  /** Maybes matched by their server name or by ruling others out, worth a glance. */
  checked: { name: string; id: string }[];
  /** On the old list but not in the server anymore. */
  gone: string[];
  potluck: string[];
}

export interface Plan {
  events: EventPlan[];
  /** Events left alone, with the reason. */
  skipped: { title: string; reason: string }[];
}

export interface PlanInput {
  old: OldEvent[];
  live: LiveEvent[];
  timezone: string;
  /** Members found by searching the server for each Maybe name. */
  search: Map<string, Person[]>;
  /** IDs still in the server. */
  inServer: Set<string>;
  /** Answers given by hand: "Ian" or "<discord event id>:Ian" → user ID. */
  answers?: Map<string, string>;
}

export function learnAliases(old: OldEvent[]): Aliases {
  const aliases = new Aliases();
  for (const o of old) {
    if (!o.starter) continue;
    aliases.learn(o.going, o.starter.going);
    aliases.learn(o.waitlist, o.starter.waitlist);
  }
  return aliases;
}

/** The Discord event an old list entry is about: same title and same printed date. */
function findLive(o: ListEntry, live: LiveEvent[], timezone: string): LiveEvent | null {
  const hits = live.filter((l) => titleKey(l.title) === titleKey(o.title) && boardDate(l.startAt, timezone) === o.when);
  return hits.length === 1 ? hits[0] : null;
}

export function makePlan(input: PlanInput): Plan {
  const { old, live, timezone, search, inServer, answers = new Map() } = input;
  const aliases = learnAliases(old);
  const plan: Plan = { events: [], skipped: [] };
  const matched = new Set<string>();

  for (const o of old) {
    const skip = (reason: string) => plan.skipped.push({ title: o.title, reason });
    const l = findLive(o, live, timezone);
    if (!l) {
      skip(`no single Discord event has this title at ${o.when}`);
      continue;
    }
    matched.add(l.discordEventId);
    const s = o.starter;
    if (!s?.hostId) {
      skip('couldn’t read the old forum post');
      continue;
    }
    // Any mismatch means someone clicked between our two reads, or a list got cut off. Never import half a list.
    if (s.going.length !== o.goingCount || (s.goingCount != null && s.goingCount !== s.going.length)) {
      skip(`the old bot’s list says ${o.goingCount} Going but its forum post shows ${s.going.length}. Run this again in a minute`);
      continue;
    }
    if (s.waitlist.length !== o.waitlist.length) {
      skip(`the old bot’s list says ${o.waitlist.length} waiting but its forum post shows ${s.waitlist.length}. Run this again in a minute`);
      continue;
    }

    const maybe: string[] = [];
    const unsure: Unsure[] = [];
    const checked: EventPlan['checked'] = [];
    // A name can appear twice (two people called Ian): each match can only be used once.
    const taken = new Set([s.hostId, ...s.going, ...s.waitlist]);
    for (const name of o.maybe) {
      const answer = answers.get(`${l.discordEventId}:${name}`) ?? answers.get(name);
      const all = answer ? [answer] : aliases.candidates(name, search.get(name) ?? []);
      const options = all.filter((id) => !taken.has(id));
      const twins = o.maybe.filter((n) => n === name).length;
      if (options.length !== 1 || twins > 1) {
        unsure.push({ name, options });
        continue;
      }
      taken.add(options[0]);
      maybe.push(options[0]);
      if (!answer && (all.length > 1 || !aliases.ids(name).length)) checked.push({ name, id: options[0] });
    }

    const everyone = [...new Set([s.hostId, ...s.going]), ...s.waitlist, ...maybe];
    const here = (ids: string[]) => ids.filter((id) => inServer.has(id));
    if (!inServer.has(s.hostId)) {
      skip('its host isn’t in the server anymore, so set this one up by hand');
      continue;
    }
    plan.events.push({
      live: l,
      title: cleanTitle(l.title),
      hostId: s.hostId,
      cap: o.cap,
      signupsOpen: !s.signupsClosed,
      repeat: o.repeat,
      going: here([...new Set([s.hostId, ...s.going])]),
      maybe: here(maybe),
      waitlist: here(s.waitlist.filter((id) => !s.going.includes(id) && id !== s.hostId)),
      unsure,
      checked,
      gone: everyone.filter((id) => !inServer.has(id)),
      potluck: s.potluck,
    });
  }
  for (const l of live) {
    if (!matched.has(l.discordEventId)) plan.skipped.push({ title: l.title, reason: 'not on the old bot’s list' });
  }
  return plan;
}

// ---------------------------------------------------------------- writing it

const MARK = 'imported from the old bot';

/** Once imported, our own list is the truth, so a second run must not wind it back. */
export function alreadyImported(db: Db, eventId: number): boolean {
  return !!db
    .select({ id: eventLog.id })
    .from(eventLog)
    .where(and(eq(eventLog.eventId, eventId), like(eventLog.action, `${MARK}%`)))
    .get();
}

/**
 * Makes our copy of the event match the plan, in one transaction. Only touches the database: no DMs, pings or posts.
 * Everyone Interested on Discord who isn't on the old list is recorded as opted out, so the next startup sync neither
 * adds nor DMs them (weekly events keep Interested marks from earlier weeks).
 */
export function applyEvent(db: Db, row: EventRow, p: EventPlan, names: Map<string, string>, now = Date.now()): EventRow {
  return db.transaction(() => {
    const want: { userId: string; status: RsvpStatus }[] = [
      ...p.going.map((userId) => ({ userId, status: 'going' as const })),
      ...p.waitlist.map((userId) => ({ userId, status: 'waitlist' as const })),
      ...p.maybe.map((userId) => ({ userId, status: 'maybe' as const })),
    ];
    const before = db.select().from(rsvps).where(eq(rsvps.eventId, row.id)).all();
    const keep = new Set(want.map((w) => w.userId));

    db.delete(rsvps).where(eq(rsvps.eventId, row.id)).run();
    // Signup order = createdAt, all in the past so anyone joining later goes behind them.
    want.forEach((w, i) => {
      const at = now - (want.length - i) * 1000;
      db.insert(rsvps)
        .values({
          eventId: row.id,
          userId: w.userId,
          status: w.status,
          // Never 'interested': startup sync removes those when the person isn't marked Interested on Discord.
          source: w.userId === p.hostId ? 'host' : 'button',
          displayName: names.get(w.userId) ?? 'someone',
          createdAt: at,
          updatedAt: at,
        })
        .run();
      db.delete(optOuts).where(and(eq(optOuts.eventId, row.id), eq(optOuts.userId, w.userId))).run();
    });
    for (const userId of new Set([...before.map((r) => r.userId), ...p.live.interested])) {
      if (!keep.has(userId)) db.insert(optOuts).values({ eventId: row.id, userId }).onConflictDoNothing().run();
    }

    db.insert(eventLog)
      .values({
        eventId: row.id,
        at: now,
        actorId: null,
        action: `${MARK} (${p.going.length} going, ${p.maybe.length} maybe, ${p.waitlist.length} waitlist)`,
        via: 'auto',
      })
      .run();
    return db
      .update(events)
      .set({ title: p.title, hostId: p.hostId, cap: p.cap, signupsOpen: p.signupsOpen, repeat: row.repeat ?? p.repeat })
      .where(eq(events.id, row.id))
      .returning()
      .get();
  });
}

/** Reminders that are already due were the old bot's job: mark them sent so ours doesn't ping people again. */
export function muteDueReminders(db: Db, row: EventRow, now = Date.now()) {
  const hour = row.reminderHourSent || now >= row.startAt - 3_600_000;
  const start = row.reminderStartSent || now >= row.startAt;
  db.update(events).set({ reminderHourSent: hour, reminderStartSent: start }).where(eq(events.id, row.id)).run();
}

// ---------------------------------------------------------------- showing it

/** What would change for one event, in plain words. `row` is undefined when we don't have the event yet. */
export function describe(p: EventPlan, row: EventRow | undefined, rsvp: RsvpService, name: (id: string) => string, timezone: string): string {
  const now = row ? rsvp.roster(row) : { going: [], maybe: [], waitlist: [] };
  const lines = [`■ ${p.title}  (${boardDate(p.live.startAt, timezone)})${row ? '' : '  NEW to our bot'}`];
  const change = (label: string, a: string, b: string) => lines.push(`   ${label}: ${a === b ? b : `${a} → ${b}`}`);
  if (p.live.title !== p.title) change('Title', p.live.title, p.title);
  change('Host', row?.hostId ? name(row.hostId) : 'nobody', name(p.hostId));
  change('Limit', row?.cap != null ? String(row.cap) : 'none', p.cap != null ? String(p.cap) : 'none');
  if (!p.signupsOpen || row?.signupsOpen === false) change('Signups', row?.signupsOpen === false ? 'closed' : 'open', p.signupsOpen ? 'open' : 'closed');
  for (const [label, key] of [['Going', 'going'], ['Maybe', 'maybe'], ['Waitlist', 'waitlist']] as const) {
    const had = now[key].length;
    if (had || p[key].length) lines.push(`   ${label}: ${had} → ${p[key].length}${p[key].length ? `: ${p[key].map(name).join(', ')}` : ''}`);
  }
  const all = new Set([...p.going, ...p.maybe, ...p.waitlist]);
  const off = [...now.going, ...now.maybe, ...now.waitlist].filter((r) => !all.has(r.userId));
  if (off.length) lines.push(`   Comes off (not on the old bot’s list): ${off.map((r) => name(r.userId)).join(', ')}`);
  for (const c of p.checked) lines.push(`   👀 Maybe "${c.name}" matched to ${name(c.id)}`);
  for (const u of p.unsure) {
    lines.push(`   ❓ Maybe "${u.name}" left out: ${u.options.length ? `could be ${u.options.map((id) => `${name(id)} (${id})`).join(' or ')}` : 'nobody in the server matches'}`);
    lines.push(`      To add them: --name "${p.live.discordEventId}:${u.name}=${u.options.length ? 'THE RIGHT ID' : 'THEIR USER ID'}"`);
  }
  if (p.gone.length) lines.push(`   Left the server, so left out: ${p.gone.length}`);
  if (p.potluck.length) lines.push(`   🍲 Potluck was on. Turn it on in our settings and add: ${p.potluck.map((l) => l.replace(/<@!?(\d+)>/g, (_, id) => name(id))).join(' / ')}`);
  return lines.join('\n');
}
