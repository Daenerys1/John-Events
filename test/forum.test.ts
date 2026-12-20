import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { forumThreadName, forumStarter } from '../src/discord/render.js';
import { forumTagFor } from '../src/discord/forum.js';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import type { EventRow } from '../src/db/schema.js';

const tz = 'America/Los_Angeles';
const base = {
  id: 1, discordEventId: '99', guildId: '1', title: 'Board game night', description: '', location: 'The Glass Die',
  startAt: DateTime.fromISO('2027-01-15T18:00', { zone: tz }).toMillis(), endAt: null, hostId: 'h', cap: 6,
  signupsOpen: true, status: 'scheduled', repeat: null, forumThreadId: null, newEventsMessageId: null, quietImport: false, reminderHourSent: false, reminderStartSent: false, notifyHost: false, rolesEnabled: false, potluckEnabled: false, createdAt: 0,
} satisfies EventRow;

describe('forum', () => {
  it('names posts like the old bot', () => {
    expect(forumThreadName(base, false, tz)).toBe('Board game night — 1/15 6pm');
    expect(forumThreadName(base, true, tz)).toBe('[Full] Board game night — 1/15 6pm');
    expect(forumThreadName({ ...base, status: 'finished' }, true, tz)).toBe('Board game night — 1/15 6pm');
  });

  it('keeps names within 100 characters', () => {
    const name = forumThreadName({ ...base, title: 'x'.repeat(200) }, true, tz);
    expect(name.length).toBeLessThanOrEqual(100);
    expect(name.endsWith(' — 1/15 6pm')).toBe(true);
  });

  it('picks the status tag', () => {
    expect(forumTagFor(base, false)).toBe('open');
    expect(forumTagFor(base, true)).toBe('full');
    expect(forumTagFor({ ...base, status: 'cancelled' }, true)).toBe('cancelled');
    expect(forumTagFor({ ...base, status: 'finished' }, false)).toBe('finished');
  });

  it('starter message never contains everyone/here pings and links the Discord event', () => {
    const db = openDb(':memory:');
    const ctx = { rsvp: new RsvpService(db), timezone: tz, guildId: '1' };
    const text = forumStarter(ctx, base);
    expect(text).toContain('https://discord.com/events/1/99');
    expect(text).toContain('**Host:** <@h>');
    expect(text).not.toMatch(/@everyone|@here/);
    expect(forumStarter(ctx, { ...base, status: 'cancelled' })).toContain('This event was cancelled');
  });

  it('isFull follows the cap', () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const e = store.create({ ...base, description: 'Limit: 1', endAt: null, status: 'scheduled' });
    expect(rsvp.isFull(e)).toBe(false);
    rsvp.join(e, { userId: 'h', displayName: 'H', source: 'host' });
    expect(rsvp.isFull(e)).toBe(true);
  });
});
