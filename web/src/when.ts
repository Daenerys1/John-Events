const HOUR = 3_600_000;

/** An event's time split into short lines: "Sat, Jan 9, 2027", "8 PM – 2 AM PST", "Ends the next day, Sun, Jan 10". */
export function whenLines(startAt: number, endAt: number | null, tz: string): { day: string; time: string; ends: string | null } {
  const part = (ms: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...o }).format(ms);
  const day = (ms: number, year?: boolean) => part(ms, { weekday: 'short', month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) });
  // Newer browsers put a narrow no-break space before AM/PM.
  const time = (ms: number) => part(ms, { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s/g, ' ');
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(startAt).find((p) => p.type === 'timeZoneName')?.value ?? '';

  const lines = { day: day(startAt, true), time: `${time(startAt)}${endAt ? ` – ${time(endAt)}` : ''} ${zone}`.trim(), ends: null as string | null };
  if (!endAt || day(startAt, true) === day(endAt, true)) return lines;
  // Midnight belongs to the night before; "ends the next day" would sound like a day too long.
  if (endAt - startAt < 24 * HOUR && time(endAt) === '12 AM') return { ...lines, time: `${time(startAt)} – midnight ${zone}`.trim() };
  if (endAt - startAt < 24 * HOUR) return { ...lines, ends: `Ends the next day, ${day(endAt)}` };
  // Several days: a bare "8 PM – 2 PM" would read as one afternoon.
  return { ...lines, time: `Starts ${time(startAt)} ${zone}`.trim(), ends: `Ends ${day(endAt)}, ${time(endAt)}` };
}
