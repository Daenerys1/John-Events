import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { forumButtons, forumStarter } from '../src/discord/render.js';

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
  return { store, rsvp, e, player, audience, setup, ctx: { rsvp, timezone: 'America/Los_Angeles', guildId: 'g' } };
}

describe('pick your role', () => {
  it('one "coming as" role at a time; jobs stack; full roles are refused', () => {
    const { rsvp, player, audience, setup: job } = setup();
    expect(rsvp.roles.pick(player.id, 'a')).toEqual({ result: 'taken' });
    expect(rsvp.roles.pick(audience.id, 'a')).toEqual({ result: 'switched', from: 'Player' });
    expect(rsvp.roles.pick(job.id, 'a')).toEqual({ result: 'taken' });
    const mine = rsvp.roles.list(player.eventId).filter((r) => r.userIds.includes('a')).map((r) => r.name);
    expect(mine).toEqual(['Audience', 'Setup']);
    rsvp.roles.pick(player.id, 'b');
    rsvp.roles.pick(player.id, 'c');
    expect(rsvp.roles.pick(player.id, 'd').result).toBe('full');
    expect(rsvp.roles.pick(audience.id, 'a')).toEqual({ result: 'dropped' });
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
    const { rsvp, e, player, ctx } = setup();
    for (const u of ['host', 'a', 'b']) rsvp.join(e, { userId: u, displayName: u, source: 'button' });
    rsvp.roles.pick(player.id, 'a');
    rsvp.roles.pick(player.id, 'b');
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
