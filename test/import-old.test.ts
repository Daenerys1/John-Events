import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { eq } from 'drizzle-orm';
import { openDb } from '../src/db/client.js';
import { optOuts } from '../src/db/schema.js';
import { EventStore } from '../src/events/store.js';
import {
  alreadyImported,
  applyEvent,
  cleanTitle,
  describe as describePlan,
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

const TZ = 'America/Los_Angeles';
const NOW = DateTime.fromISO('2026-12-26T18:30', { zone: TZ }).toMillis();

/**
 * The old bot's 17 events as screenshotted on Dec 26 (old-bot-events/list-page-*.png), first Going = host.
 * "Name#2" = another person the old bot shows under the same name.
 */
const EVENTS: [title: string, date: string, going: string, maybe?: string, extra?: { cap?: number; wait?: string; weekly?: true; closed?: true; discord?: string }][] = [
  ['Karaoke, draw, and yap', '2026-12-26T18:00', 'Alfie, Ludving / Pelukz / Lud, Rocky, Key, Cyna', 'Raul'],
  ['Super Secret Mall Raid (shh don’t tell anyone)', '2026-12-26T18:00', 'NJ, Via, Larry, Jasmine, Jess, Jordan, David, Adam, Rocky, David/The Tower, Donny, Alfie, Key, Mars, Jason, Saul, Ludving / Pelukz / Lud', 'Heidi, Cyan'],
  ['Group Drawing/Art Session', '2026-12-27T11:00', 'Saul, NJ, Rocky, Donny, Key, Larry, Allison, Jasmine, Alfie', 'Maleeha, Cyan, David'],
  ['Lexi Rayne Band @ Singer Songwriter Nite', '2026-12-28T19:00', 'lexirayne, Rocky, Maleeha, Larry, Jason, Aaron', 'NJ, Jasmine, David'],
  ['Board Game Night', '2026-12-29T17:00', 'Matt', '', { weekly: true }],
  ['Petty Theft & Gift Redistribution', '2026-12-30T18:00', 'Aaron, Adam, NJ, Jordan, Malayla, David, Andrew', 'Giri, Rocky', { cap: 15, discord: 'Petty Theft & Gift Redistribution [7/15]' }],
  ['Late Night Homebody Hangout', '2026-12-30T23:45', 'Connor', '', { weekly: true }],
  ['DnD (Full campaign!)', '2026-12-31T18:30', 'Noah, Donny, Matt, Claire, Jasmine, Alisha', '', { weekly: true }],
  ['GRAPE EATING CONTEST (NYE)', '2026-12-31T19:30', 'Adam, Heidi, Larry, Jasmine, C.J, Key, Jess, Ludving / Pelukz / Lud, Maleeha, Shadeoforange, Rocky, Allison, Jason', 'NJ, David'],
  ['Lo-Bar Jazz Night!', '2026-12-31T20:30', 'Joel, Hummfu', '', { weekly: true }],
  ['New years day party', '2027-01-01T20:00', 'Ryan, Jordan, Noah, Larry, Mike, Ella, Alisha, Rocky, Jasmine, Donny, Allison, Calista, C.J, Grant, Jason, Connor, NJ, Malayla, Giri, Key, Ian, Lilia, Saul, Maleeha, Aaron, Tyler, Adam, Loωokic, Claire, Cristina, Heidi, Satch, Robert, Kai, David, Cyna, Sean, Matt, AJ, Autumn, Alex, Nick, Luke, Glenn, Andrew, Aaron#2, Krollier, Slava, lexirayne, Zubee', 'Via, Joe, Linus, Raf🍚, Jake', { cap: 50, closed: true, discord: '[Full] New years day party' }],
  ['Winter Camping... again??', '2027-01-09T16:00', 'Adam, Alisha, Larry, Grant, Mike, Lindsey, Ella, Jay, Loωokic, Heidi, Glenn, Ian#2', 'Giri, David, Ian, Jordan'],
  ['Tier List Night Part 2!', '2027-01-10T17:00', 'Joel, Adam, Donny, Noah, NJ, Jordan, Via, Rocky, Giri, Key, Saul, David, Andrew, Kota, Cyna, Lindsey, Heidi, Claire, C.J, Allison, Robert', 'Matt, Autumn, Kai'],
  ['Board game night 🥳', '2027-01-15T18:00', 'Alisha, Ella, David, Jordan, C.J, Larry', '', { cap: 6, wait: 'Adam, Giri', discord: '[Full] Board game night 🥳' }],
  ['KEY’s birthday fest!!!', '2027-01-16T16:00', 'Key, Saul, NJ, Mike, Adam, Aaron, Allison, Jasmine, Giri, Larry, Jason, Donny, Grant, Rocky, Sean, Ryan, Cristina, Joel, Maleeha, Loωokic, Kai, C.J, Alisha, Ella, Connor, Glenn, Via, Andrew, Lindsey, Krollier, Slava, David, Claire, Robert, Lilia, Luke/SalmonFamine, Gino, Ludving / Pelukz / Lud, Hans', 'Kat'],
  ['Disco Tubing!', '2027-01-23T18:00', 'Connor, Grant, lexirayne, David, Via, Cristina', 'Allison, Jasmine'],
  ['Tony Jupiter and Chicano Mosh show.', '2027-01-30T19:00', 'Sean, Kai, Larry, Jason, Cyna, Joel, Lindsey, Maleeha', 'Jasmine, David'],
];

const list = (s = '') => s.split(', ').filter(Boolean);
const shown = (n: string) => n.replace(/#\d$/, '');
const uid = new Map<string, string>();
const id = (n: string) => {
  if (!uid.has(n)) uid.set(n, String(100000000000000000n + BigInt(uid.size)));
  return uid.get(n)!;
};
const at = (iso: string) => DateTime.fromISO(iso, { zone: TZ });
const threadId = (i: number) => String(900000000000000000n + BigInt(i));

function listEntry(e: (typeof EVENTS)[number], i: number): string {
  const [title, date, going, maybe, x = {}] = e;
  const g = list(going).map(shown).map((n) => n.replace(/_/g, '\\_'));
  const when = at(date).toFormat(at(date).minute ? 'ccc M/d h:mma' : 'ccc M/d ha').replace(/[AP]M$/, (m) => m.toLowerCase());
  return [
    `**${title}** [Settings →](https://old.example/e/${i})`,
    `🗓️ ${when}${x.weekly ? ' (weekly)' : ''}`,
    // A voice channel as the place must not be taken for the forum post.
    ...(title.startsWith('Late Night') ? ['📍 <#777777777777777777>'] : ['📍 Somewhere']),
    `💬 <#${threadId(i)}>`,
    `✅ **Going** (${g.length}${x.cap ? `/${x.cap}` : ''}): ${[`__${g[0]}__`, ...g.slice(1)].join(', ')}`,
    ...(maybe ? [`🤷 **Maybe**: ${maybe}`] : []),
    ...(x.wait ? [`❌ **Waitlist**: ${x.wait}`] : []),
  ].join('\n');
}

function starter(e: (typeof EVENTS)[number]): string {
  const [title, date, going, , x = {}] = e;
  const g = list(going);
  const tags = (names: string[]) => names.map((n) => `<@${id(n)}>`).join(', ');
  return [
    `## ${title}`, 'Host: whoever\nGoing out later', '', `🗓️ <t:${at(date).toSeconds()}:F>`, `**Host:** <@${id(g[0])}>`, '',
    x.closed ? 'Signups are closed.' : x.cap ? `**${g.length}/${x.cap} places taken**${x.wait ? ' · 2 waiting' : ''}` : `**${g.length} signed up** — no limit`,
    '', '**Going**', tags(g),
    ...(x.wait ? ['', '**Waitlist**', tags(list(x.wait))] : []),
    ...(x.closed ? ['', '🍲 **Potluck** — press **What I’m bringing** to add yours', '🥤 Drinks 1', `🥤 <@${id('Glenn')}> Tequila, wine`] : []),
  ].join('\n');
}

/** Through the same path as real messages: 4 per page, Components V2 pages. */
function readAll(): OldEvent[] {
  const pages: string[][] = [];
  EVENTS.forEach((e, i) => (i % 4 ? pages.at(-1)!.push(listEntry(e, i)) : pages.push([listEntry(e, i)])));
  return pages
    .flatMap((p, n) => parseList(messageText({ content: '', components: [{ type: 17, components: [...p.map((content) => ({ type: 10, content })), { type: 10, content: `-# Page ${n + 1} of 5` }] }] })))
    .map((e) => ({ ...e, starter: parseStarter(messageText({ content: starter(EVENTS[Number(BigInt(e.threadId!) - 900000000000000000n)]) })) }));
}

const live = (): LiveEvent[] => EVENTS.map(([title, date, , , x], i) => ({ discordEventId: `d${i}`, title: x?.discord ?? title, startAt: at(date).toMillis(), interested: [] }));

const members: Person[] = [
  { id: id('Raul'), name: 'Rusty/ Raul' }, { id: id('Joe'), name: 'Joe' }, { id: id('Raf'), name: 'raf 🎣' },
  { id: id('Jake1'), name: 'Jake' }, { id: id('Jake2'), name: 'Jake/Snake' }, { id: id('David/The Tower'), name: 'David/The Tower' },
];

function input(over: Partial<Parameters<typeof makePlan>[0]> = {}) {
  const old = readAll();
  return {
    old, live: live(), timezone: TZ,
    search: new Map(old.flatMap((o) => o.maybe).map((n) => [n, members])),
    inServer: new Set(uid.values()),
    ...over,
  };
}

const find = (p: ReturnType<typeof makePlan>, title: string) => p.events.find((e) => e.title === title)!;

describe('reading the old bot’s posts', () => {
  it('reads all 17 events with counts, limits, repeats, maybes and forum posts', () => {
    const old = readAll();
    expect(old).toHaveLength(17);
    old.forEach((o, i) => {
      const [title, , going, maybe, x = {}] = EVENTS[i];
      expect(o).toMatchObject({ title, threadId: threadId(i), cap: x.cap ?? null, repeat: x.weekly ? 'weekly' : null });
      expect(o.going).toEqual(list(going).map(shown));
      expect(o.goingCount).toBe(o.going.length);
      expect(o.maybe).toEqual(list(maybe));
      expect(o.waitlist).toEqual(list(x.wait));
      expect(o.starter).toMatchObject({ hostId: id(list(going)[0]), going: list(going).map(id), waitlist: list(x.wait).map(id), signupsClosed: !!x.closed });
    });
    expect(old[10].starter!.potluck).toEqual(['🥤 Drinks 1', `🥤 <@${id('Glenn')}> Tequila, wine`]);
  });

  it('ignores other messages and cleans titles', () => {
    expect(parseList('hey who is going (3) tonight')).toEqual([]);
    expect(parseStarter('just a post')).toBeNull();
    expect(cleanTitle('[Full] Board game night 🥳')).toBe('Board game night 🥳');
    expect(cleanTitle('Petty Theft [7/15]')).toBe('Petty Theft');
    expect(cleanTitle('DnD (Full campaign!)')).toBe('DnD (Full campaign!)');
  });
});

describe('planning', () => {
  it('matches every event, including the two Board Game Nights', () => {
    const p = makePlan(input());
    expect(p.skipped).toEqual([]);
    expect(p.events).toHaveLength(17);
    expect(find(p, 'Board Game Night')).toMatchObject({ hostId: id('Matt'), cap: null });
    expect(find(p, 'Board game night 🥳')).toMatchObject({ hostId: id('Alisha'), cap: 6, waitlist: [id('Adam'), id('Giri')] });
    expect(find(p, 'New years day party')).toMatchObject({ cap: 50, signupsOpen: false });
    expect(find(p, 'New years day party').going).toHaveLength(50);
  });

  it('names people from the lined-up lists and never guesses', () => {
    const p = makePlan(input());
    expect(find(p, 'Petty Theft & Gift Redistribution').maybe).toEqual([id('Giri'), id('Rocky')]);
    // "David" isn't "David/The Tower", whose old-bot name is known.
    expect(find(p, 'Disco Tubing!').unsure).toEqual([]);
    expect(find(p, 'Lexi Rayne Band @ Singer Songwriter Nite').maybe).toContain(id('David'));
    // Never on a Going list: matched by server name, and flagged for a look.
    expect(find(p, 'Karaoke, draw, and yap')).toMatchObject({ maybe: [id('Raul')], checked: [{ name: 'Raul', id: id('Raul') }] });
    // Two Jakes, and Linus isn't anyone.
    expect(find(p, 'New years day party')).toMatchObject({
      maybe: [id('Via'), id('Joe'), id('Raf')],
      unsure: [{ name: 'Linus', options: [] }, { name: 'Jake', options: [id('Jake1'), id('Jake2')] }],
    });
    // Two Ians, one already Going here, so the Maybe is the other.
    expect(find(p, 'Winter Camping... again??')).toMatchObject({ maybe: ['Giri', 'David', 'Ian', 'Jordan'].map(id), checked: [{ name: 'Ian', id: id('Ian') }] });
  });

  it('takes answers given by hand, for one event or all', () => {
    const p = makePlan(input({ answers: new Map([['d10:Jake', id('Jake2')], ['Linus', id('Joe2')]]) }));
    expect(find(p, 'New years day party')).toMatchObject({ unsure: [], maybe: [id('Via'), id('Joe'), id('Joe2'), id('Raf'), id('Jake2')] });
  });

  it('leaves an event alone when the two lists disagree or its post is gone', () => {
    const i = input();
    i.old[3].starter!.going.pop();
    i.old[4].starter = null;
    i.live.push({ discordEventId: 'new', title: 'Brand new', startAt: NOW, interested: [] });
    expect(makePlan(i).skipped.map((s) => s.title)).toEqual([EVENTS[3][0], 'Board Game Night', 'Brand new']);
  });

  it('drops people who left the server', () => {
    const inServer = new Set([...uid.values()].filter((x) => x !== id('Hummfu')));
    expect(find(makePlan(input({ inServer })), 'Lo-Bar Jazz Night!')).toMatchObject({ going: [id('Joel')], gone: [id('Hummfu')] });
  });
});

describe('writing', () => {
  const setup = (index: number, hostId = '') => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const l = live()[index];
    const row = store.create({
      discordEventId: l.discordEventId, guildId: 'g', title: l.title, description: '', location: '', startAt: l.startAt, endAt: null,
      hostId, status: 'scheduled',
    }, { quiet: true });
    return { db, store, rsvp, row, plan: () => find(makePlan(input()), cleanTitle(l.title)) };
  };
  readAll();
  for (const n of ['Maleeha', 'Mike', 'Late clicker', 'Newcomer']) id(n);
  const names = new Map([...uid].map(([n, i]) => [i, n]));
  const ids = (rows: { userId: string }[]) => rows.map((r) => r.userId);

  it('replaces the roster in order, and a restart’s Interested sync can’t bring leftovers back', () => {
    const { db, rsvp, row, plan } = setup(7, id('Maleeha'));
    for (const n of ['Maleeha', 'Mike', 'Matt']) rsvp.join(row, { userId: id(n), displayName: n, source: 'interested' });
    const p = { ...plan(), live: { ...plan().live, interested: [id('Matt'), id('Mike'), id('Late clicker')] } };
    expect(describePlan(p, row, rsvp, (x) => names.get(x) ?? x, TZ)).toContain('Host: Maleeha → Noah');
    const after = applyEvent(db, row, p, names);
    expect(after.hostId).toBe(id('Noah'));
    const roster = rsvp.roster(after);
    expect(ids(roster.going)).toEqual(['Noah', 'Donny', 'Matt', 'Claire', 'Jasmine', 'Alisha'].map(id));
    // 'interested' rows get removed at startup when the person isn't marked Interested on Discord.
    expect(roster.going.every((r) => r.source !== 'interested')).toBe(true);
    for (const n of ['Maleeha', 'Mike', 'Late clicker']) expect(rsvp.hasOptedOut(row.id, id(n))).toBe(true);
    expect(db.select().from(optOuts).where(eq(optOuts.eventId, row.id)).all()).toHaveLength(3);
  });

  it('keeps the waitlist order, the limit and who is next in line', () => {
    const { db, rsvp, row, plan } = setup(13);
    const after = applyEvent(db, row, plan(), names);
    expect(after).toMatchObject({ title: 'Board game night 🥳', cap: 6, signupsOpen: true });
    rsvp.join(after, { userId: id('Newcomer'), displayName: 'Newcomer', source: 'button' });
    expect(ids(rsvp.roster(after).waitlist)).toEqual(['Adam', 'Giri', 'Newcomer'].map(id));
    expect(ids(rsvp.leave(after, { userId: id('Ella'), source: 'button' }).promoted)).toEqual([id('Adam')]);
  });

  it('is marked as imported, and importing again gives the same roster', () => {
    const { db, rsvp, row, plan } = setup(10);
    expect(alreadyImported(db, row.id)).toBe(false);
    const once = applyEvent(db, row, plan(), names);
    const first = rsvp.roster(once);
    expect(alreadyImported(db, row.id)).toBe(true);
    expect(once).toMatchObject({ title: 'New years day party', signupsOpen: false, cap: 50 });
    const twice = rsvp.roster(applyEvent(db, once, plan(), names));
    expect([ids(twice.going), ids(twice.maybe), ids(twice.waitlist)]).toEqual([ids(first.going), ids(first.maybe), ids(first.waitlist)]);
  });

  it('marks reminders the old bot already sent, and only those', () => {
    const { db, store, rsvp, row } = setup(0);
    const later = store.create({ ...row, id: undefined, discordEventId: 'later', startAt: NOW + 86_400_000, status: 'scheduled' } as never);
    for (const e of [row, later]) muteDueReminders(db, e, NOW);
    expect(rsvp.getEvent(row.id)).toMatchObject({ reminderHourSent: true, reminderStartSent: true });
    expect(rsvp.getEvent(later.id)).toMatchObject({ reminderHourSent: false, reminderStartSent: false });
  });
});
