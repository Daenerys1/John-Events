/**
 * iCalendar (.ics) feeds, the format Google Calendar, Apple Calendar and Outlook subscribe to.
 * Times are written in UTC (…Z), so no timezone block is needed; the wall-clock maths already happened upstream.
 */

export interface FeedItem {
  /** Stable per occurrence, so calendar apps update an entry instead of duplicating it. */
  uid: string;
  startAt: number;
  endAt: number | null;
  title: string;
  description: string;
  location: string;
  url: string | null;
  cancelled: boolean;
}

/** Events without an end time show as this long in calendars. */
export const DEFAULT_LENGTH_MS = 2 * 3_600_000;

export function icsDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** Escapes a TEXT value (RFC 5545 §3.3.11). */
export function icsText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Folds a content line at 75 octets without splitting a UTF-8 character (RFC 5545 §3.1). */
export function fold(line: string): string {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/** A subscribable feed: has a name and asks apps to re-fetch it. */
export function buildIcs(calendarName: string, items: FeedItem[], now = Date.now()): string {
  return calendar(items, now, [
    `X-WR-CALNAME:${icsText(calendarName)}`,
    // Hints for how often to re-fetch. Google ignores them and refreshes on its own schedule (hours).
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
  ]);
}

/** One event to add once. Without the feed lines, so nothing in it asks to be subscribed to. */
export function buildEventIcs(item: FeedItem, now = Date.now()): string {
  return calendar([item], now, []);
}

function calendar(items: FeedItem[], now: number, feedLines: string[]): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//John-Events//Event bot//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...feedLines,
  ];
  for (const it of items) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${it.uid}`,
      `DTSTAMP:${icsDate(now)}`,
      `DTSTART:${icsDate(it.startAt)}`,
      `DTEND:${icsDate(it.endAt ?? it.startAt + DEFAULT_LENGTH_MS)}`,
      `SUMMARY:${icsText(it.title)}`,
    );
    if (it.location) lines.push(`LOCATION:${icsText(it.location)}`);
    if (it.description) lines.push(`DESCRIPTION:${icsText(it.description)}`);
    if (it.url) lines.push(`URL:${it.url}`);
    lines.push(`STATUS:${it.cancelled ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** "Add to Google Calendar" link for one date (opens Google's new-event page, prefilled). Kept under 512 chars for Discord. */
export function googleAddLink(it: Omit<FeedItem, 'uid' | 'cancelled'>): string {
  const base = 'https://calendar.google.com/calendar/render?action=TEMPLATE';
  const params = (details: string, short = false) =>
    new URLSearchParams({
      text: short ? it.title.slice(0, 40) : it.title,
      dates: `${icsDate(it.startAt)}/${icsDate(it.endAt ?? it.startAt + DEFAULT_LENGTH_MS)}`,
      details,
      location: short ? it.location.slice(0, 40) : it.location,
    }).toString();
  let details = [it.description, it.url].filter(Boolean).join('\n\n');
  let url = `${base}&${params(details)}`;
  while (url.length > 512 && details.length > 0) {
    details = details.slice(0, Math.max(0, details.length - Math.ceil((url.length - 512) / 2) - 10));
    url = `${base}&${params(details)}`;
  }
  if (url.length > 512) url = `${base}&${params('', true)}`;
  return url;
}
