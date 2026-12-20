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
