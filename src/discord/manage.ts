import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type Client,
  type GuildMember,
  type ModalSubmitInteraction,
  type SendableChannels,
} from 'discord.js';
import type { Config } from '../config.js';
import type { EventRow, RsvpRow } from '../db/schema.js';
import { parseCap } from '../events/cap.js';
import type { EventStore } from '../events/store.js';
import type { RsvpResult, RsvpService } from '../rsvp/service.js';
import { log } from '../util/log.js';
import { parseWhen } from '../util/parseWhen.js';
import { boardDate } from '../util/time.js';
import { ACCENT, MENTIONS_PER_MESSAGE, eventLines, withMentions, type RenderCtx } from './render.js';

// ------------------------------------------------------------------ ids

export type MgmtAction =
  | 'edit'
  | 'repeat'
  | 'signups'
  | 'cancel'
  | 'more'
  | 'announce'
  | 'people'
  | 'names'
  | 'edit-submit'
  | 'repeat-submit'
  | 'cancel-submit'
  | 'announce-submit'
  | 'people-submit'
  | 'names-submit';

export const mgmtId = (action: MgmtAction, eventId: number) => `mgmt:${action}:${eventId}`;
export function parseMgmtId(id: string): { action: MgmtAction; eventId: number } | null {
  const m = /^mgmt:([a-z-]+):(\d+)$/.exec(id);
  return m ? { action: m[1] as MgmtAction, eventId: Number(m[2]) } : null;
}

// ------------------------------------------------------------------ panel rendering

/*
 * Each entry: text + 1 row of 5 buttons + separator = 8 components, so 4 per message (40 max),
 * matching the old bot's 4-ish per page. Each page ends with "Page N of M".
 */
const PER_PAGE = 4;

export function repeatText(repeat: string | null): string {
  return repeat ? `Repeats ${repeat}` : 'Repeat';
}

