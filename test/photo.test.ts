import { describe, expect, it, vi } from 'vitest';
import { Collection, MessageFlags, PermissionsBitField } from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { photoType, photoUrl } from '../src/events/photo.js';
import { boardPages, forumButtons, newEventsMessage, photoEmbeds, signupCard } from '../src/discord/render.js';
import { Forum } from '../src/discord/forum.js';
import { EventActions } from '../src/discord/actions.js';
import { Management, mgmtId } from '../src/discord/manage.js';
import { buildServer } from '../src/web/server.js';
import { SESSION_COOKIE, makeSession } from '../src/web/session.js';
import type { Config } from '../src/config.js';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3 * 1024 * 1024)]);
const HOST = '1000000000000000001';
const config = {
  timezone: 'America/Los_Angeles', websiteUrl: 'https://site.example', modRoleIds: [],
  web: { clientId: 'c', clientSecret: 's', sessionSecret: 'x'.repeat(40), port: 0, host: '127.0.0.1' },
} as unknown as Config;

function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const ctx = { rsvp, timezone: config.timezone, guildId: 'g', websiteUrl: config.websiteUrl };
  let n = 0;
  const info = (imageHash?: string | null) => ({
    discordEventId: `d${n++}`, guildId: 'g', title: 'Tubing', description: '', location: 'Hill', imageHash,
    startAt: Date.now() + n * 86_400_000, endAt: null, hostId: HOST, status: 'scheduled' as const,
  });
  const bridge = {
    afterChange: vi.fn(async () => {}),
    setDiscordImage: vi.fn(async (_e: unknown, image: string | null) => (image ? 'newhash' : null)),
  };
  const actions = new EventActions(config, store, rsvp, bridge as never);
  return { store, rsvp, ctx, info, bridge, actions };
}
const count = (c: any): number =>
  1 + [...(c.components ?? []), ...(c.accessory ? [c.accessory] : [])].reduce((t: number, x: any) => t + count(x), 0);

describe('photo from the Discord event', () => {
  it('is kept in step with Discord, and left alone when unknown', () => {
    const { store, info } = setup();
    const i = info('abc');
    const e = store.create(i);
    expect(photoUrl(e)).toBe('https://cdn.discordapp.com/guild-events/d0/abc.png?size=1024');
    expect(store.update(e, { ...i, imageHash: undefined }).row.imageHash).toBe('abc');
    expect(store.update(e, { ...i, imageHash: 'def' }).row.imageHash).toBe('def');
    expect(store.update(e, { ...i, imageHash: null }).row.imageHash).toBeNull();
  });

  it('shows on the board, the Details card and #new-events; events without one look like before', () => {
    const { store, ctx, info } = setup();
    const e = store.create(info('abc'));
    const none = store.create(info());
    const board = JSON.stringify(boardPages(ctx, [e, none]).map((p) => p.toJSON()));
    expect(board.match(/guild-events\/d0\/abc\.png/g)).toHaveLength(1);
    expect(board).not.toContain('guild-events/d1');
    expect(JSON.stringify(signupCard(ctx, e).toJSON())).toContain('guild-events/d0/abc.png');
    expect(photoEmbeds(e)[0].toJSON().image?.url).toBe(photoUrl(e));
    expect(photoEmbeds(none)).toEqual([]);
    expect(newEventsMessage(ctx, e)).toMatch(new RegExp(`See it on the website\\]\\(<https://site.example/calendar\\?event=${e.id}>\\)$`));
  });

  it('board pages stay within 40 components and keep every event, with any mix of photos', () => {
    for (const every of [1, 2, 3, 100]) {
      const { store, ctx, info } = setup();
      for (let i = 0; i < 17; i++) store.create(info(i % every === 0 ? 'abc' : null));
      const pages = boardPages(ctx, store.upcoming()).map((p) => p.toJSON());
      for (const p of pages) expect(count(p)).toBeLessThanOrEqual(40);
      expect(JSON.stringify(pages).match(/rsvp:join:/g)).toHaveLength(17);
    }
  });
});

describe('forum post', () => {
  it('redraws an older post once for the photo and the website button, then leaves it alone', async () => {
    const { store, rsvp, ctx, info } = setup();
    const e = store.setForumThread(store.create(info()).id, 't');
    const bare = { ...ctx, websiteUrl: undefined };
    const { forumStarter } = await import('../src/discord/render.js');
    const msg: any = {
      author: { id: 'me' }, content: forumStarter(ctx, e), components: forumButtons(e, bare),
      // Discord's own preview of a link in the text.
      embeds: [{ data: { image: { url: 'https://elsewhere.example/x.png' } } }],
      edit: vi.fn(async (x: any) => void Object.assign(msg, x)),
    };
    const thread = {
      id: 't', name: '', appliedTags: [], archived: false, isThread: () => true,
      edit: async (x: object) => void Object.assign(thread, x), fetchStarterMessage: async () => msg,
    };
    const forum = new Forum({ user: { id: 'me' }, channels: { fetch: async () => thread } } as never, store, ctx, 'forum');
    const sync = async () => { forum.sync(rsvp.getEvent(e.id)!); await forum.idle(); };
    await sync();
    await sync();
    expect(msg.edit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(msg.components)).toContain(`https://site.example/calendar?event=${e.id}`);
    store.setImage(e.id, 'abc');
    await sync();
    await sync();
    expect(msg.edit).toHaveBeenCalledTimes(2);
    expect(msg.embeds[0].data.image.url).toContain('/abc.png');
    store.setImage(e.id, null);
    await sync();
    expect(msg.embeds).toEqual([]);
    // The website moved to another address: same button text, new links.
    const edits = msg.edit.mock.calls.length;
    ctx.websiteUrl = 'https://new.example';
    await sync();
    await sync();
    expect(msg.edit).toHaveBeenCalledTimes(edits + 1);
    expect(JSON.stringify(msg.components)).toContain('https://new.example/');
  });
});

