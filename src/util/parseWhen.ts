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
