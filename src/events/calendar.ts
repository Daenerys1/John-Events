import { DateTime } from 'luxon';
import type { EventRow } from '../db/schema.js';
import { atDate, localDate, type Repeat } from './recurrence.js';

export interface Occurrence {
  event: EventRow;
  startAt: number;
  endAt: number | null;
  /** A future date of a repeating event (not the one people are signing up for yet). */
  projected: boolean;
  /** A date of a repeating event that was skipped (shown struck through; never in calendar feeds). */
  skipped?: boolean;
}

const STEP: Record<string, Record<string, number>> = {
  daily: { days: 1 },
  weekly: { weeks: 1 },
  biweekly: { weeks: 2 },
  monthly: { months: 1 },
};

/** First and last instant of a "YYYY-MM" month in the server's timezone. Null if the month is malformed. */
export function monthRange(month: string, zone: string): { from: number; to: number } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const start = DateTime.fromObject({ year: Number(m[1]), month: Number(m[2]), day: 1 }, { zone });
  if (!start.isValid) return null;
  return { from: start.toMillis(), to: start.plus({ months: 1 }).toMillis() };
}

/**
 * Everything to draw in one month: each event's own date, plus future dates of repeating events
 * (same local wall-clock time, like the rollover does). Sorted by start.
 */
export function occurrencesIn(
  events: EventRow[],
  from: number,
  to: number,
  zone: string,
  skips: Map<number, Set<string>> = new Map(),
): Occurrence[] {
  const out: Occurrence[] = [];
  for (const e of events) {
    const length = e.endAt != null ? e.endAt - e.startAt : null;
    if (e.startAt >= from && e.startAt < to) out.push({ event: e, startAt: e.startAt, endAt: e.endAt, projected: false });
    const step = e.repeat ? STEP[e.repeat as Repeat] : undefined;
    if (!step || (e.status !== 'scheduled' && e.status !== 'active')) continue;
    const skipped = skips.get(e.id) ?? new Set<string>();
    const current = localDate(e.startAt, zone);
    // Skipped dates before the current one (skipping the next date moves the event past it).
    for (const d of skipped) {
      if (d >= current) continue;
      const at = atDate(d, e.startAt, zone);
      if (at >= from && at < to && at > Date.now() - 86_400_000) {
        out.push({ event: e, startAt: at, endAt: length != null ? at + length : null, projected: true, skipped: true });
      }
    }
    const first = DateTime.fromMillis(e.startAt, { zone });
    for (let n = 1; n < 400; n++) {
      const at = first.plus(Object.fromEntries(Object.entries(step).map(([k, v]) => [k, v * n]))).toMillis();
      if (at >= to) break;
      if (at >= from) {
        const occ: Occurrence = { event: e, startAt: at, endAt: length != null ? at + length : null, projected: true };
        if (skipped.has(localDate(at, zone))) occ.skipped = true;
        out.push(occ);
      }
    }
  }
  return out.sort((a, b) => a.startAt - b.startAt || a.event.id - b.event.id);
}
