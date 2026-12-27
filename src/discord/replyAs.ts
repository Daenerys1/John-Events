import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ContextMenuCommandBuilder,
  escapeMarkdown,
  InteractionContextType,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  Team,
  TextInputBuilder,
  TextInputStyle,
  type Client,
  type MessageContextMenuCommandInteraction,
  type ModalSubmitInteraction,
  type PermissionsBitField,
} from 'discord.js';
import type { Config } from '../config.js';
import { log } from '../util/log.js';

/** Shown under right-click a message → Apps. */
export const REPLY_COMMAND = 'Reply as John Events';

const PREFIX = 'replyas:';
export const replyModalId = (channelId: string, messageId: string) => `${PREFIX}${channelId}:${messageId}`;
export const isReplyModalId = (id: string) => id.startsWith(PREFIX);

/**
 * Discord can hide a command by permission but a bot can't hide it from everyone except one person. So we ask for a
 * permission the owner has and ordinary members don't: members never see the option, other mods may.
 * Server-wide permissions come first, because channel settings can't take those away from the owner.
 */
const HIDE_BEHIND = [P.ManageGuild, P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageMessages, P.ManageEvents];

export function menuPermission(
  owner: Pick<PermissionsBitField, 'has'>,
  everyone: Pick<PermissionsBitField, 'has'>,
): bigint | null {
  return HIDE_BEHIND.find((p) => owner.has(p) && !everyone.has(p)) ?? null;
}

/** Right-click a message → Apps → Reply as John Events. Works for one person only: the bot's owner. */
export class ReplyAs {
  private ownerId: string | null = null;

  constructor(
    private readonly client: Client,
    private readonly config: Pick<Config, 'guildId' | 'ownerId'>,
  ) {}

  /** Finds the owner and registers the menu option. Until this has run, everyone is refused. */
  async init() {
    this.ownerId = this.config.ownerId ?? (await this.appOwnerId());
    const guild = await this.client.guilds.fetch(this.config.guildId);
    const owner = this.ownerId ? await guild.members.fetch(this.ownerId).catch(() => null) : null;
    if (!owner) {
      this.ownerId = null;
      await guild.commands.set([]);
      log.warn(`"${REPLY_COMMAND}" is off: the bot's owner isn't in the server. Set OWNER_ID in .env to your Discord user ID.`);
      return;
    }
    await guild.commands.set([
      new ContextMenuCommandBuilder()
        .setName(REPLY_COMMAND)
        .setType(ApplicationCommandType.Message)
        .setContexts(InteractionContextType.Guild)
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
        .setDefaultMemberPermissions(menuPermission(owner.permissions, guild.roles.everyone.permissions)),
    ]);
    log.info(`"${REPLY_COMMAND}" works for @${owner.user.username} only`);
  }

  /** Whoever made the bot in Discord's Developer Portal. */
  private async appOwnerId(): Promise<string | null> {
    const app = await this.client.application?.fetch();
    const owner = app?.owner;
    return (owner instanceof Team ? owner.ownerId : owner?.id) ?? null;
  }

  private allowed(i: MessageContextMenuCommandInteraction | ModalSubmitInteraction) {
    return this.ownerId != null && i.user.id === this.ownerId && i.guildId === this.config.guildId;
  }

  async onCommand(i: MessageContextMenuCommandInteraction) {
    if (!this.allowed(i)) return this.refuse(i);
    const canSend = i.channel?.isThread() ? P.SendMessagesInThreads : P.SendMessages;
    if (!i.appPermissions.has([P.ViewChannel, canSend, P.ReadMessageHistory])) {
      await i.reply({
        content: 'John Events can’t post in this channel. It needs View Channel, Send Messages and Read Message History here.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const m = i.targetMessage;
    const name = m.member && 'displayName' in m.member ? m.member.displayName : m.author.displayName;
    const text = m.content.replace(/\s+/g, ' ').trim();
    const about = [...`To ${name}${text ? `: ${text}` : ''}`];
    await i.showModal(
      new ModalBuilder()
        .setCustomId(replyModalId(i.channelId, m.id))
        .setTitle(REPLY_COMMAND)
        .addLabelComponents(
          new LabelBuilder()
            .setLabel('Your reply')
            .setDescription(about.length > 90 ? `${about.slice(0, 89).join('')}…` : about.join(''))
            .setTextInputComponent(
              new TextInputBuilder().setCustomId('text').setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
            ),
        ),
    );
  }

  async onModal(i: ModalSubmitInteraction) {
    if (!this.allowed(i)) return this.refuse(i);
    const [channelId, messageId] = i.customId.slice(PREFIX.length).split(':');
    const content = i.fields.getTextInputValue('text').trim();
    if (!content) {
      await i.reply({ content: 'That reply was empty, so nothing was sent.', flags: MessageFlags.Ephemeral });
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch?.isSendable()) throw new Error('John Events can’t post in that channel.');
      const sent = await ch.send({
        content,
        reply: { messageReference: messageId, failIfNotExists: true },
        // Pings the person being replied to, like a normal Discord reply, and nobody else.
        allowedMentions: { parse: [], repliedUser: true },
      });
      log.info(`@${i.user.username} (${i.user.id}) replied as the bot: ${sent.url}`);
      await i.editReply(`Sent as John Events: ${sent.url}`);
    } catch (err) {
      log.warn('Reply as the bot failed', err);
      const why = err instanceof Error ? err.message : String(err);
      // Give the text back so it doesn't have to be typed again.
      await i.editReply({
        content: `That didn’t send. Discord said: ${escapeMarkdown(why).slice(0, 300)}\n\nYour reply is attached so you can copy it.`,
        files: [{ attachment: Buffer.from(content, 'utf8'), name: 'reply.txt' }],
      });
    }
  }

  private async refuse(i: MessageContextMenuCommandInteraction | ModalSubmitInteraction) {
    await i.reply({ content: 'Only the bot’s owner can use this one.', flags: MessageFlags.Ephemeral });
  }
}
