import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { boardPages, signupCard, eventLines } from '../src/discord/render.js';

function countComponents(c: any): number {
  return 1 + (c.components ?? []).reduce((n: number, x: any) => n + countComponents(x), 0);
}

describe('board rendering', () => {
  it('splits into pages within Discord limits and underlines the host', () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const ctx = { rsvp, timezone: 'America/Los_Angeles', guildId: 'g' };
    for (let i = 0; i < 12; i++) {
      const e = store.create({
        discordEventId: `d${i}`, guildId: 'g', title: `Event ${i}`, description: 'Limit: 3', location: 'Somewhere',
        startAt: Date.now() + i * 3_600_000, endAt: null, hostId: 'h', status: 'scheduled',
      });
      for (const u of ['h', 'a', 'b', 'c', 'd']) rsvp.join(e, { userId: u, displayName: u.toUpperCase(), source: 'button' });
    }
    const pages = boardPages(ctx, store.upcoming());
    expect(pages.length).toBe(3);
    for (const p of pages) expect(countComponents(p.toJSON())).toBeLessThanOrEqual(40);

    const first = store.upcoming()[0];
    const text = eventLines(ctx, first);
    expect(text).toContain('✅ **Going** (3/3): __H__, A, B');
    expect(text).toContain('❌ **Waitlist**: C, D');
    expect(JSON.stringify(signupCard(ctx, first).toJSON())).toContain('Going — 3/3');

    const plain = JSON.stringify(signupCard(ctx, first).toJSON());
    expect(plain).not.toContain('Calendar & sync');
    expect(plain).toContain('https://calendar.google.com/calendar/render?action=TEMPLATE');
    const member = JSON.stringify(signupCard(ctx, first, { websiteUrl: 'https://x.ts.net' }).toJSON());
    expect(member).toContain('https://x.ts.net/calendar');
    expect(member).not.toContain('Settings');
    const host = JSON.stringify(signupCard(ctx, first, { websiteUrl: 'https://x.ts.net', canManage: true }).toJSON());
    expect(host).toContain(`https://x.ts.net/events/${first.id}`);
    expect(countComponents(signupCard(ctx, first, { websiteUrl: 'https://x.ts.net', canManage: true }).toJSON())).toBeLessThanOrEqual(40);
  });
});