describe('changing the photo', () => {
  it('goes by the file’s contents, not its name', () => {
    expect(photoType(JPG)).toBe('image/jpeg');
    expect(photoType(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(photoType(Buffer.from('RIFF....WEBP'))).toBeNull();
  });

  it('saves nothing if Discord refuses it', async () => {
    const { store, info, bridge, actions } = setup();
    const e = store.create(info('old'));
    bridge.setDiscordImage.mockRejectedValueOnce(new Error('50035'));
    await expect(actions.setPhoto(e, JPG, HOST, 'web')).rejects.toThrow(/Nothing was changed/);
    await expect(actions.setPhoto(e, Buffer.from('%PDF'), HOST, 'web')).rejects.toThrow(/JPG, PNG or GIF/);
    expect(store.open()[0].imageHash).toBe('old');
    expect(bridge.afterChange).not.toHaveBeenCalled();
  });

  it('from Discord: the host uploads one in the pop-up, and can take it off', async () => {
    const { store, rsvp, ctx, info, bridge, actions } = setup();
    const e = store.create(info());
    const m = new Management(config, rsvp, ctx, actions);
    const replies: string[] = [];
    const base = {
      member: { permissions: new PermissionsBitField(), roles: { cache: new Map() } }, isStringSelectMenu: () => false,
      deferReply: vi.fn(async () => {}), editReply: async (x: string) => replies.push(x), reply: async (x: any) => replies.push(x.content),
    };
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JPG));
    const submit = (userId: string) => m.handle({
      ...base, customId: mgmtId('photo-submit', e.id), user: { id: userId }, isButton: () => false, isModalSubmit: () => true,
      fields: { getUploadedFiles: () => new Collection([['1', { url: 'https://cdn.discordapp.com/x', size: JPG.length }]]) },
    } as never);
    await submit('someone-else');
    expect(replies.pop()).toMatch(/Only the host or a mod/);
    await submit(HOST);
    expect(replies.pop()).toMatch(/has its photo/);
    expect(bridge.setDiscordImage.mock.calls[0][1]).toMatch(/^data:image\/jpeg;base64,/);
    expect(rsvp.getEvent(e.id)!.imageHash).toBe('newhash');
    await m.handle({ ...base, customId: mgmtId('photo-remove', e.id), user: { id: HOST }, isButton: () => true, isModalSubmit: () => false } as never);
    expect(rsvp.getEvent(e.id)!.imageHash).toBeNull();
    expect(base.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    fetched.mockRestore();
  });

  it('on the website: host only, a 3 MB upload works, and links from Discord survive signing in', async () => {
    const { store, rsvp, info, actions } = setup();
    const e = store.create(info());
    const member = (id: string) => ({ id, name: id, avatarUrl: null, isMod: false, isAdmin: false });
    Object.assign(actions, { confirmedIds: async () => null });
    const app = await buildServer({
      config, store, rsvp, actions,
      directory: { member: async (id) => member(id), search: async () => [], name: async (id) => id, discordRecurs: async () => false },
      oauth: { exchange: async (c) => c },
    });
    const form = Buffer.concat([
      Buffer.from('--B\r\ncontent-disposition: form-data; name="photo"; filename="photo"\r\ncontent-type: image/jpeg\r\n\r\n'), JPG, Buffer.from('\r\n--B--\r\n'),
    ]);
    const upload = (uid: string) => app.inject({
      method: 'POST', url: `/api/events/${e.id}/photo`, payload: form,
      headers: { cookie: `${SESSION_COOKIE}=${makeSession('x'.repeat(40), uid)}`, 'x-requested-with': 'john-events', 'content-type': 'multipart/form-data; boundary=B' },
    });
    expect((await upload('1000000000000000002')).statusCode).toBe(403);
    const ok = await upload(HOST);
    expect(ok.json().event.photoUrl).toContain('/newhash.png');

    const list = await app.inject({ url: '/api/events', headers: { cookie: `${SESSION_COOKIE}=${makeSession('x'.repeat(40), HOST)}` } });
    expect(list.json()[0].photoUrl).toContain('/newhash.png');

    // The Discord button: any member, no month needed.
    const cal = await app.inject({ url: `/api/calendar?event=${e.id}`, headers: { cookie: `${SESSION_COOKIE}=${makeSession('x'.repeat(40), '1000000000000000002')}` } });
    expect(cal.json().events.map((x: { id: number }) => x.id)).toContain(e.id);

    const land = async (next: string) => {
      const start = await app.inject({ url: `/auth/login?next=${encodeURIComponent(next)}` });
      const jar = Object.fromEntries(start.cookies.map((c) => [c.name, c.value]));
      const back = await app.inject({ url: `/auth/callback?code=${HOST}&state=${jar.je_oauth_state}`, cookies: jar });
      return back.headers.location;
    };
    expect(await land('/calendar?event=12')).toBe('/calendar?event=12');
    expect(await land('/events/3')).toBe('/events/3');
    for (const bad of ['//evil.example', 'https://evil.example', '/\\evil.example', '/auth/logout']) expect(await land(bad)).toBe('/events');
  });
});
