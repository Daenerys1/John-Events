import { MessageFlags, type Client, type TextChannel } from 'discord.js';
import type { Config } from '../config.js';
import type { EventRow } from '../db/schema.js';
import { nextKeptOccurrence, type Pattern, type Repeat } from '../events/recurrence.js';
import { endsAt, isLive, type EventStore } from '../events/store.js';
import type { RsvpService } from '../rsvp/service.js';
import { log } from '../util/log.js';
import { liveMessage, MENTIONS_PER_MESSAGE, pastEventLine, reminderMessages, type RenderCtx } from './render.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** "Starts in an hour" goes out from 1h before; skipped if we only notice within 5 min of the start. */
export const HOUR_REMINDER_LEAD = HOUR;
const HOUR_REMINDER_TOO_LATE = 5 * MIN;
/** "Starting now" goes out at the start; skipped if the bot was down for more than 15 min past it. */
const START_REMINDER_GRACE = 15 * MIN;
/** #past-events line (and the recurring reset) this long after the event ends. */
export const ARCHIVE_DELAY = 3 * HOUR;
/** The potluck "bring something" reminder goes out a day before (or right away if the sheet is made later). */
export const POTLUCK_REMINDER_LEAD = 24 * HOUR;

export type TimerAction = 'go-live' | 'end-live' | 'go-live-reminders' | 'end-live-reminders' | 'remind-potluck' | 'remind-hour' | 'skip-hour' | 'remind-start' | 'skip-start' | 'archive';

/** Pure: what's due for this event right now. Unit tested. */
export function dueActions(e: EventRow, now: number): TimerAction[] {
  const live = isLive(e, now);
  const out: TimerAction[] = [];
  if (e.liveMessageId && !live) out.push('end-live');
  if (e.liveReminderMessageId && !live) out.push('end-live-reminders');
  if (e.status !== 'scheduled' && e.status !== 'active') return out;
  if (!e.liveAnnounced && live) out.push('go-live');
  if (e.potluckEnabled && e.potluckSheetUrl && !e.potluckReminderSent && now >= e.startAt - POTLUCK_REMINDER_LEAD && now < e.startAt) {
    out.push('remind-potluck');
  }
  if (!e.reminderHourSent && now >= e.startAt - HOUR_REMINDER_LEAD) {
    out.push(now < e.startAt - HOUR_REMINDER_TOO_LATE ? 'remind-hour' : 'skip-hour');
  }
  if (!e.reminderStartSent && now >= e.startAt) {
    out.push(now < e.startAt + START_REMINDER_GRACE ? 'remind-start' : 'skip-start');
  }
  // After the start reminder, so the card sits under the ping.
  if (!e.liveReminderAnnounced && live) out.push('go-live-reminders');
  if (now >= endsAt(e) + ARCHIVE_DELAY) out.push('archive');
  return out;
}

export interface TimerHooks {
  /** Redraw board, #new-events and forum post. */
  afterChange(event: EventRow): Promise<void>;
  /** Whether the Discord event has its own recurrence rule (then Discord moves the date, not us). */
  discordRecurs(event: EventRow): Promise<boolean>;
  /** The exact dates of Discord's own repeat rule, if it has one. Optional (tests). */
  discordPattern?(event: EventRow): Promise<Pattern | null>;
  /** Move the Discord event to a new time. */
  moveDiscordEvent(event: EventRow, startAt: number, endAt: number | null): Promise<void>;
  /** Post the potluck "bring something" reminder (marks it sent). */
  potluckReminder(event: EventRow): Promise<void>;
  /** Empty the potluck sheet for a recurring event's next occurrence. */
  resetPotluck(event: EventRow): Promise<void>;
}

/**
 * DB-backed scheduler: every 30s it looks at open events and sends whatever is due.
 * State lives on the event row, so a restart picks up where it left off without double-sending.
 */
