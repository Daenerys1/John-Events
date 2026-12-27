import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { forumButtons, forumThreadName, forumStarter } from '../src/discord/render.js';
import { Collection, ChannelType, type Client } from 'discord.js';
import { Forum, findPost, forumTagFor } from '../src/discord/forum.js';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import type { EventRow } from '../src/db/schema.js';

const tz = 'America/Los_Angeles';
const base = {
  id: 1, discordEventId: '99', guildId: '1', title: 'Board game night', description: '', location: 'The Glass Die',
  startAt: DateTime.fromISO('2027-01-15T18:00', { zone: tz }).toMillis(), endAt: null, hostId: 'h', cap: 6,
  signupsOpen: true, status: 'scheduled', repeat: null, forumThreadId: null, newEventsMessageId: null, quietImport: false, reminderHourSent: false, reminderStartSent: false, notifyHost: false, rolesEnabled: false, potluckEnabled: false, createdAt: 0,
} satisfies EventRow;

describe('forum', () => {
  it('names posts like the old bot', () => {
    expect(forumThreadName(base, false, tz)).toBe('Board game night — 1/15 6pm');
    expect(forumThreadName(base, true, tz)).toBe('[Full] Board game night — 1/15 6pm');
    expect(forumThreadName({ ...base, status: 'finished' }, true, tz)).toBe('Board game night — 1/15 6pm');
  });

  it('keeps names within 100 characters', () => {
    const name = forumThreadName({ ...base, title: 'x'.repeat(200) }, true, tz);
    expect(name.length).toBeLessThanOrEqual(100);
    expect(name.endsWith(' — 1/15 6pm')).toBe(true);
  });

  it('picks the status tag', () => {
    expect(forumTagFor(base, false)).toBe('open');
    expect(forumTagFor(base, true)).toBe('full');
    expect(forumTagFor({ ...base, status: 'cancelled' }, true)).toBe('cancelled');
    expect(forumTagFor({ ...base, status: 'finished' }, false)).toBe('finished');
  });

  it('starter message never contains everyone/here pings and links the Discord event', () => {
    const db = openDb(':memory:');
    const ctx = { rsvp: new RsvpService(db), timezone: tz, guildId: '1' };
    const text = forumStarter(ctx, base);
    expect(text).toContain('https://discord.com/events/1/99');
    expect(text).toContain('**Host:** <@h>');
    expect(text).not.toMatch(/@everyone|@here/);
    expect(forumStarter(ctx, { ...base, status: 'cancelled' })).toContain('This event was cancelled');
  });

  it('starter lists Going / Maybe / Waitlist as mentions, with Join / Leave / Edit buttons', () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const ctx = { rsvp, timezone: tz, guildId: '1' };
    const e = store.create({ ...base, description: 'Limit: 2', endAt: null, status: 'scheduled' });
    for (const u of ['h', 'a', 'w']) rsvp.join(e, { userId: u, displayName: u, source: 'button' });
    rsvp.maybe(e, { userId: 'm', displayName: 'm', source: 'button' });
    const text = forumStarter(ctx, rsvp.getEvent(e.id)!);
    expect(text).toContain('**2 signed up** — full (2 spots)');
    expect(text).toMatch(/\*\*Going\*\*\n<@h>, <@a>/);
    expect(text).toMatch(/\*\*Maybe\*\*\n<@m>/);
    expect(text).toMatch(/\*\*Waitlist\*\*\n<@w>/);
    const noCap = forumStarter(ctx, { ...rsvp.getEvent(e.id)!, cap: null });
    expect(noCap).toContain('signed up** — no limit');
    const ids = JSON.stringify(forumButtons(base).map((r) => r.toJSON()));
    expect(ids).toContain('Join');
    expect(ids).toContain('Leave');
    expect(ids).toContain('mgmt:edit:1');
    expect(forumButtons({ ...base, status: 'finished' })).toHaveLength(0);
    const withCal = JSON.stringify(forumButtons(base, { ...ctx, icsUrl: (e) => `https://x.ts.net/ics/${e.id}/sig.ics` }).map((r) => r.toJSON()));
    expect(withCal).toContain('Add to Google Calendar');
    expect(withCal).toContain('Add to Apple Calendar');
    expect(withCal).toContain('https://x.ts.net/ics/1/sig.ics');
    // No website: Google only.
    expect(JSON.stringify(forumButtons(base, ctx).map((r) => r.toJSON()))).not.toContain('Apple');
  });

  it('starter stays under 2000 characters with a huge roster and never cuts a mention', () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const e = store.create({ ...base, description: 'x'.repeat(900), endAt: null, status: 'scheduled' });
    for (let i = 0; i < 300; i++) rsvp.join(e, { userId: `1234567890123456${i}`, displayName: `u${i}`, source: 'button' });
    const text = forumStarter({ rsvp, timezone: tz, guildId: '1' }, { ...rsvp.getEvent(e.id)!, cap: null });
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toMatch(/\+\d+ more/);
    expect(text).not.toMatch(/<@\d*$/m);
  });

  it('isFull follows the cap', () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const e = store.create({ ...base, description: 'Limit: 1', endAt: null, status: 'scheduled' });
    expect(rsvp.isFull(e)).toBe(false);
    rsvp.join(e, { userId: 'h', displayName: 'H', source: 'host' });
    expect(rsvp.isFull(e)).toBe(true);
  });
});

