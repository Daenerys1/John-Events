import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { eventLines, forumButtons, forumStarter } from '../src/discord/render.js';
import { promotedDm, rolePickReply } from '../src/discord/text.js';

function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  let e = store.create({
    discordEventId: 'd', guildId: 'g', title: 'Poker night', description: '', location: '', startAt: Date.now() + 86_400_000,
    endAt: null, hostId: 'host', status: 'scheduled',
  });
  e = store.setFlag(e.id, 'rolesEnabled', true);
  const player = rsvp.roles.create(e.id, { name: 'Player', cap: 2, countsTowardGoing: true });
  const audience = rsvp.roles.create(e.id, { name: 'Audience', cap: 3, countsTowardGoing: true });
  const setup = rsvp.roles.create(e.id, { name: 'Setup', cap: null, countsTowardGoing: false });
  const who = (u: string) => ({ userId: u, displayName: u, source: 'button' as const });
  const pick = (role: { id: number }, u: string) => rsvp.pickRole(rsvp.getEvent(e.id)!, role.id, who(u));
  const has = (role: { id: number }) => rsvp.roles.list(e.id).find((r) => r.id === role.id)!.userIds;
  const waits = (role: { id: number }) => rsvp.roles.list(e.id).find((r) => r.id === role.id)!.waitingIds;
  const status = (u: string) => Object.entries(rsvp.roster(e)).find(([, rows]) => rows.some((r: { userId: string }) => r.userId === u))?.[0];
  return { store, rsvp, e, player, audience, setup, who, pick, has, waits, status, ctx: { rsvp, timezone: 'America/Los_Angeles', guildId: 'g' } };
}

describe('pick your role', () => {
  it('one "coming as" role at a time; jobs stack; picking it again drops it', () => {
    const { rsvp, e, player, audience, setup: job, pick } = setup();
    expect(pick(player, 'a')).toMatchObject({ result: 'taken', rsvp: { outcome: 'going' } });
    expect(pick(audience, 'a')).toMatchObject({ result: 'switched', from: 'Player', rsvp: { outcome: 'already' } });
    expect(pick(job, 'a').result).toBe('taken');
    const mine = rsvp.roles.list(e.id).filter((r) => r.userIds.includes('a')).map((r) => r.name);
    expect(mine).toEqual(['Audience', 'Setup']);
    expect(pick(audience, 'a').result).toBe('dropped');
    expect(rsvp.roster(e).going.map((r) => r.userId)).toEqual(['a']); // still Going, no role
  });

  it('role limits add up to the total; the RSVP limit is ignored while roles are on', () => {
    const { store, rsvp, e, audience } = setup();
    const withCap = store.applyEdit(e, { ...e, cap: 1 });
    expect(rsvp.capOf(withCap)).toBe(5);
    rsvp.roles.update(audience.id, { cap: null });
    expect(rsvp.capOf(withCap)).toBeNull();
    expect(rsvp.capOf(store.setFlag(e.id, 'rolesEnabled', false))).toBe(1);
    for (const u of ['a', 'b']) rsvp.join(withCap, { userId: u, displayName: u, source: 'button' });
    expect(rsvp.roster(rsvp.getEvent(e.id)!).going).toHaveLength(2); // roles off again: cap 1, but already in
  });

  it('thread shows role counts, groups Going by role, and has the role picker', () => {
    const { rsvp, e, player, ctx, pick } = setup();
    for (const u of ['host', 'a', 'b']) rsvp.join(e, { userId: u, displayName: u, source: 'button' });
    pick(player, 'a');
    pick(player, 'b');
    const text = forumStarter(ctx, rsvp.getEvent(e.id)!);
    expect(text).toContain('🎭 **Player** 2/2 · full · **Audience** 0/3 · **Setup** 0');
    expect(text).toContain('**3 signed up** — 2 of 5 spots left');
    expect(text).toMatch(/\*\*Player \(2\/2 · full\)\*\*\n<@a>, <@b>/);
    expect(text).toMatch(/\*\*Going, no role picked yet\*\*\n<@host>/);
    const rows = JSON.stringify(forumButtons(rsvp.getEvent(e.id)!, ctx).map((r) => r.toJSON()));
    expect(rows).toContain('rsvprole:');
    expect(rows).toContain('Pick your role');
  });
});

