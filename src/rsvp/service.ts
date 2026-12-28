import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { RoleService } from '../events/roles.js';
import {
  eventLog,
  events,
  nameOverrides,
  optOuts,
  rsvps,
  type EventRow,
  type RsvpRow,
  type RsvpSource,
  type RsvpStatus,
} from '../db/schema.js';

export type RsvpOutcome =
  | 'going'
  | 'maybe'
  | 'waitlist'
  | 'left'
  | 'already'
  | 'not_on_list'
  | 'signups_closed'
  | 'event_over';

export interface RsvpResult {
  outcome: RsvpOutcome;
  /** People moved from Waitlist to Going as a side effect. DM each of them. */
  promoted: RsvpRow[];
  /** True when anything changed and the board should be redrawn. */
  changed: boolean;
}

export interface Actor {
  userId: string;
  displayName: string;
  source: RsvpSource;
  /** Admins and the host can add people while signups are closed. */
  bypassClosed?: boolean;
  /** Goes straight to Going even when it's full (a newly set host never waits in line). */
  bypassCap?: boolean;
}

export interface Roster {
  going: RsvpRow[];
  maybe: RsvpRow[];
  waitlist: RsvpRow[];
}

const now = () => Date.now();

export class RsvpService {
  readonly roles: RoleService;

  constructor(private readonly db: Db) {
    this.roles = new RoleService(db);
  }

  getEventByDiscordId(discordEventId: string): EventRow | undefined {
    return this.db.select().from(events).where(eq(events.discordEventId, discordEventId)).get();
  }

  /**
   * How many can be Going. Without roles: the event's RSVP limit. With roles on (and at least one role that counts
   * toward Going), the role limits take over and the RSVP limit is ignored: the total is the roles added up
   * (Players 8 + Audience 10 = 18), or no limit if any of them is unlimited.
   */
  capOf(event: EventRow): number | null {
    if (!event.rolesEnabled) return event.cap;
    const counting = this.roles.list(event.id).filter((r) => r.countsTowardGoing);
    if (!counting.length) return event.cap;
    if (counting.some((r) => r.cap == null)) return null;
    return counting.reduce((n, r) => n + r.cap!, 0);
  }

  /** True when role limits (not the RSVP limit) decide the total. */
  rolesSetCap(event: EventRow): boolean {
    return event.rolesEnabled && this.roles.list(event.id).some((r) => r.countsTowardGoing);
  }

  getEvent(id: number): EventRow | undefined {
    return this.db.select().from(events).where(eq(events.id, id)).get();
  }

  /** Going (host first, then signup order), Maybe and Waitlist (signup order). */
  roster(event: EventRow): Roster {
    const rows = this.db
      .select()
      .from(rsvps)
      .where(eq(rsvps.eventId, event.id))
      .orderBy(asc(rsvps.createdAt), asc(rsvps.id))
      .all();
    const going = rows.filter((r) => r.status === 'going');
    going.sort((a, b) => Number(b.userId === event.hostId) - Number(a.userId === event.hostId));
    return {
      going,
      maybe: rows.filter((r) => r.status === 'maybe'),
      waitlist: rows.filter((r) => r.status === 'waitlist'),
    };
  }

  /**
   * Name to show in lists: a name set by a server admin, else their server name (nickname, else Discord display name,
   * else username) as last seen, kept fresh by the bot (`refreshNames`). Only admins can rename (Dec 21 rule).
   */
  nameFor(row: Pick<RsvpRow, 'userId' | 'displayName'>): string {
    return this.nameOverride(row.userId) ?? row.displayName;
  }

  /** The name a server admin set for someone, if any. */
  nameOverride(userId: string): string | null {
    return this.db.select().from(nameOverrides).where(eq(nameOverrides.userId, userId)).get()?.displayName ?? null;
  }

  /** Admin-only rename (checked by the caller); null goes back to their server name. */
  setNameOverride(userId: string, displayName: string | null) {
    if (displayName) {
      this.db
        .insert(nameOverrides)
        .values({ userId, displayName })
        .onConflictDoUpdate({ target: nameOverrides.userId, set: { displayName } })
        .run();
    } else {
      this.db.delete(nameOverrides).where(eq(nameOverrides.userId, userId)).run();
    }
  }