export function managementPages(ctx: RenderCtx, upcoming: EventRow[], websiteUrl?: string): ContainerBuilder[] {
  if (upcoming.length === 0) {
    return [
      new ContainerBuilder()
        .setAccentColor(ACCENT)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('No upcoming events to manage.')),
    ];
  }
  const total = Math.ceil(upcoming.length / PER_PAGE);
  const pages: ContainerBuilder[] = [];
  for (let p = 0; p < total; p++) {
    const c = new ContainerBuilder().setAccentColor(ACCENT);
    const slice = upcoming.slice(p * PER_PAGE, (p + 1) * PER_PAGE);
    slice.forEach((e, i) => {
      if (i > 0) c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
      const settings = websiteUrl ? ` [Settings →](${websiteUrl}/events/${e.id})` : '';
      c.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(eventLines(ctx, e, { titleSuffix: settings, showRepeat: true }).slice(0, 900)),
      );
      c.addActionRowComponents(managementButtons(e));
    });
    c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Page ${p + 1} of ${total}`));
    pages.push(c);
  }
  return pages;
}

function managementButtons(e: EventRow) {
  const repeat = new ButtonBuilder()
    .setCustomId(mgmtId('repeat', e.id))
    .setLabel(repeatText(e.repeat))
    .setStyle(ButtonStyle.Secondary);
  if (e.repeat) repeat.setEmoji('🔁');
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(mgmtId('edit', e.id)).setLabel('Edit').setStyle(ButtonStyle.Secondary),
    repeat,
    new ButtonBuilder()
      .setCustomId(mgmtId('signups', e.id))
      .setLabel(e.signupsOpen ? 'Close signups' : 'Open signups')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(mgmtId('cancel', e.id)).setLabel('Cancel').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(mgmtId('more', e.id)).setLabel('More…').setStyle(ButtonStyle.Secondary),
  );
}

// ------------------------------------------------------------------ permissions

/** Mods: Administrator, Manage Server, Manage Events, or one of MOD_ROLE_IDS. */
export function isMod(member: GuildMember, modRoleIds: string[]): boolean {
  return (
    member.permissions.has(P.Administrator) ||
    member.permissions.has(P.ManageGuild) ||
    member.permissions.has(P.ManageEvents) ||
    modRoleIds.some((r) => member.roles.cache.has(r))
  );
}

// ------------------------------------------------------------------ handler

/** What the management panel needs from the bot. */
export interface ManageHost {
  afterChange(event: EventRow): Promise<void>;
  /** DM promoted people, add new Going people to the forum post, redraw. */
  handleResult(event: EventRow, res: RsvpResult, userId?: string): Promise<void>;
  discordRecurs(event: EventRow): Promise<boolean>;
  editDiscordEvent(event: EventRow, change: DiscordEdit): Promise<void>;
  /** Redraw every event (after a display-name change). */
  refreshAll(): Promise<void>;
}

export interface DiscordEdit {
  name?: string;
  description?: string;
  location?: string;
  startAt?: number;
  endAt?: number | null;
  cancel?: boolean;
}

type Interaction = ButtonInteraction<'cached'> | ModalSubmitInteraction<'cached'>;

export class Management {
  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly store: EventStore,
    private readonly rsvp: RsvpService,
    private readonly ctx: RenderCtx,
    private readonly host: ManageHost,
  ) {}

  async handle(i: Interaction) {
    const parsed = parseMgmtId(i.customId);
    if (!parsed) return;
    const event = this.rsvp.getEvent(parsed.eventId);
    if (!event) return this.say(i, "That event doesn't exist anymore.");

    const mod = isMod(i.member, this.config.modRoleIds);
    const allowed = mod || i.user.id === event.hostId;
    if (!allowed) return this.say(i, 'Only the host or a mod can manage this event.');
    if (parsed.action === 'names' || parsed.action === 'names-submit') {
      if (!mod) return this.say(i, 'Only mods can change display names.');
    }

    if (i.isButton()) return this.onButton(i, parsed.action, event, mod);
    if (i.isModalSubmit()) return this.onModal(i, parsed.action, event);
  }

  // ---- buttons

  private async onButton(i: ButtonInteraction<'cached'>, action: MgmtAction, e: EventRow, mod: boolean) {
    switch (action) {
      case 'edit':
        return i.showModal(this.editModal(e));
      case 'repeat':
        if (await this.host.discordRecurs(e)) {
          return this.say(i, 'This event repeats using Discord’s own repeat setting. Change it on the Discord event itself.');
        }
        return i.showModal(this.repeatModal(e));
      case 'signups': {
        const row = this.store.setSignupsOpen(e.id, !e.signupsOpen);
        this.store.log(e.id, row.signupsOpen ? 'opened signups' : 'closed signups', 'discord', i.user.id);
        await this.say(i, `Signups are now **${row.signupsOpen ? 'open' : 'closed'}** for ${b(e.title)}.`);
        return this.host.afterChange(row);
      }
      case 'cancel':
        return i.showModal(this.cancelModal(e));
      case 'more':
        return i.reply({
          content: `More for ${b(e.title)}:`,
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder().setCustomId(mgmtId('announce', e.id)).setLabel('Announce').setEmoji('📣').setStyle(ButtonStyle.Primary),
              new ButtonBuilder().setCustomId(mgmtId('people', e.id)).setLabel('Add / remove people').setStyle(ButtonStyle.Secondary),
              ...(mod
                ? [new ButtonBuilder().setCustomId(mgmtId('names', e.id)).setLabel('Display names').setStyle(ButtonStyle.Secondary)]
                : []),
            ),
          ],
          flags: MessageFlags.Ephemeral,
        });
      case 'announce':
        return i.showModal(this.announceModal(e));
      case 'people':
        return i.showModal(this.peopleModal(e));
      case 'names':
        return i.showModal(this.namesModal(e));
    }
  }

  // ---- modals

  private editModal(e: EventRow) {
    const date = boardDate(e.startAt, this.ctx.timezone).replace(/^\w+ /, ''); // "1/15 6pm"
    const input = (id: string, value: string, style = TextInputStyle.Short, max = 100, required = true) =>
      new TextInputBuilder().setCustomId(id).setStyle(style).setMaxLength(max).setRequired(required).setValue(value);
    return new ModalBuilder()
      .setCustomId(mgmtId('edit-submit', e.id))
      .setTitle('Edit event')
      .addLabelComponents(
        new LabelBuilder().setLabel('Title').setTextInputComponent(input('title', e.title)),
        new LabelBuilder()
          .setLabel('When')
          .setDescription('Like 7/11 8pm or 12/24 6:30pm (Pacific). Keeps the same length.')
          .setTextInputComponent(input('when', date, TextInputStyle.Short, 40)),
        new LabelBuilder().setLabel('Where').setTextInputComponent(input('where', e.location, TextInputStyle.Short, 100, false)),
        new LabelBuilder()
          .setLabel('Places')
          .setDescription('Max people Going. Leave empty for no limit.')
          .setTextInputComponent(input('cap', e.cap != null ? String(e.cap) : '', TextInputStyle.Short, 4, false)),
        new LabelBuilder()
          .setLabel('About')
          .setTextInputComponent(input('about', e.description, TextInputStyle.Paragraph, 1000, false)),
      );
  }

  private repeatModal(e: EventRow) {
    const opt = (label: string, value: string) => ({ label, value, default: (e.repeat ?? 'none') === value });
    return new ModalBuilder()
      .setCustomId(mgmtId('repeat-submit', e.id))
      .setTitle('Repeat')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('How often')
          .setDescription('After each one, everyone but the host is cleared for the next date.')
          .setStringSelectMenuComponent(
            new StringSelectMenuBuilder()
              .setCustomId('repeat')
              .addOptions(
                opt('Does not repeat', 'none'),
                opt('Weekly', 'weekly'),
                opt('Every 2 weeks', 'biweekly'),
                opt('Monthly', 'monthly'),
              ),
          ),
      );
  }

  private cancelModal(e: EventRow) {
    return new ModalBuilder()
      .setCustomId(mgmtId('cancel-submit', e.id))
      .setTitle(`Cancel ${e.title}`.slice(0, 45))
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Message (optional)')
          .setDescription('Posted in the event’s forum post, tagging everyone signed up.')
          .setTextInputComponent(
            new TextInputBuilder().setCustomId('message').setStyle(TextInputStyle.Paragraph).setMaxLength(1500).setRequired(false),
          ),
      );
  }

  private announceModal(e: EventRow) {
    return new ModalBuilder()
      .setCustomId(mgmtId('announce-submit', e.id))
      .setTitle('Announcement')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Message')
          .setTextInputComponent(
            new TextInputBuilder().setCustomId('message').setStyle(TextInputStyle.Paragraph).setMaxLength(1500).setRequired(true),
          ),
        new LabelBuilder().setLabel('Who to tag').setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('who')
            .addOptions(
              { label: 'Going', value: 'going', default: true },
              { label: 'Going and Maybe', value: 'going+maybe' },
            ),
        ),
      );
  }

  private peopleModal(e: EventRow) {
    const users = (id: string) => new UserSelectMenuBuilder().setCustomId(id).setMinValues(0).setMaxValues(25).setRequired(false);
    return new ModalBuilder()
      .setCustomId(mgmtId('people-submit', e.id))
      .setTitle('Add or remove people')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Add to Going')
          .setDescription('Goes on the waitlist if the event is full. Works even with signups closed.')
          .setUserSelectMenuComponent(users('add')),
        new LabelBuilder().setLabel('Take off the event').setUserSelectMenuComponent(users('remove')),
      );
  }

  private namesModal(e: EventRow) {
    return new ModalBuilder()
      .setCustomId(mgmtId('names-submit', e.id))
      .setTitle('Display name in event lists')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Person')
          .setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('user').setMinValues(1).setMaxValues(1)),
        new LabelBuilder()
          .setLabel('Name to show')
          .setDescription('Shown in every event list instead of their username. Leave empty to reset.')
          .setTextInputComponent(
            new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMaxLength(32).setRequired(false),
          ),
      );
  }

  // ---- modal submits

  private async onModal(i: ModalSubmitInteraction<'cached'>, action: MgmtAction, e: EventRow) {
    switch (action) {
      case 'edit-submit':
        return this.submitEdit(i, e);
      case 'repeat-submit': {
        const v = i.fields.getStringSelectValues('repeat')[0] ?? 'none';
        const row = this.store.setRepeat(e.id, v === 'none' ? null : v);
        this.store.log(e.id, `repeat → ${v}`, 'discord', i.user.id);
        await this.say(i, v === 'none' ? `${b(e.title)} doesn't repeat anymore.` : `${b(e.title)} now repeats **${v}**.`);
        return this.host.afterChange(row);
      }
      case 'cancel-submit':
        return this.submitCancel(i, e);
      case 'announce-submit':
        return this.submitAnnounce(i, e);
      case 'people-submit':
        return this.submitPeople(i, e);
      case 'names-submit': {
        const user = i.fields.getSelectedUsers('user', true).first()!;
        const name = i.fields.getTextInputValue('name').trim();
        this.rsvp.setNameOverride(user.id, name || null);
        await this.say(i, name ? `<@${user.id}> now shows as **${escapeMarkdown(name)}** in event lists.` : `<@${user.id}> shows under their own name again.`);
        return this.host.refreshAll();
      }
    }
  }

  private async submitEdit(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    const title = i.fields.getTextInputValue('title').trim();
    const whenText = i.fields.getTextInputValue('when');
    const location = i.fields.getTextInputValue('where').trim();
    const capText = i.fields.getTextInputValue('cap').trim();
    const description = i.fields.getTextInputValue('about').trim();

    const startAt = parseWhen(whenText, this.ctx.timezone, e.startAt);
    if (startAt == null) return this.say(i, `Couldn't read **${escapeMarkdown(whenText)}** as a date. Try like \`7/11 8pm\`. Nothing was changed.`);
    if (startAt < Date.now()) return this.say(i, 'That time is in the past. Nothing was changed.');
    let cap: number | null = null;
    if (capText && !/^no( limit)?$/i.test(capText)) {
      cap = Number(capText);
      if (!Number.isInteger(cap) || cap < 1) return this.say(i, 'Places has to be a whole number (or empty for no limit). Nothing was changed.');
    } else if (!capText) {
      cap = parseCap(description);
    }
    const endAt = e.endAt != null ? startAt + (e.endAt - e.startAt) : null;

    const row = this.store.applyEdit(e, { title, description, location, startAt, endAt, cap });
    this.store.log(e.id, 'edited the event', 'discord', i.user.id);
    await i.deferReply({ flags: MessageFlags.Ephemeral });

    let warning = '';
    try {
      await this.host.editDiscordEvent(row, { name: title, description, location, startAt, endAt });
    } catch (err) {
      log.warn(`Couldn't update the Discord event for #${e.id}`, err);
      warning = '\n⚠️ The Discord event itself couldn’t be updated (the bot needs Manage Events).';
    }
    const promoted = cap !== e.cap ? this.rsvp.promote(row) : [];
    await this.host.handleResult(row, { outcome: 'already', promoted, changed: true });
    await i.editReply(`Saved ${b(title)}.${warning}`);
  }

  private async submitCancel(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    const message = i.fields.getTextInputValue('message').trim();
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const roster = this.rsvp.roster(e);
    const ids = [...roster.going, ...roster.maybe, ...roster.waitlist].map((r) => r.userId);

    const row = this.store.setStatus(e.id, 'cancelled');
    this.store.log(e.id, `cancelled the event${message ? `: ${message}` : ''}`, 'discord', i.user.id);
    await this.host.editDiscordEvent(row, { cancel: true }).catch((err) => log.warn(`Couldn't cancel Discord event #${e.id}`, err));

    const head = [`❌ **${escapeMarkdown(e.title)}** has been cancelled.`, ...(message ? ['', message] : [])].join('\n');
    const where = await this.post(row, head, ids);
    await this.host.afterChange(row);
    await i.editReply(`Cancelled ${b(e.title)}. ${where ? `Posted in ${where}, tagging ${ids.length} people.` : ''}`);
  }

  private async submitAnnounce(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    const message = i.fields.getTextInputValue('message').trim();
    const who = i.fields.getStringSelectValues('who')[0] ?? 'going';
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const roster = this.rsvp.roster(e);
    const rows: RsvpRow[] = who === 'going+maybe' ? [...roster.going, ...roster.maybe] : roster.going;
    const ids = rows.map((r) => r.userId);
    const head = `📣 **${escapeMarkdown(e.title)}** — from <@${i.user.id}>\n${message}`;
    const where = await this.post(e, head, ids);
    this.store.log(e.id, `announced to ${who}`, 'discord', i.user.id);
    await i.editReply(where ? `Posted in ${where}, tagging ${ids.length} people.` : 'There was nowhere to post it (no forum post or reminders channel).');
  }

  private async submitPeople(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const add = i.fields.getSelectedMembers('add') ?? null;
    const remove = i.fields.getSelectedUsers('remove') ?? null;
    const lines: string[] = [];

    for (const [id, member] of add ?? []) {
      if (!member || ('user' in member && member.user.bot)) continue;
      const fresh = this.rsvp.getEvent(e.id) ?? e;
      const name = 'displayName' in member ? member.displayName : id;
      const res = this.rsvp.join(fresh, { userId: id, displayName: name, source: 'admin', bypassClosed: true });
      lines.push(`<@${id}>: ${res.outcome === 'already' ? 'already going' : res.outcome}`);
      await this.host.handleResult(fresh, res, id);
    }
    for (const [id] of remove ?? []) {
      const fresh = this.rsvp.getEvent(e.id) ?? e;
      const res = this.rsvp.leave(fresh, { userId: id, source: 'admin' });
      lines.push(`<@${id}>: ${res.outcome === 'left' ? 'removed' : 'wasn’t on the list'}`);
      await this.host.handleResult(fresh, res);
    }
    await i.editReply({ content: lines.length ? lines.join('\n') : 'Nobody picked, nothing changed.', allowedMentions: { parse: [] } });
  }

  /**
   * Posts in the event's forum post, or in #event-reminders if there isn't one, pinging only these user IDs.
   * Returns where it went, as a channel mention.
   */
  private async post(e: EventRow, head: string, ids: string[]): Promise<string | null> {
    const targetId = e.forumThreadId ?? this.config.remindersChannelId;
    if (!targetId) return null;
    try {
      const ch = await this.client.channels.fetch(targetId);
      if (!ch || !ch.isSendable()) return null;
      const send = (content: string, users: string[] = []) =>
        (ch as SendableChannels).send({ content, allowedMentions: { parse: [], users } });
      // Long text goes on its own so header + mentions never pass Discord's 2000 characters.
      const long = head.length > 250;
      if (long) await send(head.slice(0, 2000));
      const messages = withMentions(long ? '' : head, ids).map((m) => m.trim()).filter(Boolean);
      for (let n = 0; n < messages.length; n++) {
        await send(messages[n], ids.slice(n * MENTIONS_PER_MESSAGE, (n + 1) * MENTIONS_PER_MESSAGE));
      }
      return `<#${targetId}>`;
    } catch (err) {
      log.error(`Couldn't post for event #${e.id}`, err);
      return null;
    }
  }

  private say(i: Interaction, content: string) {
    return i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
}

const b = (s: string) => `**${escapeMarkdown(s)}**`;
