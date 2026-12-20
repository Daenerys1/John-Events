import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { parseCap } from '../src/events/cap.js';
import { boardDate, shortDate } from '../src/util/time.js';
import { parseCustomId, customId } from '../src/discord/render.js';
import { buttonReply } from '../src/discord/text.js';

const tz = 'America/Los_Angeles';
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();

describe('time formats', () => {
  it('matches the old bot', () => {
    expect(boardDate(at('2027-01-01T20:00'), tz)).toBe('Fri 1/1 8pm');
    expect(boardDate(at('2026-12-24T18:30'), tz)).toBe('Thu 12/24 6:30pm');
    expect(shortDate(at('2026-12-20T10:00'), tz)).toBe('12/20 10am');
  });
});

describe('parseCap', () => {
  it.each([
    ['Limit: 10', 10],
    ['Bring snacks\nmax 6', 6],
    ['Only 12 spots!', 12],
    ['spots: 4', 4],
    ['Board games night. Limit: 6', 6],
    ['We hit max fun at 9pm', null],
    ['Come hang', null],
    ['', null],
  ])('%s -> %s', (d, n) => expect(parseCap(d)).toBe(n));
});

describe('buttons', () => {
  it('round-trips custom ids', () => {
    expect(parseCustomId(customId('join', 42))).toEqual({ action: 'join', eventId: 42 });
    expect(parseCustomId('something:else')).toBeNull();
  });
  it('uses the Events.txt wording', () => {
    expect(buttonReply('going', 'Pizza')).toBe('You signed up as **Going** to **Pizza**!');
  });
});
