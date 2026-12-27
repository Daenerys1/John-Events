/** Event descriptions as shown on the site: links are clickable, and the old bot's "Chat about it" line is "Event thread". */

export type Part = { text: string; href?: string };

const URL = String.raw`https?:\/\/[^\s<>]+`;
// "[words](link)", the "Chat about it: link" line (link, channel mention or nothing after it), or a bare link.
const TOKEN = new RegExp(
  [
    String.raw`\[(?<label>[^\]\n]+)\]\(<?(?<labelUrl>https?:\/\/[^\s<>)]+)>?\)`,
    // Only as its own line, so "let's chat about it later" in a sentence is left alone.
    String.raw`(?<=^[^\p{L}\p{N}\n]*)chat about it\b(?:[^\n]{0,40}?(?:\n[ \t]*)?(?:<?(?<chatUrl>${URL})>?|<#\d+>)|[ \t:.!*_]*$)`,
    String.raw`<?(?<url>${URL})>?`,
  ].join('|'),
  'gimu',
);

/** Splits a description into plain text and links. */
export function linkParts(text: string, threadUrl: string | null): Part[] {
  const out: Part[] = [];
  const add = (p: Part) => p.text && out.push(p);
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    const g = m.groups!;
    add({ text: text.slice(at, m.index) });
    at = m.index + m[0].length;
    if (g.label) {
      add({ text: /^\W*chat about it\W*$/i.test(g.label) ? 'Event thread' : g.label, href: g.labelUrl });
      continue;
    }
    const raw = g.chatUrl ?? g.url;
    // Punctuation right after a link belongs to the sentence, not the link.
    const url = raw?.replace(/[.,;:!?'"*)\]]+$/, '');
    if (g.url) add({ text: url!, href: url });
    else add({ text: 'Event thread', href: url ?? threadUrl ?? undefined });
    if (raw) add({ text: raw.slice(url!.length) });
  }
  add({ text: text.slice(at) });
  return out;
}

export function RichText({ text, threadUrl }: { text: string; threadUrl: string | null }) {
  return (
    <>
      {linkParts(text, threadUrl).map((p, i) =>
        p.href ? (
          <a key={i} href={p.href} target="_blank" rel="noreferrer">
            {p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </>
  );
}
