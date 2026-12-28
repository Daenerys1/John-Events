import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { RoleService, hasRoom, type RoleWithPeople } from '../events/roles.js';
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
  /** People who moved up from a waitlist (the event's or a role's) as a side effect. DM each of them. */
  promoted: Promotion[];
  /** True when anything changed and the board should be redrawn. */
  changed: boolean;
}

/** Someone who moved up from a waitlist. */
export interface Promotion {
  userId: string;
  /** Empty for someone who only waited for an extra job and isn't signed up for the event. */
  displayName: string;
  /** Newly Going (false: they were already Going, or only got an extra job). */
  joined: boolean;
  /** The role whose spot they got, and the one they gave up for it. */
  role?: string;
  from?: string;
}

/** What picking a role in the menu did. */
export interface RolePick {
  /** `waiting`: it's full, so they're on its waitlist. `unwaited`: picked it again while waiting, so they're off it. */
  result: 'taken' | 'switched' | 'dropped' | 'waiting' | 'unwaited' | 'signups_closed' | 'event_over';
  /** The role they gave up for this one. */
  from?: string;
  /** The other role whose waitlist they left to join this one's. */
  movedFrom?: string;
  /** What it did to the person's signup, and who moved up because of it. */
  rsvp: RsvpResult;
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

  /** No way in except a waitlist. A role with room always lets people in, even if role-less people used up the total. */
  isFull(event: EventRow): boolean {
    const cap = this.capOf(event);
    if (cap == null || this.goingCount(event.id) < cap) return false;
    return !this.countingRoles(event).some(hasRoom);
  }

  /** The roles that count toward Going, or none while roles are off. */
  countingRoles(event: EventRow): RoleWithPeople[] {
    return event.rolesEnabled ? this.roles.list(event.id).filter((r) => r.countsTowardGoing) : [];
  }

  /** The role (counting toward Going) this person is waiting for, with their place in line. */
  waitingFor(event: EventRow, userId: string): { role: RoleWithPeople; place: number } | null {
    const role = this.countingRoles(event).find((r) => r.waitingIds.includes(userId));
    return role ? { role, place: role.waitingIds.indexOf(userId) + 1 } : null;
  }

  /**
   * The waitlists to show: one per role people wait for (someone there can be Going as another role meanwhile),
   * then `role: null` for people waiting for any spot. Empty ones are left out.
   */
  waitlists(event: EventRow, roster = this.roster(event)): { role: RoleWithPeople | null; people: RsvpRow[] }[] {
    const rows = new Map([...roster.going, ...roster.waitlist].map((r) => [r.userId, r]));
    const forRole = this.countingRoles(event).map((role) => ({
      role,
      people: role.waitingIds.flatMap((id) => rows.get(id) ?? []),
    }));
    const named = new Set(forRole.flatMap((g) => g.people.map((p) => p.userId)));
    return [...forRole, { role: null, people: roster.waitlist.filter((r) => !named.has(r.userId)) }].filter((g) => g.people.length);
  }

  /** Join = Going if there's room, otherwise the waitlist. */
  join(event: EventRow, actor: Actor): RsvpResult {
    return this.db.transaction(() => {
      if (event.status === 'cancelled' || event.status === 'finished') return result('event_over');
      const existing = this.find(event.id, actor.userId);
      if (existing?.status === 'going') return this.touch(existing, actor, 'already');
      if (!event.signupsOpen && !actor.bypassClosed) return result('signups_closed');

      // Waiting for a role: Join doesn't turn that into a role-less spot. They can pick a role with room instead.
      if (existing?.status === 'waitlist' && !actor.bypassCap && this.waitingFor(event, actor.userId)) {
        return this.touch(existing, actor, 'already');
      }

      const cap = this.capOf(event);
      const room = actor.bypassCap || cap == null || this.goingCount(event.id) < cap;
      const status: RsvpStatus = room ? 'going' : 'waitlist';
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
      // A Maybe doesn't hold a role's spot, or a place in line for one. Extra jobs stay.
      this.roles.dropAll(event.id, actor.userId, 'counting');
      this.log(event.id, actor, existing ? `${existing.status} → maybe` : 'joined → maybe');
      return result('maybe', this.promote(event), true);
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
      return result('left', this.promote(event), true);
    });
  }

