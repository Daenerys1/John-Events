/**
 * The old Event-Manager bot added its own lines under what the host wrote in the Discord event:
 *
 *   — Sign up with **Interested** here, or **Join** in <#channel>. 6 persons so far.
 *   :kermit_sip: Viewer 0
 *
 * Its counts are frozen, so we don't show them. The first line is what marks them as the old bot's; the role counts only
 * go when they sit directly under it. Anything else (the "Chat about it" link, the host's own text) stays.
 */
const SIGNUP_LINE = /^\s*[—–-]+\s*Sign up with \**Interested\** here\b/i;
const ROLE_COUNT = /^\s*\S.{0,80}\s\d+(?:\s*\/\s*\d+)?\s*$/u;

/** A description as the website shows it (user, Dec 26: hide these there only). Discord, our posts and the edit forms keep the original. */
export function cleanAbout(description: string | null | undefined): string {
  if (!description) return '';
  const lines = description.split('\n');
  const at = lines.findIndex((l) => SIGNUP_LINE.test(l));
  if (at < 0) return description;
  let end = at + 1;
  while (end < lines.length && ROLE_COUNT.test(lines[end]) && !/https?:|<#|chat about it/i.test(lines[end])) end++;
  const before = lines.slice(0, at).join('\n').trimEnd();
  const after = lines.slice(end).join('\n').trim();
  return [before, after].filter(Boolean).join('\n\n');
}
