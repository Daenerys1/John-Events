import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore, NO_HOST } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { EventActions, UserError } from '../src/discord/actions.js';
import { buildServer, type Member } from '../src/web/server.js';
import { makeSession, readSession, SESSION_COOKIE } from '../src/web/session.js';
import type { Config } from '../src/config.js';

const secret = 'x'.repeat(40);
const config = {
  timezone: 'America/Los_Angeles',
  websiteUrl: 'http://localhost:3000',
  modRoleIds: [],
  remindersChannelId: 'rem',
  web: { clientId: 'c', clientSecret: 's', sessionSecret: secret, port: 0, host: '127.0.0.1' },
} as unknown as Config;

const people: Record<string, Member> = {
  '1000000000000000001': { id: '1000000000000000001', name: 'Host', avatarUrl: null, isMod: false, isAdmin: false },
  '1000000000000000002': { id: '1000000000000000002', name: 'Rando', avatarUrl: null, isMod: false, isAdmin: false },
  '1000000000000000003': { id: '1000000000000000003', name: 'Mod', avatarUrl: null, isMod: true, isAdmin: false },
  '1000000000000000004': { id: '1000000000000000004', name: 'Admin', avatarUrl: null, isMod: true, isAdmin: true },
};
const [HOST, RANDO, MOD, ADMIN] = Object.keys(people);

let ctx: Awaited<ReturnType<typeof setup>>;
async function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const bridge = {
    afterChange: vi.fn(async () => {}),
    handleResult: vi.fn(async () => {}),
    discordRecurs: vi.fn(async () => false),
    discordSeries: vi.fn(async () => null),
    setDiscordSkip: vi.fn(async () => {}),
    editDiscordEvent: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    send: vi.fn(async (): Promise<string | void> => 'msg1'),
    dm: vi.fn(async () => true),
    react: vi.fn(async () => {}),
    reactors: vi.fn(async (): Promise<string[]> => []),
    displayName: vi.fn(async (id: string) => people[id]?.name ?? id),
    person: vi.fn(async (id: string) => (people[id] ? { name: people[id].name, bot: false } : null)),
  };
  const actions = new EventActions(config, store, rsvp, bridge);
  const directory = {
    member: async (id: string) => people[id] ?? null,
    search: async (q: string) => Object.values(people).filter((p) => p.name.toLowerCase().includes(q.toLowerCase())),
    name: async (id: string) => people[id]?.name ?? 'someone',
    discordRecurs: async () => false,
    roles: async () => [{ id: '111111111111111111', name: 'Hikers', color: null }],
  };
  const app = await buildServer({ config, store, rsvp, actions, directory, oauth: { exchange: async (code) => code } });
  const e = store.create({
    discordEventId: 'd1', guildId: 'g', title: 'Board games', description: '', location: 'Glass Die',
    startAt: Date.now() + 86_400_000, endAt: Date.now() + 90_000_000, hostId: HOST, status: 'scheduled',
  });
  rsvp.join(e, { userId: HOST, displayName: 'Host', source: 'host' });
  return { app, store, rsvp, bridge, e };
}
const as = (uid: string) => ({ cookie: `${SESSION_COOKIE}=${makeSession(secret, uid)}`, 'x-requested-with': 'john-events' });

beforeEach(async () => {
  ctx = await setup();
});

describe('session cookie', () => {
  it('round-trips and rejects tampering and expiry', () => {
    const v = makeSession(secret, HOST);
    expect(readSession(secret, v)).toBe(HOST);
    expect(readSession(secret, v.replace(HOST, RANDO))).toBeNull();
    expect(readSession('y'.repeat(40), v)).toBeNull();
    expect(readSession(secret, v, Date.now() + 31 * 86_400_000)).toBeNull();
  });
});

describe('login', () => {
  it('only server members get a session', async () => {
    const start = await ctx.app.inject({ url: '/auth/login' });
    expect(start.statusCode).toBe(302);
    const state = /je_oauth_state=([^;]+)/.exec(String(start.headers['set-cookie']))![1];
    const ok = await ctx.app.inject({ url: `/auth/callback?code=${HOST}&state=${state}`, headers: { cookie: `je_oauth_state=${state}` } });
    expect(ok.headers.location).toBe('/events');
    expect(String(ok.headers['set-cookie'])).toContain(SESSION_COOKIE);
    const outsider = await ctx.app.inject({ url: `/auth/callback?code=999999999999999999&state=${state}`, headers: { cookie: `je_oauth_state=${state}` } });
    expect(outsider.headers.location).toBe('/?login=not-a-member');
    const badState = await ctx.app.inject({ url: `/auth/callback?code=${HOST}&state=nope`, headers: { cookie: `je_oauth_state=${state}` } });
    expect(badState.headers.location).toBe('/?login=failed');
  });
});