  /** Everyone signed up for any open event (for refreshing names). */
  openSignupUserIds(): string[] {
    const rows = this.db
      .selectDistinct({ userId: rsvps.userId })
      .from(rsvps)
      .innerJoin(events, eq(rsvps.eventId, events.id))
      .where(inArray(events.status, ['scheduled', 'active']))
      .all();
    return rows.map((r) => r.userId);
  }

  /**
   * Saves someone's current server name on all their signups and notes the change in each event's Log.
   * Returns the events whose lists changed.
   */
  updateName(userId: string, displayName: string): number[] {
    const stale = and(eq(rsvps.userId, userId), ne(rsvps.displayName, displayName));
    const before = this.db.select({ eventId: rsvps.eventId, old: rsvps.displayName }).from(rsvps).where(stale).all();
    if (before.length === 0) return [];
    this.db.update(rsvps).set({ displayName }).where(stale).run();
    const ids = [...new Set(before.map((b) => b.eventId))];
    for (const id of ids) {
      const old = before.find((b) => b.eventId === id)!.old;
      this.log(id, { userId, source: 'button' }, `changed their server name: ${old} → ${displayName}`, 'discord');
    }
    return ids;
  }

  isFull(event: EventRow): boolean {
    const cap = this.capOf(event);
    return cap != null && this.goingCount(event.id) >= cap;
  }

  /** Join = Going if there's room, otherwise the waitlist. */
  join(event: EventRow, actor: Actor): RsvpResult {
    return this.db.transaction(() => {
      if (event.status === 'cancelled' || event.status === 'finished') return result('event_over');
      const existing = this.find(event.id, actor.userId);
      if (existing?.status === 'going') return this.touch(existing, actor, 'already');
      if (!event.signupsOpen && !actor.bypassClosed) return result('signups_closed');

      const cap = this.capOf(event);
      const hasRoom = actor.bypassCap || cap == null || this.goingCount(event.id) < cap;
      const status: RsvpStatus = hasRoom ? 'going' : 'waitlist';
      if (existing?.status === 'waitlist' && status === 'waitlist') {
        return this.touch(existing, actor, 'already');
      }
      this.upsert(event.id, actor, status, existing);
      this.log(event.id, actor, status === 'going' ? 'joined → going' : 'joined → waitlist');
      return result(status, [], true);
    });
  }

  maybe(event: EventRow, actor: Actor): RsvpResult {
    return this.db.transaction(() => {
      if (event.status === 'cancelled' || event.status === 'finished') return result('event_over');
      const existing = this.find(event.id, actor.userId);
      if (existing?.status === 'maybe') return this.touch(existing, actor, 'already');
      if (!existing && !event.signupsOpen && !actor.bypassClosed) return result('signups_closed');

      this.upsert(event.id, actor, 'maybe', existing);
      this.log(event.id, actor, existing ? `${existing.status} → maybe` : 'joined → maybe');
      const promoted = existing?.status === 'going' ? this.promote(event) : [];
      return result('maybe', promoted, true);
    });
  }

  leave(event: EventRow, actor: Pick<Actor, 'userId' | 'source'>): RsvpResult {
    return this.db.transaction(() => {
      const existing = this.find(event.id, actor.userId);
      if (!existing) return result('not_on_list');
      this.db.delete(rsvps).where(eq(rsvps.id, existing.id)).run();
      this.roles.dropAll(event.id, actor.userId);
      if (actor.source !== 'interested') {
        this.db.insert(optOuts).values({ eventId: event.id, userId: actor.userId }).onConflictDoNothing().run();
      }
      this.log(event.id, actor, `left (was ${existing.status})`);
      const promoted = existing.status === 'going' ? this.promote(event) : [];
      return result('left', promoted, true);
    });
  }

  /**
   * Fill open Going spots from the front of the waitlist.
   * Call after anything that frees a spot or raises the cap.
   */
  promote(event: EventRow): RsvpRow[] {
    const fresh = this.getEvent(event.id) ?? event;
    if (fresh.status === 'cancelled' || fresh.status === 'finished') return [];
    const promoted: RsvpRow[] = [];
    const waitlist = this.db
      .select()
      .from(rsvps)
      .where(and(eq(rsvps.eventId, fresh.id), eq(rsvps.status, 'waitlist')))
      .orderBy(asc(rsvps.createdAt), asc(rsvps.id))
      .all();
    for (const w of waitlist) {
      const cap = this.capOf(fresh);
      if (cap != null && this.goingCount(fresh.id) >= cap) break;
      const t = now();
      this.db.update(rsvps).set({ status: 'going', updatedAt: t }).where(eq(rsvps.id, w.id)).run();
      this.log(fresh.id, { userId: w.userId, source: 'button' }, 'waitlist → going (spot opened)', 'auto');
      promoted.push({ ...w, status: 'going', updatedAt: t });
    }
    return promoted;
  }

