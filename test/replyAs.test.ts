import { describe, expect, it, vi } from 'vitest';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { ReplyAs, menuPermission, replyModalId } from '../src/discord/replyAs.js';

const perms = (...p: bigint[]) => new PermissionsBitField(p);

async function setup(opts: { ownerId?: string; inServer?: boolean; send?: () => Promise<unknown> } = {}) {
  const set = vi.fn(async (_: any[]) => undefined);
  const send = vi.fn(opts.send ?? (async () => ({ url: 'https://discord.com/x' })));
  const guild = {
    commands: { set },
    roles: { everyone: { permissions: perms(P.SendMessages) } },
    members: {
      fetch: async (id: string) => {
        if (opts.inServer === false) throw new Error('Unknown Member');
        return { id, user: { username: 'owner' }, permissions: perms(P.SendMessages, P.KickMembers) };
      },
    },
  };
  const client = {
    guilds: { fetch: async () => guild },
    application: { fetch: async () => ({ owner: { id: 'app-owner' } }) },
    channels: { fetch: vi.fn(async () => ({ isSendable: () => true, send })) },
  };
  const r = new ReplyAs(client as never, { guildId: 'g', ownerId: opts.ownerId });
  return { r, set, send };
}

const click = (userId: string, over: object = {}) => ({
  user: { id: userId, username: userId }, guildId: 'g', channelId: 'c', channel: { isThread: () => false },
  appPermissions: perms(P.ViewChannel, P.SendMessages, P.ReadMessageHistory),
  targetMessage: { id: 'm', content: 'x'.repeat(300), member: null, author: { displayName: 'Bob' } },
  reply: vi.fn(), showModal: vi.fn(), ...over,
});
const submit = (userId: string, text = 'yo @everyone', over: object = {}) => ({
  user: { id: userId, username: userId }, guildId: 'g', customId: replyModalId('c', 'm'),
  fields: { getTextInputValue: () => text }, reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn(), ...over,
});

describe('reply as the bot', () => {
  it('works for the application owner and refuses everyone else, on the click and on send', async () => {
    const { r, send } = await setup();
    await r.init();
    const mine = click('app-owner');
    await r.onCommand(mine as never);
    expect(mine.showModal).toHaveBeenCalledOnce();
    expect(mine.showModal.mock.calls[0][0].toJSON().custom_id).toBe('replyas:c:m');

    const theirs = click('admin');
    await r.onCommand(theirs as never);
    expect(theirs.showModal).not.toHaveBeenCalled();
    expect(theirs.reply).toHaveBeenCalledOnce();

    const forged = submit('admin');
    await r.onModal(forged as never);
    expect(send).not.toHaveBeenCalled();
    expect(forged.reply).toHaveBeenCalledOnce();
  });

  it('OWNER_ID beats the application owner', async () => {
    const { r } = await setup({ ownerId: 'me' });
    await r.init();
    const [me, appOwner] = [click('me'), click('app-owner')];
    await r.onCommand(me as never);
    await r.onCommand(appOwner as never);
    expect(me.showModal).toHaveBeenCalled();
    expect(appOwner.showModal).not.toHaveBeenCalled();
  });

  it('refuses everyone before setup, in another server, or when the owner is not in the server', async () => {
    const { r, set } = await setup({ inServer: false });
    const early = click('app-owner');
    await r.onCommand(early as never);
    await r.init();
    const after = click('app-owner');
    await r.onCommand(after as never);
    expect(early.showModal).not.toHaveBeenCalled();
    expect(after.showModal).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith([]);

    const ok = await setup();
    await ok.r.init();
    const elsewhere = click('app-owner', { guildId: 'other' });
    await ok.r.onCommand(elsewhere as never);
    expect(elsewhere.showModal).not.toHaveBeenCalled();
  });

  it('replies to the message, pinging only its author', async () => {
    const { r, send } = await setup();
    await r.init();
    await r.onModal(submit('app-owner') as never);
    expect(send).toHaveBeenCalledWith({
      content: 'yo @everyone',
      reply: { messageReference: 'm', failIfNotExists: true },
      allowedMentions: { parse: [], repliedUser: true },
    });
  });

  it('gives the text back when it fails to send, and sends nothing when blank', async () => {
    const { r, send } = await setup({ send: async () => { throw new Error('Unknown message'); } });
    await r.init();
    const failed = submit('app-owner', 'long reply');
    await r.onModal(failed as never);
    const out = failed.editReply.mock.calls[0][0];
    expect(out.content).toContain('Unknown message');
    expect(out.files[0].attachment.toString()).toBe('long reply');
    send.mockClear();
    await r.onModal(submit('app-owner', '  \n') as never);
    expect(send).not.toHaveBeenCalled();
  });

  it('hides the option from ordinary members', async () => {
    const { r, set } = await setup();
    await r.init();
    const cmd = set.mock.calls[0][0][0].toJSON();
    expect(cmd).toMatchObject({ name: 'Reply as John Events', type: 3, default_member_permissions: String(P.KickMembers) });
    expect(menuPermission(perms(P.ManageMessages), perms(P.ManageMessages))).toBeNull();
  });
});