describe('host', () => {
  it('mods set the host of an event nobody hosts; the new host can then manage it; hosts can’t hand it on', async () => {
    const e = ctx.store.create({
      discordEventId: 'd2', guildId: 'g', title: 'Old bot event', description: '', location: '',
      startAt: Date.now() + 86_400_000, endAt: null, hostId: NO_HOST, status: 'scheduled',
    });
    const open = (uid: string) => ctx.app.inject({ url: `/api/events/${e.id}`, headers: as(uid) });
    const setHost = (uid: string, userId: string) =>
      ctx.app.inject({ method: 'POST', url: `/api/events/${e.id}/host`, headers: as(uid), payload: { userId } });

    expect((await open(MOD)).json().event.host).toBeNull();
    expect((await setHost(RANDO, RANDO)).statusCode).toBe(403);
    expect((await setHost(MOD, '999999999999999999')).json().error).toMatch(/isn’t in the server/);

    const done = await setHost(MOD, RANDO);
    expect(done.json().event.host).toEqual({ id: RANDO, name: 'Rando' });
    expect(done.json().roster.going[0]).toMatchObject({ userId: RANDO, isHost: true });
    expect((await open(RANDO)).statusCode).toBe(200);
    const handOn = await setHost(RANDO, HOST);
    expect(handOn.statusCode).toBe(403);
    expect(handOn.json().error).toMatch(/Only mods/);
  });
});

