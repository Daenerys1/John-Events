/**
 * The link to an event's forum post that the bot keeps at the end of the Discord event's description, so people who find
 * it under Discord's Events can get to the thread (user, Dec 30). It only exists on Discord: `toInfo` takes it off again,
 * so our own posts, the edit forms, the website and the "Limit: 10" parsing never see it.
 */

/** Discord's limit for an event description. */
export const DESCRIPTION_MAX = 1000;

const LABEL = '💬 Event thread: ';
// Any thread, not just the event's own: copying an event on Discord copies the original's link too.
const LINE = new RegExp(String.raw`(?:^|\n{1,2})${LABEL}https://discord\.com/channels/\d+/\d+[ \t]*(?=\n|$)`, 'gu');

/** The description as the host wrote it. */
export function withoutThreadLink(description: string): string {
  const own = description.replace(LINE, '');
  return own === description ? description : own.trimStart();
}

/**
 * The description to put on Discord. Left as the host wrote it when it already points to the thread (the old bot's
 * "Chat about it" line) or when the link doesn't fit, since cutting it would lose the host's words.
 */
export function withThreadLink(description: string, guildId: string, threadId: string | null): string {
  const own = withoutThreadLink(description);
  if (!threadId || own.includes(threadId)) return own;
  const line = `${LABEL}https://discord.com/channels/${guildId}/${threadId}`;
  const full = own ? `${own}\n\n${line}` : line;
  return full.length <= DESCRIPTION_MAX ? full : own;
}
