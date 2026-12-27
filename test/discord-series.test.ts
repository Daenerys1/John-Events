import { describe, expect, it, vi } from 'vitest';
import {
  GuildScheduledEventEntityType,
  GuildScheduledEventRecurrenceRuleFrequency as Freq,
  GuildScheduledEventStatus,
  SnowflakeUtil,
} from 'discord.js';
import { openDb } from '../src/db/client.js';
import { EventBot } from '../src/discord/bot.js';
import { localDate, nextOccurrence } from '../src/events/recurrence.js';
import { RsvpService } from '../src/rsvp/service.js';
import type { Config } from '../src/config.js';

const tz = 'America/Los_Angeles';
const DAY = 86_400_000;

/** A real EventBot with a weekly Discord event; Discord's exceptions endpoints are faked like its API spec. */
async function setup() {
  const db = openDb(':memory:');
  const bot = new EventBot(
    { token: 'x', guildId: '1', timezone: tz, modRoleIds: [], eventsChannelId: 'board', managementChannelId: 'mgmt' } as unknown as Config,
    db,
  );
  const b = bot as any;
  const start = Math.floor(Date.now() / 1000) * 1000 + 3 * DAY;
  const exceptions = new Map<string, any>();
  const edit = vi.fn(async () => {});
  const d: any = {
    id: '55', guildId: '1', name: 'DnD', description: '', entityType: GuildScheduledEventEntityType.External,
    entityMetadata: { location: 'Game Kastle' }, scheduledStartTimestamp: start, scheduledEndTimestamp: start + 7_200_000,
    creatorId: null, status: GuildScheduledEventStatus.Scheduled, recurrenceRule: { frequency: Freq.Weekly, interval: 1 }, edit,
  };
  vi.spyOn(bot.client.guilds, 'fetch').mockResolvedValue({ id: '1', scheduledEvents: { fetch: async () => d } } as never);
  for (const o of [b.board, b.panel]) {
    vi.spyOn(o, 'redraw').mockResolvedValue(undefined);
    vi.spyOn(o, 'refresh').mockReturnValue(undefined);
  }
  const post = vi.spyOn(bot.client.rest, 'post').mockImplementation((async (_r: string, { body }: any) => {
    const id = String(SnowflakeUtil.generate({ timestamp: Date.parse(body.original_scheduled_start_time) }));
    exceptions.set(id, { event_exception_id: id, is_canceled: body.is_canceled, scheduled_start_time: null, scheduled_end_time: null });
  }) as never);
  const del = vi.spyOn(bot.client.rest, 'delete').mockImplementation((async (r: string) => exceptions.delete(r.split('/').pop()!)) as never);
  vi.spyOn(bot.client.rest, 'get').mockImplementation((async () => ({
    recurrence_rule: { frequency: Freq.Weekly, interval: 1 },
    guild_scheduled_event_exceptions: [...exceptions.values()],
  })) as never);
  await b.importEvent(d, true);
  const row = () => new RsvpService(db).getEventByDiscordId('55')!;
  return { b, bot, d, edit, post, del, exceptions, start, next: nextOccurrence(start, 'weekly', tz, start), row };
}

describe('weekly events Discord repeats', () => {
  it('skips and brings back one date through Discord’s exceptions', async () => {
    const s = await setup();
    const date = localDate(s.start, tz);
    await s.b.actions.skipDate(s.row(), date, true, 'mod', 'web');
    expect(s.post).toHaveBeenCalledWith('/guilds/1/scheduled-events/55/exceptions', {
      body: { original_scheduled_start_time: new Date(s.start).toISOString(), is_canceled: true },
    });
    expect(s.row().startAt).toBe(s.next);
    await s.b.actions.skipDate(s.row(), date, false, 'mod', 'web');
    expect(s.del).toHaveBeenCalledOnce();
    expect(s.exceptions.size).toBe(0);
    expect(localDate(s.row().startAt, tz)).toBe(date);
    expect(s.edit).not.toHaveBeenCalled();
  });

  it('stays on the next kept date when Discord still reports the skipped one', async () => {
    const s = await setup();
    await s.b.actions.skipDate(s.row(), localDate(s.start, tz), true, 'mod', 'web');
    s.d.name = 'DnD (new title)';
    await s.b.onEventUpdate(s.d);
    expect(s.row().title).toBe('DnD (new title)');
    expect(s.row().startAt).toBe(s.next);
    expect(s.row().endAt).toBe(s.next + 7_200_000);
  });

  it('editing the title after a skip doesn’t move the Discord series', async () => {
    const s = await setup();
    await s.b.actions.skipDate(s.row(), localDate(s.start, tz), true, 'mod', 'web');
    const e = s.row();
    await s.b.editDiscordEvent(e, { name: 'X', startAt: e.startAt, endAt: e.endAt });
    const sent = (s.edit.mock.calls as any)[0][0];
    expect(sent).not.toHaveProperty('scheduledStartTime');
    expect(sent.scheduledEndTime).toBe(s.start + 7_200_000);
  });

  it('hears about a date cancelled on Discord itself', async () => {
    const s = await setup();
    await s.bot.client.rest.post('/x', { body: { original_scheduled_start_time: new Date(s.start).toISOString(), is_canceled: true } });
    s.bot.client.emit('raw' as never, { t: 'GUILD_SCHEDULED_EVENT_EXCEPTION_CREATE', d: { event_id: '55' } } as never);
    await vi.waitFor(() => expect(s.row().startAt).toBe(s.next));
  });
});
