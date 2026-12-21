import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { eventRoles, roleSignups, type EventRoleRow } from '../db/schema.js';

export interface RoleWithPeople extends EventRoleRow {
  userIds: string[];
}

export type RoleToggle = 'taken' | 'dropped' | 'full' | 'switched';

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
    return roles.map((r) => ({ ...r, userIds: signups.filter((s) => s.roleId === r.id).map((s) => s.userId) }));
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

  /** Take the role, or drop it if you already have it. Caps are enforced. */
  toggle(roleId: number, userId: string): RoleToggle {
    return this.pick(roleId, userId).result;
  }

  /**
   * Take the role, or drop it if you already have it. A full role is refused (no role waitlist: pick another one).
   * Roles that count toward Going are "what you're coming as" (Player / Audience), so you hold one at a time:
   * taking one swaps you out of the other (`switched`, with `from`). Job roles that don't count stack freely.
   */
  pick(roleId: number, userId: string): { result: RoleToggle; from?: string } {
    return this.db.transaction(() => {
      const role = this.get(roleId);
      if (!role) return { result: 'full' as const };
      const mine = this.db
        .select()
        .from(roleSignups)
        .where(and(eq(roleSignups.roleId, roleId), eq(roleSignups.userId, userId)))
        .get();
      if (mine) {
        this.db
          .delete(roleSignups)
          .where(and(eq(roleSignups.roleId, roleId), eq(roleSignups.userId, userId)))
          .run();
        return { result: 'dropped' as const };
      }
      const taken = this.db.select().from(roleSignups).where(eq(roleSignups.roleId, roleId)).all().length;
      if (role.cap != null && taken >= role.cap) return { result: 'full' as const };
      let from: string | undefined;
      if (role.countsTowardGoing) {
        for (const other of this.list(role.eventId)) {
          if (other.id === roleId || !other.countsTowardGoing || !other.userIds.includes(userId)) continue;
          this.db.delete(roleSignups).where(and(eq(roleSignups.roleId, other.id), eq(roleSignups.userId, userId))).run();
          from = other.name;
        }
      }
      this.db.insert(roleSignups).values({ roleId, userId, createdAt: Date.now() }).run();
      return from ? { result: 'switched' as const, from } : { result: 'taken' as const };
    });
  }

  /** Drops someone from every role on the event (when they leave it). */
  dropAll(eventId: number, userId: string) {
    const ids = this.list(eventId).map((r) => r.id);
    if (ids.length) {
      this.db.delete(roleSignups).where(and(inArray(roleSignups.roleId, ids), eq(roleSignups.userId, userId))).run();
    }
  }

  /** Recurring reset: everyone but the host comes off every role. */
  resetExcept(eventId: number, keepUserId: string) {
    for (const r of this.list(eventId)) {
      for (const u of r.userIds) {
        if (u !== keepUserId) {
          this.db.delete(roleSignups).where(and(eq(roleSignups.roleId, r.id), eq(roleSignups.userId, u))).run();
        }
      }
    }
  }
}
