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