describe('role waitlists', () => {
  it('wait for Player while the audience is empty, then move up with a DM', () => {
    const { rsvp, e, player, audience, who, pick, has, waits, status } = setup();
    pick(player, 'a');
    pick(player, 'b');
    const c = pick(player, 'c');
    expect(c).toMatchObject({ result: 'waiting', rsvp: { outcome: 'waitlist' } });
    expect(rolePickReply(rsvp, e, 'c', player.id, c)).toBe(
      "**Player** is full (2/2). You're #1 on the waitlist for **Player**. You'll get a DM if a spot opens up. " +
        '**Audience** still has room: you can pick that for now and keep your place on the waitlist.',
    );
    expect(status('c')).toBe('waitlist'); // not moved into Going just because the event has room
    expect(rsvp.join(e, who('c')).outcome).toBe('already');
    expect(status('c')).toBe('waitlist');

    expect(pick(audience, 'c')).toMatchObject({ result: 'taken', rsvp: { outcome: 'going' } });
    expect(waits(player)).toEqual(['c']);
    pick(player, 'd');

    const left = rsvp.leave(e, who('a'));
    expect(left.promoted).toEqual([{ userId: 'c', displayName: 'c', joined: false, role: 'Player', from: 'Audience' }]);
    expect(promotedDm(e.title, left.promoted[0])).toBe("Hey, a **Player** spot opened up in **Poker night**! You're now **Player** instead of **Audience**.");
    expect(has(player)).toEqual(['b', 'c']);
    expect(has(audience)).toEqual([]);

    // A player switching to the audience frees a spot too.
    expect(pick(audience, 'b').rsvp.promoted).toEqual([{ userId: 'd', displayName: 'd', joined: true, role: 'Player' }]);
    expect(status('d')).toBe('going');
  });

  it('a move frees the spot they had, for the next person waiting for that one', () => {
    const { rsvp, e, player, audience, who, pick, has } = setup();
    for (const u of ['a', 'b']) pick(player, u);
    for (const u of ['x', 'y', 'z']) pick(audience, u);
    pick(player, 'x');
    pick(audience, 'w');
    expect(rsvp.isFull(e)).toBe(true);
    expect(rsvp.leave(e, who('b')).promoted.map((p) => [p.userId, p.role])).toEqual([['x', 'Player'], ['w', 'Audience']]);
    expect(has(player)).toEqual(['a', 'x']);
    expect(has(audience).sort()).toEqual(['w', 'y', 'z']);
  });

  it('picking it again gives up the place; one waitlist at a time', () => {
    const { rsvp, e, player, audience, pick, waits, status } = setup();
    for (const u of ['a', 'b']) pick(player, u);
    pick(player, 'c');
    const off = pick(player, 'c');
    expect(off).toMatchObject({ result: 'unwaited', rsvp: { outcome: 'left' } });
    expect(status('c')).toBeUndefined();
    expect(rolePickReply(rsvp, e, 'c', player.id, off)).toContain('off the list for **Poker night**');

    pick(audience, 'x');
    pick(player, 'x');
    expect(pick(player, 'x')).toMatchObject({ result: 'unwaited', rsvp: { outcome: 'already' } });
    expect(status('x')).toBe('going'); // still in the audience

    for (const u of ['y', 'z']) pick(audience, u);
    pick(player, 'c');
    expect(pick(audience, 'c')).toMatchObject({ result: 'waiting', movedFrom: 'Player' });
    expect([waits(player), waits(audience)]).toEqual([[], ['c']]);
  });

  it('a role with room lets people in even when role-less people used up the total', () => {
    const { rsvp, e, player, audience, who, pick, status, ctx } = setup();
    for (const u of ['h', 'i', 'j', 'k', 'l']) rsvp.join(e, who(u));
    expect(rsvp.join(e, who('m')).outcome).toBe('waitlist');
    expect(rsvp.isFull(e)).toBe(false);
    expect(forumStarter(ctx, e)).toContain('pick a role that still has room');
    expect(pick(player, 'n').rsvp.outcome).toBe('going');
    expect(pick(audience, 'm').rsvp.outcome).toBe('going');
    expect(status('m')).toBe('going');
  });

  it('Maybe gives up the role and the place in line; leaving gives up everything', () => {
    const { rsvp, e, player, who, pick, has, waits } = setup();
    for (const u of ['a', 'b', 'c', 'd']) pick(player, u);
    expect(rsvp.maybe(e, who('a')).promoted.map((p) => p.userId)).toEqual(['c']);
    expect(has(player)).toEqual(['b', 'c']);
    rsvp.maybe(e, who('d'));
    expect(waits(player)).toEqual([]);
    pick(player, 'd');
    rsvp.leave(e, who('d'));
    expect(waits(player)).toEqual([]);
  });

  it('extra jobs have a waitlist too, without signing anyone up', () => {
    const { rsvp, e, setup: job, pick, status } = setup();
    rsvp.roles.update(job.id, { cap: 1 });
    pick(job, 'a');
    expect(pick(job, 'b')).toMatchObject({ result: 'waiting', rsvp: { outcome: 'already' } });
    expect(status('b')).toBeUndefined();
    expect(pick(job, 'a').rsvp.promoted).toEqual([{ userId: 'b', displayName: '', joined: false, role: 'Setup' }]);
    expect(rsvp.roster(e).going).toEqual([]);
  });

  it('raising or removing the limit moves people up; closed signups keep new people out', () => {
    const { store, rsvp, e, player, audience, pick } = setup();
    for (const u of ['a', 'b', 'c', 'd']) pick(player, u);
    rsvp.roles.update(player.id, { cap: 3 });
    expect(rsvp.promote(e).map((p) => p.userId)).toEqual(['c']);
    rsvp.roles.update(player.id, { cap: null });
    expect(rsvp.promote(e).map((p) => p.userId)).toEqual(['d']);
    store.setSignupsOpen(e.id, false);
    expect(pick(audience, 'new').result).toBe('signups_closed');
    expect(pick(audience, 'a').result).toBe('switched');
  });

  it('the host lets someone in over the role limit; nobody else moves until it is under again', () => {
    const { rsvp, e, player, who, pick, has } = setup();
    for (const u of ['a', 'b', 'c', 'd']) pick(player, u);
    expect(rsvp.letIn(e, 'd').promoted).toEqual([{ userId: 'd', displayName: 'd', joined: true, role: 'Player' }]);
    expect(has(player)).toEqual(['a', 'b', 'd']);
    expect(rsvp.leave(e, who('a')).promoted).toEqual([]);
    expect(rsvp.leave(e, who('b')).promoted.map((p) => p.userId)).toEqual(['c']);
  });

  it('roles off: everyone waits in one line again; a weekly reset empties the waitlists', () => {
    const { store, rsvp, e, player, pick, waits, status } = setup();
    for (const u of ['a', 'b', 'c']) pick(player, u);
    const off = store.setFlag(e.id, 'rolesEnabled', false);
    expect(rsvp.promote(off).map((p) => p.userId)).toEqual(['c']);
    expect(status('c')).toBe('going');
    store.setFlag(e.id, 'rolesEnabled', true);
    expect(waits(player)).toEqual(['c']);
    rsvp.resetExceptHost(rsvp.getEvent(e.id)!);
    expect(waits(player)).toEqual([]);
  });

  it('the thread and #events show who waits for what', () => {
    const { rsvp, e, player, audience, pick, ctx } = setup();
    for (const u of ['a', 'b', 'c', 'd']) pick(player, u);
    pick(audience, 'd');
    const text = forumStarter(ctx, e);
    expect(text).toContain('**Player** 2/2 · full, 2 waiting');
    expect(text).toMatch(/\*\*Player waitlist\*\*\n<@c>, <@d>/);
    expect(text).not.toContain('**Waitlist**');
    expect(eventLines(ctx, e)).toContain('❌ **Player waitlist**: c, d');
    expect(JSON.stringify(forumButtons(e, ctx).map((r) => r.toJSON()))).toContain('pick it to join its waitlist');
  });
});