  /**
   * Picking a role in the menu.
   * - Have it already: drop it. On its waitlist already: come off that (and off the event, if that's all they were).
   * - It has room: it's yours, and you're Going. You hold one role that counts toward Going at a time, so it replaces
   *   the other one; a place in line for another role is kept. Extra jobs (separate from Going) stack freely.
   * - It's full: you go on its waitlist and keep what you have, so you can be Audience while you wait for Player.
   *   One waitlist at a time for roles that count toward Going.
   */
  pickRole(event: EventRow, roleId: number, actor: Actor): RolePick {
    return this.db.transaction((): RolePick => {
      const { userId } = actor;
      const roles = this.roles.list(event.id);
      const role = roles.find((r) => r.id === roleId);
      if (!role) throw new Error(`Role ${roleId} isn't on event #${event.id}`);
      const existing = this.find(event.id, userId);

      if (role.userIds.includes(userId)) {
        this.roles.drop(role.id, userId);
        this.log(event.id, actor, `dropped the role ${role.name}`);
        return { result: 'dropped', rsvp: result('already', this.promote(event), true) };
      }
      if (role.waitingIds.includes(userId)) {
        this.roles.stopWaiting(role.id, userId);
        this.log(event.id, actor, `left the waitlist for ${role.name}`);
        const onlyWaiting = role.countsTowardGoing && existing?.status === 'waitlist';
        return { result: 'unwaited', rsvp: onlyWaiting ? this.leave(event, actor) : result('already', [], true) };
      }

      if (event.status === 'cancelled' || event.status === 'finished') return { result: 'event_over', rsvp: result('event_over') };
      const room = hasRoom(role);
      // Closed signups: people already in can still change roles, and people on the waitlist can say what they wait for.
      const allowed = existing?.status === 'going' || (existing?.status === 'waitlist' && !room);
      if (role.countsTowardGoing && !event.signupsOpen && !actor.bypassClosed && !allowed) {
        return { result: 'signups_closed', rsvp: result('signups_closed') };
      }

      if (!room) {
        const other = role.countsTowardGoing ? roles.find((r) => r.countsTowardGoing && r.waitingIds.includes(userId)) : undefined;
        if (other) this.roles.stopWaiting(other.id, userId);
        this.roles.wait(role.id, userId);
        this.log(event.id, actor, `joined the waitlist for ${role.name}${other ? ` (was waiting for ${other.name})` : ''}`);
        const signsUp = role.countsTowardGoing && existing?.status !== 'going' && existing?.status !== 'waitlist';
        if (signsUp) this.upsert(event.id, actor, 'waitlist', existing);
        return { result: 'waiting', movedFrom: other?.name, rsvp: result(signsUp ? 'waitlist' : 'already', [], true) };
      }

      const from = this.seat(role, userId, roles);
      this.log(event.id, actor, from ? `switched role ${from} → ${role.name}` : `took the role ${role.name}`);
      const joins = role.countsTowardGoing && existing?.status !== 'going';
      if (joins) {
        this.upsert(event.id, actor, 'going', existing);
        this.log(event.id, actor, existing ? `${existing.status} → going` : 'joined → going');
      }
      return { result: from ? 'switched' : 'taken', from, rsvp: result(joins ? 'going' : 'already', this.promote(event), true) };
    });
  }

  /** Gives someone a role, instead of their other one if it counts toward Going. Returns the one they gave up. */
  private seat(role: RoleWithPeople, userId: string, roles: RoleWithPeople[]): string | undefined {
    const old = role.countsTowardGoing
      ? roles.filter((r) => r.id !== role.id && r.countsTowardGoing && r.userIds.includes(userId))
      : [];
    for (const r of old) this.roles.drop(r.id, userId);
    this.roles.give(role.id, userId);
    return old[0]?.name;
  }

  /**
   * Moves people up: first each role's waitlist into that role's free spots, then the event's waitlist into what's left
   * of the total. People waiting for a role only move up into that role.
   * Call after anything that frees a spot or raises a limit.
   */
  promote(event: EventRow): Promotion[] {
    return this.db.transaction(() => {
      const fresh = this.getEvent(event.id) ?? event;
      if (fresh.status === 'cancelled' || fresh.status === 'finished') return [];
      const fromRoles = fresh.rolesEnabled ? this.promoteRoles(fresh) : [];
      return [...fromRoles, ...this.promoteAnySpot(fresh)];
    });
  }

