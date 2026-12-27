import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { GuildScheduledEventRecurrenceRuleFrequency as Freq } from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { nextOccurrence, repeatFromDiscord } from '../src/events/recurrence.js';
import { dueActions, Timers, ARCHIVE_DELAY } from '../src/discord/timers.js';
import { eventLines, pastEventLine, reminderMessages } from '../src/discord/render.js';
import { isLive } from '../src/events/store.js';
import type { Config } from '../src/config.js';

const tz = 'America/Los_Angeles';
const H = 3_600_000;
const M = 60_000;

function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const ctx = { rsvp, timezone: tz, guildId: 'g' };
  const mk = (startAt: number, extra: { endAt?: number | null; description?: string } = {}) =>
    store.create({
      discordEventId: String(Math.random()), guildId: 'g', title: 'Jazz Night', description: extra.description ?? '',
      location: 'Lo-Bar', startAt, endAt: extra.endAt ?? null, hostId: 'host', status: 'scheduled',
    });
  return { db, store, rsvp, ctx, mk };
}

describe('dueActions', () => {
  const { mk } = setup();
  const start = Date.now() + 10 * H;
  const e = mk(start);
  it('nothing early', () => expect(dueActions(e, start - 2 * H)).toEqual([]));
  it('hour reminder from 1h before', () => expect(dueActions(e, start - 59 * M)).toEqual(['remind-hour']));
  it('skips a too-late hour reminder', () => expect(dueActions(e, start - 2 * M)).toEqual(['skip-hour']));
  it('start reminder at start (and the live notice)', () =>
    expect(dueActions({ ...e, reminderHourSent: true }, start + M)).toEqual(['go-live', 'remind-start', 'go-live-reminders']));
  it('skips start reminder after a long outage, still says it is live', () =>
    expect(dueActions({ ...e, reminderHourSent: true }, start + H)).toEqual(['go-live', 'skip-start', 'go-live-reminders']));
  it('live notice once; started early on Discord counts as live', () => {
    expect(dueActions({ ...e, reminderHourSent: true, reminderStartSent: true, liveAnnounced: true, liveReminderAnnounced: true }, start + M)).toEqual([]);
    expect(dueActions({ ...e, status: 'active' }, start - 2 * H)).toEqual(['go-live', 'go-live-reminders']);
  });
  it('archives 3h after the end (start + 3h when no end)', () => {
    const done = { ...e, reminderHourSent: true, reminderStartSent: true };
    expect(dueActions(done, start + 3 * H + ARCHIVE_DELAY - M)).toEqual([]);
    expect(dueActions(done, start + 3 * H + ARCHIVE_DELAY)).toEqual(['archive']);
  });
  it('potluck reminder a day before, once, only with a sheet', () => {
    const p = { ...e, potluckEnabled: true, potluckSheetUrl: 'https://sheet' };
    expect(dueActions(p, start - 25 * H)).toEqual([]);
    expect(dueActions(p, start - 23 * H)).toEqual(['remind-potluck']);
    expect(dueActions({ ...p, potluckReminderSent: true }, start - 23 * H)).toEqual([]);
    expect(dueActions({ ...p, potluckSheetUrl: null }, start - 23 * H)).toEqual([]);
    expect(dueActions({ ...p, potluckEnabled: false }, start - 23 * H)).toEqual([]);
  });
  it('ignores finished/cancelled', () => expect(dueActions({ ...e, status: 'cancelled' }, start)).toEqual([]));
});

describe('recurrence', () => {
  it('keeps wall-clock time across DST', () => {
    const before = DateTime.fromISO('2027-03-10T19:00', { zone: tz }).toMillis(); // PST
    const next = nextOccurrence(before, 'weekly', tz, before);
    expect(DateTime.fromMillis(next, { zone: tz }).toFormat('M/d HH:mm')).toBe('3/17 19:00'); // PDT
  });
  it('skips to the first future occurrence', () => {
    const old = DateTime.fromISO('2027-01-01T20:00', { zone: tz }).toMillis();
    const now = DateTime.fromISO('2027-01-20T12:00', { zone: tz }).toMillis();
    expect(DateTime.fromMillis(nextOccurrence(old, 'biweekly', tz, now), { zone: tz }).toFormat('M/d')).toBe('1/29');
  });
  it('maps Discord rules', () => {
    expect(repeatFromDiscord({ frequency: Freq.Weekly, interval: 1 })).toBe('weekly');
    expect(repeatFromDiscord({ frequency: Freq.Weekly, interval: 2 })).toBe('biweekly');
    expect(repeatFromDiscord({ frequency: Freq.Monthly, interval: 1 })).toBe('monthly');
    expect(repeatFromDiscord(null)).toBeNull();
  });
});

