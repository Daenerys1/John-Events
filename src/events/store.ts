import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { eventLog, events, type EventRow, type EventStatus } from '../db/schema.js';
import { parseCap } from './cap.js';

/** The fields we copy from a Discord scheduled event. */
export interface ScheduledEventInfo {
  discordEventId: string;
  guildId: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number | null;
  hostId: string;
  status: EventStatus;
}

export class EventStore {
  constructor(private readonly db: Db) {}

  count(): number {
    return this.db.select({ id: events.id }).from(events).all().length;
  }

  /** Scheduled or live events, soonest first. */
  upcoming(): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(inArray(events.status, ['scheduled', 'active']))
      .orderBy(asc(events.startAt))
      .all();
  }

  /** Inserts a new event. The cap comes from the description (see parseCap). */
  create(info: ScheduledEventInfo): EventRow {
    const row = this.db
      .insert(events)
      .values({ ...info, cap: parseCap(info.description) })
      .returning()
      .get();
    this.db
      .insert(eventLog)
      .values({ eventId: row.id, at: Date.now(), actorId: info.hostId, action: 'created the event', via: 'discord' })
      .run();
    return row;
  }

  /**
   * Copies edits made on the Discord event. The cap is only re-read when the description
   * changed, so a cap set elsewhere later (settings site) isn't clobbered by unrelated edits.
   */
  update(existing: EventRow, info: ScheduledEventInfo): { row: EventRow; capChanged: boolean } {
    const descChanged = existing.description !== info.description;
    const cap = descChanged ? parseCap(info.description) : existing.cap;
    const row = this.db
      .update(events)
      .set({
        title: info.title,
        description: info.description,
        location: info.location,
        startAt: info.startAt,
        endAt: info.endAt,
        status: info.status,
        cap,
      })
      .where(eq(events.id, existing.id))
      .returning()
      .get();
    return { row, capChanged: cap !== existing.cap };
  }

  setStatus(id: number, status: EventStatus): EventRow {
    return this.db.update(events).set({ status }).where(eq(events.id, id)).returning().get();
  }

  setForumThread(id: number, threadId: string): EventRow {
    return this.db.update(events).set({ forumThreadId: threadId }).where(eq(events.id, id)).returning().get();
  }

  setNewEventsMessage(id: number, messageId: string) {
    this.db.update(events).set({ newEventsMessageId: messageId }).where(eq(events.id, id)).run();
  }
}