describe('API', () => {
  it('needs sign in', async () => {
    expect((await ctx.app.inject({ url: '/api/events' })).statusCode).toBe(401);
  });

  it('my events: hosts see theirs, others see none, mods see all', async () => {
    const list = (uid: string) => ctx.app.inject({ url: '/api/events', headers: as(uid) }).then((r) => r.json());
    expect((await list(HOST)).map((e: { title: string }) => e.title)).toEqual(['Board games']);
    expect(await list(RANDO)).toEqual([]);
    expect((await list(MOD)).length).toBe(1);
  });

  it('settings page is host/mod only', async () => {
    expect((await ctx.app.inject({ url: `/api/events/${ctx.e.id}`, headers: as(RANDO) })).statusCode).toBe(403);
    const r = await ctx.app.inject({ url: `/api/events/${ctx.e.id}`, headers: as(MOD) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.roster.going[0]).toMatchObject({ name: 'Host', isHost: true });
    expect(body.event.when).toMatch(/P[SD]T$/);
    expect(body.log.map((l: { action: string }) => l.action)).toContain('created the event');
  });

  it('any member can view an event, without the host-only parts', async () => {
    const url = `/api/events/${ctx.e.id}/view`;
    expect((await ctx.app.inject({ url })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: '/api/events/999/view', headers: as(RANDO) })).statusCode).toBe(404);
    ctx.rsvp.join(ctx.e, { userId: RANDO, displayName: 'Rando', source: 'button' });
    const r = await ctx.app.inject({ url, headers: as(RANDO) });
    expect(r.json()).toMatchObject({
      title: 'Board games', hostName: 'Host', mine: 'going', canManage: false,
      going: [{ name: 'Host', isHost: true, isMe: false }, { name: 'Rando', isHost: false, isMe: true }],
    });
    for (const hidden of ['log', 'notifyHost', 'confirm', 'limits']) expect(r.json()).not.toHaveProperty(hidden);
    expect(r.body).not.toContain(HOST);
    for (const who of [HOST, MOD, ADMIN]) expect((await ctx.app.inject({ url, headers: as(who) })).json().canManage).toBe(true);
  });

  it('refuses every kind of change from a regular member, even one who is Going', async () => {
    ctx.rsvp.join(ctx.e, { userId: RANDO, displayName: 'Rando', source: 'button' });
    const role = ctx.rsvp.roles.create(ctx.e.id, { name: 'Setup', cap: null, countsTowardGoing: false });
    // Read from the source, so a route added later is checked too.
    const source = readFileSync(new URL('../src/web/server.ts', import.meta.url), 'utf8');
    const routes = [...source.matchAll(/app\.(post|patch|put|delete)\(\s*'(\/api\/[^']+)'/g)].map((m) => [m[1].toUpperCase(), m[2]]);
    expect(routes.length).toBe([...source.matchAll(/app\.(post|patch|put|delete)\(/g)].length - 1); // all but /auth/logout
    expect(routes.length).toBeGreaterThan(15);
    const state = () => JSON.stringify([ctx.rsvp.getEvent(ctx.e.id), ctx.rsvp.roster(ctx.e), ctx.rsvp.roles.list(ctx.e.id), ctx.store.logFor(ctx.e.id, 200)]);
    const before = state();
    for (const [method, path] of routes) {
      const url = path.replace(':id', String(ctx.e.id)).replace(':userId', HOST).replace(':roleId', String(role.id));
      const send = (headers: Record<string, string>) => ctx.app.inject({ method: method as 'POST', url, headers, payload: {} });
      expect([method, path, (await send(as(RANDO))).statusCode]).toEqual([method, path, 403]);
      expect([method, path, (await send({ 'x-requested-with': 'john-events' })).statusCode]).toEqual([method, path, 401]);
    }
    expect(state()).toBe(before);
    for (const fn of [ctx.bridge.editDiscordEvent, ctx.bridge.send, ctx.bridge.dm]) expect(fn).not.toHaveBeenCalled();
  });

  it('rejects writes without our header (CSRF)', async () => {
    const r = await ctx.app.inject({
      method: 'POST', url: `/api/events/${ctx.e.id}/settings`,
      headers: { cookie: as(HOST).cookie }, payload: { signupsOpen: false },
    });
    expect(r.statusCode).toBe(403);
  });

  it('edits details, toggles, and logs via web', async () => {
    const when = '2030-07-11T20:00';
    const r = await ctx.app.inject({
      method: 'PATCH', url: `/api/events/${ctx.e.id}`, headers: as(HOST),
      payload: { title: 'Board games!', description: 'bring snacks', location: 'Glass Die', when, cap: 6, repeat: 'weekly' },
    });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.event).toMatchObject({ title: 'Board games!', cap: 6, repeat: 'weekly', whenInput: when });
    expect(ctx.bridge.editDiscordEvent).toHaveBeenCalled();

    const t = await ctx.app.inject({
      method: 'POST', url: `/api/events/${ctx.e.id}/settings`, headers: as(HOST),
      payload: { signupsOpen: false, notifyHost: true, rolesEnabled: true },
    });
    expect(t.json().event).toMatchObject({ signupsOpen: false, notifyHost: true, rolesEnabled: true });
    const actions = t.json().log.map((l: { action: string; via: string }) => `${l.action} (${l.via})`);
    expect(actions).toContain('changed the roles: off → on (web)');
    expect(actions).toContain('changed signups: open → closed (web)');
  });

  it('bad input gets a readable 400', async () => {
    const r = await ctx.app.inject({
      method: 'PATCH', url: `/api/events/${ctx.e.id}`, headers: as(HOST),
      payload: { title: '', description: '', location: '', when: '2030-07-11T20:00', cap: null },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/title/);
  });

  it('roster add/remove and roles', async () => {
    let r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/people`, headers: as(HOST), payload: { userId: RANDO } });
    expect(r.json().outcome).toBe('going');
    r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/roles`, headers: as(HOST), payload: { name: 'Setup (6:00)', cap: 2 } });
    expect(r.json().roles[0]).toMatchObject({ name: 'Setup (6:00)', cap: 2, countsTowardGoing: true });
    ctx.rsvp.roles.give(r.json().roles[0].id, RANDO);
    r = await ctx.app.inject({ url: `/api/events/${ctx.e.id}`, headers: as(HOST) });
    expect(r.json().roles[0].people).toEqual(['Rando']);
    r = await ctx.app.inject({ method: 'DELETE', url: `/api/events/${ctx.e.id}/people/${RANDO}`, headers: as(HOST) });
    expect(r.json().roster.going.map((p: { name: string }) => p.name)).toEqual(['Host']);
    expect(r.json().roles[0].people).toEqual([]); // leaving drops their roles
  });

  it('lets a waitlisted person in over the limit, without changing it', async () => {
    ctx.store.update(ctx.e, { ...ctx.e, description: 'Limit: 1' } as never);
    const url = `/api/events/${ctx.e.id}/people/${RANDO}/let-in`;
    ctx.rsvp.join(ctx.rsvp.getEvent(ctx.e.id)!, { userId: RANDO, displayName: 'Rando', source: 'button' });
    expect((await ctx.app.inject({ method: 'POST', url, headers: as(RANDO) })).statusCode).toBe(403);
    const r = await ctx.app.inject({ method: 'POST', url, headers: as(HOST) });
    expect(r.json().roster.going.map((p: { name: string }) => p.name)).toEqual(['Host', 'Rando']);
    expect(r.json().roster.waitlist).toEqual([]);
    expect(r.json().event.effectiveCap).toBe(1);
    expect(r.json().log[0]).toMatchObject({ who: 'Host', action: 'moved Rando from the waitlist → going', via: 'web' });
    expect(ctx.bridge.handleResult).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ promoted: [expect.objectContaining({ userId: RANDO })] }));
    expect((await ctx.app.inject({ method: 'POST', url, headers: as(HOST) })).statusCode).toBe(400);
  });

  it('shows each role’s waitlist, and moves someone into the role over its limit', async () => {
    ctx.store.setFlag(ctx.e.id, 'rolesEnabled', true);
    const player = ctx.rsvp.roles.create(ctx.e.id, { name: 'Player', cap: 1, countsTowardGoing: true });
    const e = ctx.rsvp.getEvent(ctx.e.id)!;
    ctx.rsvp.pickRole(e, player.id, { userId: HOST, displayName: 'Host', source: 'button' });
    ctx.rsvp.pickRole(e, player.id, { userId: RANDO, displayName: 'Rando', source: 'button' });
    const before = (await ctx.app.inject({ url: `/api/events/${e.id}`, headers: as(HOST) })).json();
    expect(before.roster.waitlist[0]).toMatchObject({ name: 'Rando', waitingFor: 'Player' });
    expect(before.roles[0].waiting).toEqual([{ userId: RANDO, name: 'Rando' }]);
    const r = await ctx.app.inject({ method: 'POST', url: `/api/events/${e.id}/people/${RANDO}/let-in`, headers: as(HOST), payload: { roleId: player.id } });
    expect(r.json().roles[0]).toMatchObject({ people: ['Host', 'Rando'], waiting: [] });
    expect(r.json().log[0]).toMatchObject({ who: 'Host', action: 'moved Rando from the waitlist → Player' });
  });

  it('messages and polls validate and send to the forum fallback with pings', async () => {
    let r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/message`, headers: as(HOST), payload: { text: 'hi', who: 'going', how: 'forum' } });
    expect(r.json().report).toMatchObject({ where: '<#rem>', tagged: 1 });
    const sent = ctx.bridge.send.mock.calls.map((c) => c[1] as { allowedMentions: { parse: string[]; users?: string[] } });
    expect(sent.every((m) => m.allowedMentions.parse.length === 0)).toBe(true);
    r = await ctx.app.inject({
      method: 'POST', url: `/api/events/${ctx.e.id}/poll`, headers: as(HOST),
      payload: { question: 'Pizza?', answers: ['yes', 'x'.repeat(56)], hours: 24, multi: false, who: 'going', how: 'dm' },
    });
    expect(r.statusCode).toBe(400);
    r = await ctx.app.inject({
      method: 'POST', url: `/api/events/${ctx.e.id}/poll`, headers: as(HOST),
      payload: { question: 'Pizza?', answers: ['yes', 'no'], hours: 24, multi: true, who: 'going', how: 'dm' },
    });
    expect(r.json().report).toMatchObject({ where: 'DMs', tagged: 1, failed: 0 });
  });

  it('a started event keeps its time; other edits still work', async () => {
    ctx.store.setStatus(ctx.e.id, 'active');
    const base = { description: '', location: 'Glass Die', cap: null };
    let r = await ctx.app.inject({
      method: 'PATCH', url: `/api/events/${ctx.e.id}`, headers: as(HOST),
      payload: { ...base, title: 'Board games', when: '2030-07-11T20:00' },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/already started/);
    expect(ctx.bridge.editDiscordEvent).not.toHaveBeenCalled();
    const whenInput = (await ctx.app.inject({ url: `/api/events/${ctx.e.id}`, headers: as(HOST) })).json().event.whenInput;
    r = await ctx.app.inject({
      method: 'PATCH', url: `/api/events/${ctx.e.id}`, headers: as(HOST),
      payload: { ...base, title: 'Board games 2', when: whenInput },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().event.title).toBe('Board games 2');
  });

  it('if Discord refuses the edit, nothing changes here either', async () => {
    const before = ctx.rsvp.getEvent(ctx.e.id)!;
    for (const err of [new Error('Missing Permissions'), new UserError('This event has already started')]) {
      ctx.bridge.editDiscordEvent.mockRejectedValueOnce(err);
      const r = await ctx.app.inject({
        method: 'PATCH', url: `/api/events/${ctx.e.id}`, headers: as(HOST),
        payload: { title: 'Moved', description: '', location: 'Glass Die', when: '2030-07-11T20:00', cap: null },
      });
      expect(r.statusCode).toBe(400);
      expect(ctx.rsvp.getEvent(ctx.e.id)).toMatchObject({ title: before.title, startAt: before.startAt });
    }
    expect(ctx.bridge.handleResult).not.toHaveBeenCalled();
  });

  it('with roles on, the role limits set the total and the RSVP limit is ignored', async () => {
    ctx.store.applyEdit(ctx.e, { title: ctx.e.title, description: '', location: 'Glass Die', startAt: ctx.e.startAt, endAt: ctx.e.endAt, cap: 5 });
    await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/settings`, headers: as(HOST), payload: { rolesEnabled: true } });
    let r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/roles`, headers: as(HOST), payload: { name: 'Player', cap: 8 } });
    expect(r.statusCode).toBe(200); // bigger than the old RSVP limit of 5 is fine now
    r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/roles`, headers: as(HOST), payload: { name: 'Audience', cap: 10 } });
    expect(r.json().event).toMatchObject({ effectiveCap: 18, rolesSetCap: true });
    const audience = r.json().roles[1].id;
    r = await ctx.app.inject({ method: 'PATCH', url: `/api/events/${ctx.e.id}/roles/${audience}`, headers: as(HOST), payload: { cap: null } });
    expect(r.json().event.effectiveCap).toBeNull(); // an unlimited role = no total
    r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/settings`, headers: as(HOST), payload: { rolesEnabled: false } });
    expect(r.json().event).toMatchObject({ effectiveCap: 5, rolesSetCap: false }); // back to the RSVP limit
  });

  it('DMs need someone to send to; the forum post works with nobody', async () => {
    ctx.rsvp.leave(ctx.e, { userId: HOST, source: 'button' });
    let r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/message`, headers: as(HOST), payload: { text: 'hi', who: 'going', how: 'dm' } });
    expect(r.statusCode).toBe(400);
    r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/message`, headers: as(HOST), payload: { text: 'hi', who: 'going', how: 'forum' } });
    expect(r.json().report).toMatchObject({ tagged: 0 });
  });

  it('calendar: any member sees every event; manage link only for host/mod', async () => {
    const month = new Date(ctx.e.startAt).toLocaleString('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).slice(0, 7);
    const get = (uid: string) => ctx.app.inject({ url: `/api/calendar?month=${month}`, headers: as(uid) }).then((r) => r.json());
    const rando = await get(RANDO);
    expect(rando.events).toHaveLength(1);
    expect(rando.events[0]).toMatchObject({ title: 'Board games', canManage: false, going: 1, mine: null, hostName: 'Host' });
    expect((await get(HOST)).events[0]).toMatchObject({ canManage: true, mine: 'going' });
    expect((await ctx.app.inject({ url: '/api/calendar?month=nope', headers: as(RANDO) })).statusCode).toBe(400);
    expect((await ctx.app.inject({ url: '/api/calendar' })).statusCode).toBe(401);
  });

  it('cancel', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/cancel`, headers: as(HOST), payload: { message: 'rain' } });
    expect(r.json().event.status).toBe('cancelled');
  });

  it('asks Going to confirm: pings each by ID, then shows who reacted', async () => {
    const url = `/api/events/${ctx.e.id}/confirm`;
    expect((await ctx.app.inject({ method: 'POST', url, headers: as(HOST) })).statusCode).toBe(400); // only the host is Going
    ctx.rsvp.join(ctx.e, { userId: RANDO, displayName: 'Rando', source: 'button' });
    ctx.rsvp.join(ctx.e, { userId: MOD, displayName: 'Mod', source: 'button' });
    expect((await ctx.app.inject({ method: 'POST', url, headers: as(RANDO) })).statusCode).toBe(403);
    ctx.bridge.reactors.mockResolvedValue([RANDO]);
    const r = await ctx.app.inject({ method: 'POST', url, headers: as(HOST) });
    expect(r.statusCode).toBe(200);
    expect(r.json().report.tagged).toBe(2);
    const sends = ctx.bridge.send.mock.calls as unknown as [string, { content: string; allowedMentions: { parse: string[]; users?: string[] } }][];
    expect(sends[0][1].content).toMatch(/Still coming to Board games/);
    expect(sends[0][1].allowedMentions).toEqual({ parse: [] });
    expect(sends[1][1].allowedMentions).toEqual({ parse: [], users: [RANDO, MOD] });
    expect(ctx.bridge.react).toHaveBeenCalledWith('rem', 'msg1', ['👍', '❤️']);
    const d = r.json().detail;
    expect(d.confirm).toMatchObject({ readable: true, count: 1, of: 2 });
    const going = Object.fromEntries(d.roster.going.map((p: { userId: string; confirmed: boolean }) => [p.userId, p.confirmed]));
    expect(going[RANDO]).toBe(true);
    expect(going[MOD]).toBe(false);
  });

  it('only server admins can rename, not hosts or mods', async () => {
    const url = `/api/events/${ctx.e.id}/name`;
    await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/people`, headers: as(HOST), payload: { userId: RANDO } });
    for (const who of [HOST, MOD]) {
      expect((await ctx.app.inject({ method: 'POST', url, headers: as(who), payload: { userId: RANDO, name: 'R' } })).statusCode).toBe(403);
    }
    const r = await ctx.app.inject({ method: 'POST', url, headers: as(ADMIN), payload: { userId: RANDO, name: '  Joel  ' } });
    expect(r.statusCode).toBe(200);
    const person = r.json().roster.going.find((p: { userId: string }) => p.userId === RANDO);
    expect(person.name).toBe('Joel');
    expect(r.json().me.isAdmin).toBe(true);
    expect(r.json().log.some((l: { action: string }) => /renamed .* → Joel/.test(l.action))).toBe(true);
    const back = await ctx.app.inject({ method: 'POST', url, headers: as(ADMIN), payload: { userId: RANDO, name: '' } });
    expect(back.json().roster.going.find((p: { userId: string }) => p.userId === RANDO).name).toBe(person.serverName);
  });
});

describe('calendar feeds and skipping', () => {
  it('private feed: token checked, mine vs all, members only', async () => {
    const other = ctx.store.create({
      discordEventId: 'd2', guildId: 'g', title: 'Hike', description: 'Bring water', location: 'Peak',
      startAt: Date.now() + 2 * 86_400_000, endAt: null, hostId: MOD, status: 'scheduled',
    });
    expect(other.id).toBeGreaterThan(0);
    const feeds = (await ctx.app.inject({ url: '/api/feeds', headers: as(RANDO) })).json() as { mine: string; all: string };
    expect(feeds.mine).toMatch(new RegExp(`^http://localhost:3000/feed/${RANDO}/[\\w-]{32}/mine\\.ics$`));
    const path = (u: string) => u.replace('http://localhost:3000', '');
    const mine = await ctx.app.inject({ url: path(feeds.mine) });
    expect(mine.statusCode).toBe(200);
    expect(mine.headers['content-type']).toContain('text/calendar');
    expect(mine.body).not.toContain('SUMMARY:');
    const all = await ctx.app.inject({ url: path(feeds.all) });
    expect(all.body).toContain('SUMMARY:Board games');
    expect(all.body).toContain('SUMMARY:Hike');
    const hostFeed = (await ctx.app.inject({ url: '/api/feeds', headers: as(HOST) })).json() as { mine: string };
    const hostMine = await ctx.app.inject({ url: path(hostFeed.mine) });
    expect(hostMine.body).toContain('SUMMARY:Board games');
    expect(hostMine.body).not.toContain('SUMMARY:Hike');
    // Someone else's token, or a stranger, gets nothing.
    expect((await ctx.app.inject({ url: path(feeds.all).replace(RANDO, HOST) })).statusCode).toBe(404);
    const stranger = path(feeds.all).replace(RANDO, '999999999999999999');
    expect((await ctx.app.inject({ url: stranger })).statusCode).toBe(404);
  });

  it('single event .ics for Apple Calendar needs the right signature', async () => {
    const { eventIcsSig } = await import('../src/web/session.js');
    const good = await ctx.app.inject({ url: `/ics/${ctx.e.id}/${eventIcsSig(secret, ctx.e.id)}.ics` });
    expect(good.statusCode).toBe(200);
    expect(good.headers['content-type']).toContain('text/calendar');
    expect(good.body).toContain('SUMMARY:Board games');
    expect(good.body.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect((await ctx.app.inject({ url: `/ics/${ctx.e.id}/${eventIcsSig(secret, ctx.e.id + 1)}.ics` })).statusCode).toBe(404);
    expect((await ctx.app.inject({ url: `/ics/999/${eventIcsSig(secret, 999)}.ics` })).statusCode).toBe(404);
    // Nothing in it asks a calendar app to subscribe.
    expect(good.body).not.toMatch(/REFRESH-INTERVAL|X-PUBLISHED-TTL|X-WR-CALNAME/);
  });

  it('Add to Apple Calendar page, and buttons posted before it existed', async () => {
    const { eventIcsSig } = await import('../src/web/session.js');
    const sig = eventIcsSig(secret, ctx.e.id);
    const page = await ctx.app.inject({ url: `/add/${ctx.e.id}/${sig}` });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain(`http://localhost:3000/ics/${ctx.e.id}/${sig}.ics?file=1`);
    expect(page.body).toContain('calendar.google.com/calendar/render');
    expect((await ctx.app.inject({ url: `/add/${ctx.e.id}/nope` })).statusCode).toBe(404);

    const browser = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
    const old = await ctx.app.inject({ url: `/ics/${ctx.e.id}/${sig}.ics`, headers: browser });
    expect(old.statusCode).toBe(302);
    expect(old.headers.location).toBe(`http://localhost:3000/add/${ctx.e.id}/${sig}`);
    const file = await ctx.app.inject({ url: `/ics/${ctx.e.id}/${sig}.ics?file=1`, headers: browser });
    expect(file.headers['content-type']).toContain('text/calendar');
  });

  it('the Add to calendar page escapes what hosts type', async () => {
    const { addPage } = await import('../src/web/addPage.js');
    const item = { uid: 'x', startAt: Date.UTC(2027, 0, 2, 3), endAt: null, title: '<script>x</script>', description: '', location: '"><img src=x>', url: null, cancelled: false };
    const html = addPage({ item, timezone: 'America/Los_Angeles', fileUrl: 'https://x/ics', googleUrl: 'https://g' });
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<img');
    expect(html).toContain('Friday, January 1 at 7:00 PM PST');
  });

  it('role gate from the website: host only, known roles only', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/gate`, headers: as(HOST), payload: { roleIds: ['111111111111111111'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().event.allowedRoles).toEqual([{ id: '111111111111111111', name: 'Hikers', color: null }]);
    const bad = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/gate`, headers: as(HOST), payload: { roleIds: ['999999999999999999'] } });
    expect(bad.statusCode).toBe(400);
    const rando = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/gate`, headers: as(RANDO), payload: { roleIds: [] } });
    expect(rando.statusCode).toBe(403);
  });

  it('skip and bring back a date from the settings page', async () => {
    ctx.store.setRepeat(ctx.e.id, 'weekly');
    const d = (await ctx.app.inject({ url: `/api/events/${ctx.e.id}`, headers: as(HOST) })).json();
    expect(d.event.dates.length).toBe(8);
    const second = d.event.dates[1].date;
    const res = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/skip`, headers: as(HOST), payload: { date: second, skip: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json().event.dates[1].skipped).toBe(true);
    const nope = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/skip`, headers: as(RANDO), payload: { date: second, skip: false } });
    expect(nope.statusCode).toBe(403);
    const back = await ctx.app.inject({ method: 'POST', url: `/api/events/${ctx.e.id}/skip`, headers: as(HOST), payload: { date: second, skip: false } });
    expect(back.json().event.dates[1].skipped).toBe(false);
  });
});
