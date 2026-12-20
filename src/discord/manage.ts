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
import { ACCENT, eventLines, type RenderCtx } from './render.js';
import { UserError, type Audience, type EventActions } from './actions.js';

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

type Interaction = ButtonInteraction<'cached'> | ModalSubmitInteraction<'cached'>;

/** The #event-management buttons and pop-ups. The actual changes live in EventActions (shared with the website). */
export class Management {
  constructor(
    private readonly config: Config,
    private readonly rsvp: RsvpService,
    private readonly ctx: RenderCtx,
    private readonly actions: EventActions,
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

    try {
      if (i.isButton()) return await this.onButton(i, parsed.action, event, mod);
      if (i.isModalSubmit()) return await this.onModal(i, parsed.action, event);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      if (i.deferred || i.replied) await i.editReply(err.message);
      else await this.say(i, err.message);
    }
  }

  // ---- buttons

  private async onButton(i: ButtonInteraction<'cached'>, action: MgmtAction, e: EventRow, mod: boolean) {
    switch (action) {
      case 'edit':
        return i.showModal(this.editModal(e));
      case 'repeat':
        return i.showModal(this.repeatModal(e));
      case 'signups': {
        const row = await this.actions.setSignups(e, !e.signupsOpen, i.user.id, 'discord');
        return this.say(i, `Signups are now **${row.signupsOpen ? 'open' : 'closed'}** for ${b(e.title)}.`);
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
        await this.actions.setRepeat(e, v === 'none' ? null : v, i.user.id, 'discord');
        return this.say(i, v === 'none' ? `${b(e.title)} doesn't repeat anymore.` : `${b(e.title)} now repeats **${v}**.`);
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
        await this.say(i, name ? `<@${user.id}> now shows as **${escapeMarkdown(name)}** in event lists.` : `<@${user.id}> shows under their own name again.`);
        return this.actions.setName(user.id, name || null);
      }
    }
  }

  private async submitEdit(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    const whenText = i.fields.getTextInputValue('when');
    const capText = i.fields.getTextInputValue('cap').trim();
    const description = i.fields.getTextInputValue('about');
    const startAt = parseWhen(whenText, this.ctx.timezone, e.startAt);
    if (startAt == null) {
      return this.say(i, `Couldn't read **${escapeMarkdown(whenText)}** as a date. Try like \`7/11 8pm\`. Nothing was changed.`);
    }
    let cap: number | null = null;
    if (capText && !/^no( limit)?$/i.test(capText)) {
      cap = Number(capText);
      if (!Number.isInteger(cap) || cap < 1) return this.say(i, 'Places has to be a whole number (or empty for no limit). Nothing was changed.');
    } else if (!capText) {
      cap = parseCap(description);
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const { row, warning } = await this.actions.edit(
      e,
      { title: i.fields.getTextInputValue('title'), description, location: i.fields.getTextInputValue('where'), startAt, cap },
      i.user.id,
      'discord',
    );
    await i.editReply(`Saved ${b(row.title)}.${warning ? `\n⚠️ ${warning}` : ''}`);
  }

  private async submitCancel(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const report = await this.actions.cancel(e, i.fields.getTextInputValue('message').trim(), i.user.id, 'discord');
    await i.editReply(`Cancelled ${b(e.title)}.${report ? ` Posted in ${report.where}, tagging ${report.tagged} people.` : ''}`);
  }

  private async submitAnnounce(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const who = (i.fields.getStringSelectValues('who')[0] ?? 'going') as Audience;
    const report = await this.actions.message(
      e,
      { text: i.fields.getTextInputValue('message'), who, how: 'forum' },
      i.user.id,
      'discord',
    );
    await i.editReply(`Posted in ${report.where}, tagging ${report.tagged} people.`);
  }

  private async submitPeople(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const add = i.fields.getSelectedUsers('add') ?? null;
    const remove = i.fields.getSelectedUsers('remove') ?? null;
    const lines: string[] = [];
    for (const [id, user] of add ?? []) {
      if (user.bot) continue;
      const outcome = await this.actions.addPerson(this.rsvp.getEvent(e.id) ?? e, id, i.user.id, 'discord');
      lines.push(`<@${id}>: ${outcome === 'already' ? 'already going' : outcome}`);
    }
    for (const [id] of remove ?? []) {
      const outcome = await this.actions.removePerson(this.rsvp.getEvent(e.id) ?? e, id, i.user.id, 'discord');
      lines.push(`<@${id}>: ${outcome === 'left' ? 'removed' : 'wasn’t on the list'}`);
    }
    await i.editReply({ content: lines.length ? lines.join('\n') : 'Nobody picked, nothing changed.', allowedMentions: { parse: [] } });
  }

  private say(i: Interaction, content: string) {
    return i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
}

const b = (s: string) => `**${escapeMarkdown(s)}**`;
