import {
  ChannelType,
  type Client,
  type ForumChannel,
  type GuildForumTag,
  type ThreadChannel,
} from 'discord.js';
import type { EventRow } from '../db/schema.js';
import type { EventStore } from '../events/store.js';
import { log } from '../util/log.js';
import { escapeMarkdown } from 'discord.js';
import { forumButtons, forumStarter, forumThreadName, type RenderCtx } from './render.js';

export type ForumTagName = 'open' | 'full' | 'finished' | 'cancelled';
const TAG_NAMES: ForumTagName[] = ['open', 'full', 'finished', 'cancelled'];

/** Which tag an event should wear right now. */
export function forumTagFor(event: EventRow, full: boolean): ForumTagName {
  if (event.status === 'cancelled') return 'cancelled';
  if (event.status === 'finished') return 'finished';
  return full ? 'full' : 'open';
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
      message: { content: forumStarter(this.ctx, event), components: forumButtons(event, this.ctx), allowedMentions: { parse: [] } },
      appliedTags: tag ? [tag] : [],
    });
    const row = this.store.setForumThread(event.id, thread.id);
    await thread.fetchStarterMessage().then((m) => m?.react('✅')).catch(() => undefined);
    for (const r of this.ctx.rsvp.roster(row).going) await this.addMember(thread, r.userId);
    log.info(`Opened forum post for "${event.title}"`);
    return row;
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

  /** Someone left: say so in the post (no ping) and take them out of it, so they stop getting its notifications. */
  left(event: EventRow, userId: string, name: string) {
    if (!event.forumThreadId) return;
    this.enqueue(event.id, async () => {
      const thread = await this.thread(event.forumThreadId!);
      if (!thread) return;
      if (thread.archived) await thread.setArchived(false).catch(() => undefined);
      await thread.send({ content: `👋 **${escapeMarkdown(name)}** left the event.`, allowedMentions: { parse: [] } });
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
      const content = forumStarter(this.ctx, fresh);
      const components = forumButtons(fresh, this.ctx);
      const buttonsChanged = starter ? starter.components.length !== components.length : false;
      if (starter && starter.author.id === this.client.user?.id && (starter.content !== content || buttonsChanged)) {
        await starter.edit({ content, components, allowedMentions: { parse: [] } });
      }
    });
  }

  // ---- internals ----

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

function findTag(tags: GuildForumTag[], name: string) {
  return tags.find((t) => t.name.toLowerCase() === name);
}

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}
