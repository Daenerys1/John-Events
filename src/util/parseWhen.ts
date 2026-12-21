import { DateTime } from 'luxon';

/**
 * Parses the casual date/time people type, in the server's timezone (Events.txt: "like 07/11 8pm").
 * Accepts "7/11 8pm", "07/11 8:30 pm", "7/11/2027 20:00", "12/24 6:30pm", or just a time ("9pm") to keep
 * the current date. A date without a year means the next time that date comes around.
 * Returns epoch ms, or null if it can't make sense of it.
 */
export function parseWhen(input: string, zone: string, current?: number, now = Date.now()): number | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, ' ');
  const m = /^(?:(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?)?\s*(?:at\s*)?(?:(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?)?$/.exec(text);
  if (!m || (!m[1] && !m[4])) return null;
  const [, mo, d, y, h, min, ap] = m;

  const base = DateTime.fromMillis(current ?? now, { zone });
  let hour = h != null ? Number(h) : base.hour;
  const minute = h != null ? Number(min ?? 0) : base.minute;
  if (h != null && ap) {
    if (hour < 1 || hour > 12) return null;
    const pm = ap.startsWith('p');
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (h != null && hour > 23) return null;
  if (minute > 59) return null;

  let dt: DateTime;
  if (mo) {
    const year = y ? (y.length === 2 ? 2000 + Number(y) : Number(y)) : DateTime.fromMillis(now, { zone }).year;
    dt = DateTime.fromObject({ year, month: Number(mo), day: Number(d), hour, minute }, { zone });
    if (!dt.isValid) return null;
    if (!y && dt.toMillis() < now - 24 * 3_600_000) dt = dt.plus({ years: 1 });
  } else {
    dt = base.set({ hour, minute, second: 0, millisecond: 0 });
  }
  return dt.isValid ? dt.toMillis() : null;
}

/** How long an event lasts when nobody says. */
export const DEFAULT_LENGTH_HOURS = 3;

export interface WhenRange {
  startAt: number;
  /** Undefined when they didn't give an end (keep the current length, or the default for a new event). */
  endAt?: number;
}

/**
 * A start plus an optional end, as typed in the When box:
 *   "7/11 8pm", "7/11 8pm-11pm", "7/11 8pm to 11:30pm", "7/11 8-11pm", "7/11 8pm for 4h", "12/31 9pm - 1/1 2am".
 * An end time earlier than the start means the next day. Null if it can't be read or the end isn't after the start.
 */
export function parseWhenRange(input: string, zone: string, current?: number, now = Date.now()): WhenRange | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, ' ');

  const forM = /^(.*?)\s+for\s+(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)$/.exec(text);
  if (forM) {
    const startAt = parseWhen(forM[1], zone, current, now);
    if (startAt == null) return null;
    const n = Number(forM[2]);
    const ms = forM[3].startsWith('h') ? n * 3_600_000 : n * 60_000;
    if (!(ms > 0)) return null;
    return { startAt, endAt: startAt + Math.round(ms) };
  }

  const parts = text.split(/\s*(?:-|–|—|\bto\b|\buntil\b|\btill\b|\btil\b)\s*/);
  // A date like 7-11 uses "-" too: only treat it as a range when both sides read on their own.
  if (parts.length === 2 && parts[1]) {
    let [startText, endText] = parts;
    const endAp = /(am|pm|a|p)$/.exec(endText)?.[1];
    // "8-11pm": the start borrows the end's am/pm.
    if (endAp && /\d$/.test(startText) && !/:\d{2}$/.test(startText.split(' ').at(-1) ?? '')) {
      const h = Number(/(\d{1,2})$/.exec(startText)?.[1]);
      if (h >= 1 && h <= 12) startText = `${startText}${endAp}`;
    } else if (endAp && /\d:\d{2}$/.test(startText)) {
      startText = `${startText}${endAp}`;
    }
    const startAt = parseWhen(startText, zone, current, now);
    if (startAt != null) {
      let endAt = parseWhen(endText, zone, startAt, now);
      const endHasDate = /\d{1,2}[/-]\d{1,2}/.test(endText);
      if (endAt != null && endHasDate && endAt <= startAt) endAt = DateTime.fromMillis(endAt, { zone }).plus({ years: 1 }).toMillis();
      if (endAt != null && !endHasDate) {
        const plainHour = !endAp && /^\d{1,2}(?::\d{2})?$/.test(endText);
        if (endAt <= startAt && plainHour) endAt += 12 * 3_600_000; // "8pm-11" → 11pm
        if (endAt <= startAt) endAt = DateTime.fromMillis(endAt, { zone }).plus({ days: 1 }).toMillis();
      }
      if (endAt != null && endAt > startAt) return { startAt, endAt };
      if (endAt != null) return null; // read fine, but the end isn't after the start
    }
  }

  const startAt = parseWhen(text, zone, current, now);
  return startAt == null ? null : { startAt };
}

/** The When box's text for an event, e.g. "7/11 8pm-11pm" (or "12/31 9pm-1/1 2am" across midnight). */
export function formatWhenRange(startAt: number, endAt: number | null, zone: string): string {
  const s = DateTime.fromMillis(startAt, { zone });
  const clock = (dt: DateTime) => dt.toFormat(dt.minute === 0 ? 'ha' : 'h:mma').toLowerCase();
  const start = `${s.toFormat('M/d')} ${clock(s)}`;
  if (endAt == null) return start;
  const e = DateTime.fromMillis(endAt, { zone });
  return e.hasSame(s, 'day') ? `${start}-${clock(e)}` : `${start}-${e.toFormat('M/d')} ${clock(e)}`;
}
