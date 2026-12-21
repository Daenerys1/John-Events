import type { EventRow } from '../db/schema.js';

/** Most roles one event can be gated to (also the select menu's max). */
export const MAX_ALLOWED_ROLES = 10;

/** The role IDs that may sign up for this event. Empty = everyone. */
export function allowedRoles(e: Pick<EventRow, 'allowedRoles'>): string[] {
  return e.allowedRoles ? e.allowedRoles.split(',').filter(Boolean) : [];
}

export function encodeAllowedRoles(ids: string[]): string {
  const clean = [...new Set(ids.filter((id) => /^\d{5,25}$/.test(id)))];
  return clean.slice(0, MAX_ALLOWED_ROLES).join(',');
}

/**
 * Role gate, like Apollo's "allowed roles": a person needs ANY one of the listed roles. The host and mods always
 * pass (and anyone a host or mod adds by hand). People already signed up when a gate is added are kept.
 */
export function passesGate(
  e: Pick<EventRow, 'allowedRoles' | 'hostId'>,
  userId: string,
  memberRoleIds: Iterable<string>,
  isMod: boolean,
): boolean {
  const allowed = allowedRoles(e);
  if (!allowed.length || isMod || userId === e.hostId) return true;
  const have = new Set(memberRoleIds);
  return allowed.some((r) => have.has(r));
}

/** "Hikers", "Hikers or Climbers", "Hikers, Climbers or Admins". */
export function orList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
}
