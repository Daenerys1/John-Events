import { MessageFlags, type Client, type TextChannel } from 'discord.js';
import { desc, eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { announcements, type EventRow } from '../db/schema.js';
import { occurrencesIn } from '../events/calendar.js';
import { isOver, type EventStore } from '../events/store.js';
import type { RsvpService } from '../rsvp/service.js';
import { log } from '../util/log.js';
import { announcementCard, ANNOUNCED_PER_MESSAGE, type RenderCtx } from './render.js';
import { ANNOUNCEMENT_INTRO } from './text.js';

const WEEKS = 2;
/** If the bot was down at posting time it still posts up to this much later, then waits for the next one. */
export const ANNOUNCE_GRACE = 3 * 60 * 60_000;

/** Pure: the 2 weeks `now` falls in, from one post to the next. Null before the first one. Same local time across DST. */
export function announceWindow(first: DateTime, now: number): { from: number; to: number } | null {
  if (now < first.toMillis()) return null;
  const at = (n: number) => first.plus({ weeks: WEEKS * n }).toMillis();
  let n = Math.floor(DateTime.fromMillis(now, { zone: first.zone }).diff(first, 'weeks').weeks / WEEKS);
  while (at(n) > now) n--;
  while (at(n + 1) <= now) n++;
  return { from: at(n), to: at(n + 1) };
}

interface Posted {
  id: string;
  eventIds: number[];
}

/**
 * Every 2 weeks: "Hey @everyone …" in the announcements channel, then the #events cards of everything on until the next post.
 * The intro is the only message of the bot that may ping @everyone. The newest post's cards are edited as people sign up.
 */
export class Announcer {
  private handle: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  /** Posts and edits run one at a time. */
  private queue: Promise<void> = Promise.resolve();
  /** What each card message last showed, by message ID (empty after a restart, so each is redrawn once). */
  private readonly shown = new Map<string, string>();

  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly db: Db,
    private readonly store: EventStore,
    private readonly rsvp: RsvpService,
    private readonly ctx: RenderCtx,
  ) {}

  start(intervalMs = 30_000) {
    if (this.handle || !this.config.announcements) return;
    void this.tick();
    this.handle = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.handle) clearInterval(this.handle);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.handle = this.refreshTimer = null;
  }

  tick(now = Date.now()): Promise<void> {
    return this.enqueue('Announcement', () => this.postIfDue(now));
  }

  /** An event changed: redraw the newest announcement soon. */
  refresh(delayMs = 1500) {
    if (!this.config.announcements || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.redraw();
    }, delayMs);
  }

  redraw(): Promise<void> {
    return this.enqueue('Announcement update', () => this.editLatest());
  }

  private enqueue(what: string, job: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(job).catch((e) => log.error(`${what} failed`, e));
    return this.queue;
  }

  private async postIfDue(now: number) {
    const cfg = this.config.announcements;
    const window = cfg && announceWindow(cfg.first, now);
    if (!cfg || !window) return;
    if (this.db.select().from(announcements).where(eq(announcements.slotAt, window.from)).get()) return;
    // Mark first: a failed post is logged, never repeated (it pings everyone).
    this.db.insert(announcements).values({ slotAt: window.from, channelId: cfg.channelId }).run();
    if (now > window.from + ANNOUNCE_GRACE) {
      log.info('Skipped an announcement: the bot was off at posting time');
      return;
    }

    const ids = this.eventIds(window, now);
    if (!ids.length) {
      log.info('Skipped the announcement: no events in the next 2 weeks');
      return;
    }
    const channel = await this.channel(cfg.channelId);
    // The only place where @everyone is allowed to ping. The text is fixed, with nothing typed by members in it.
    await channel.send({ content: ANNOUNCEMENT_INTRO, allowedMentions: { parse: ['everyone'] } });
    const posted: Posted[] = [];
    for (let i = 0; i < ids.length; i += ANNOUNCED_PER_MESSAGE) {
      const eventIds = ids.slice(i, i + ANNOUNCED_PER_MESSAGE);
      const card = this.card(eventIds, window);
      const msg = await channel.send({ components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
      this.shown.set(msg.id, JSON.stringify(card.toJSON()));
      posted.push({ id: msg.id, eventIds });
      this.db.update(announcements).set({ messages: JSON.stringify(posted) }).where(eq(announcements.slotAt, window.from)).run();
    }
    log.info(`Announced ${ids.length} upcoming event(s)`);
  }

  private async editLatest() {
    const cfg = this.config.announcements;
    const row = this.db.select().from(announcements).orderBy(desc(announcements.slotAt)).limit(1).get();
    const window = row && cfg && announceWindow(cfg.first, row.slotAt);
    if (!row || !window) return;
    for (const { id, eventIds } of JSON.parse(row.messages) as Posted[]) {
      const card = this.card(eventIds, window);
      const json = JSON.stringify(card.toJSON());
      if (this.shown.get(id) === json) continue;
      this.shown.set(id, json);
      try {
        const channel = await this.channel(row.channelId);
        await channel.messages.edit(id, { components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
      } catch (e) {
        log.warn(`Couldn't update announcement message ${id}`, e);
      }
    }
  }

  /** Dates in the window that aren't skipped, soonest first. */
  private dates(events: EventRow[], window: { from: number; to: number }) {
    return occurrencesIn(events, window.from, window.to, this.config.timezone, this.store.allSkips()).filter((o) => !o.skipped);
  }

  private eventIds(window: { from: number; to: number }, now: number): number[] {
    const dates = this.dates(this.store.open(), window).filter((o) => o.projected || !isOver(o.event, now));
    return [...new Set(dates.map((o) => o.event.id))];
  }

  private card(eventIds: number[], window: { from: number; to: number }) {
    const entries = eventIds.flatMap((id) => {
      const event = this.rsvp.getEvent(id);
      if (!event) return [];
      const laterDates = this.dates([event], window).filter((o) => o.projected).map((o) => o.startAt);
      return [{ event, laterDates, beforeWindow: event.startAt < window.from }];
    });
    return announcementCard(this.ctx, entries);
  }

  private async channel(id: string): Promise<TextChannel> {
    const ch = await this.client.channels.fetch(id);
    if (!ch?.isTextBased() || ch.isDMBased()) throw new Error(`Channel ${id} is not a server text channel`);
    return ch as TextChannel;
  }
}
