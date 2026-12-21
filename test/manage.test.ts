import { describe, expect, it, vi } from 'vitest';
import { PermissionsBitField, PermissionFlagsBits as P } from 'discord.js';
import { DateTime } from 'luxon';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { Management, isMod, managementPages, mgmtId, parseMgmtId } from '../src/discord/manage.js';
import { EventActions } from '../src/discord/actions.js';
import type { Config } from '../src/config.js';

const tz = 'America/Los_Angeles';
function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const ctx = { rsvp, timezone: tz, guildId: 'g' };
  const mk = (i = 0) =>
    store.create({
      discordEventId: `d${i}${Math.random()}`, guildId: 'g', title: `Event ${i}`, description: 'Limit: 2', location: 'Here',
      startAt: Date.now() + (i + 1) * 86_400_000, endAt: Date.now() + (i + 1) * 86_400_000 + 7_200_000, hostId: 'host', status: 'scheduled',
    });
  return { store, rsvp, ctx, mk };
}
const count = (c: any): number => 1 + (c.components ?? []).reduce((n: number, x: any) => n + count(x), 0);

describe('management panel', () => {
  it('3 events per page, within 40 components, with page numbers and repeat label', () => {
    const { store, ctx, mk } = setup();
    for (let i = 0; i < 9; i++) mk(i);
    store.setRepeat(store.upcoming()[0].id, 'weekly');
    const pages = managementPages(ctx, store.upcoming(), 'https://events.example');
    expect(pages).toHaveLength(3);
    for (const p of pages) expect(count(p.toJSON())).toBeLessThanOrEqual(40);
    const json = JSON.stringify(pages[0].toJSON());
    expect(json).toContain('Page 1 of 3');
    expect(json).toContain('Repeats weekly');
    expect(json).toContain('(weekly)');
    expect(json).toContain('[Settings →](https://events.example/events/');
  });

  it('Create an event + Advanced Settings on top of page 1 and bottom of the last page; End only while live', () => {
    const { store, ctx, mk } = setup();
    for (let i = 0; i < 5; i++) mk(i);
    const live = mk(9);
    store.applyEdit(live, { ...live, startAt: Date.now() - 60_000, endAt: Date.now() + 3_600_000 });
    const pages = managementPages(ctx, store.upcoming(), 'https://events.example').map((p) => JSON.stringify(p.toJSON()));
    expect(pages).toHaveLength(2);
    const first = pages[0];
    const last = pages[1];
    expect(first.indexOf('mgmt:create:0')).toBeLessThan(first.indexOf('Page 1 of 2'));
    expect(first).toContain('mgmt:advanced:0');
    expect(last.lastIndexOf('mgmt:create:1')).toBeGreaterThan(last.indexOf('Page 2 of 2'));
    expect(first).toContain(`mgmt:end:${live.id}`);
    expect(first).not.toContain(`mgmt:end:${store.upcoming()[1].id}`);
    expect(JSON.stringify(managementPages(ctx, [], undefined)[0].toJSON())).toContain('mgmt:create:0');
  });

  it('never repeats a custom ID in one message (Discord rejects the whole panel)', () => {
    for (const n of [0, 1, 3, 4, 7]) {
      const { store, ctx, mk } = setup();
      for (let i = 0; i < n; i++) mk(i);
      for (const p of managementPages(ctx, store.upcoming(), 'https://events.example')) {
        const ids = [...JSON.stringify(p.toJSON()).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]);
        expect(ids.length).toBeGreaterThan(0);
        expect(new Set(ids).size).toBe(ids.length);
      }
    }
  });

  it('round-trips ids', () => {
    expect(parseMgmtId(mgmtId('cancel-submit', 7))).toEqual({ action: 'cancel-submit', eventId: 7 });
    expect(parseMgmtId('rsvp:join:1')).toBeNull();
  });
});

describe('isMod', () => {
  const member = (perms: bigint[], roles: string[] = []) =>
    ({ permissions: new PermissionsBitField(perms), roles: { cache: new Map(roles.map((r) => [r, {}])) } }) as never;
  it('admins, server managers, event managers and mod roles', () => {
    expect(isMod(member([P.Administrator]), [])).toBe(true);
    expect(isMod(member([P.ManageEvents]), [])).toBe(true);
    expect(isMod(member([], ['mods']), ['mods'])).toBe(true);
    expect(isMod(member([P.SendMessages]), ['mods'])).toBe(false);
  });
});

