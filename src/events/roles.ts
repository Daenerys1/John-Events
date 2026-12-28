import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { eventRoles, roleSignups, roleWaitlist, type EventRoleRow } from '../db/schema.js';

export interface RoleWithPeople extends EventRoleRow {
  userIds: string[];
  /** This role's own waitlist, in order. */
  waitingIds: string[];
}

/** Host-defined roles ("Setup (6:00)", "teardown") and who took them. */
export class RoleService {
  constructor(private readonly db: Db) {}

  list(eventId: number): RoleWithPeople[] {
    const roles = this.db
      .select()
      .from(eventRoles)
      .where(eq(eventRoles.eventId, eventId))
      .orderBy(asc(eventRoles.position), asc(eventRoles.id))
      .all();
    if (roles.length === 0) return [];
    const signups = this.db
      .select()
      .from(roleSignups)
      .where(inArray(roleSignups.roleId, roles.map((r) => r.id)))
      .orderBy(asc(roleSignups.createdAt))
      .all();
    const waiting = this.db
      .select()
      .from(roleWaitlist)
      .where(inArray(roleWaitlist.roleId, roles.map((r) => r.id)))
      .orderBy(asc(roleWaitlist.id))
      .all();
    return roles.map((r) => ({
      ...r,
      userIds: signups.filter((s) => s.roleId === r.id).map((s) => s.userId),
      waitingIds: waiting.filter((w) => w.roleId === r.id).map((w) => w.userId),
    }));
  }

  get(roleId: number): EventRoleRow | undefined {
    return this.db.select().from(eventRoles).where(eq(eventRoles.id, roleId)).get();
  }

  create(eventId: number, input: { name: string; cap: number | null; countsTowardGoing: boolean }): EventRoleRow {
    const position = this.list(eventId).length;
    return this.db.insert(eventRoles).values({ eventId, ...input, position }).returning().get();
  }

  update(roleId: number, input: Partial<{ name: string; cap: number | null; countsTowardGoing: boolean }>): EventRoleRow {
    return this.db.update(eventRoles).set(input).where(eq(eventRoles.id, roleId)).returning().get();
  }

  delete(roleId: number) {
    this.db.delete(eventRoles).where(eq(eventRoles.id, roleId)).run();
  }

  // Plain reads and writes. The rules (limits, one role at a time, who moves up) are in RsvpService.pickRole / promote.

  /** Gives the role, over its limit if need be (the caller checks), and takes them off its waitlist. */
  give(roleId: number, userId: string) {
    this.stopWaiting(roleId, userId);
    this.db.insert(roleSignups).values({ roleId, userId, createdAt: Date.now() }).onConflictDoNothing().run();
  }

  drop(roleId: number, userId: string) {
    this.db.delete(roleSignups).where(and(eq(roleSignups.roleId, roleId), eq(roleSignups.userId, userId))).run();
  }

  /** Last in line for the role. Already in line = keeps their place. */
  wait(roleId: number, userId: string) {
    this.db.insert(roleWaitlist).values({ roleId, userId, createdAt: Date.now() }).onConflictDoNothing().run();
  }

  stopWaiting(roleId: number, userId: string) {
    this.db.delete(roleWaitlist).where(and(eq(roleWaitlist.roleId, roleId), eq(roleWaitlist.userId, userId))).run();
  }

  /** Off every role on the event and every role's waitlist (when they leave it), or only the ones that count toward Going. */
  dropAll(eventId: number, userId: string, only: 'all' | 'counting' = 'all') {
    for (const r of this.list(eventId)) {
      if (only === 'counting' && !r.countsTowardGoing) continue;
      this.drop(r.id, userId);
      this.stopWaiting(r.id, userId);
    }
  }

  /** Recurring reset: everyone but the host comes off every role, and the role waitlists are emptied. */
  resetExcept(eventId: number, keepUserId: string) {
    for (const r of this.list(eventId)) {
      for (const u of r.userIds) if (u !== keepUserId) this.drop(r.id, u);
      for (const u of r.waitingIds) this.stopWaiting(r.id, u);
    }
  }
}

/** Room for one more? */
export const hasRoom = (r: RoleWithPeople) => r.cap == null || r.userIds.length < r.cap;
