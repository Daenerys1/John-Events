import { describe, expect, it, beforeEach } from 'vitest';
import { openDb, type Db } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import type { EventRow } from '../src/db/schema.js';

let db: Db;
let store: EventStore;
let rsvp: RsvpService;

function makeEvent(description = ''): EventRow {
  return store.create({
    discordEventId: String(Math.random()),
    guildId: 'g',
    title: 'Board game night',
    description,
    location: 'The Glass Die',
    startAt: Date.now() + 86_400_000,
    endAt: null,
    hostId: 'host',
    status: 'scheduled',
  });
}
const who = (id: string) => ({ userId: id, displayName: id.toUpperCase(), source: 'button' as const });

beforeEach(() => {
  db = openDb(':memory:');
  store = new EventStore(db);
  rsvp = new RsvpService(db);
});

describe('RsvpService', () => {
  it('joins as going, then reports already', () => {
    const e = makeEvent();
    expect(rsvp.join(e, who('a')).outcome).toBe('going');
    expect(rsvp.join(e, who('a')).outcome).toBe('already');
  });

  it('waitlists past the cap and promotes in order when someone leaves', () => {
    const e = makeEvent('Limit: 2');
    expect(e.cap).toBe(2);
    rsvp.join(e, who('a'));
    rsvp.join(e, who('b'));
    expect(rsvp.join(e, who('c')).outcome).toBe('waitlist');
    expect(rsvp.join(e, who('d')).outcome).toBe('waitlist');
    expect(rsvp.join(e, who('c')).outcome).toBe('already');

    const res = rsvp.leave(e, who('a'));
    expect(res.outcome).toBe('left');
    expect(res.promoted.map((p) => p.userId)).toEqual(['c']);
    const r = rsvp.roster(e);
    expect(r.going.map((x) => x.userId)).toEqual(['b', 'c']);
    expect(r.waitlist.map((x) => x.userId)).toEqual(['d']);
  });

  it('switching Going to Maybe frees a spot', () => {
    const e = makeEvent('cap 1');
    rsvp.join(e, who('a'));
    rsvp.join(e, who('b'));
    const res = rsvp.maybe(e, who('a'));
    expect(res.outcome).toBe('maybe');
    expect(res.promoted.map((p) => p.userId)).toEqual(['b']);
  });

  it('lists the host first in Going', () => {
    const e = makeEvent();
    rsvp.join(e, who('a'));
    rsvp.join(e, { ...who('host'), source: 'host' });
    expect(rsvp.roster(e).going.map((x) => x.userId)).toEqual(['host', 'a']);
  });

  it('respects closed signups and finished events', () => {
    const e = makeEvent();
    const closed = { ...e, signupsOpen: false };
    expect(rsvp.join(closed, who('a')).outcome).toBe('signups_closed');
    expect(rsvp.join(closed, { ...who('a'), bypassClosed: true }).outcome).toBe('going');
    expect(rsvp.join({ ...e, status: 'cancelled' }, who('b')).outcome).toBe('event_over');
  });

  it('leave when not on the list', () => {
    expect(rsvp.leave(makeEvent(), who('z')).outcome).toBe('not_on_list');
  });

  it('remembers Leave-button opt outs until they sign up again', () => {
    const e = makeEvent();
    rsvp.join(e, { ...who('a'), source: 'interested' });
    rsvp.leave(e, who('a'));
    expect(rsvp.hasOptedOut(e.id, 'a')).toBe(true);
    rsvp.join(e, { ...who('a'), source: 'interested' });
    expect(rsvp.hasOptedOut(e.id, 'a')).toBe(false);
  });

  it('promotes when the cap is raised', () => {
    const e = makeEvent('Limit: 1');
    rsvp.join(e, who('a'));
    rsvp.join(e, who('b'));
    const { row } = store.update(e, { ...e, description: 'Limit: 3', endAt: null });
    expect(row.cap).toBe(3);
    expect(rsvp.promote(row).map((p) => p.userId)).toEqual(['b']);
  });
});

describe('letIn', () => {
  it('goes over the limit for one person, and the next in line still waits for a real spot', () => {
    const e = makeEvent('Limit: 1');
    for (const id of ['a', 'b', 'c']) rsvp.join(e, who(id));
    expect(rsvp.letIn(e, 'c').promoted.map((p) => p.userId)).toEqual(['c']);
    expect(rsvp.roster(e).going.map((r) => r.userId)).toEqual(['a', 'c']);
    expect(rsvp.leave(e, who('a')).promoted).toEqual([]); // 1/1 now
    expect(rsvp.leave(e, who('c')).promoted.map((p) => p.userId)).toEqual(['b']);
    expect(rsvp.letIn(e, 'nobody').outcome).toBe('not_on_list');
  });
});

describe('upcoming / isOver', () => {
  it('hides events whose time has passed even if Discord still says scheduled', async () => {
    const { isOver } = await import('../src/events/store.js');
    const past = store.create({
      discordEventId: 'past', guildId: 'g', title: 'Old', description: '', location: '',
      startAt: Date.now() - 5 * 3_600_000, endAt: null, hostId: 'h', status: 'scheduled',
    });
    const live = store.create({
      discordEventId: 'live', guildId: 'g', title: 'Now', description: '', location: '',
      startAt: Date.now() - 3_600_000, endAt: Date.now() + 3_600_000, hostId: 'h', status: 'active',
    });
    makeEvent();
    expect(isOver(past)).toBe(true);
    expect(isOver(live)).toBe(false);
    expect(store.upcoming().map((e) => e.title)).toEqual(['Now', 'Board game night']);
    expect(store.open().length).toBe(3);
  });

  it('marks first-run imports as quiet', () => {
    const e = store.create(
      { discordEventId: 'q', guildId: 'g', title: 'Q', description: '', location: '', startAt: Date.now() + 1e7, endAt: null, hostId: 'h', status: 'scheduled' },
      { quiet: true },
    );
    expect(e.quietImport).toBe(true);
    expect(makeEvent().quietImport).toBe(false);
  });
});