describe('messages', () => {
  it('reminder pings only user ids, chunked', () => {
    const { mk } = setup();
    const e = mk(Date.now() + H);
    const ids = Array.from({ length: 170 }, (_, i) => `u${i}`);
    const msgs = reminderMessages(e, 'hour', ids);
    expect(msgs.length).toBe(3);
    expect(msgs[0]).toMatch(/^### Jazz Night starts in an hour\n🗓️ <t:\d+:t> · Lo-Bar\n\n<@u0>/);
    expect(msgs.every((m) => m.length <= 2000 && !/@everyone|@here/.test(m))).toBe(true);
    expect(reminderMessages(e, 'start', [])[0]).toContain('is starting now');
  });
  it('past-events line', () => {
    const { mk, rsvp, ctx, store } = setup();
    const start = DateTime.fromISO('2026-12-13T22:00', { zone: tz }).toMillis();
    const e = mk(start);
    rsvp.join(e, { userId: 'host', displayName: 'David', source: 'host' });
    rsvp.join(e, { userId: 'j', displayName: 'Jordan', source: 'button' });
    const row = store.update(e, { ...e, repeat: 'weekly' }).row;
    expect(pastEventLine(ctx, { ...row, forumThreadId: '55' })).toBe(
      '**Jazz Night** - Sun 12/13 10pm (weekly) 📍 Lo-Bar 💬 <#55> · 2 👥 __David__, Jordan',
    );
  });
});

describe('Timers', () => {
  const config = { remindersChannelId: 'rem', pastEventsChannelId: 'past', eventsChannelId: 'ev' } as Config;
  function fakeClient() {
    const sent: { channel: string; content: string; users?: string[] }[] = [];
    const deleted: string[] = [];
    const edited: { id: string; content: string }[] = [];
    const client = {
      channels: {
        fetch: async (id: string) => ({
          isTextBased: () => true,
          isDMBased: () => false,
          send: async (m: { content?: string; components?: { toJSON(): unknown }[]; allowedMentions: { users?: string[] } }) => {
            const content = m.content ?? JSON.stringify(m.components?.map((c) => c.toJSON()));
            sent.push({ channel: id, content, users: m.allowedMentions.users });
            return { id: `msg${sent.length}` };
          },
          messages: {
            delete: async (mid: string) => void deleted.push(`${id}/${mid}`),
            edit: async (mid: string, m: { components: { toJSON(): unknown }[] }) =>
              void edited.push({ id: `${id}/${mid}`, content: JSON.stringify(m.components.map((c) => c.toJSON())) }),
          },
        }),
      },
    };
    return { client: client as never, sent, deleted, edited };
  }

  it('sends each reminder once and only pings Going', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() + 30 * M;
    const e = mk(start);
    rsvp.join(e, { userId: 'host', displayName: 'H', source: 'host' });
    rsvp.join(e, { userId: 'a', displayName: 'A', source: 'button' });
    rsvp.maybe(e, { userId: 'm', displayName: 'M', source: 'button' });
    const { client, sent } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    const t = new Timers(client, config, store, rsvp, ctx, hooks);
    await t.tick(start - 30 * M);
    await t.tick(start - 29 * M);
    await t.tick(start + M);
    const rem = sent.filter((s) => s.channel === 'rem');
    expect(rem.slice(0, 2).map((s) => s.content.split('\n')[0])).toEqual([
      '### Jazz Night starts in an hour',
      '### Jazz Night is starting now',
    ]);
    // Then the "happening now" card, without pings.
    expect(rem).toHaveLength(3);
    expect(rem[2].content).toContain('### 🟢 Happening now: Jazz Night');
    expect(rem[2].users).toBeUndefined();
    expect(sent[0].users).toEqual(['host', 'a']);
  });

  it('posts "happening now" in #events at the start (no pings), shows it on the board, deletes it at the end', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() + 30 * M;
    const e = mk(start, { endAt: start + 2 * H });
    rsvp.join(e, { userId: 'host', displayName: 'H', source: 'host' });
    store.markReminder(e.id, 'hour');
    const { client, sent, deleted } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    const t = new Timers(client, config, store, rsvp, ctx, hooks);

    await t.tick(start - M);
    expect(sent.filter((s) => s.channel === 'ev')).toEqual([]);

    await t.tick(start + M);
    await t.tick(start + 2 * M);
    const live = sent.filter((s) => s.channel === 'ev');
    expect(live).toHaveLength(1);
    expect(live[0].content).toContain('### 🟢 Happening now: Jazz Night');
    expect(live[0].users).toBeUndefined();
    const row = rsvp.getEvent(e.id)!;
    expect(row.liveMessageId).toBeTruthy();
    expect(hooks.afterChange).toHaveBeenCalled();
    expect(isLive(row, start + M)).toBe(true);
    expect(eventLines(ctx, row, { live: true })).toContain('🟢 **Happening now**');

    await t.tick(start + 2 * H + M);
    expect(deleted).toEqual([`ev/${row.liveMessageId}`, `rem/${row.liveReminderMessageId}`]);
    expect(rsvp.getEvent(e.id)!.liveMessageId).toBeNull();
    expect(rsvp.getEvent(e.id)!.liveReminderMessageId).toBeNull();
  });

  it('a cancelled live event loses its "happening now" message', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() - 10 * M;
    const e = mk(start);
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    const { client, deleted } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    const t = new Timers(client, config, store, rsvp, ctx, hooks);
    await t.tick();
    store.setStatus(e.id, 'cancelled');
    await t.tick();
    expect(deleted.map((d) => d.split('/')[0])).toEqual(['ev', 'rem']);
  });

  it('an event already live with only the #events card gets the #event-reminders one, without a late ping', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk(Date.now() - H);
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    store.setLive(e.id, { liveAnnounced: true, liveMessageId: 'old' });
    const { client, sent } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    const t = new Timers(client, config, store, rsvp, ctx, hooks);
    await t.tick();
    await t.tick();
    expect(sent.map((s) => [s.channel, s.users])).toEqual([['rem', undefined]]);
  });

  it('cards link to the forum post, and ones already up get the link when the post is linked later', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk(Date.now() - H);
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    const { client, sent, edited } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    const t = new Timers(client, config, store, rsvp, ctx, hooks);
    await t.tick();
    await t.tick();
    expect(sent).toHaveLength(2);
    expect(edited).toEqual([]);

    store.setForumThread(e.id, '55');
    await t.tick();
    await t.tick();
    const row = rsvp.getEvent(e.id)!;
    expect(edited.map((m) => m.id)).toEqual([`ev/${row.liveMessageId}`, `rem/${row.liveReminderMessageId}`]);
    expect(edited.every((m) => m.content.includes('💬 <#55>'))).toBe(true);

    // After a restart the bot doesn't know what the cards show, so it redraws them once.
    edited.length = 0;
    await new Timers(client, config, store, rsvp, ctx, hooks).tick();
    expect(edited).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it('changing the time mid-event replaces both cards instead of leaving old ones behind', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk(Date.now() - H);
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    store.setLive(e.id, { liveMessageId: 'a', liveReminderMessageId: 'b' });
    const { client, sent, deleted } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    await new Timers(client, config, store, rsvp, ctx, hooks).tick();
    expect(deleted).toEqual(['ev/a', 'rem/b']);
    expect(sent).toHaveLength(2);
  });

  it('finishes a one-off event with a past-events line', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() - 10 * H;
    const e = mk(start);
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    const { client, sent } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    await new Timers(client, config, store, rsvp, ctx, hooks).tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBe('past');
    expect(rsvp.getEvent(e.id)!.status).toBe('finished');
    expect(hooks.moveDiscordEvent).not.toHaveBeenCalled();
  });

  it('recurring: archives, keeps only the host, moves a week on, re-arms reminders', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() - 10 * H;
    let e = mk(start, { endAt: start + 2 * H });
    e = store.update(e, { ...e, repeat: 'weekly' }).row;
    store.markReminder(e.id, 'hour');
    store.markReminder(e.id, 'start');
    for (const u of ['host', 'a', 'b']) rsvp.join(e, { userId: u, displayName: u, source: u === 'host' ? 'host' : 'interested' });
    const { client, sent } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => false), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    await new Timers(client, config, store, rsvp, ctx, hooks).tick();

    expect(sent[0].content).toContain('· 3 👥 __host__, a, b');
    const next = rsvp.getEvent(e.id)!;
    expect(next.status).toBe('scheduled');
    expect(next.startAt).toBe(start + 7 * 24 * H);
    expect(next.endAt! - next.startAt).toBe(2 * H);
    expect(next.reminderHourSent).toBe(false);
    expect(rsvp.roster(next).going.map((r) => r.userId)).toEqual(['host']);
    expect(rsvp.hasOptedOut(e.id, 'a')).toBe(true);
    expect(hooks.moveDiscordEvent).toHaveBeenCalledOnce();
    expect(hooks.resetPotluck).toHaveBeenCalledOnce();
  });

  it("doesn't move the Discord event when Discord's own recurrence handles it", async () => {
    const { store, rsvp, ctx, mk } = setup();
    const start = Date.now() - 10 * H;
    let e = mk(start);
    e = store.update(e, { ...e, repeat: 'weekly' }).row;
    const { client } = fakeClient();
    const hooks = { afterChange: vi.fn(async () => {}), discordRecurs: vi.fn(async () => true), moveDiscordEvent: vi.fn(async () => {}), potluckReminder: vi.fn(async () => {}), resetPotluck: vi.fn(async () => {}) };
    await new Timers(client, config, store, rsvp, ctx, hooks).rollover(e);
    expect(hooks.moveDiscordEvent).not.toHaveBeenCalled();
  });
});

describe('store.update', () => {
  it("doesn't let Discord's stale 'scheduled' undo a finished past event", () => {
    const { store, mk } = setup();
    const e = mk(Date.now() - 10 * H);
    const done = store.setStatus(e.id, 'finished');
    expect(store.update(done, { ...done, status: 'scheduled' }).row.status).toBe('finished');
  });
  it('re-arms reminders when the start time moves', () => {
    const { store, mk } = setup();
    const e = mk(Date.now() + 10 * H);
    store.markReminder(e.id, 'hour');
    const { row } = store.update({ ...e, reminderHourSent: true }, { ...e, startAt: e.startAt + H });
    expect(row.reminderHourSent).toBe(false);
  });
});
