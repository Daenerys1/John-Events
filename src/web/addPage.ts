import { DateTime } from 'luxon';
import type { FeedItem } from '../events/ics.js';

/**
 * The page behind "Add to Apple Calendar". On iPhone and iPad only Safari shows Calendar's "Add event" sheet for an .ics
 * file. Discord's built-in browser shows nothing useful, and other routes offer to *subscribe* to the file as a whole
 * calendar. So the button here opens the file in Safari itself (x-safari-https), with the plain link as a fallback.
 */
export function addPage(o: { item: FeedItem; timezone: string; fileUrl: string; googleUrl: string }): string {
  const when = DateTime.fromMillis(o.item.startAt, { zone: o.timezone }).setLocale('en-US').toFormat("cccc, LLLL d 'at' h:mm a ZZZZ");
  return shell(
    o.item.title,
    `<h1>${esc(o.item.title)}</h1>
<p>🗓️ ${esc(when)}</p>
${o.item.location ? `<p>📍 ${esc(o.item.location)}</p>` : ''}
${o.item.cancelled ? '<p><strong>This event was cancelled.</strong></p>' : ''}
<a class="button primary" id="apple" href="${esc(o.fileUrl)}">Add to Apple Calendar</a>
<a class="button" href="${esc(o.googleUrl)}">Add to Google Calendar</a>
<div id="ios" hidden>
<p class="muted">Tap Open if it asks to switch to Safari, then add the event.</p>
<p class="muted">Nothing happens? Open this page in Safari and <a href="${esc(o.fileUrl)}">use this link</a> instead.</p>
</div>
<script>
// iPads call themselves Macs, but Macs have no touch screen.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 0)) {
  var a = document.getElementById('apple');
  if (/^https:/.test(a.href)) a.href = 'x-safari-' + a.href;
  document.getElementById('ios').hidden = false;
}
</script>`,
  );
}

export function addPageMissing(): string {
  return shell('Event not found', '<h1>Event not found</h1><p>This link doesn’t match an event. Try the button on the event’s post in Discord.</p>');
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function shell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
:root { color-scheme: dark light; --bg: #000; --ink: #f2f2f2; --muted: #a8a8a8; --line: #444; --link: #6a9eff; }
@media (prefers-color-scheme: light) { :root { --bg: #fff; --ink: #111; --muted: #555; --line: #bbb; --link: #0047ac; } }
body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.45 system-ui, -apple-system, sans-serif; }
main { max-width: 440px; margin: 0 auto; padding: 32px 20px; }
h1 { font-size: 26px; line-height: 1.2; margin: 0 0 16px; overflow-wrap: anywhere; }
p { margin: 0 0 8px; overflow-wrap: anywhere; }
a { color: var(--link); }
.button { display: block; margin-top: 12px; padding: 14px; border: 1px solid var(--line); border-radius: 10px; color: var(--ink); text-align: center; text-decoration: none; font-weight: 600; }
.primary { margin-top: 24px; background: #0047ac; border-color: #0047ac; color: #fff; }
.muted { color: var(--muted); font-size: 15px; margin-top: 16px; }
</style>
</head>
<body><main>
${body}
</main></body>
</html>
`;
}
