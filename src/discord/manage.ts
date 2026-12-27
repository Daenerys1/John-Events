import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  FileUploadBuilder,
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
  RoleSelectMenuBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type Client,
  type GuildMember,
  type ModalSubmitInteraction,
  type SendableChannels,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Config } from '../config.js';
import type { EventRow, RsvpRow } from '../db/schema.js';
import { parseCap } from '../events/cap.js';
import { MAX_ALLOWED_ROLES, allowedRoles, orList } from '../events/gate.js';
import { PHOTO_MAX_BYTES } from '../events/photo.js';
import { isLive, type EventStore } from '../events/store.js';
import type { RsvpResult, RsvpService } from '../rsvp/service.js';
import { log } from '../util/log.js';
import { formatWhenRange, parseWhenRange } from '../util/parseWhen.js';
import { boardDate } from '../util/time.js';
import { ACCENT, eventLines, type RenderCtx } from './render.js';
import { NEW_EVENT_HOURS, UserError, type Audience, type EventActions } from './actions.js';

// ------------------------------------------------------------------ ids

export type MgmtAction =
  | 'create'
  | 'create-submit'
  | 'advanced'
  | 'end'
  | 'edit'
  | 'repeat'
  | 'signups'
  | 'cancel'
  | 'more'
  | 'announce'
  | 'people'
  | 'skip'
  | 'skip-submit'
  | 'create-repeat'
  | 'gate'
  | 'gate-submit'
  | 'edit-submit'
  | 'repeat-submit'
  | 'cancel-submit'
  | 'announce-submit'
  | 'people-submit'
  | 'host'
  | 'host-submit'
  | 'photo'
  | 'photo-submit'
  | 'photo-remove'
  | 'names'
  | 'names-submit';

export const mgmtId = (action: MgmtAction, eventId: number) => `mgmt:${action}:${eventId}`;
export function parseMgmtId(id: string): { action: MgmtAction; eventId: number } | null {
  const m = /^mgmt:([a-z-]+):(\d+)$/.exec(id);
  return m ? { action: m[1] as MgmtAction, eventId: Number(m[2]) } : null;
}

// ------------------------------------------------------------------ panel rendering

/*
 * Like the old bot: "Create an event" + "🌐 Advanced Settings" at the top of page 1 and the bottom of the last page,
 * then entries of text + 2 rows of buttons (Discord fits 5 in a row), "Page N of M" at the end. Components V2 allows 40 per message:
 * container 1 + 2 × (row of 2 = 3) + separators + 3 × (text + 2 rows = 9, or 10 with Remove photo). With one page
 * holding both the top and bottom rows that can go over, and then the bottom one is left out.
 */
const PER_PAGE = 3;
const MAX_COMPONENTS = 40;
const CREATE_ROW_COST = 4; // separator + row + 2 buttons
/** Used by the Create an event button (not tied to an event). */
export const NO_EVENT = 0;

/**
 * `slot` keeps custom IDs unique: with one page the top and bottom rows sit in the same message, and Discord
 * rejects a message with two identical custom IDs (the whole panel then fails to post).
 */
