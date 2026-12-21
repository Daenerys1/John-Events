import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { EventActions } from '../src/discord/actions.js';
import { allowedRoles, encodeAllowedRoles, orList, passesGate } from '../src/events/gate.js';
import { forumStarter, signupCard } from '../src/discord/render.js';
import type { Config } from '../src/config.js';

const A = '111111111111111111';
const B = '222222222222222222';

describe('role gate', () => {
  it('needs any one allowed role; host and mods always pass; empty = everyone', () => {
    const e = { hostId: 'host', allowedRoles: `${A},${B}` };
    expect(passesGate(e, 'u', [B], false)).toBe(true);
    expect(passesGate(e, 'u', ['333333333333333333'], false)).toBe(false);
    expect(passesGate(e, 'u', [], true)).toBe(true);
    expect(passesGate(e, 'host', [], false)).toBe(true);
    expect(passesGate({ hostId: 'h', allowedRoles: '' }, 'u', [], false)).toBe(true);
  });

  it('cleans what gets stored', () => {
    expect(encodeAllowedRoles([A, A, 'junk', B])).toBe(`${A},${B}`);
    expect(allowedRoles({ allowedRoles: '' })).toEqual([]);
    expect(orList(['a', 'b', 'c'])).toBe('a, b or c');
  });

  it('setAllowedRoles saves, logs with role names, and shows a lock line on the card and thread', async () => {
    const db = openDb(':memory:');
    const store = new EventStore(db);
    const rsvp = new RsvpService(db);
    const bridge = { afterChange: vi.fn(async () => {}), roleNames: vi.fn(async (ids: string[]) => ids.map((id) => (id === A ? 'Hikers' : 'Climbers'))) };
    const actions = new EventActions({ timezone: 'America/Los_Angeles' } as unknown as Config, store, rsvp, bridge as never);
    const e = store.create({
      discordEventId: 'd', guildId: 'g', title: 'Hike', description: '', location: '', startAt: Date.now() + 86_400_000, endAt: null,
      hostId: 'host', status: 'scheduled',
    });
    rsvp.join(e, { userId: 'early', displayName: 'Early', source: 'button' });
    const row = await actions.setAllowedRoles(e, [A, B], 'host', 'web');
    expect(allowedRoles(row)).toEqual([A, B]);
    expect(store.logFor(e.id)[0].action).toBe('changed who can sign up: everyone → Hikers or Climbers');
    expect(rsvp.roster(row).going.map((r) => r.userId)).toContain('early'); // existing signups stay
    const ctx = { rsvp, timezone: 'America/Los_Angeles', guildId: 'g' };
    expect(forumStarter(ctx, row)).toContain(`🔒 Only <@&${A}> or <@&${B}> can sign up`);
    expect(JSON.stringify(signupCard(ctx, row).toJSON())).toContain('🔒 Only');
    await expect(actions.setAllowedRoles(row, Array(11).fill(A), 'host', 'web')).rejects.toThrow('at most 10');
    const open = await actions.setAllowedRoles(row, [], 'host', 'web');
    expect(forumStarter(ctx, open)).not.toContain('🔒');
  });
});
