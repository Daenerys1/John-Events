import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { monthRange, occurrencesIn } from '../src/events/calendar.js';

const tz = 'America/Los_Angeles';
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();

function setup() {
  const store = new EventStore(openDb(':memory:'));
  const mk = (title: string, startIso: string, extra: { repeat?: string; status?: 'scheduled' | 'cancelled' | 'finished' } = {}) => {
    let e = store.create({
      discordEventId: title, guildId: 'g', title, description: '', location: '', startAt: at(startIso),
      endAt: at(startIso) + 2 * 3_600_000, hostId: 'h', status: extra.status ?? 'scheduled',
    });
    if (extra.repeat) e = store.setRepeat(e.id, extra.repeat);
    return e;
  };
  return { store, mk };
}

describe('calendar', () => {
  it('month range is local midnight to midnight', () => {
    const r = monthRange('2026-12', tz)!;
    expect(DateTime.fromMillis(r.from, { zone: tz }).toISO()).toBe('2026-12-01T00:00:00.000-08:00');
    expect(DateTime.fromMillis(r.to, { zone: tz }).toISO()).toBe('2027-01-01T00:00:00.000-08:00');
    expect(monthRange('12/2026', tz)).toBeNull();
  });

  it('shows events in the month, including past and cancelled ones, plus future dates of repeats', () => {
    const { store, mk } = setup();
    mk('Nov thing', '2026-11-20T19:00');
    mk('Done', '2026-12-02T19:00', { status: 'finished' });
    mk('Off', '2026-12-05T19:00', { status: 'cancelled' });
    mk('Jazz', '2026-11-27T20:00', { repeat: 'weekly' });
    mk('Dead repeat', '2026-11-01T20:00', { repeat: 'weekly', status: 'cancelled' });
    const r = monthRange('2026-12', tz)!;
    const occ = occurrencesIn(store.forCalendar(r.from, r.to), r.from, r.to, tz);
    expect(occ.map((o) => `${o.event.title} ${DateTime.fromMillis(o.startAt, { zone: tz }).toFormat('M/d HH:mm')}${o.projected ? '*' : ''}`)).toEqual([
      'Done 12/2 19:00',
      'Jazz 12/4 20:00*',
      'Off 12/5 19:00',
      'Jazz 12/11 20:00*',
      'Jazz 12/18 20:00*',
      'Jazz 12/25 20:00*',
    ]);
  });

  it('repeats keep wall-clock time across DST', () => {
    const { store, mk } = setup();
    mk('Trivia', '2027-02-25T19:00', { repeat: 'weekly' });
    const r = monthRange('2027-03', tz)!;
    const occ = occurrencesIn(store.forCalendar(r.from, r.to), r.from, r.to, tz);
    expect(occ.map((o) => DateTime.fromMillis(o.startAt, { zone: tz }).toFormat('M/d HH:mm'))).toEqual([
      '3/4 19:00', '3/11 19:00', '3/18 19:00', '3/25 19:00',
    ]);
  });
});
