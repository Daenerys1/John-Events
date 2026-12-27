import { and, asc, desc, eq, gte, inArray, isNotNull, lt, notInArray, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { eventLog, events, eventSkips, type EventRow, type EventStatus } from '../db/schema.js';
import { parseCap } from './cap.js';

/** `hostId` of an event nobody hosts yet, e.g. one another bot created on Discord. A mod can set the host. */
export const NO_HOST = '';

/** The fields we copy from a Discord scheduled event. */
export interface ScheduledEventInfo {
  discordEventId: string;
  guildId: string;
  title: string;
  description: string;
  location: string;
  /** Cover image. undefined = not known, keep ours. */
  imageHash?: string | null;
  startAt: number;
  endAt: number | null;
  hostId: string;
  status: EventStatus;
  /** From Discord's own recurring-event rule. undefined = Discord has none, keep ours. */
  repeat?: string | null;
}

/** Events with no end time count as over this long after they start. */
export const DEFAULT_LENGTH_MS = 3 * 60 * 60 * 1000;

/** When the event is (or was) over. */
export function endsAt(e: Pick<EventRow, 'startAt' | 'endAt'>): number {
  return e.endAt ?? e.startAt + DEFAULT_LENGTH_MS;
}

/** On right now: started on Discord, or inside its start–end window (and not cancelled/finished). */
export function isLive(e: Pick<EventRow, 'startAt' | 'endAt' | 'status'>, now = Date.now()): boolean {
  if (e.status !== 'scheduled' && e.status !== 'active') return false;
  if (endsAt(e) <= now) return false;
  return e.status === 'active' || e.startAt <= now;
}

/** Past its end time, or marked finished/cancelled. */
export function isOver(e: Pick<EventRow, 'startAt' | 'endAt' | 'status'>, now = Date.now()): boolean {
  return e.status === 'finished' || e.status === 'cancelled' || endsAt(e) <= now;
}

export class EventStore {
  constructor(private readonly db: Db) {}

  count(): number {
    return this.db.select({ id: events.id }).from(events).all().length;
  }

  /** Not cancelled or finished, regardless of time. */
  open(): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(inArray(events.status, ['scheduled', 'active']))
      .orderBy(asc(events.startAt))
      .all();
  }

  /** For the calendar: events starting in [from, to), plus open repeating events that started before (their future dates). */
  forCalendar(from: number, to: number): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(
        or(
          and(gte(events.startAt, from), lt(events.startAt, to)),
          and(lt(events.startAt, to), isNotNull(events.repeat), inArray(events.status, ['scheduled', 'active'])),
        ),
      )
      .orderBy(asc(events.startAt))
      .all();
  }

  /**
   * What the board shows: open events that haven't ended yet, soonest first.
   * (Discord leaves un-started events as "scheduled" after their time passes, so status alone isn't enough.)
   */
  upcoming(now = Date.now()): EventRow[] {
    return this.open().filter((e) => !isOver(e, now));
  }

  /** Inserts a new event. The cap comes from the description (see parseCap). */
  create(info: ScheduledEventInfo, opts: { quiet?: boolean } = {}): EventRow {
    const row = this.db
      .insert(events)
      .values({ ...info, repeat: info.repeat ?? null, cap: parseCap(info.description), quietImport: !!opts.quiet })
      .returning()
      .get();
    this.db
      .insert(eventLog)
      .values({ eventId: row.id, at: Date.now(), actorId: info.hostId || null, action: 'created the event', via: 'discord' })
      .run();
    return row;
  }

  /**
   * Copies edits made on the Discord event. The cap is only re-read when the description
   * changed, so a cap set elsewhere later (settings site) isn't clobbered by unrelated edits.
   */
  update(existing: EventRow, info: ScheduledEventInfo): { row: EventRow; capChanged: boolean } {
    const descChanged = existing.description !== info.description;
    // A new description only sets the cap if it names one, so a cap set on the website survives Discord-side edits.
    const cap = descChanged ? (parseCap(info.description) ?? existing.cap) : existing.cap;
    // Discord leaves un-started events "scheduled" after they pass. Don't let that undo our "finished".
    const status =
      (existing.status === 'finished' || existing.status === 'cancelled') && info.status === 'scheduled' && isOver(info)
        ? existing.status
        : info.status;
    // A moved start time means a fresh occurrence: reminders go out again.
    const moved = info.startAt !== existing.startAt;
    const row = this.db
      .update(events)
      .set({
        title: info.title,
        description: info.description,
        location: info.location,
        imageHash: info.imageHash === undefined ? existing.imageHash : info.imageHash,
        startAt: info.startAt,
        endAt: info.endAt,
        status,
        cap,
        repeat: info.repeat === undefined ? existing.repeat : info.repeat,
        ...(moved ? { reminderHourSent: false, reminderStartSent: false, liveReminderAnnounced: false } : {}),
      })
      .where(eq(events.id, existing.id))
      .returning()
      .get();
    return { row, capChanged: cap !== existing.cap };
  }

  setStatus(id: number, status: EventStatus): EventRow {
    return this.db.update(events).set({ status }).where(eq(events.id, id)).returning().get();
  }

  setHost(id: number, hostId: string): EventRow {
    return this.db.update(events).set({ hostId }).where(eq(events.id, id)).returning().get();
  }

  setImage(id: number, imageHash: string | null): EventRow {
    return this.db.update(events).set({ imageHash }).where(eq(events.id, id)).returning().get();
  }

  setSignupsOpen(id: number, open: boolean): EventRow {
    return this.db.update(events).set({ signupsOpen: open }).where(eq(events.id, id)).returning().get();
  }

  setAllowedRoles(id: number, allowedRoles: string): EventRow {
    return this.db.update(events).set({ allowedRoles }).where(eq(events.id, id)).returning().get();
  }

  setFlag(id: number, key: 'notifyHost' | 'rolesEnabled' | 'potluckEnabled', value: boolean): EventRow {
    return this.db.update(events).set({ [key]: value }).where(eq(events.id, id)).returning().get();
  }

    setRepeat(id: number, repeat: string | null): EventRow {
    return this.db.update(events).set({ repeat }).where(eq(events.id, id)).returning().get();
  }

  /** Edits from the #event-management Edit form. A new start time re-arms reminders. */
  applyEdit(
    existing: EventRow,
    edit: { title: string; description: string; location: string; startAt: number; endAt: number | null; cap: number | null },
  ): EventRow {
    const moved = edit.startAt !== existing.startAt;
    return this.db
      .update(events)
      .set({ ...edit, ...(moved ? { reminderHourSent: false, reminderStartSent: false, liveReminderAnnounced: false } : {}) })
      .where(eq(events.id, existing.id))
      .returning()
      .get();
  }

  setPotluck(id: number, change: Partial<Pick<EventRow, 'potluckSheetId' | 'potluckSheetUrl' | 'potluckMessageId' | 'potluckReminderSent'>>): EventRow {
    return this.db.update(events).set(change).where(eq(events.id, id)).returning().get();
  }

  setPotluckItems(id: number, json: string | null): EventRow {
    return this.db.update(events).set({ potluckItems: json }).where(eq(events.id, id)).returning().get();
  }

  setConfirm(id: number, change: Pick<EventRow, 'confirmChannelId' | 'confirmMessageId' | 'confirmAskedAt'>): EventRow {
    return this.db.update(events).set(change).where(eq(events.id, id)).returning().get();
  }

  setLive(id: number, change: Partial<Pick<EventRow, 'liveMessageId' | 'liveReminderAnnounced' | 'liveReminderMessageId'>>): EventRow {
    return this.db.update(events).set(change).where(eq(events.id, id)).returning().get();
  }

  /** Finished/cancelled events with a "happening now" message still up. */
  staleLiveMessages(): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(and(or(isNotNull(events.liveMessageId), isNotNull(events.liveReminderMessageId)), notInArray(events.status, ['scheduled', 'active'])))
      .all();
  }

  markReminder(id: number, kind: 'hour' | 'start') {
    this.db
      .update(events)
      .set(kind === 'hour' ? { reminderHourSent: true } : { reminderStartSent: true })
      .where(eq(events.id, id))
      .run();
  }

  /** Moves a recurring event to its next occurrence and re-arms its reminders. */
  rollTo(id: number, startAt: number, endAt: number | null): EventRow {
    return this.db
      .update(events)
      .set({ startAt, endAt, status: 'scheduled', reminderHourSent: false, reminderStartSent: false, potluckReminderSent: false, liveReminderAnnounced: false, potluckItems: null, confirmChannelId: null, confirmMessageId: null, confirmAskedAt: null })
      .where(eq(events.id, id))
      .returning()
      .get();
  }

  /** Skipped dates (YYYY-MM-DD) of a repeating event. */
  skipsFor(eventId: number): Set<string> {
    return new Set(this.db.select({ date: eventSkips.date }).from(eventSkips).where(eq(eventSkips.eventId, eventId)).all().map((r) => r.date));
  }

  /** Skips for many events at once (calendar, feeds). */
  allSkips(): Map<number, Set<string>> {
    const out = new Map<number, Set<string>>();
    for (const r of this.db.select().from(eventSkips).all()) {
      if (!out.has(r.eventId)) out.set(r.eventId, new Set());
      out.get(r.eventId)!.add(r.date);
    }
    return out;
  }

  setSkip(eventId: number, date: string, skipped: boolean) {
    if (skipped) this.db.insert(eventSkips).values({ eventId, date }).onConflictDoNothing().run();
    else this.db.delete(eventSkips).where(and(eq(eventSkips.eventId, eventId), eq(eventSkips.date, date))).run();
  }

  logFor(eventId: number, limit = 200) {
    return this.db.select().from(eventLog).where(eq(eventLog.eventId, eventId)).orderBy(desc(eventLog.at), desc(eventLog.id)).limit(limit).all();
  }

  /** Finished or cancelled events, newest first (for "past" on the website). */
  recent(limit = 100): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(inArray(events.status, ['finished', 'cancelled']))
      .orderBy(desc(events.startAt))
      .limit(limit)
      .all();
  }

  log(eventId: number, action: string, via: string, actorId: string | null = null) {
    this.db.insert(eventLog).values({ eventId, at: Date.now(), actorId, action, via }).run();
  }

  setForumThread(id: number, threadId: string): EventRow {
    return this.db.update(events).set({ forumThreadId: threadId }).where(eq(events.id, id)).returning().get();
  }

  setForumRoster(id: number, messageId: string) {
    this.db.update(events).set({ forumRosterMessageId: messageId }).where(eq(events.id, id)).run();
  }

  setNewEventsMessage(id: number, messageId: string) {
    this.db.update(events).set({ newEventsMessageId: messageId }).where(eq(events.id, id)).run();
  }
}
