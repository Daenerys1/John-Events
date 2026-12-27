import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { EventActions } from '../src/discord/actions.js';
import { nextKeptOccurrence, upcomingDates, localDate } from '../src/events/recurrence.js';
import { occurrencesIn } from '../src/events/calendar.js';
import { buildIcs, fold, googleAddLink, icsText } from '../src/events/ics.js';
import { parseSeries, type DiscordSeries } from '../src/discord/series.js';
import { SnowflakeUtil } from 'discord.js';
import type { Config } from '../src/config.js';

const tz = 'America/Los_Angeles';
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();

function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const bridge = {
    afterChange: vi.fn(async () => {}),
    handleResult: vi.fn(async () => {}),
    discordRecurs: vi.fn(async () => false),
    discordSeries: vi.fn(async (): Promise<DiscordSeries | null> => null),
    setDiscordSkip: vi.fn(async () => {}),
    editDiscordEvent: vi.fn(async () => {}),
    send: vi.fn(async () => 'm'),
  };
  const actions = new EventActions({ timezone: tz, modRoleIds: [] } as unknown as Config, store, rsvp, bridge as never);
  const year = DateTime.now().setZone(tz).year + 1;
  const e = store.create({
    discordEventId: 'd1', guildId: 'g', title: 'Trivia', description: '', location: 'Pub',
    startAt: at(`${year}-03-05T19:00`), endAt: at(`${year}-03-05T21:00`), hostId: 'host', status: 'scheduled',
  });
  store.setRepeat(e.id, 'weekly');
  return { store, rsvp, actions, bridge, year, e: store.setRepeat(e.id, 'weekly') };
}

describe('skip a date', () => {
  it('next kept date jumps over skips, across daylight saving at the same wall-clock time', () => {
    const start = at('2027-03-04T19:00'); // DST starts 3/14
    const skips = new Set(['2027-03-11']);
    const next = nextKeptOccurrence(start, 'weekly', tz, skips, start);
    expect(DateTime.fromMillis(next, { zone: tz }).toFormat('M/d HH:mm')).toBe('3/18 19:00');
  });

  it('skipping a future date marks it; the rollover then lands after it', async () => {
    const { store, actions, e, year } = setup();
    await actions.skipDate(e, `${year}-03-12`, true, 'host', 'web');
    const dates = upcomingDates(e.startAt, 'weekly', tz, store.skipsFor(e.id), 4);
    expect(dates.map((d) => [d.date.slice(5), d.skipped])).toEqual([
      ['03-05', false], ['03-12', true], ['03-19', false], ['03-26', false],
    ]);
    expect(localDate(nextKeptOccurrence(e.startAt, 'weekly', tz, store.skipsFor(e.id), e.startAt), tz)).toBe(`${year}-03-19`);
  });

  it('skipping the current date moves the event (Discord first), keeps signups, and bringing it back moves it back', async () => {
    const { store, rsvp, actions, bridge, e, year } = setup();
    rsvp.join(e, { userId: 'a', displayName: 'A', source: 'button' });
    store.setForumThread(e.id, 'thread');
    const moved = await actions.skipDate(store.setForumThread(e.id, 'thread'), `${year}-03-05`, true, 'host', 'web');
    expect(localDate(moved.startAt, tz)).toBe(`${year}-03-12`);
    expect(moved.endAt! - moved.startAt).toBe(2 * 3_600_000);
    expect(bridge.editDiscordEvent).toHaveBeenCalledOnce();
    expect(rsvp.roster(moved).going.map((r) => r.userId)).toContain('a');
    expect(bridge.send).toHaveBeenCalledWith('thread', expect.objectContaining({ allowedMentions: { parse: [] } }));
    const back = await actions.skipDate(moved, `${year}-03-05`, false, 'host', 'web');
    expect(localDate(back.startAt, tz)).toBe(`${year}-03-05`);
    expect(store.skipsFor(e.id).size).toBe(0);
  });

  it('nothing is saved if Discord refuses the move', async () => {
    const { store, rsvp, actions, bridge, e, year } = setup();
    bridge.editDiscordEvent.mockRejectedValueOnce(new Error('nope'));
    await expect(actions.skipDate(e, `${year}-03-05`, true, 'host', 'web')).rejects.toThrow('Nothing was changed');
    expect(store.skipsFor(e.id).size).toBe(0);
    expect(rsvp.getEvent(e.id)!.startAt).toBe(e.startAt);
  });

  it('refuses events that do not repeat and dates that are not coming up', async () => {
    const { store, actions, e, year } = setup();
    await expect(actions.skipDate(store.setRepeat(e.id, null), `${year}-03-05`, true, 'h', 'web')).rejects.toThrow('Only repeating');
    const r = store.setRepeat(e.id, 'weekly');
    await expect(actions.skipDate(r, `${year}-03-06`, true, 'h', 'web')).rejects.toThrow('coming dates');
  });

  it('calendar marks skipped dates', async () => {
    const { store, actions, e, year } = setup();
    await actions.skipDate(e, `${year}-03-19`, true, 'host', 'web');
    const occ = occurrencesIn([e], at(`${year}-03-01T00:00`), at(`${year}-04-01T00:00`), tz, store.allSkips());
    expect(occ.filter((o) => o.skipped).map((o) => localDate(o.startAt, tz))).toEqual([`${year}-03-19`]);
  });
});