  private promoteRoles(event: EventRow): Promotion[] {
    const promoted: Promotion[] = [];
    // Someone moving from Audience to Player frees an Audience spot, so start over after each move. Every round takes
    // one person off a waitlist, so this ends.
    for (;;) {
      const roles = this.roles.list(event.id);
      const role = roles.find((r) => r.waitingIds.length && hasRoom(r));
      if (!role) return promoted;
      const userId = role.waitingIds[0];
      const row = this.find(event.id, userId);
      if (role.countsTowardGoing && row?.status !== 'going' && row?.status !== 'waitlist') {
        // Waited for it as an extra job, before the host made it count toward Going. They never signed up for the event.
        this.roles.stopWaiting(role.id, userId);
        continue;
      }
      promoted.push(this.moveUp(event, role, userId, row, roles));
    }
  }

  /** Takes someone off a role's waitlist and into the role (and Going, if the role counts toward it). */
  private moveUp(event: EventRow, role: RoleWithPeople, userId: string, row: RsvpRow | undefined, roles: RoleWithPeople[], byHost = false): Promotion {
    const from = this.seat(role, userId, roles);
    const joined = role.countsTowardGoing && row?.status === 'waitlist';
    if (joined) this.setGoing(row!);
    if (!byHost) {
      this.log(event.id, { userId, source: 'button' }, `${role.name} waitlist → ${role.name}${from ? ` (was ${from})` : ''} (spot opened)`, 'auto');
    }
    return { userId, displayName: row?.displayName ?? '', joined, role: role.name, from };
  }

  private promoteAnySpot(fresh: EventRow): Promotion[] {
    const promoted: Promotion[] = [];
    const waitlist = this.db
      .select()
      .from(rsvps)
      .where(and(eq(rsvps.eventId, fresh.id), eq(rsvps.status, 'waitlist')))
      .orderBy(asc(rsvps.createdAt), asc(rsvps.id))
      .all();
    for (const w of waitlist) {
      if (this.waitingFor(fresh, w.userId)) continue;
      const cap = this.capOf(fresh);
      if (cap != null && this.goingCount(fresh.id) >= cap) break;
      this.setGoing(w);
      this.log(fresh.id, { userId: w.userId, source: 'button' }, 'waitlist → going (spot opened)', 'auto');
      promoted.push({ userId: w.userId, displayName: w.displayName, joined: true });
    }
    return promoted;
  }

  /**
   * The host lets one waitlisted person in, even over the limit. The limit itself doesn't change, so nobody else moves
   * up until enough people leave. Returns them first in `promoted` (they get the same DM as when a spot opens).
   * Someone waiting for a role gets that role, over its limit. `roleId` picks which one (default: the one that counts
   * toward Going), and also works for someone who's Going as another role; that one's freed for the next in line.
   */
  letIn(event: EventRow, userId: string, roleId?: number): RsvpResult {
    return this.db.transaction(() => {
      if (event.status === 'cancelled' || event.status === 'finished') return result('event_over');
      const row = this.find(event.id, userId);
      const roles = event.rolesEnabled ? this.roles.list(event.id) : [];
      const role = roles.find((r) => (roleId == null ? r.countsTowardGoing : r.id === roleId) && r.waitingIds.includes(userId));
      if (role) {
        const moved = this.moveUp(event, role, userId, row, roles, true);
        return result('already', [moved, ...this.promote(event)], true);
      }
      if (!row) return result('not_on_list');
      if (roleId != null || row.status !== 'waitlist') return result('already');
      this.setGoing(row);
      return result('already', [{ userId, displayName: row.displayName, joined: true }], true);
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

  private setGoing(row: RsvpRow) {
    this.db.update(rsvps).set({ status: 'going', updatedAt: now() }).where(eq(rsvps.id, row.id)).run();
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

function result(outcome: RsvpOutcome, promoted: Promotion[] = [], changed = false): RsvpResult {
  return { outcome, promoted, changed: changed || promoted.length > 0 };
}