describe('old bot’s posts', () => {
  const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();
  const posts = [
    '[Full] Board game night 🥳 — 1/15 6pm', 'Board Game Night — 12/29 5pm', 'Petty Theft & Gift Redistribution — 12/30 6pm [7/15]',
    'Winter Camping... again?? — 1/9 4pm', 'Poker — 11/1 6pm', 'Poker — 11/8 6pm', 'Late Night Homebody Hangout — 12/23 11:45pm',
  ].map((name, i) => ({ id: `t${i}`, name }));
  const match = (title: string, iso: string) => findPost({ ...base, title, startAt: at(iso) }, posts, tz)?.id ?? null;

  it('finds each event’s post by name', () => {
    expect(match('Board game night 🥳', '2027-01-15T18:00')).toBe('t0');
    expect(match('Board Game Night', '2026-12-29T17:00')).toBe('t1');
    expect(match('Petty Theft & Gift Redistribution', '2026-12-30T18:00')).toBe('t2');
    expect(match('Winter Camping… again??', '2027-01-09T16:00')).toBe('t3');
    // Date moved since: fine when only one post has the title, otherwise no guess.
    expect(match('Late Night Homebody Hangout', '2026-12-30T23:45')).toBe('t6');
    expect(match('Poker', '2026-11-15T18:00')).toBeNull();
    expect(match('Something else', '2026-11-15T18:00')).toBeNull();
  });

  it('links it, then syncs without adding anyone, posting, or touching the old bot’s message', async () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const row = store.create({ ...base, id: undefined, title: 'Petty Theft', startAt: at('2026-12-30T18:00') } as never, { quiet: true });
    rsvp.join(row, { userId: 'h', displayName: 'h', source: 'host' });
    const make = (id: string, ownerId: string) => {
      const t = {
        id, ownerId, name: 'Petty Theft — 12/30 6pm [7/15]', appliedTags: ['T-open', 'custom'], archived: false, isThread: () => true,
        edit: vi.fn(async (x: object) => void Object.assign(t, x)), send: vi.fn(), members: { add: vi.fn(), remove: vi.fn() },
        starter: { author: { id: ownerId }, content: 'old', components: [], edit: vi.fn() },
        fetchStarterMessage: async () => t.starter,
      };
      return t;
    };
    const old = make('old', 'oldbot');
    const fan = make('fan', 'person');
    const forumChannel = {
      type: ChannelType.GuildForum, availableTags: ['open', 'full', 'finished', 'cancelled'].map((name) => ({ id: `T-${name}`, name })),
      threads: { fetchActive: async () => ({ threads: new Collection([['fan', fan]]) }), fetchArchived: async () => ({ threads: new Collection([['old', old]]) }) },
    };
    const client = {
      user: { id: 'me' }, users: { fetch: async (id: string) => ({ bot: id === 'oldbot' }) },
      channels: { fetch: async (id: string) => (id === 'forum' ? forumChannel : id === 'old' ? old : fan) },
    } as unknown as Client;
    const forum = new Forum(client, store, { rsvp, timezone: tz, guildId: '1' }, 'forum');
    await forum.init();
    await forum.adoptOldPosts([row]);
    const linked = rsvp.getEvent(row.id)!;
    expect(linked.forumThreadId).toBe('old');
    forum.sync(linked);
    await forum.idle();
    expect(old.edit.mock.calls).toEqual([[{ name: 'Petty Theft — 12/30 6pm' }]]);
    for (const f of [old.send, old.members.add, old.starter.edit, fan.edit]) expect(f).not.toHaveBeenCalled();
    forum.sync(linked);
    await forum.idle();
    expect(old.edit).toHaveBeenCalledOnce();
    // Someone new joining goes into the old post.
    forum.addGoing(linked, ['new']);
    await forum.idle();
    expect(old.members.add).toHaveBeenCalledWith('new');
  });
});
