import { GuildScheduledEventRecurrenceRuleFrequency as Freq, type GuildScheduledEventRecurrenceRule } from 'discord.js';
import { DateTime } from 'luxon';

export type Repeat = 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly';

/** Maps a Discord recurring-event rule onto our simpler repeat setting. */
export function repeatFromDiscord(rule: Pick<GuildScheduledEventRecurrenceRule, 'frequency' | 'interval'> | null): Repeat | null {
  if (!rule) return null;
  switch (rule.frequency) {
    case Freq.Daily:
      return 'daily';
    case Freq.Weekly:
      return rule.interval === 2 ? 'biweekly' : 'weekly';
    case Freq.Monthly:
      return 'monthly';
    case Freq.Yearly:
      return 'yearly';
    default:
      return null;
  }
}

/**
 * The next occurrence after `fromMs` that is still in the future, keeping the same local wall-clock time
 * (so 7pm stays 7pm across daylight saving changes).
 */
export function nextOccurrence(fromMs: number, repeat: Repeat, zone: string, now = Date.now()): number {
  const step: Record<string, number> =
    repeat === 'daily'
      ? { days: 1 }
      : repeat === 'weekly'
        ? { weeks: 1 }
        : repeat === 'biweekly'
          ? { weeks: 2 }
          : repeat === 'monthly'
            ? { months: 1 }
            : { years: 1 };
  const start = DateTime.fromMillis(fromMs, { zone });
  let n = 1;
  let next = start.plus(scale(step, n));
  while (next.toMillis() <= now) next = start.plus(scale(step, ++n));
  return next.toMillis();
}

function scale(step: Record<string, number>, n: number) {
  return Object.fromEntries(Object.entries(step).map(([k, v]) => [k, v * n]));
}

export function repeatLabel(repeat: string | null): string {
  return repeat ? ` (${repeat})` : '';
}

/** The local calendar day (YYYY-MM-DD) of an instant, in the server timezone. Skips are stored by this. */
export function localDate(ms: number, zone: string): string {
  return DateTime.fromMillis(ms, { zone }).toFormat('yyyy-MM-dd');
}

/** The instant on `date` at the same local time of day as `timeOfMs`. */
export function atDate(date: string, timeOfMs: number, zone: string): number {
  const t = DateTime.fromMillis(timeOfMs, { zone });
  return DateTime.fromISO(date, { zone }).set({ hour: t.hour, minute: t.minute, second: 0, millisecond: 0 }).toMillis();
}

/** Like nextOccurrence, but jumps over skipped dates. */
export function nextKeptOccurrence(fromMs: number, repeat: Repeat, zone: string, skips: Set<string>, now = Date.now()): number {
  let next = nextOccurrence(fromMs, repeat, zone, now);
  for (let i = 0; i < 400 && skips.has(localDate(next, zone)); i++) next = nextOccurrence(fromMs, repeat, zone, next);
  return next;
}

export interface UpcomingDate {
  date: string;
  startAt: number;
  skipped: boolean;
}

/**
 * The next `count` dates of a repeating event, starting with the one it's on now, skipped ones included and flagged.
 * Also lists skipped dates before the current one that are still in the future (skipping the next date moves the
 * event past it), so they can be brought back.
 */
export function upcomingDates(
  startAt: number,
  repeat: Repeat,
  zone: string,
  skips: Set<string>,
  count = 8,
  now = Date.now(),
): UpcomingDate[] {
  const out: UpcomingDate[] = [];
  const today = localDate(now, zone);
  const current = localDate(startAt, zone);
  for (const d of [...skips].sort()) {
    if (d >= today && d < current) out.push({ date: d, startAt: atDate(d, startAt, zone), skipped: true });
  }
  out.push({ date: current, startAt, skipped: false });
  let at = startAt;
  for (let i = 1; i < count; i++) {
    at = nextOccurrence(startAt, repeat, zone, at);
    const date = localDate(at, zone);
    out.push({ date, startAt: at, skipped: skips.has(date) });
  }
  return out;
}
