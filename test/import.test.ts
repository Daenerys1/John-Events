import { describe, expect, it, vi } from 'vitest';
import { Collection, GuildScheduledEventEntityType, GuildScheduledEventStatus } from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventBot } from '../src/discord/bot.js';
import { forumStarter, signupCard } from '../src/discord/render.js';
import { RsvpService } from '../src/rsvp/service.js';
import type { Config } from '../src/config.js';

const OLD_BOT = '900';
const PERSON = '100';
const FAN = '200';

/** A real EventBot that never logs in, with Discord faked around it. */
function setup() {
  const db = openDb(':memory:');
  const config = {
    token: 'x', guildId: 'g', timezone: 'America/Los_Angeles', modRoleIds: [],
    eventsChannelId: 'board', newEventsChannelId: 'new', forumChannelId: 'forum', managementChannelId: 'mgmt',
  } as unknown as Config;
  const bot = new EventBot(config, db);
  const dms = vi.fn(async () => {});
  const user = (id: string) => ({ id, bot: id === OLD_BOT, username: `user${id}`, globalName: null, send: dms });
  const discordEvent = (id: string, creatorId: string | null) => ({
    id, guildId: 'g', name: `Event ${id}`, description: 'Limit: 2', entityType: GuildScheduledEventEntityType.External,
    entityMetadata: { location: 'Park' }, scheduledStartTimestamp: Date.now() + 86_400_000, scheduledEndTimestamp: null,
    creatorId, status: GuildScheduledEventStatus.Scheduled, recurrenceRule: null, client: bot.client,
    fetchSubscribers: async () => new Collection([[OLD_BOT, { user: user(OLD_BOT) }], [FAN, { user: user(FAN) }]]),
  });
  const live = new Collection<string, any>();
  const guild = {
    scheduledEvents: { fetch: async () => live },
    members: { fetch: async (id: string) => ({ displayName: `Name ${id}`, user: user(id) }) },
  };
  vi.spyOn(bot.client.guilds, 'fetch').mockResolvedValue(guild as never);
  vi.spyOn(bot.client.users, 'fetch').mockImplementation((async (id: string) => user(id)) as never);
  const b = bot as any;
  const board = vi.spyOn(b.board, 'redraw').mockResolvedValue(undefined);
  vi.spyOn(b.board, 'refresh').mockReturnValue(undefined);
  vi.spyOn(b.panel, 'redraw').mockResolvedValue(undefined);
  vi.spyOn(b.panel, 'refresh').mockReturnValue(undefined);
  const channels = vi.spyOn(bot.client.channels, 'fetch').mockResolvedValue(null as never);
  const openPost = vi.spyOn(b.forum, 'create').mockImplementation(async (e: unknown) => e);
  const rsvp = new RsvpService(db);
  return { bot, b, rsvp, live, discordEvent, dms, board, channels, openPost };
}

describe('importing events a bot created', () => {
  it('first run: no host, the bot isn’t Going, people keep theirs, and nothing is posted or sent', async () => {
    const s = setup();
    s.live.set('d1', s.discordEvent('d1', OLD_BOT));
    s.live.set('d2', s.discordEvent('d2', PERSON));
    await s.b.reconcile();

    const byBot = s.rsvp.getEventByDiscordId('d1')!;
    expect(byBot.hostId).toBe('');
    expect(byBot.quietImport).toBe(true);
    expect(s.rsvp.roster(byBot).going.map((r) => r.userId)).toEqual([FAN]);
    const ctx = { rsvp: s.rsvp, timezone: 'America/Los_Angeles', guildId: 'g' };
    expect(forumStarter(ctx, byBot)).toContain('**Host:** not set yet');
    expect(JSON.stringify(signupCard(ctx, byBot).toJSON())).not.toContain('<@>');

    const byPerson = s.rsvp.getEventByDiscordId('d2')!;
    expect(byPerson.hostId).toBe(PERSON);
    expect(s.rsvp.roster(byPerson).going.map((r) => r.userId)).toEqual([PERSON, FAN]);

    expect(s.board).toHaveBeenCalledOnce();
    expect(s.dms).not.toHaveBeenCalled();
    expect(s.openPost).not.toHaveBeenCalled();
    expect(s.channels).not.toHaveBeenCalled();

    // Setting the host is quiet too, and a restart doesn't undo it.
    await s.bot.actions.setHost(byBot, PERSON, 'mod', 'web');
    expect(s.dms).not.toHaveBeenCalled();
    expect(s.openPost).not.toHaveBeenCalled();
    expect(s.channels).not.toHaveBeenCalled();
    await s.b.reconcile();
    const again = s.rsvp.getEventByDiscordId('d1')!;
    expect(again.hostId).toBe(PERSON);
    expect(s.rsvp.roster(again).going.map((r) => r.userId)).toEqual([PERSON, FAN]);
  });
});
