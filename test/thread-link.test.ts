import { describe, expect, it, vi } from 'vitest';
import { Collection, GuildScheduledEventEntityType, GuildScheduledEventStatus } from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventBot } from '../src/discord/bot.js';
import { withThreadLink, withoutThreadLink } from '../src/events/threadLink.js';
import type { Config } from '../src/config.js';

const LINK = '💬 Event thread: https://discord.com/channels/1/555';

describe('thread link text', () => {
  it('goes on the end and comes off without touching the host’s words', () => {
    for (const own of ['', 'Bring dice', 'Limit: 10\n\nBring dice ', '  spaced\n']) {
      const full = withThreadLink(own, '1', '555');
      expect(full.endsWith(LINK)).toBe(true);
      expect(withoutThreadLink(full)).toBe(own.trimStart());
      expect(withThreadLink(full, '1', '555')).toBe(withThreadLink(own.trimStart(), '1', '555'));
    }
    expect(withoutThreadLink(`${LINK}\n\nadded below`)).toBe('added below');
    expect(withoutThreadLink(`above\n\n${LINK}\nbelow`)).toBe('above\nbelow');
  });

  it('replaces a link copied along from another event', () => {
    expect(withThreadLink('Hi\n\n💬 Event thread: https://discord.com/channels/1/444', '1', '555')).toBe(`Hi\n\n${LINK}`);
  });

  it('leaves the text alone when it already links the thread, there is none, or it doesn’t fit', () => {
    const old = 'Hi\nChat about it: https://discord.com/channels/1/555';
    expect(withThreadLink(old, '1', '555')).toBe(old);
    expect(withThreadLink('Hi', '1', null)).toBe('Hi');
    expect(withThreadLink('x'.repeat(990), '1', '555')).toBe('x'.repeat(990));
  });
});

/** A real EventBot that never logs in. Editing the Discord event sends the update back, like the gateway does. */
function setup() {
  const config = {
    token: 'x', guildId: '1', timezone: 'America/Los_Angeles', modRoleIds: [],
    eventsChannelId: 'board', newEventsChannelId: 'new', forumChannelId: 'forum', managementChannelId: 'mgmt',
  } as unknown as Config;
  const bot = new EventBot(config, openDb(':memory:'));
  const b = bot as any;
  const live = new Collection<string, any>();
  const make = (id: string, description: string) => {
    const d: any = {
      id, guildId: '1', name: `Event ${id}`, description, entityType: GuildScheduledEventEntityType.External,
      entityMetadata: { location: 'Park' }, scheduledStartTimestamp: Date.now() + 86_400_000, scheduledEndTimestamp: null,
      creatorId: '100', status: GuildScheduledEventStatus.Scheduled, recurrenceRule: null, client: bot.client,
      fetchSubscribers: async () => new Collection(),
    };
    d.edit = vi.fn(async (change: object) => {
      Object.assign(d, change);
      await b.onEventUpdate(d);
    });
    live.set(id, d);
    return d;
  };
  const user = (id: string) => ({ id, bot: false, username: id, globalName: null, send: async () => {} });
  vi.spyOn(bot.client.guilds, 'fetch').mockResolvedValue({
    scheduledEvents: { fetch: async (id?: string) => (id ? live.get(id) : live) },
    members: { fetch: async (id: string) => ({ displayName: id, user: user(id) }) },
  } as never);
  vi.spyOn(bot.client.users, 'fetch').mockImplementation((async (id: string) => user(id)) as never);
  vi.spyOn(bot.client.channels, 'fetch').mockResolvedValue(null as never);
  for (const c of [b.board, b.panel]) {
    vi.spyOn(c, 'redraw').mockResolvedValue(undefined);
    vi.spyOn(c, 'refresh').mockReturnValue(undefined);
  }
  vi.spyOn(b, 'postNewEvent').mockResolvedValue(undefined);
  vi.spyOn(b.forum, 'adoptOldPosts').mockResolvedValue(undefined);
  vi.spyOn(b.forum, 'create').mockImplementation(async (e: any) => b.store.setForumThread(e.id, '555'));
  const row = (id: string) => b.rsvp.getEventByDiscordId(id);
  return { bot, b, make, row };
}

describe('thread link on the Discord event', () => {
  it('is added once to a new event, and our copy keeps only the host’s text', async () => {
    const s = setup();
    const d = s.make('d1', 'Limit: 2');
    await s.b.onEventCreate(d);
    expect(d.edit).toHaveBeenCalledOnce();
    expect(d.edit).toHaveBeenCalledWith({ description: `Limit: 2\n\n${LINK}` });
    expect(s.row('d1')).toMatchObject({ description: 'Limit: 2', cap: 2 });
  });

  it('is added at startup to events that already have a post, without resetting a changed limit', async () => {
    const s = setup();
    const d = s.make('d1', 'Limit: 2');
    await s.b.reconcile(); // first run: no post, so no link
    expect(d.edit).not.toHaveBeenCalled();
    const row = s.b.store.setForumThread(s.row('d1').id, '555');
    s.b.store.applyEdit(row, { ...row, cap: 9 });
    await s.b.reconcile();
    expect(d.description).toBe(`Limit: 2\n\n${LINK}`);
    expect(s.row('d1')).toMatchObject({ description: 'Limit: 2', cap: 9 });
    await s.b.reconcile();
    expect(d.edit).toHaveBeenCalledOnce();
  });

  it('survives edits from our forms and from Discord', async () => {
    const s = setup();
    const d = s.make('d1', 'Old text');
    await s.b.onEventCreate(d);
    const row = s.row('d1');
    await s.bot.actions.edit(row, { ...row, description: 'New text' }, '100', 'web');
    expect(d.description).toBe(`New text\n\n${LINK}`);
    d.description = 'Typed on Discord';
    await s.b.onEventUpdate(d);
    expect(d.description).toBe(`Typed on Discord\n\n${LINK}`);
    expect(s.row('d1').description).toBe('Typed on Discord');
  });

  it('a refusal from Discord doesn’t break the rest, and cancelled events are left alone', async () => {
    const s = setup();
    const d = s.make('d1', 'Hi');
    d.edit.mockRejectedValue(new Error('Missing Permissions'));
    await expect(s.b.onEventCreate(d)).resolves.toBeUndefined();
    d.edit.mockClear();
    d.status = GuildScheduledEventStatus.Canceled;
    await s.b.onEventUpdate(d);
    expect(d.edit).not.toHaveBeenCalled();
  });
});