export class Timers {
  private handle: NodeJS.Timeout | null = null;
  private ticking = false;
  /** What each "happening now" card last showed, by message ID (empty after a restart, so each is redrawn once). */
  private readonly liveShown = new Map<string, string>();

  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly store: EventStore,
    private readonly rsvp: RsvpService,
    private readonly ctx: RenderCtx,
    private readonly hooks: TimerHooks,
  ) {}

  start(intervalMs = 30_000) {
    if (this.handle) return;
    void this.tick();
    this.handle = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.handle) clearInterval(this.handle);
    this.handle = null;
  }

  async tick(now = Date.now()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const e of [...this.store.open(), ...this.store.staleLiveMessages()]) {
        for (const action of dueActions(e, now)) {
          try {
            await this.run(e, action);
          } catch (err) {
            log.error(`Timer ${action} failed for event #${e.id}`, err);
          }
        }
        await this.refreshLive(e.id, now);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async run(e: EventRow, action: TimerAction) {
    switch (action) {
      case 'remind-hour':
      case 'remind-start': {
        const kind = action === 'remind-hour' ? 'hour' : 'start';
        // Mark first: a failed send is logged, never repeated every 30s.
        this.store.markReminder(e.id, kind);
        await this.remind(this.rsvp.getEvent(e.id) ?? e, kind);
        return;
      }
      case 'go-live': {
        // Mark first: a failed post is logged, never retried every 30s.
        let row = this.store.setLive(e.id, { liveAnnounced: true, liveMessageId: null });
        const id = await this.postLive(row, this.config.eventsChannelId, e.liveMessageId);
        if (id) row = this.store.setLive(e.id, { liveMessageId: id });
        await this.hooks.afterChange(row);
        return;
      }
      case 'go-live-reminders': {
        if (!this.config.remindersChannelId) return;
        const row = this.store.setLive(e.id, { liveReminderAnnounced: true, liveReminderMessageId: null });
        const id = await this.postLive(row, this.config.remindersChannelId, e.liveReminderMessageId);
        if (id) this.store.setLive(e.id, { liveReminderMessageId: id });
        return;
      }
      case 'end-live': {
        const row = this.store.setLive(e.id, { liveMessageId: null });
        await this.deleteLive(e, this.config.eventsChannelId, e.liveMessageId!);
        await this.hooks.afterChange(row);
        return;
      }
      case 'end-live-reminders':
        this.store.setLive(e.id, { liveReminderMessageId: null });
        if (this.config.remindersChannelId) await this.deleteLive(e, this.config.remindersChannelId, e.liveReminderMessageId!);
        return;
      case 'remind-potluck':
        await this.hooks.potluckReminder(this.rsvp.getEvent(e.id) ?? e);
        return;
      case 'skip-hour':
        this.store.markReminder(e.id, 'hour');
        log.info(`Skipped late hour reminder for "${e.title}"`);
        return;
      case 'skip-start':
        this.store.markReminder(e.id, 'start');
        log.info(`Skipped late start reminder for "${e.title}"`);
        return;
      case 'archive':
        await this.rollover(this.rsvp.getEvent(e.id) ?? e);
        return;
    }
  }

  /** Posts the "happening now" card (no pings), replacing `oldId` if the time changed mid-event. Returns its ID, or null if it failed. */
  private async postLive(e: EventRow, channelId: string, oldId: string | null): Promise<string | null> {
    if (oldId) await this.deleteLive(e, channelId, oldId);
    try {
      const channel = await this.channel(channelId);
      const msg = await channel.send({
        components: [liveMessage(e)],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      });
      this.liveShown.set(msg.id, JSON.stringify(liveMessage(e).toJSON()));
      return msg.id;
    } catch (err) {
      log.error(`Couldn't post "happening now" for "${e.title}"`, err);
      return null;
    }
  }

  /** Edits the posted cards when something on them changed (forum post linked later, new title, place or end time). */
  private async refreshLive(eventId: number, now: number) {
    const e = this.rsvp.getEvent(eventId);
    if (!e || !isLive(e, now)) return;
    const card = liveMessage(e);
    const shown = JSON.stringify(card.toJSON());
    for (const [channelId, messageId] of [
      [this.config.eventsChannelId, e.liveMessageId],
      [this.config.remindersChannelId, e.liveReminderMessageId],
    ]) {
      if (!channelId || !messageId || this.liveShown.get(messageId) === shown) continue;
      // Mark first: a failed edit is logged, not retried every 30s.
      this.liveShown.set(messageId, shown);
      try {
        const channel = await this.channel(channelId);
        await channel.messages.edit(messageId, {
          components: [card],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        log.warn(`Couldn't update the "happening now" message for "${e.title}"`, err);
      }
    }
  }

  private async deleteLive(e: EventRow, channelId: string, messageId: string) {
    this.liveShown.delete(messageId);
    try {
      const channel = await this.channel(channelId);
      await channel.messages.delete(messageId);
    } catch (err) {
      log.warn(`Couldn't delete the "happening now" message for "${e.title}"`, err);
    }
  }

  /** Posts the reminder and pings everyone Going, by user ID only (never @everyone or roles). */
  private async remind(e: EventRow, kind: 'hour' | 'start') {
    if (!this.config.remindersChannelId) return;
    const channel = await this.channel(this.config.remindersChannelId);
    const ids = this.rsvp.roster(e).going.map((r) => r.userId);
    const messages = reminderMessages(e, kind, ids);
    for (let i = 0; i < messages.length; i++) {
      const chunk = ids.slice(i * MENTIONS_PER_MESSAGE, (i + 1) * MENTIONS_PER_MESSAGE);
      await channel.send({ content: messages[i], allowedMentions: { parse: [], users: chunk } });
    }
    log.info(`Sent ${kind} reminder for "${e.title}" (${ids.length} pinged)`);
  }

  /**
   * End of an occurrence: post the #past-events line, then either finish the event or,
   * for a recurring one, clear everyone but the host and move it to the next date.
   * `discordNext` is set when Discord already moved a recurring event's date.
   */
  async rollover(e: EventRow, discordNext?: { startAt: number; endAt: number | null }) {
    if (e.status !== 'scheduled' && e.status !== 'active') return;

    if (this.config.pastEventsChannelId) {
      try {
        const channel = await this.channel(this.config.pastEventsChannelId);
        await channel.send({ content: pastEventLine(this.ctx, e), allowedMentions: { parse: [] } });
      } catch (err) {
        log.error(`Couldn't post #past-events line for "${e.title}"`, err);
      }
    }

    if (!e.repeat) {
      const done = this.store.setStatus(e.id, 'finished');
      this.store.log(e.id, 'finished', 'auto');
      await this.hooks.afterChange(done);
      return;
    }

    const length = e.endAt != null ? e.endAt - e.startAt : null;
    let startAt: number;
    let endAt: number | null;
    if (discordNext) {
      ({ startAt, endAt } = discordNext);
    } else {
      const pattern = (await this.hooks.discordPattern?.(e)) ?? (e.repeat as Repeat);
      startAt = nextKeptOccurrence(e.startAt, pattern, this.ctx.timezone, this.store.skipsFor(e.id));
      endAt = length != null ? startAt + length : null;
    }

    this.rsvp.resetExceptHost(e);
    const next = this.store.rollTo(e.id, startAt, endAt);
    this.store.log(e.id, `moved to next occurrence (${e.repeat})`, 'auto');
    log.info(`Recurring "${e.title}" reset and moved to ${new Date(startAt).toISOString()}`);
    await this.hooks.resetPotluck(next);

    if (!discordNext && !(await this.hooks.discordRecurs(e))) {
      await this.hooks.moveDiscordEvent(next, startAt, endAt).catch((err) =>
        log.error(`Couldn't move the Discord event for "${e.title}" (bot needs Manage Events)`, err),
      );
    }
    await this.hooks.afterChange(next);
  }

  private async channel(id: string): Promise<TextChannel> {
    const ch = await this.client.channels.fetch(id);
    if (!ch?.isTextBased() || ch.isDMBased()) throw new Error(`Channel ${id} is not a server text channel`);
    return ch as TextChannel;
  }
}
