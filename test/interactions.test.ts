import { describe, expect, it, vi } from 'vitest';
import { Events } from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventBot } from '../src/discord/bot.js';
import { mgmtId } from '../src/discord/manage.js';
import { customId, roleSelectId } from '../src/discord/render.js';
import { REPLY_COMMAND, replyModalId } from '../src/discord/replyAs.js';
import type { Config } from '../src/config.js';

const config = {
  token: 'x', guildId: 'ours', timezone: 'America/Los_Angeles', modRoleIds: [],
  eventsChannelId: 'board', newEventsChannelId: 'new', managementChannelId: 'mgmt',
} as unknown as Config;

type Kind = 'button' | 'modal' | 'select' | 'command';
const interaction = (kind: Kind, id: string, guildId: string | null) => ({
  guildId,
  customId: id,
  commandName: id,
  inCachedGuild: () => guildId != null,
  isButton: () => kind === 'button',
  isModalSubmit: () => kind === 'modal',
  isStringSelectMenu: () => kind === 'select',
  isMessageContextMenuCommand: () => kind === 'command',
});

/** Sends one interaction through the real listener and says which handlers got it. */
function send(kind: Kind, id: string, guildId: string | null) {
  const bot = new EventBot(config, openDb(':memory:'));
  const b = bot as any;
  const handlers = {
    signup: vi.spyOn(b, 'onButton'),
    role: vi.spyOn(b, 'onRoleSelect'),
    manage: vi.spyOn(b.manage, 'handle'),
    replyCommand: vi.spyOn(b.replyAs, 'onCommand'),
    replyForm: vi.spyOn(b.replyAs, 'onModal'),
  };
  for (const h of Object.values(handlers)) h.mockResolvedValue(undefined as never);
  bot.client.emit(Events.InteractionCreate, interaction(kind, id, guildId) as never);
  return Object.entries(handlers).filter(([, h]) => h.mock.calls.length).map(([name]) => name);
}

describe('clicks from other servers', () => {
  it.each<[string, Kind, string, string]>([
    ['signup button', 'button', customId('join', 1), 'signup'],
    ['role menu', 'select', roleSelectId(1), 'role'],
    ['#event-management button', 'button', mgmtId('more', 1), 'manage'],
    ['#event-management form', 'modal', mgmtId('edit-submit', 1), 'manage'],
    ['#event-management menu', 'select', mgmtId('create-repeat', 1), 'manage'],
    ['reply command', 'command', REPLY_COMMAND, 'replyCommand'],
    ['reply form', 'modal', replyModalId('c', 'm'), 'replyForm'],
  ])('%s: handled in our server, ignored in another', (_name, kind, id, handler) => {
    expect(send(kind, id, 'ours')).toEqual([handler]);
    expect(send(kind, id, 'other')).toEqual([]);
  });

  it('the role menu in a signup DM still works', () => {
    expect(send('select', roleSelectId(1), null)).toEqual(['role']);
  });
});

describe('role menu', () => {
  it('a full role puts you on its waitlist; dropping it moves the next person up with a DM', async () => {
    const bot = new EventBot(config, openDb(':memory:')) as any;
    vi.spyOn(bot, 'afterChange').mockResolvedValue(undefined);
    const dm = vi.spyOn(bot, 'dm').mockResolvedValue(true);
    let e = bot.store.create({
      discordEventId: 'd', guildId: 'ours', title: 'Poker night', description: '', location: '', startAt: Date.now() + 86_400_000,
      endAt: null, hostId: 'host', status: 'scheduled',
    });
    e = bot.store.setFlag(e.id, 'rolesEnabled', true);
    const player = bot.rsvp.roles.create(e.id, { name: 'Player', cap: 1, countsTowardGoing: true });
    const pick = async (userId: string) => {
      const reply = vi.fn(async (_: { content: string }) => {});
      await bot.onRoleSelect({
        customId: roleSelectId(e.id), values: [String(player.id)], user: { id: userId, username: userId, globalName: null }, inCachedGuild: () => false, reply,
      });
      return reply.mock.calls[0][0].content;
    };
    expect(await pick('a')).toContain('You\'re **Player**!');
    expect(await pick('b')).toContain('#1 on the waitlist for **Player**');
    expect(dm).not.toHaveBeenCalled();
    expect(await pick('a')).toContain('You dropped **Player**.');
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm).toHaveBeenCalledWith('b', { content: "Hey, a spot opened up! You're off the waitlist and in **Poker night** as **Player**.", components: [] });
  });
});
