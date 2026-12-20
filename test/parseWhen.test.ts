import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { parseWhen } from '../src/util/parseWhen.js';

const tz = 'America/Los_Angeles';
const now = DateTime.fromISO('2026-12-20T12:00', { zone: tz }).toMillis();
const fmt = (ms: number | null) => (ms == null ? null : DateTime.fromMillis(ms, { zone: tz }).toFormat('yyyy-MM-dd HH:mm'));

describe('parseWhen', () => {
  it.each([
    ['07/11 8pm', '2027-07-11 20:00'],
    ['12/24 6:30pm', '2026-12-24 18:30'],
    ['12/24 6:30 PM', '2026-12-24 18:30'],
    ['1/2/2027 20:00', '2027-01-02 20:00'],
    ['12/19 8pm', '2026-12-19 20:00'],
    ['1/3 10am', '2027-01-03 10:00'],
  ])('%s', (input, out) => expect(fmt(parseWhen(input, tz, undefined, now))).toBe(out));

  it('time only keeps the current date', () => {
    const current = DateTime.fromISO('2027-01-05T19:00', { zone: tz }).toMillis();
    expect(fmt(parseWhen('9:15pm', tz, current, now))).toBe('2027-01-05 21:15');
  });

  it.each(['', 'soon', '13/40 8pm', '7/11 13pm', '25:00'])('rejects %s', (input) =>
    expect(parseWhen(input, tz, undefined, now)).toBeNull(),
  );
});