describe('Management actions', () => {
  function fakeModal(customId: string, userId: string, fields: Record<string, string>, perms: bigint[] = []) {
    const replies: string[] = [];
    return {
      replies,
      i: {
        customId,
        user: { id: userId },
        member: { permissions: new PermissionsBitField(perms), roles: { cache: new Map() } },
        isButton: () => false,
        isModalSubmit: () => true,
        isStringSelectMenu: () => false,
        fields: {
          getTextInputValue: (k: string) => fields[k] ?? '',
          getStringSelectValues: (k: string) => [fields[k]],
        },
        reply: async (m: { content: string }) => replies.push(m.content),
        deferReply: async () => {},
        deferred: false,
        replied: false,
        editReply: async (m: string | { content: string }) => replies.push(typeof m === 'string' ? m : m.content),
      } as never,
    };
  }
  function host() {
    return {
      afterChange: vi.fn(async () => {}),
      handleResult: vi.fn(async () => {}),
      discordRecurs: vi.fn(async () => false),
      editDiscordEvent: vi.fn(async () => {}),
      refreshAll: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      dm: vi.fn(async () => true),
      displayName: vi.fn(async (id: string) => id.toUpperCase()),
    };
  }
  const cfg = { modRoleIds: [] } as unknown as Config;
  const make = (store: EventStore, rsvp: RsvpService, ctx: any, h = host()) =>
    new Management(cfg, rsvp, ctx, new EventActions(cfg, store, rsvp, h));

  it('blocks people who are not the host or a mod', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk();
    const m = make(store, rsvp, ctx);
    const f = fakeModal(mgmtId('edit-submit', e.id), 'rando', {});
    await m.handle(f.i);
    expect(f.replies[0]).toMatch(/Only the host or a mod/);
  });

  it('edit: casual date, cap, keeps length, re-arms reminders, pushes to Discord, promotes', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk();
    store.markReminder(e.id, 'hour');
    for (const u of ['host', 'a', 'b']) rsvp.join(e, { userId: u, displayName: u, source: 'button' });
    expect(rsvp.roster(e).waitlist.map((r) => r.userId)).toEqual(['b']);
    const h = host();
    const m = make(store, rsvp, ctx, h);
    const year = DateTime.now().setZone(tz).year + 1;
    const f = fakeModal(mgmtId('edit-submit', e.id), 'host', {
      title: 'New title', when: `7/11/${year} 8pm`, where: 'There', cap: '5', about: 'Bring snacks',
    });
    await m.handle(f.i);
    const row = rsvp.getEvent(e.id)!;
    expect(row.title).toBe('New title');
    expect(DateTime.fromMillis(row.startAt, { zone: tz }).toFormat('M/d HH:mm')).toBe('7/11 20:00');
    expect(row.endAt! - row.startAt).toBe(7_200_000);
    expect(row.cap).toBe(5);
    expect(row.reminderHourSent).toBe(false);
    expect(h.editDiscordEvent).toHaveBeenCalledOnce();
    expect(rsvp.roster(row).going.map((r) => r.userId)).toEqual(['host', 'a', 'b']);
    expect(f.replies.at(-1)).toContain('Saved');
  });

  it('create: makes a Discord event hosted by the clicker, with places; refuses people without Create Events', async () => {
    const { store, rsvp, ctx } = setup();
    const h = {
      ...host(),
      createDiscordEvent: vi.fn(async (input: any, hostId: string, cap: number | null) =>
        store.create({ discordEventId: 'new', guildId: 'g', title: input.name, description: input.description, location: input.location,
          startAt: input.startAt, endAt: input.endAt, hostId, cap, status: 'scheduled' } as never)),
    };
    const m = make(store, rsvp, ctx, h);
    const year = DateTime.now().setZone(tz).year + 1;
    const fields = { title: 'Taco night', when: `7/11/${year} 8pm`, where: 'My place', cap: '8', about: 'Bring salsa' };
    const nope = fakeModal(mgmtId('create-submit', 0), 'someone', fields);
    await m.handle(nope.i);
    expect(h.createDiscordEvent).not.toHaveBeenCalled();
    expect(nope.replies.at(-1)).toContain('Create Events');

    const ok = fakeModal(mgmtId('create-submit', 0), 'maker', fields, [P.CreateEvents]);
    await m.handle(ok.i);
    expect(h.createDiscordEvent).toHaveBeenCalledOnce();
    const [input, hostId, cap] = h.createDiscordEvent.mock.calls[0];
    expect(hostId).toBe('maker');
    expect(cap).toBe(8);
    expect(input.endAt - input.startAt).toBe(2 * 3_600_000);
    expect(ok.replies.at(-1)).toContain('Taco night');

    expect(JSON.stringify(ok.replies)).toBeDefined();
    // Then the "Does it repeat?" pick sets the repeat and explains skipping.
    const made = store.upcoming().find((x) => x.title === 'Taco night')!;
    const updates: any[] = [];
    const pick = {
      customId: mgmtId('create-repeat', made.id), user: { id: 'maker' },
      member: { permissions: new PermissionsBitField([P.CreateEvents]), roles: { cache: new Map() } },
      isButton: () => false, isModalSubmit: () => false, isStringSelectMenu: () => true,
      values: ['biweekly'], deferred: false, replied: false,
      update: async (m: any) => updates.push(m), reply: async (m: any) => updates.push(m),
    } as never;
    await m.handle(pick);
    expect(rsvp.getEvent(made.id)!.repeat).toBe('biweekly');
    expect(updates[0].content).toContain('every 2 weeks');
    expect(updates[0].content).toContain('Skip a date');

    const letters = fakeModal(mgmtId('create-submit', 0), 'maker', { ...fields, cap: 'pere' }, [P.CreateEvents]);
    await m.handle(letters.i);
    expect(letters.replies.at(-1)).toContain('**pere** isn’t a number');
    expect(letters.replies.at(-1)).toContain('RSVP limit');

    const past = fakeModal(mgmtId('create-submit', 0), 'maker', { ...fields, when: `7/11/${year - 3} 8pm` }, [P.CreateEvents]);
    await m.handle(past.i);
    expect(past.replies.at(-1)).toContain('past');
    expect(h.createDiscordEvent).toHaveBeenCalledOnce();
  });

  it('Advanced Settings: link for hosts and mods, a polite no for everyone else', async () => {
    const { store, rsvp, ctx, mk } = setup();
    mk();
    const m = new Management({ modRoleIds: [], websiteUrl: 'https://events.example' } as unknown as Config, rsvp, ctx,
      new EventActions(cfg, store, rsvp, host()));
    const click = (userId: string, perms: bigint[] = []) => {
      const out: any[] = [];
      const i = {
        customId: mgmtId('advanced', 0), user: { id: userId },
        member: { permissions: new PermissionsBitField(perms), roles: { cache: new Map() } },
        isButton: () => true, isModalSubmit: () => false,
        reply: async (r: any) => out.push(r),
      } as never;
      return { i, out };
    };
    const rando = click('rando');
    await m.handle(rando.i);
    expect(rando.out[0].content).toContain('hosts and mods');
    expect(JSON.stringify(rando.out[0])).not.toContain('events.example');
    for (const c of [click('host'), click('mod', [P.ManageGuild])]) {
      await m.handle(c.i);
      expect(JSON.stringify(c.out[0].components.map((r: any) => r.toJSON()))).toContain('https://events.example/events');
    }
  });

  it('end: only while the event is on', async () => {
    const { store, rsvp, mk } = setup();
    const h = { ...host(), endDiscordEvent: vi.fn(async () => {}) };
    const actions = new EventActions(cfg, store, rsvp, h as never);
    const e = mk();
    await expect(actions.end(e, 'host', 'panel' as never)).rejects.toThrow('hasn’t started');
    const live = store.applyEdit(e, { ...e, startAt: Date.now() - 60_000, endAt: Date.now() + 3_600_000 });
    await actions.end(live, 'host', 'panel' as never);
    expect(h.endDiscordEvent).toHaveBeenCalledOnce();
  });

  it('edit: rejects a bad date and changes nothing', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk();
    const m = make(store, rsvp, ctx);
    const f = fakeModal(mgmtId('edit-submit', e.id), 'host', { title: 'X', when: 'whenever', cap: '' });
    await m.handle(f.i);
    expect(f.replies[0]).toMatch(/Couldn't read/);
    expect(rsvp.getEvent(e.id)!.title).toBe('Event 0');
  });

  it('repeat', async () => {
    const { store, rsvp, ctx, mk } = setup();
    const e = mk();
    const m = make(store, rsvp, ctx);
    await m.handle(fakeModal(mgmtId('repeat-submit', e.id), 'host', { repeat: 'biweekly' }).i);
    expect(rsvp.getEvent(e.id)!.repeat).toBe('biweekly');
  });

  it('lists show the server name, refreshed when it changes; nobody can rename anyone', () => {
    const { rsvp, mk } = setup();
    const e = mk();
    const other = mk(1);
    rsvp.join(e, { userId: 'u', displayName: 'Starlight', source: 'button' });
    rsvp.join(other, { userId: 'u', displayName: 'Starlight', source: 'button' });
    expect(rsvp.openSignupUserIds()).toEqual(['u']);
    expect(rsvp.updateName('u', 'Joel').sort()).toEqual([e.id, other.id].sort());
    expect(rsvp.nameFor(rsvp.roster(e).going[0])).toBe('Joel');
    expect(rsvp.updateName('u', 'Joel')).toEqual([]); // no change, no redraw
    expect((rsvp as unknown as Record<string, unknown>).setNameOverride).toBeUndefined();
  });
});
