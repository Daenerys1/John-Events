import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { whenLines } from '../web/src/when.js';

const tz = 'America/Los_Angeles';
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();

describe('whenLines', () => {
  it('keeps a same-day event to a day and a time', () => {
    expect(whenLines(at('2027-01-09T18:30'), at('2027-01-09T21:00'), tz)).toEqual({ day: 'Sat, Jan 9, 2027', time: '6:30 PM – 9 PM PST', ends: null });
  });
  it('says which day an overnight event ends', () => {
    expect(whenLines(at('2027-01-09T20:00'), at('2027-01-10T02:00'), tz)).toEqual({
      day: 'Sat, Jan 9, 2027',
      time: '8 PM – 2 AM PST',
      ends: 'Ends the next day, Sun, Jan 10',
    });
  });
  it('counts midnight as the same night', () => {
    expect(whenLines(at('2027-01-09T20:00'), at('2027-01-10T00:00'), tz)).toEqual({ day: 'Sat, Jan 9, 2027', time: '8 PM – midnight PST', ends: null });
  });
  it('splits start and end for events over several days', () => {
    expect(whenLines(at('2027-07-09T15:00'), at('2027-07-11T11:00'), tz)).toEqual({ day: 'Fri, Jul 9, 2027', time: 'Starts 3 PM PDT', ends: 'Ends Sun, Jul 11, 11 AM' });
  });
  it('works without an end', () => {
    expect(whenLines(at('2027-01-09T20:00'), null, tz)).toEqual({ day: 'Sat, Jan 9, 2027', time: '8 PM PST', ends: null });
  });
});
