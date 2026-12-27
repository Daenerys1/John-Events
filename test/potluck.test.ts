import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';
import { EventActions, UserError } from '../src/discord/actions.js';
import { forumStarter, signupCard } from '../src/discord/render.js';
import type { Config } from '../src/config.js';

const config = { timezone: 'America/Los_Angeles', remindersChannelId: 'rem', modRoleIds: [] } as unknown as Config;

function setup(opts: { sheets?: boolean; thread?: boolean } = {}) {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const sent: { channel: string; content: string; users?: string[] }[] = [];
  const bridge = {
    afterChange: vi.fn(async () => {}),
    handleResult: vi.fn(async () => {}),
    discordRecurs: vi.fn(async () => false),
    discordSeries: vi.fn(async () => null),
    setDiscordSkip: vi.fn(async () => {}),
    editDiscordEvent: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    send: vi.fn(async (channel: string, p: { content?: string; allowedMentions?: { users?: string[] } }) => {
      sent.push({ channel, content: p.content ?? '', users: p.allowedMentions?.users });
      return `m${sent.length}`;
    }),
    pin: vi.fn(async () => {}),
    dm: vi.fn(async () => true),
    displayName: vi.fn(async (id: string) => id),
    person: vi.fn(async (id: string) => ({ name: id, bot: false })),
  };
  const sheets = {
    create: vi.fn(async () => ({ id: 'sheet1', url: 'https://docs.google.com/spreadsheets/d/sheet1' })),
    clear: vi.fn(async () => {}),
    rows: vi.fn(async (): Promise<string[][]> => []),
  };
  const actions = new EventActions(config, store, rsvp, bridge, opts.sheets === false ? null : sheets);
  let e = store.create({
    discordEventId: 'd1', guildId: 'g', title: 'Friendsgiving', description: '', location: 'Ana’s',
    startAt: Date.now() + 48 * 3_600_000, endAt: null, hostId: 'host', status: 'scheduled',
  });
  if (opts.thread !== false) e = store.setForumThread(e.id, 'thread1');
  rsvp.join(e, { userId: 'host', displayName: 'host', source: 'host' });
  rsvp.join(e, { userId: 'a', displayName: 'a', source: 'interested' });
  rsvp.maybe(e, { userId: 'b', displayName: 'b', source: 'interested' });
  return { store, rsvp, bridge, sheets, actions, sent, e };
}

describe('potluck sheet', () => {
  it('turning it on makes a public sheet once, posts it in the forum post and pins it', async () => {
    const { actions, bridge, sheets, sent, e, rsvp } = setup();
    let row = await actions.setToggles(e, { potluckEnabled: true }, 'host', 'web');
    expect(row).toMatchObject({ potluckEnabled: true, potluckSheetId: 'sheet1', potluckMessageId: 'm1' });
    expect(sheets.create).toHaveBeenCalledWith(expect.stringMatching(/^Potluck: Friendsgiving \(/));
    expect(sent[0]).toMatchObject({ channel: 'thread1' });
    expect(sent[0].content).toContain('https://docs.google.com/spreadsheets/d/sheet1');
    expect(bridge.pin).toHaveBeenLastCalledWith('thread1', 'm1', true);

    row = await actions.setToggles(row, { potluckEnabled: false }, 'host', 'web');
    expect(row.potluckEnabled).toBe(false);
    expect(row.potluckSheetId).toBe('sheet1'); // kept
    expect(bridge.pin).toHaveBeenLastCalledWith('thread1', 'm1', false);

    row = await actions.setToggles(row, { potluckEnabled: true }, 'host', 'web');
    expect(sheets.create).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1); // same message, re-pinned
    expect(bridge.pin).toHaveBeenLastCalledWith('thread1', 'm1', true);

    const card = JSON.stringify(signupCard({ rsvp, timezone: 'America/Los_Angeles', guildId: 'g' }, row));
    expect(card).toContain('Potluck sheet');
  });

  it('without Google set up it refuses and stays off', async () => {
    const { actions, store, e } = setup({ sheets: false });
    await expect(actions.setToggles(e, { potluckEnabled: true }, 'host', 'web')).rejects.toBeInstanceOf(UserError);
    expect(store.open()[0].potluckEnabled).toBe(false);
  });

  it('if Google fails it refuses and stays off', async () => {
    const { actions, store, sheets, e } = setup();
    sheets.create.mockRejectedValueOnce(new Error('403'));
    await expect(actions.setToggles(e, { potluckEnabled: true }, 'host', 'web')).rejects.toThrow(/Google/);
    expect(store.open()[0]).toMatchObject({ potluckEnabled: false, potluckSheetId: null });
  });

  it('reminder tags only Going, once, never everyone', async () => {
    const { actions, rsvp, sent, e } = setup();
    const row = await actions.setToggles(e, { potluckEnabled: true }, 'host', 'web');
    await actions.potluckReminder(row);
    const reminder = sent.find((s) => s.content.includes('bring something') || s.users)!;
    expect(sent.at(-1)!.users).toEqual(['host', 'a']);
    expect(reminder.content).toContain('docs.google.com');
    expect(rsvp.getEvent(e.id)!.potluckReminderSent).toBe(true);
  });

  it('no forum post: still makes the sheet, reminder falls back to #event-reminders', async () => {
    const { actions, bridge, sent, e } = setup({ thread: false });
    const row = await actions.setToggles(e, { potluckEnabled: true }, 'host', 'web');
    expect(row.potluckSheetId).toBe('sheet1');
    expect(bridge.pin).not.toHaveBeenCalled();
    await actions.potluckReminder(row);
    expect(sent.every((s) => s.channel === 'rem')).toBe(true);
  });

  it('recurring reset clears the sheet rows', async () => {
    const { actions, sheets, e } = setup();
    const row = await actions.setToggles(e, { potluckEnabled: true }, 'host', 'web');
    await actions.resetPotluck(row);
    expect(sheets.clear).toHaveBeenCalledWith('sheet1');
  });

  it('the thread post lists what people bring, by category, and only redraws when the sheet changed', async () => {
    const { actions, bridge, sheets, store, rsvp, e } = setup();
    await actions.setToggles(e, { potluckEnabled: true }, 'host', 'web');
    const ctx = { rsvp, timezone: 'America/Los_Angeles', guildId: 'g' };
    expect(forumStarter(ctx, rsvp.getEvent(e.id)!)).toContain('Nobody’s said what they’re bringing yet');

    sheets.rows.mockResolvedValue([
      ['A', 'Drinks', 'White Claws', '12'],
      ['Zed', 'drinks', 'Lemonade', '1'],
      ['Zed', 'Dessert', 'Pie', ''],
      ['', '', '', ''],
    ]);
    bridge.afterChange.mockClear();
    await actions.syncPotluckItems();
    expect(bridge.afterChange).toHaveBeenCalledOnce();
    const text = forumStarter(ctx, rsvp.getEvent(e.id)!);
    expect(text).toContain('🍲 **Potluck**');
    expect(text).toContain('🥤 **Drinks** 2');
    expect(text).toContain('🥤 <@a> White Claws ×12'); // matches someone signed up → mention (never pinged)
    expect(text).toContain('🥤 **Zed** Lemonade');
    expect(text).toContain('🍰 **Dessert** 1');

    await actions.syncPotluckItems();
    expect(bridge.afterChange).toHaveBeenCalledOnce(); // nothing changed, no redraw
    expect(text.length).toBeLessThanOrEqual(2000);
  });
});