describe('calendar feeds', () => {
  it('builds a valid-looking .ics with escaping, UTC times and folded lines', () => {
    const ics = buildIcs('My events', [
      { uid: '1-2027-03-05@john-events', startAt: Date.UTC(2027, 2, 6, 3), endAt: null, title: 'Tacos, beer; fun', description: 'Line 1\nLine 2 ' + 'x'.repeat(100), location: 'Pub', url: 'https://discord.com/events/1/2', cancelled: false },
    ], Date.UTC(2027, 0, 1));
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('DTSTART:20270306T030000Z');
    expect(ics).toContain('DTEND:20270306T050000Z');
    expect(ics).toContain('SUMMARY:Tacos\\, beer\\; fun');
    for (const line of ics.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(icsText('a\nb')).toBe('a\\nb');
    expect(fold('é'.repeat(60)).split('\r\n ').every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
  });

  it('Google add link stays under 512 characters', () => {
    const url = googleAddLink({ title: 'T'.repeat(100), startAt: 0, endAt: null, description: 'd'.repeat(1000), location: 'L'.repeat(100), url: 'https://discord.com/events/1/2' });
    expect(url.length).toBeLessThanOrEqual(512);
    expect(url).toContain('action=TEMPLATE');
  });
});

describe('skip a date Discord repeats', () => {
  const series = (...cancelled: string[]): DiscordSeries => ({
    pattern: { repeat: 'weekly' },
    exceptions: cancelled.map((d) => ({ id: d, originalStartAt: at(`${d}T19:00`), cancelled: true, retimed: false })),
  });

  it('cancels only that date on Discord, never edits the series, and keeps signups', async () => {
    const { store, rsvp, actions, bridge, e, year } = setup();
    bridge.discordSeries.mockResolvedValue(series());
    rsvp.join(e, { userId: 'a', displayName: 'A', source: 'button' });
    const moved = await actions.skipDate(e, `${year}-03-05`, true, 'host', 'web');
    expect(bridge.setDiscordSkip).toHaveBeenCalledWith(e, e.startAt, true);
    expect(localDate(moved.startAt, tz)).toBe(`${year}-03-12`);
    expect(rsvp.roster(moved).going.map((r) => r.userId)).toContain('a');
    const back = await actions.skipDate(moved, `${year}-03-05`, false, 'host', 'web');
    expect(back.startAt).toBe(e.startAt);
    expect(bridge.setDiscordSkip).toHaveBeenLastCalledWith(moved, e.startAt, false);
    expect(bridge.editDiscordEvent).not.toHaveBeenCalled();
    expect(store.skipsFor(e.id).size).toBe(0);
  });

  it('changes nothing if Discord refuses or can’t be read', async () => {
    const { store, rsvp, actions, bridge, e, year } = setup();
    bridge.discordSeries.mockRejectedValueOnce(new Error('down'));
    await expect(actions.skipDate(e, `${year}-03-05`, true, 'h', 'web')).rejects.toThrow('Nothing was changed');
    expect(bridge.editDiscordEvent).not.toHaveBeenCalled();
    bridge.discordSeries.mockResolvedValue(series());
    bridge.setDiscordSkip.mockRejectedValueOnce(new Error('nope'));
    await expect(actions.skipDate(e, `${year}-03-05`, true, 'h', 'web')).rejects.toThrow('Nothing was changed');
    expect(store.skipsFor(e.id).size).toBe(0);
    expect(rsvp.getEvent(e.id)!.startAt).toBe(e.startAt);
  });

  it('picks up dates cancelled and brought back on Discord, once', async () => {
    const { store, actions, bridge, e, year } = setup();
    store.setForumThread(e.id, 'thread');
    bridge.discordSeries.mockResolvedValue(series(`${year}-03-05`, `${year}-03-19`));
    const moved = await actions.syncDiscordSkips(e);
    expect(localDate(moved.startAt, tz)).toBe(`${year}-03-12`);
    expect([...store.skipsFor(e.id)].sort()).toEqual([`${year}-03-05`, `${year}-03-19`]);
    await actions.syncDiscordSkips(moved);
    expect(bridge.send).toHaveBeenCalledOnce();
    bridge.discordSeries.mockResolvedValue(series(`${year}-03-19`));
    expect((await actions.syncDiscordSkips(moved)).startAt).toBe(e.startAt);
  });

  it('leaves our skips alone when Discord doesn’t list exceptions, or a skip is being saved', async () => {
    const { store, actions, bridge, e, year } = setup();
    store.setSkip(e.id, `${year}-03-12`, true);
    bridge.discordSeries.mockResolvedValue({ pattern: { repeat: 'weekly' }, exceptions: null });
    await actions.syncDiscordSkips(e);
    expect(store.skipsFor(e.id).size).toBe(1);
    bridge.discordSeries.mockResolvedValue(series(`${year}-03-12`));
    // A sync that read Discord's list before the skip below was saved must not undo it.
    let release!: (s: DiscordSeries) => void;
    bridge.discordSeries.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const sync = actions.syncDiscordSkips(e);
    await actions.skipDate(e, `${year}-03-19`, true, 'h', 'web');
    release(series(`${year}-03-12`));
    await sync;
    expect(store.skipsFor(e.id).size).toBe(2);
  });

  it('reads Discord’s raw event, and its odder rules', () => {
    const start = at('2027-02-12T19:00'); // 2nd Friday
    const id = String(SnowflakeUtil.generate({ timestamp: start }));
    const raw = { event_exception_id: id, is_canceled: true, scheduled_start_time: null, scheduled_end_time: null };
    const s = parseSeries({
      recurrence_rule: { frequency: 1, interval: 1, by_n_weekday: [{ n: 2, day: 4 }] },
      guild_scheduled_event_exceptions: [raw],
    })!;
    expect(s.exceptions).toEqual([{ id, originalStartAt: start, cancelled: true, retimed: false }]);
    expect(upcomingDates(start, s.pattern, tz, new Set(), 3, start).map((d) => d.date)).toEqual(['2027-02-12', '2027-03-12', '2027-04-09']);
    expect(parseSeries({ recurrence_rule: { frequency: 2, interval: 1 } })!.exceptions).toBeNull();
    expect(parseSeries({ recurrence_rule: null })).toBeNull();
    // 5th Friday: months without one are passed over. Weekdays: Friday → Monday.
    const fifth = at('2027-01-29T19:00');
    expect(localDate(nextKeptOccurrence(fifth, { repeat: 'monthly', nthWeekday: true }, tz, new Set(), fifth), tz)).toBe('2027-04-30');
    expect(localDate(nextKeptOccurrence(start, { repeat: 'daily', weekdays: [1, 2, 3, 4, 5] }, tz, new Set(), start), tz)).toBe('2027-02-15');
  });
});