  /**
   * The host lets one waitlisted person in, even over the limit. The limit itself doesn't change, so nobody else moves
   * up until enough people leave. Returns them as `promoted` (they get the same DM as when a spot opens).
   */
  letIn(event: EventRow, userId: string): RsvpResult {
    return this.db.transaction(() => {
      if (event.status === 'cancelled' || event.status === 'finished') return result('event_over');
      const row = this.find(event.id, userId);
      if (!row) return result('not_on_list');
      if (row.status !== 'waitlist') return result('already');
      const t = now();
      this.db.update(rsvps).set({ status: 'going', updatedAt: t }).where(eq(rsvps.id, row.id)).run();
      return result('already', [{ ...row, status: 'going', updatedAt: t }], true);
    });
  }

  /**
   * Recurring reset: everyone except the host is taken off (Going, Maybe and Waitlist).
   * They're recorded as opted out so startup sync doesn't re-add people who are still marked
   * Interested on Discord; re-marking Interested or pressing Join signs them up again.
   */
  resetExceptHost(event: EventRow): string[] {
    return this.db.transaction(() => {
      const removed = this.db
        .select()
        .from(rsvps)
        .where(eq(rsvps.eventId, event.id))
        .all()
        .filter((r) => r.userId !== event.hostId);
      for (const r of removed) {
        this.db.delete(rsvps).where(eq(rsvps.id, r.id)).run();
        this.db.insert(optOuts).values({ eventId: event.id, userId: r.userId }).onConflictDoNothing().run();
      }
      this.roles.resetExcept(event.id, event.hostId);
      this.log(event.id, { userId: event.hostId, source: 'host' }, `recurring reset (${removed.length} removed)`, 'auto');
      return removed.map((r) => r.userId);
    });
  }


  hasOptedOut(eventId: number, userId: string): boolean {
    return !!this.db
      .select()
      .from(optOuts)
      .where(and(eq(optOuts.eventId, eventId), eq(optOuts.userId, userId)))
      .get();
  }

  // ---- internals ----

  private find(eventId: number, userId: string): RsvpRow | undefined {
    return this.db
      .select()
      .from(rsvps)
      .where(and(eq(rsvps.eventId, eventId), eq(rsvps.userId, userId)))
      .get();
  }

  private goingCount(eventId: number): number {
    return this.db
      .select({ id: rsvps.id })
      .from(rsvps)
      .where(and(eq(rsvps.eventId, eventId), eq(rsvps.status, 'going')))
      .all().length;
  }

  /** Status changes restart your place in line, so the waitlist is first come, first served. */
  private upsert(eventId: number, actor: Actor, status: RsvpStatus, existing?: RsvpRow) {
    const t = now();
    this.db
      .delete(optOuts)
      .where(and(eq(optOuts.eventId, eventId), eq(optOuts.userId, actor.userId)))
      .run();
    if (existing) {
      this.db
        .update(rsvps)
        .set({ status, source: actor.source, displayName: actor.displayName, createdAt: t, updatedAt: t })
        .where(eq(rsvps.id, existing.id))
        .run();
    } else {
      this.db
        .insert(rsvps)
        .values({
          eventId,
          userId: actor.userId,
          status,
          source: actor.source,
          displayName: actor.displayName,
          createdAt: t,
          updatedAt: t,
        })
        .run();
    }
  }

  private touch(existing: RsvpRow, actor: Actor, outcome: RsvpOutcome): RsvpResult {
    const renamed = existing.displayName !== actor.displayName;
    if (renamed) {
      this.db
        .update(rsvps)
        .set({ displayName: actor.displayName })
        .where(eq(rsvps.id, existing.id))
        .run();
    }
    return result(outcome, [], renamed);
  }

  private log(eventId: number, actor: Pick<Actor, 'userId' | 'source'>, action: string, via?: string) {
    this.db
      .insert(eventLog)
      .values({ eventId, at: now(), actorId: actor.userId, action, via: via ?? actor.source })
      .run();
  }
}

function result(outcome: RsvpOutcome, promoted: RsvpRow[] = [], changed = false): RsvpResult {
  return { outcome, promoted, changed: changed || promoted.length > 0 };
}
