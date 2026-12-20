import { DateTime } from 'luxon';

/** "8pm", "6:30pm" */
function shortClock(dt: DateTime): string {
  const fmt = dt.minute === 0 ? 'ha' : 'h:mma';
  return dt.toFormat(fmt).toLowerCase();
}

/** Board style, e.g. "Fri 1/1 8pm" or "Thu 12/24 6:30pm". */
export function boardDate(ms: number, zone: string): string {
  const dt = DateTime.fromMillis(ms, { zone });
  return `${dt.toFormat('ccc M/d')} ${shortClock(dt)}`;
}

/** Forum post style, e.g. "12/20 10am". */
export function shortDate(ms: number, zone: string): string {
  const dt = DateTime.fromMillis(ms, { zone });
  return `${dt.toFormat('M/d')} ${shortClock(dt)}`;
}

/** Discord timestamp markup, shown in each viewer's own timezone. */
export function discordTs(ms: number, style: 'F' | 'f' | 't' | 'R' = 'F'): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}
