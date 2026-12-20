import { describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { EventActions } from '../src/discord/actions.js';
import { nextKeptOccurrence, upcomingDates, localDate } from '../src/events/recurrence.js';
import { occurrencesIn } from '../src/events/calendar.js';
import { buildIcs, fold, googleAddLink, icsText } from '../src/events/ics.js';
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

  it('refuses events that do not repeat, Discord-repeat events, and dates that are not coming up', async () => {
    const { store, actions, bridge, e, year } = setup();
    await expect(actions.skipDate(store.setRepeat(e.id, null), `${year}-03-05`, true, 'h', 'web')).rejects.toThrow('Only repeating');
    const r = store.setRepeat(e.id, 'weekly');
    await expect(actions.skipDate(r, `${year}-03-06`, true, 'h', 'web')).rejects.toThrow('coming dates');
    bridge.discordRecurs.mockResolvedValueOnce(true);
    await expect(actions.skipDate(r, `${year}-03-12`, true, 'h', 'web')).rejects.toThrow('Discord’s own repeat');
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