function createRow(websiteUrl?: string, slot: 0 | 1 = 0) {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(mgmtId('create', slot)).setLabel('Create an event').setStyle(ButtonStyle.Primary),
  );
  // A shared message looks the same to everyone, so this is a normal button: hosts and mods get the
  // website link privately, everyone else gets a polite no.
  if (websiteUrl) {
    row.addComponents(
      new ButtonBuilder().setCustomId(mgmtId('advanced', slot)).setLabel('Advanced Settings').setEmoji('🌐').setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

function photoButton(e: EventRow) {
  return new ButtonBuilder()
    .setCustomId(mgmtId('photo', e.id))
    .setLabel(e.imageHash ? 'Change photo' : 'Add a photo')
    .setEmoji('📷')
    .setStyle(ButtonStyle.Secondary);
}

export function repeatText(repeat: string | null): string {
  return repeat ? `Repeats ${repeat}` : 'Repeat';
}

export function managementPages(ctx: RenderCtx, upcoming: EventRow[], websiteUrl?: string, now = Date.now()): ContainerBuilder[] {
  const sep = () => new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small);
  if (upcoming.length === 0) {
    return [
      new ContainerBuilder()
        .setAccentColor(ACCENT)
        .addActionRowComponents(createRow(websiteUrl))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('No upcoming events to manage.')),
    ];
  }
  const total = Math.ceil(upcoming.length / PER_PAGE);
  const pages: ContainerBuilder[] = [];
  for (let p = 0; p < total; p++) {
    const c = new ContainerBuilder().setAccentColor(ACCENT);
    if (p === 0) c.addActionRowComponents(createRow(websiteUrl)).addSeparatorComponents(sep());
    const slice = upcoming.slice(p * PER_PAGE, (p + 1) * PER_PAGE);
    slice.forEach((e, i) => {
      if (i > 0) c.addSeparatorComponents(sep());
      const noHost = e.hostId ? '' : ' · ⚠️ no host yet';
      const settings = websiteUrl ? ` [Settings →](${websiteUrl}/events/${e.id})` : '';
      c.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(eventLines(ctx, e, { titleSuffix: noHost + settings, showRepeat: true, live: isLive(e, now) }).slice(0, 900)),
      );
      c.addActionRowComponents(...managementButtons(e, now));
    });
    c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Page ${p + 1} of ${total}`));
    if (p === total - 1 && countComponents(c.toJSON()) + CREATE_ROW_COST <= MAX_COMPONENTS) c.addSeparatorComponents(sep()).addActionRowComponents(createRow(websiteUrl, 1));
    pages.push(c);
  }
  return pages;
}

function countComponents(c: { components?: unknown[] }): number {
  return 1 + (c.components ?? []).reduce<number>((n, x) => n + countComponents(x as { components?: unknown[] }), 0);
}

/** Edit / Photo / Remove photo (if it has one) / Repeat / Close signups, then End while it's on, otherwise More…, and Cancel. */
function managementButtons(e: EventRow, now = Date.now()) {
  const repeat = new ButtonBuilder()
    .setCustomId(mgmtId('repeat', e.id))
    .setLabel(repeatText(e.repeat))
    .setStyle(ButtonStyle.Secondary);
  if (e.repeat) repeat.setEmoji('🔁');
  const first = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(mgmtId('edit', e.id)).setLabel('Edit').setStyle(ButtonStyle.Secondary),
    photoButton(e),
    ...(e.imageHash ? [new ButtonBuilder().setCustomId(mgmtId('photo-remove', e.id)).setLabel('Remove photo').setStyle(ButtonStyle.Secondary)] : []),
    repeat,
    new ButtonBuilder()
      .setCustomId(mgmtId('signups', e.id))
      .setLabel(e.signupsOpen ? 'Close signups' : 'Open signups')
      .setStyle(ButtonStyle.Secondary),
  );
  const second = new ActionRowBuilder<ButtonBuilder>().addComponents(
    isLive(e, now)
      ? new ButtonBuilder().setCustomId(mgmtId('end', e.id)).setLabel('End').setStyle(ButtonStyle.Secondary)
      : new ButtonBuilder().setCustomId(mgmtId('more', e.id)).setLabel('More…').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(mgmtId('cancel', e.id)).setLabel('Cancel').setStyle(ButtonStyle.Danger),
  );
  return [first, second];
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

/** Server admins only (the Administrator permission, which the server owner always has). Only they can rename people. */
export function isAdmin(member: GuildMember): boolean {
  return member.permissions.has(P.Administrator);
}

// ------------------------------------------------------------------ handler

type Interaction = ButtonInteraction<'cached'> | ModalSubmitInteraction<'cached'> | StringSelectMenuInteraction<'cached'>;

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
    if (parsed.action === 'create' || parsed.action === 'create-submit') return this.handleCreate(i, parsed.action);
    if (parsed.action === 'advanced') return this.handleAdvanced(i);
    const event = this.rsvp.getEvent(parsed.eventId);
    if (!event) return this.say(i, "That event doesn't exist anymore.");

    const mod = isMod(i.member, this.config.modRoleIds);
    const allowed = mod || i.user.id === event.hostId;
    if (!allowed) return this.say(i, 'Only the host or a mod can manage this event.');
    if ((parsed.action === 'names' || parsed.action === 'names-submit') && !isAdmin(i.member)) {
      return this.say(i, 'Only server admins can rename people.');
    }

    if ((parsed.action === 'host' || parsed.action === 'host-submit') && !mod) {
      return this.say(i, 'Only mods can change the host.');
    }

    try {
      if (i.isStringSelectMenu() && parsed.action === 'create-repeat') return await this.onCreateRepeat(i, event);
      if (i.isButton()) return await this.onButton(i, parsed.action, event, mod);
      if (i.isModalSubmit()) return await this.onModal(i, parsed.action, event);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      if (i.deferred || i.replied) await i.editReply(err.message);
      else await this.say(i, err.message);
    }
  }

  // ---- advanced settings (website link, hosts and mods only)

  private async handleAdvanced(i: Interaction) {
    const url = this.config.websiteUrl;
    if (!url) return this.say(i, 'The settings website isn’t set up yet.');
    if (!isMod(i.member, this.config.modRoleIds) && !this.actions.hostsAnEvent(i.user.id)) {
      return this.say(i, 'Advanced Settings is for event hosts and mods. Make an event with **Create an event** and you’ll get in 🙂');
    }
    return i.reply({
      content: 'Here you go. Sign in with Discord to change your events.',
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open Advanced Settings').setEmoji('🌐').setURL(`${url}/events`),
        ),
      ],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // ---- create

  /** Anyone who could make an event in Discord itself (Create Events / Manage Events), or a mod. */
  static canCreate(member: GuildMember, modRoleIds: string[]) {
    return isMod(member, modRoleIds) || member.permissions.has(P.CreateEvents);
  }

  private async handleCreate(i: Interaction, action: 'create' | 'create-submit') {
    if (!Management.canCreate(i.member, this.config.modRoleIds)) {
      return this.say(i, 'You need Discord’s **Create Events** permission to make events. Ask a mod.');
    }
    if (i.isButton()) return i.showModal(this.createModal());
    if (!i.isModalSubmit()) return;
    const whenText = i.fields.getTextInputValue('when');
    const capText = i.fields.getTextInputValue('cap').trim();
    const description = i.fields.getTextInputValue('about');
    const when = parseWhenRange(whenText, this.ctx.timezone);
    if (when == null) return this.say(i, `Couldn't read **${escapeMarkdown(whenText)}** as a date. Try like \`7/11 8pm\` or \`7/11 8pm-11pm\`. Nothing was made.`);
    const { startAt, endAt } = when;
    let cap: number | null = null;
    if (capText && !/^no( limit)?$/i.test(capText)) {
      cap = Number(capText);
      if (!Number.isInteger(cap) || cap < 1) return this.say(i, `**${escapeMarkdown(capText)}** isn’t a number. RSVP limit has to be a number, like 10. Leave it empty for no limit. Nothing was made.`);
    } else if (!capText) {
      cap = parseCap(description);
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const row = await this.actions.create(
        { title: i.fields.getTextInputValue('title'), description, location: i.fields.getTextInputValue('where'), startAt, endAt, cap },
        i.user.id,
      );
      await i.editReply({
        content:
          `Made ${b(row.title)} 🎉 You're the host. It runs **${escapeMarkdown(formatWhenRange(row.startAt, row.endAt, this.ctx.timezone))}**; change it with Edit. It's on #events now.\n\n` +
          '**Does it repeat?**',
        components: [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(mgmtId('create-repeat', row.id))
              .setPlaceholder('Does it repeat?')
              .addOptions(
                { label: 'Does not repeat', value: 'none', default: true },
                { label: 'Weekly', value: 'weekly' },
                { label: 'Every 2 weeks', value: 'biweekly' },
                { label: 'Monthly', value: 'monthly' },
              ),
          ),
          this.afterCreateRow(row),
        ],
      });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      await i.editReply(err.message);
    }
  }

  /** The "Does it repeat?" pick right after Create an event. */
  private async onCreateRepeat(i: StringSelectMenuInteraction<'cached'>, e: EventRow) {
    const v = i.values[0] ?? 'none';
    const repeat = v === 'none' ? null : v;
    if ((e.repeat ?? null) !== repeat) await this.actions.setRepeat(e, repeat, i.user.id, 'discord');
    const label = { weekly: 'every week', biweekly: 'every 2 weeks', monthly: 'every month' }[v];
    return i.update({
      content: label
        ? `🔁 ${b(e.title)} repeats **${label}**. After each date, everyone but you is cleared for the next one.\n\n` +
          '📅 **Can’t make one of the dates?** Skip just that date: in #event-management press **More… → Skip a date**' +
          (this.config.websiteUrl ? ', or use **Coming dates** on the event’s settings page' : '') +
          '. Everyone stays signed up, and you can bring a date back the same way.'
        : `Got it, ${b(e.title)} is a one-off. You can turn on Repeat later from #event-management.`,
      components: [this.afterCreateRow(e)],
    });
  }

  /** Under the "Made it" reply: add a photo, and the event's settings page (many hosts don't know there's a website). */
  private afterCreateRow(e: EventRow) {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(photoButton(e));
    if (this.ctx.websiteUrl) {
      row.addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('More settings on the website').setEmoji('🌐').setURL(`${this.ctx.websiteUrl}/events/${e.id}`),
      );
    }
    return row;
  }

  private createModal() {
    const input = (id: string, style = TextInputStyle.Short, max = 100, required = true) =>
      new TextInputBuilder().setCustomId(id).setStyle(style).setMaxLength(max).setRequired(required);
    return new ModalBuilder()
      .setCustomId(mgmtId('create-submit', NO_EVENT))
      .setTitle('Create an event')
      .addLabelComponents(
        new LabelBuilder().setLabel('Title').setTextInputComponent(input('title')),
        new LabelBuilder()
          .setLabel('When')
          .setDescription(`Like 7/11 8pm, or with an end: 7/11 8pm-11pm (Pacific). No end = ${NEW_EVENT_HOURS} hours.`)
          .setTextInputComponent(input('when', TextInputStyle.Short, 60)),
        new LabelBuilder().setLabel('Where').setTextInputComponent(input('where', TextInputStyle.Short, 100, false)),
        new LabelBuilder()
          .setLabel('RSVP limit')
          .setDescription('Max people Going. Leave empty for no limit.')
          .setTextInputComponent(input('cap', TextInputStyle.Short, 4, false).setPlaceholder('A number, like 10')),
        new LabelBuilder().setLabel('About').setTextInputComponent(input('about', TextInputStyle.Paragraph, 1000, false)),
      );
  }

  // ---- buttons

  private async onButton(i: ButtonInteraction<'cached'>, action: MgmtAction, e: EventRow, mod: boolean) {
    switch (action) {
      case 'edit':
        return i.showModal(this.editModal(e));
      case 'end': {
        await this.actions.end(e, i.user.id, 'discord');
        return this.say(i, `Ended ${b(e.title)}. It's in #past-events now.`);
      }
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
              new ButtonBuilder().setCustomId(mgmtId('gate', e.id)).setLabel('Who can sign up').setEmoji('🔒').setStyle(ButtonStyle.Secondary),
              ...(e.repeat
                ? [new ButtonBuilder().setCustomId(mgmtId('skip', e.id)).setLabel('Skip a date').setEmoji('📅').setStyle(ButtonStyle.Secondary)]
                : []),
              ...(isAdmin(i.member)
                ? [new ButtonBuilder().setCustomId(mgmtId('names', e.id)).setLabel('Rename someone').setEmoji('✏️').setStyle(ButtonStyle.Secondary)]
                : []),
            ),
            // Its own row: the first one can already hold Discord's max of 5 buttons.
            ...(mod
              ? [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setCustomId(mgmtId('host', e.id)).setLabel(e.hostId ? 'Change host' : 'Set host').setEmoji('👑').setStyle(ButtonStyle.Secondary),
                  ),
                ]
              : []),
          ],
          flags: MessageFlags.Ephemeral,
        });
      case 'announce':
        return i.showModal(this.announceModal(e));
      case 'people':
        return i.showModal(this.peopleModal(e));
      case 'gate':
        return i.showModal(this.gateModal(e));
      case 'host':
        return i.showModal(this.hostModal(e));
      case 'photo':
        return i.showModal(this.photoModal(e));
      case 'photo-remove': {
        if (!e.imageHash) return this.say(i, `${b(e.title)} has no photo.`);
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await this.actions.setPhoto(e, null, i.user.id, 'discord');
        return i.editReply(`Took the photo off ${b(e.title)}.`);
      }
      case 'names':
        return i.showModal(this.namesModal(e));
      case 'skip':
        if (!e.repeat) return this.say(i, `${b(e.title)} doesn't repeat, so there's no date to skip. Use Cancel instead.`);
        return i.showModal(await this.skipModal(e));
    }
  }

  // ---- modals

  private editModal(e: EventRow) {
    const date = formatWhenRange(e.startAt, e.endAt, this.ctx.timezone); // "1/15 6pm-9pm"
    const input = (id: string, value: string, style = TextInputStyle.Short, max = 100, required = true) =>
      new TextInputBuilder().setCustomId(id).setStyle(style).setMaxLength(max).setRequired(required).setValue(value);
    return new ModalBuilder()
      .setCustomId(mgmtId('edit-submit', e.id))
      .setTitle('Edit event')
      .addLabelComponents(
        new LabelBuilder().setLabel('Title').setTextInputComponent(input('title', e.title)),
        new LabelBuilder()
          .setLabel('When')
          .setDescription('Like 7/11 8pm-11pm (Pacific). Leave the end off to keep the same length.')
          .setTextInputComponent(input('when', date, TextInputStyle.Short, 60)),
        new LabelBuilder().setLabel('Where').setTextInputComponent(input('where', e.location, TextInputStyle.Short, 100, false)),
        new LabelBuilder()
          .setLabel('RSVP limit')
          .setDescription('Max people Going. Leave empty for no limit.')
          .setTextInputComponent(input('cap', e.cap != null ? String(e.cap) : '', TextInputStyle.Short, 4, false).setPlaceholder('A number, like 10')),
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

  private async skipModal(e: EventRow) {
    const tz = this.ctx.timezone;
    const options = (await this.actions.datesFor(e, 10)).map((d) =>
      d.skipped
        ? { label: `Bring back ${boardDate(d.startAt, tz)} (skipped)`, value: `unskip:${d.date}` }
        : { label: `Skip ${boardDate(d.startAt, tz)}`, value: `skip:${d.date}` },
    );
    return new ModalBuilder()
      .setCustomId(mgmtId('skip-submit', e.id))
      .setTitle('Skip a date')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Dates')
          .setDescription('Skipping the next date moves the event to the one after. Everyone stays signed up.')
          .setStringSelectMenuComponent(
            new StringSelectMenuBuilder().setCustomId('dates').setMinValues(1).setMaxValues(options.length).addOptions(options),
          ),
      );
  }

  private gateModal(e: EventRow) {
    const select = new RoleSelectMenuBuilder().setCustomId('roles').setMinValues(0).setMaxValues(MAX_ALLOWED_ROLES).setRequired(false);
    const current = allowedRoles(e);
    if (current.length) select.addDefaultRoles(current);
    return new ModalBuilder()
      .setCustomId(mgmtId('gate-submit', e.id))
      .setTitle('Who can sign up')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Only people with one of these roles')
          .setDescription('Leave empty so everyone can. The host and mods always can. People already signed up stay.')
          .setRoleSelectMenuComponent(select),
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

  private hostModal(e: EventRow) {
    const select = new UserSelectMenuBuilder().setCustomId('user').setMinValues(1).setMaxValues(1);
    if (e.hostId) select.setDefaultUsers(e.hostId);
    return new ModalBuilder()
      .setCustomId(mgmtId('host-submit', e.id))
      .setTitle(e.hostId ? 'Change host' : 'Set host')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Host')
          .setDescription('They can manage the event and go on the Going list. The old host stays signed up.')
          .setUserSelectMenuComponent(select),
      );
  }

  private photoModal(e: EventRow) {
    return new ModalBuilder()
      .setCustomId(mgmtId('photo-submit', e.id))
      .setTitle(e.imageHash ? 'Change the photo' : 'Add a photo')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Photo')
          .setDescription('JPG, PNG or GIF, up to 8 MB. Wide ones look best.')
          .setFileUploadComponent(new FileUploadBuilder().setCustomId('photo').setMaxValues(1).setFileTypes('.jpg', '.jpeg', '.png', '.gif')),
      );
  }

  private namesModal(e: EventRow) {
    return new ModalBuilder()
      .setCustomId(mgmtId('names-submit', e.id))
      .setTitle('Rename someone (admins only)')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Person')
          .setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('user').setMinValues(1).setMaxValues(1)),
        new LabelBuilder()
          .setLabel('Name to show')
          .setDescription('Shown in every event list instead of their server name. Leave empty to go back to it.')
          .setTextInputComponent(
            new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMaxLength(32).setRequired(false),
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
      case 'skip-submit': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const picks = [...i.fields.getStringSelectValues('dates')];
        // Bring-backs first, then skips, so the event lands on the right date.
        picks.sort((a, b) => Number(b.startsWith('unskip')) - Number(a.startsWith('unskip')));
        let row = e;
        for (const v of picks) {
          const [kind, date] = v.split(':');
          row = await this.actions.skipDate(this.rsvp.getEvent(e.id) ?? row, date, kind === 'skip', i.user.id, 'discord');
        }
        const next = this.rsvp.getEvent(e.id) ?? row;
        return i.editReply(`Done. The next ${b(next.title)} is **${boardDate(next.startAt, this.ctx.timezone)}**.`);
      }
      case 'host-submit': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const [user] = [...i.fields.getSelectedUsers('user', true).values()];
        await this.actions.setHost(e, user.id, i.user.id, 'discord');
        return i.editReply({ content: `<@${user.id}> is the host of ${b(e.title)} now.`, allowedMentions: { parse: [] } });
      }
      case 'photo-submit': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const file = i.fields.getUploadedFiles('photo', true).first()!;
        if (file.size > PHOTO_MAX_BYTES) throw new UserError('That photo is too big. It can be 8 MB at most.');
        const res = await fetch(file.url).catch(() => null);
        if (!res?.ok) throw new UserError('Couldn’t get the photo from Discord. Try again.');
        const row = await this.actions.setPhoto(e, Buffer.from(await res.arrayBuffer()), i.user.id, 'discord');
        return i.editReply(`${b(row.title)} has its photo 📷 It’s on the Discord event and the bot’s posts now.`);
      }
      case 'names-submit': {
        const [user] = [...i.fields.getSelectedUsers('user', true).values()];
        const name = await this.actions.setName(e, user.id, i.fields.getTextInputValue('name'), i.user.id, 'discord');
        return this.say(
          i,
          name ? `<@${user.id}> now shows as **${escapeMarkdown(name)}** in event lists.` : `<@${user.id}> shows under their server name again.`,
        );
      }
      case 'gate-submit': {
        const roles = i.fields.getSelectedRoles('roles') ?? null;
        const ids = [...(roles?.keys() ?? [])].filter((id) => id !== i.guildId); // @everyone = no gate
        const row = await this.actions.setAllowedRoles(e, ids, i.user.id, 'discord');
        const list = allowedRoles(row);
        return i.reply({
          content: list.length
            ? `🔒 Only people with ${orList(list.map((r) => `<@&${r}>`))} can sign up for ${b(row.title)} now (plus the host and mods). Anyone already signed up stays.`
            : `🔓 Anyone can sign up for ${b(row.title)} now.`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      }
    }
  }

  private async submitEdit(i: ModalSubmitInteraction<'cached'>, e: EventRow) {
    const whenText = i.fields.getTextInputValue('when');
    const capText = i.fields.getTextInputValue('cap').trim();
    const description = i.fields.getTextInputValue('about');
    const when = parseWhenRange(whenText, this.ctx.timezone, e.startAt);
    if (when == null) {
      return this.say(i, `Couldn't read **${escapeMarkdown(whenText)}** as a date. Try like \`7/11 8pm\` or \`7/11 8pm-11pm\`. Nothing was changed.`);
    }
    const { startAt, endAt } = when;
    let cap: number | null = null;
    if (capText && !/^no( limit)?$/i.test(capText)) {
      cap = Number(capText);
      if (!Number.isInteger(cap) || cap < 1) return this.say(i, `**${escapeMarkdown(capText)}** isn’t a number. RSVP limit has to be a number, like 10. Leave it empty for no limit. Nothing was changed.`);
    } else if (!capText) {
      cap = parseCap(description);
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const { row } = await this.actions.edit(
      e,
      { title: i.fields.getTextInputValue('title'), description, location: i.fields.getTextInputValue('where'), startAt, endAt, cap },
      i.user.id,
      'discord',
    );
    await i.editReply(`Saved ${b(row.title)}.`);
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
