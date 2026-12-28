import {
  ChannelType,
  MessageFlags,
  type Client,
  type ForumChannel,
  type GuildForumTag,
  type Message,
  type ThreadChannel,
} from 'discord.js';
import type { EventRow } from '../db/schema.js';
import type { EventStore } from '../events/store.js';
import { log } from '../util/log.js';
import { escapeMarkdown } from 'discord.js';
import { shortDate } from '../util/time.js';
import { OLD_POST_INTRO } from './text.js';
import { PHOTO_BASE } from '../events/photo.js';
import { forumButtons, forumStarter, forumThreadName, photoEmbeds, type RenderCtx } from './render.js';

export type ForumTagName = 'open' | 'full' | 'finished' | 'cancelled';
const TAG_NAMES: ForumTagName[] = ['open', 'full', 'finished', 'cancelled'];

/** Which tag an event should wear right now. */
export function forumTagFor(event: EventRow, full: boolean): ForumTagName {
  if (event.status === 'cancelled') return 'cancelled';
  if (event.status === 'finished') return 'finished';
  return full ? 'full' : 'open';
}

/** Same post name, ignoring "[Full]", "[7/15]", case and look-alike characters. */
function nameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\uFE0F/g, '')
    .replace(/^\s*\[full\]\s*/i, '')
    .replace(/\s*\[\d+\/\d+\]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Which existing post belongs to this event, going by its name: "Title — 1/15 6pm", or failing that (its date moved)
 * the only post with that title. Null when nothing or more than one fits.
 */
export function findPost<T extends { name: string }>(event: EventRow, posts: T[], timezone: string): T | null {
  const title = nameKey(event.title);
  const exact = posts.filter((p) => nameKey(p.name) === `${title} — ${shortDate(event.startAt, timezone)}`);
  const hits = exact.length ? exact : posts.filter((p) => nameKey(p.name).replace(/ — \d+\/\d+ [\d:]+[ap]m$/, '') === title);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * One #event-forum post per event. Discord only allows ~2 thread renames per 10 minutes,
 * so syncs run in the background, one at a time per event, and only edit what actually changed.
 */
export class Forum {
  private tags = new Map<ForumTagName, string>();
  private queues = new Map<number, Promise<void>>();

  constructor(
    private readonly client: Client,
    private readonly store: EventStore,
    private readonly ctx: RenderCtx,
    private readonly channelId: string | undefined,
  ) {}

  get enabled() {
    return !!this.channelId;
  }

  /** Makes sure the forum has the four status tags. Creating them needs Manage Channels. */
  async init() {
    if (!this.channelId) {
      log.warn('FORUM_CHANNEL_ID is not set in .env, so forum posts are OFF. Add it and restart.');
      return;
    }
    const forum = await this.forum();
    const missing = TAG_NAMES.filter((n) => !findTag(forum.availableTags, n));
    if (missing.length) {
      try {
        await forum.setAvailableTags([
          ...forum.availableTags,
          ...missing.map((name) => ({ name, moderated: true })),
        ]);
        log.info(`Created forum tags: ${missing.join(', ')}`);
      } catch (e) {
        log.warn(`Couldn't create forum tags ${missing.join(', ')} (bot needs Manage Channels on the forum)`, e);
      }
    }
    const fresh = await this.forum();
    for (const n of TAG_NAMES) {
      const t = findTag(fresh.availableTags, n);
      if (t) this.tags.set(n, t.id);
    }
  }

  /** Opens the post for a new event and adds everyone already Going. */
  async create(event: EventRow): Promise<EventRow> {
    if (!this.channelId || event.forumThreadId) return event;
    const forum = await this.forum();
    const full = this.ctx.rsvp.isFull(event);
    const tag = this.tags.get(forumTagFor(event, full));
    const thread = await forum.threads.create({
      name: forumThreadName(event, full, this.ctx.timezone),
      message: {
        content: forumStarter(this.ctx, event),
        embeds: photoEmbeds(event),
        components: forumButtons(event, this.ctx),
        allowedMentions: { parse: [] },
      },
      appliedTags: tag ? [tag] : [],
    });
    const row = this.store.setForumThread(event.id, thread.id);
    await thread.fetchStarterMessage().then((m) => m?.react('✅')).catch(() => undefined);
    for (const r of this.ctx.rsvp.roster(row).going) await this.addMember(thread, r.userId);
    log.info(`Opened forum post for "${event.title}"`);
    return row;
  }

  /**
   * Ties events that came from the old event bot to the posts it made for them, found by name. Adds nobody and posts
   * nothing. From then on they're used like our own posts (link, name, tag, people), except the first message, which
   * belongs to the old bot and can't be edited.
   */
  async adoptOldPosts(rows: EventRow[]) {
    if (!this.channelId || rows.length === 0) return;
    const forum = await this.forum();
    const active = await forum.threads.fetchActive();
    const archived = await forum.threads.fetchArchived({ limit: 100 });
    const used = new Set(this.store.open().map((e) => e.forumThreadId));
    const bots = new Map<string, boolean>();
    const posts: ThreadChannel[] = [];
    for (const t of new Map([...archived.threads, ...active.threads]).values()) {
      if (!t.ownerId || t.ownerId === this.client.user?.id || used.has(t.id)) continue;
      // Members can make posts here too: only a bot's count.
      if (!bots.has(t.ownerId)) bots.set(t.ownerId, await this.client.users.fetch(t.ownerId).then((u) => u.bot, () => false));
      if (bots.get(t.ownerId)) posts.push(t);
    }
    for (const row of rows) {
      const post = findPost(row, posts, this.ctx.timezone);
      if (post) this.store.setForumThread(row.id, post.id);
      log.info(post ? `Linked "${row.title}" to its old forum post` : `No old forum post found for "${row.title}"`);
    }
  }

  /** Adds people to the event's post (Going only, never Maybe). Safe to repeat. */
  addGoing(event: EventRow, userIds: string[]) {
    if (!event.forumThreadId || userIds.length === 0) return;
    this.enqueue(event.id, async () => {
      const thread = await this.thread(event.forumThreadId!);
      if (!thread) return;
      for (const id of userIds) await this.addMember(thread, id);
    });
  }

  /**
   * Someone left: take them out of the post, so they stop getting its notifications. No "left" message of our own:
   * Discord already shows "Event Manager removed X from the thread", and that's enough (user, Dec 21).
   */
  left(event: EventRow, userId: string) {
    if (!event.forumThreadId) return;
    this.enqueue(event.id, async () => {
      const thread = await this.thread(event.forumThreadId!);
      if (!thread) return;
      if (thread.archived) await thread.setArchived(false).catch(() => undefined);
      await thread.members.remove(userId).catch((e) => log.warn(`Couldn't remove ${userId} from forum post ${thread.id}`, e));
    });
  }

  /** Brings the name, tag and starter message in line with the event. */
  sync(event: EventRow) {
    if (!event.forumThreadId) return;
    this.enqueue(event.id, async () => {
      const fresh = this.ctx.rsvp.getEvent(event.id) ?? event;
      const thread = await this.thread(fresh.forumThreadId!);
      if (!thread) return;
      const full = this.ctx.rsvp.isFull(fresh);
      const name = forumThreadName(fresh, full, this.ctx.timezone);
      const tag = this.tags.get(forumTagFor(fresh, full));
      const ours = new Set(this.tags.values());
      // Keep any tags people added by hand, swap only our status tag.
      const applied = [...thread.appliedTags.filter((t) => !ours.has(t)), ...(tag ? [tag] : [])];

      const edits: { name?: string; appliedTags?: string[]; archived?: boolean } = {};
      if (thread.name !== name) edits.name = name;
      if (!sameSet(thread.appliedTags, applied)) edits.appliedTags = applied;
      if (thread.archived && (edits.name || edits.appliedTags)) edits.archived = false;
      if (Object.keys(edits).length) await thread.edit(edits);

      const starter = await thread.fetchStarterMessage().catch(() => null);
      const components = forumButtons(fresh, this.ctx);
      if (starter && starter.author.id !== this.client.user?.id) {
        await this.syncOldPost(thread, fresh, components);
        return;
      }
      if (starter) await this.redraw(thread, starter, forumStarter(this.ctx, fresh), fresh, components);
    });
  }

  // ---- internals ----

  /**
   * A post the old bot made: its first message is out of reach, so we keep our own roster with working buttons and pin
   * it. Posted once, silently, and only for events that haven't started (a repeating one gets it at its next date).
   * If someone deletes it, it stays gone.
   */
  private async syncOldPost(thread: ThreadChannel, event: EventRow, components: ReturnType<typeof forumButtons>) {
    const content = forumStarter(this.ctx, event, OLD_POST_INTRO);
    if (event.forumRosterMessageId) {
      const msg = await thread.messages.fetch(event.forumRosterMessageId).catch(() => null);
      if (msg) await this.redraw(thread, msg, content, event, components);
      return;
    }
    if (event.status !== 'scheduled' || event.startAt <= Date.now()) return;
    if (thread.archived) await thread.setArchived(false);
    const msg = await thread.send({ content, embeds: photoEmbeds(event), components, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications });
    this.store.setForumRoster(event.id, msg.id);
    await msg.pin().catch((e) => log.warn(`Couldn't pin the roster in forum post ${thread.id} (bot needs Pin Messages)`, e));
    log.info(`Posted the roster in the old forum post for "${event.title}"`);
  }

  private async redraw(thread: ThreadChannel, msg: Message, content: string, event: EventRow, components: ReturnType<typeof forumButtons>) {
    const embeds = photoEmbeds(event);
    // Discord adds embeds of its own for links in the text, so only look for our photo.
    const photo = embeds[0]?.data.image?.url;
    const shown = (msg.embeds ?? []).map((e) => e.data.image?.url).find((u) => u?.startsWith(PHOTO_BASE));
    if (msg.content === content && shown === photo && buttonLooks(msg.components) === buttonLooks(components)) return;
    if (thread.archived) await thread.setArchived(false); // messages in an archived post can't be edited
    await msg.edit({ content, embeds, components, allowedMentions: { parse: [] } });
  }

  private enqueue(eventId: number, job: () => Promise<void>) {
    const prev = this.queues.get(eventId) ?? Promise.resolve();
    const next = prev
      .then(job)
      .catch((e) => log.warn(`Forum update for event #${eventId} failed`, e))
      .finally(() => {
        if (this.queues.get(eventId) === next) this.queues.delete(eventId);
      });
    this.queues.set(eventId, next);
  }

  /** Waits for queued forum work (tests and shutdown). */
  async idle() {
    await Promise.all(this.queues.values());
  }

  private async addMember(thread: ThreadChannel, userId: string) {
    try {
      await thread.members.add(userId);
    } catch (e) {
      log.warn(`Couldn't add ${userId} to forum post ${thread.id}`, e);
    }
  }

  private async forum(): Promise<ForumChannel> {
    const ch = await this.client.channels.fetch(this.channelId!);
    if (ch?.type !== ChannelType.GuildForum) throw new Error(`FORUM_CHANNEL_ID ${this.channelId} is not a forum channel`);
    return ch;
  }

  private async thread(id: string): Promise<ThreadChannel | null> {
    try {
      const ch = await this.client.channels.fetch(id);
      return ch?.isThread() ? ch : null;
    } catch {
      return null; // deleted by someone
    }
  }
}

/**
 * What the rows of buttons and menus say, their color and which page they link to, to spot a post drawn by an older version of the
 * bot or before the website's address changed. Query strings are left out in case Discord rewrites them.
 */
export function buttonLooks(rows: readonly unknown[]): string {
  const plain = JSON.parse(JSON.stringify(rows)) as { components?: { label?: string; placeholder?: string; style?: number; url?: string }[] }[];
  return JSON.stringify(plain.map((r) => (r.components ?? []).map((c) => [c.label ?? c.placeholder ?? '', c.style ?? 0, c.url?.split('?')[0] ?? ''])));
}

function findTag(tags: GuildForumTag[], name: string) {
  return tags.find((t) => t.name.toLowerCase() === name);
}

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}
