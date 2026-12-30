import { googleAddLink } from '../events/ics.js';
import { allowedRoles, orList } from '../events/gate.js';
import { hasRoom, type RoleWithPeople } from '../events/roles.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  escapeMarkdown,
} from 'discord.js';
import type { EventRow } from '../db/schema.js';
import type { Roster, RsvpService } from '../rsvp/service.js';
import { boardDate, discordTs, shortDate } from '../util/time.js';
import { repeatLabel } from '../events/recurrence.js';
import { endsAt, isOver } from '../events/store.js';
import { photoUrl } from '../events/photo.js';
import { categoryEmoji, type PotluckItem } from '../events/potluck.js';

export const ACCENT = 0x5865f2;

export type RsvpAction = 'join' | 'maybe' | 'leave' | 'details';
export const customId = (action: RsvpAction, eventId: number) => `rsvp:${action}:${eventId}`;
export function parseCustomId(id: string): { action: RsvpAction; eventId: number } | null {
  const m = /^rsvp:(join|maybe|leave|details):(\d+)$/.exec(id);
  return m ? { action: m[1] as RsvpAction, eventId: Number(m[2]) } : null;
}

export interface RenderCtx {
  rsvp: RsvpService;
  timezone: string;
  guildId: string;
  /** The website's "Add to Apple Calendar" page for one event (`src/web/addPage.ts`). Only when the website is on. */
  icsUrl?: (event: EventRow) => string;
  /** Only when the website is on. */
  websiteUrl?: string;
}

/** The event's own page on the website: view only for members, the settings page for its host and mods. */
export function sitePage(websiteUrl: string, event: EventRow): string {
  return `${websiteUrl}/events/${event.id}`;
}

/** The event's photo, for normal messages (shown under the text). Empty when it has none. */
export function photoEmbeds(event: EventRow): EmbedBuilder[] {
  const url = photoUrl(event);
  return url ? [new EmbedBuilder().setColor(ACCENT).setImage(url)] : [];
}

/** "🔒 Only @Hikers or @Climbers can sign up" (role mentions render but never ping: allowedMentions is empty). */
export function gateLine(event: EventRow): string {
  return `🔒 Only ${orList(allowedRoles(event).map((r) => `<@&${r}>`))} can sign up`;
}

/** "Add to Google Calendar" (always) and "Add to Apple Calendar" (when the website is on) link buttons. */
export function calendarButtons(ctx: RenderCtx, event: EventRow): ButtonBuilder[] {
  if (event.status !== 'scheduled' && event.status !== 'active') return [];
  const out = [
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel('Add to Google Calendar')
      .setURL(
        googleAddLink({
          title: event.title,
          startAt: event.startAt,
          endAt: event.endAt,
          description: event.description,
          location: event.location,
          url: `https://discord.com/events/${event.guildId}/${event.discordEventId}`,
        }),
      ),
  ];
  if (ctx.icsUrl) out.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Add to Apple Calendar').setURL(ctx.icsUrl(event)));
  return out;
}

/** The calendar buttons as their own row, for replies and DMs. */
export function calendarRow(ctx: RenderCtx, event: EventRow) {
  const buttons = calendarButtons(ctx, event);
  return buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [];
}

function names(ctx: RenderCtx, event: EventRow, rows: Roster['going']): string {
  return rows
    .map((r) => {
      const n = escapeMarkdown(ctx.rsvp.nameFor(r));
      return r.userId === event.hostId ? `__${n}__` : n;
    })
    .join(', ');
}

/** "Waitlist", or "Player waitlist" for one role's. */
function waitlistTitle(role: { name: string } | null): string {
  return role ? `${escapeMarkdown(role.name)} waitlist` : 'Waitlist';
}

function hostLine(event: EventRow): string {
  return `**Host:** ${event.hostId ? `<@${event.hostId}>` : 'not set yet'}`;
}

function goingCount(ctx: RenderCtx, event: EventRow, roster: Roster): string {
  const cap = ctx.rsvp.capOf(event);
  return cap != null ? `${roster.going.length}/${cap}` : `${roster.going.length}`;
}

/**
 * The lines shared by the #events board and #new-events, matching the old bot:
 *   **Title** / 🗓️ Fri 1/1 8pm / 📍 place / 💬 forum / ✅ Going (n): … / 🙋 Maybe: … / ❌ Waitlist: …
 */
export function eventLines(
  ctx: RenderCtx,
  event: EventRow,
  opts: { withTitle?: boolean; titleSuffix?: string; showRepeat?: boolean; live?: boolean } = {},
): string {
  const roster = ctx.rsvp.roster(event);
  const lines: string[] = [];
  if (opts.withTitle !== false) lines.push(`**${escapeMarkdown(event.title)}**${opts.titleSuffix ?? ''}`);
  if (opts.live) lines.push(`🟢 **Happening now** · until ${discordTs(endsAt(event), 't')}`, '');
  lines.push(`🗓️ ${boardDate(event.startAt, ctx.timezone)}${opts.showRepeat ? repeatLabel(event.repeat) : ''}`);
  if (event.location) lines.push(`📍 ${event.location}`);
  if (event.forumThreadId) lines.push(`💬 <#${event.forumThreadId}>`);
  const going = names(ctx, event, roster.going);
  lines.push(`✅ **Going** (${goingCount(ctx, event, roster)})${going ? `: ${going}` : ''}`);
  if (roster.maybe.length) lines.push(`🙋 **Maybe**: ${names(ctx, event, roster.maybe)}`);
  for (const w of ctx.rsvp.waitlists(event, roster)) lines.push(`❌ **${waitlistTitle(w.role)}**: ${names(ctx, event, w.people)}`);
  if (!event.signupsOpen) lines.push('🔒 Signups closed');
  return lines.join('\n');
}

export function rsvpButtons(eventId: number, withDetails: boolean) {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(customId('join', eventId)).setLabel('Join').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(customId('maybe', eventId)).setLabel('Maybe').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(customId('leave', eventId)).setLabel('Leave').setStyle(ButtonStyle.Danger),
  );
  if (withDetails) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(customId('details', eventId))
        .setLabel('Details')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

/*
 * Components V2 limits: 40 components per message (nested ones count) and 4000 characters of text.
 * Each board entry costs 7 (text + row + 4 buttons + separator), so 5 entries per message. A photo adds 2 (a section
 * around the text, and the thumbnail), so a page with photos can hold 4.
 */
const MAX_EVENTS_PER_PAGE = 5;
const MAX_COMPONENTS = 40;
const LIVE_GREEN = 0x57f287;
const MAX_TEXT_PER_PAGE = 3800;

/** One event's lines, with its photo beside them if it has one. */
function addEventText(card: ContainerBuilder, text: string, photo: string | null) {
  const body = new TextDisplayBuilder().setContent(text);
  if (photo) {
    card.addSectionComponents(
      new SectionBuilder().addTextDisplayComponents(body).setThumbnailAccessory(new ThumbnailBuilder().setURL(photo)),
    );
  } else {
    card.addTextDisplayComponents(body);
  }
}

/** Splits upcoming events into board pages, each one message holding one container. */
export function boardPages(ctx: RenderCtx, upcoming: EventRow[]): ContainerBuilder[] {
  if (upcoming.length === 0) {
    return [
      new ContainerBuilder()
        .setAccentColor(ACCENT)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            'No upcoming events yet. Make one from the **Events** tab at the top of the channel list!',
          ),
        ),
    ];
  }

  const pages: ContainerBuilder[] = [];
  let current: ContainerBuilder | null = null;
  let count = 0;
  let chars = 0;
  let components = 0;
  for (const event of upcoming) {
    let text = eventLines(ctx, event);
    if (text.length > MAX_TEXT_PER_PAGE) text = text.slice(0, MAX_TEXT_PER_PAGE - 1) + '…';
    const photo = photoUrl(event, 512);
    const cost = photo ? 8 : 6;
    if (
      !current ||
      count >= MAX_EVENTS_PER_PAGE ||
      chars + text.length > MAX_TEXT_PER_PAGE ||
      components + 1 + cost > MAX_COMPONENTS
    ) {
      current = new ContainerBuilder().setAccentColor(ACCENT);
      pages.push(current);
      count = 0;
      chars = 0;
      components = 1; // the container
    } else {
      components++;
      current.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    }
    addEventText(current, text, photo);
    current.addActionRowComponents(rsvpButtons(event.id, true));
    count++;
    components += cost;
    chars += text.length;
  }
  return pages;
}

/**
 * Events per announcement message. These messages are edited later but never split again, so 4 always fit Discord's
 * limits (see above) even if every event gets a photo and a long list of names.
 */
export const ANNOUNCED_PER_MESSAGE = 4;
const MAX_ANNOUNCED_TEXT = 950;

export interface AnnouncedEvent {
  event: EventRow;
  /** Further dates of a repeating event within the announced 2 weeks. */
  laterDates: number[];
  /** Its current date is before the announced 2 weeks (still on, or just over): only the later dates count. */
  beforeWindow: boolean;
}

/** The 2-week announcement's cards: the #events entries, plus the other dates of repeating events. */
export function announcementCard(ctx: RenderCtx, entries: AnnouncedEvent[]): ContainerBuilder {
  const card = new ContainerBuilder().setAccentColor(ACCENT);
  entries.forEach(({ event, laterDates, beforeWindow }, i) => {
    if (i) card.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    const title = escapeMarkdown(event.title);
    const dates = laterDates.map((d) => boardDate(d, ctx.timezone)).join(', ');
    let text: string;
    let buttons = false;
    if (event.status === 'cancelled') {
      text = `~~**${title}**~~ — cancelled`;
    } else if (beforeWindow && laterDates.length) {
      // Signing up now would be for the date that's still on, so no buttons until it moves to the next one.
      text = [
        `**${title}**`,
        `🗓️ ${event.repeat === 'daily' ? 'Every day' : dates}`,
        ...(event.location ? [`📍 ${event.location}`] : []),
        ...(event.forumThreadId ? [`💬 <#${event.forumThreadId}>`] : []),
        'Signups open once the current one is over',
      ].join('\n');
    } else if (isOver(event)) {
      text = `**${title}** — over`;
    } else {
      buttons = true;
      text = eventLines(ctx, event);
      if (laterDates.length) {
        const [first, when, ...rest] = text.split('\n');
        text = [first, when, event.repeat === 'daily' ? '🔁 Every day' : `🔁 Also ${dates}`, ...rest].join('\n');
      }
    }
    if (text.length > MAX_ANNOUNCED_TEXT) text = text.slice(0, MAX_ANNOUNCED_TEXT - 1) + '…';
    addEventText(card, text, photoUrl(event, 512));
    if (buttons) card.addActionRowComponents(rsvpButtons(event.id, true));
  });
  return card;
}

/**
 * The "happening now" post in #event-reminders: its own green card, so several live events don't run together.
 * No pings (the reminder messages do those). Deleted when it ends.
 */
export function liveMessage(event: EventRow): ContainerBuilder {
  const lines = [`### 🟢 Happening now: ${escapeMarkdown(event.title)}`, '', `🗓️ Until ${discordTs(endsAt(event), 't')}`];
  if (event.location) lines.push(`📍 ${event.location}`);
  if (event.forumThreadId) lines.push(`💬 <#${event.forumThreadId}>`);
  return new ContainerBuilder().setAccentColor(LIVE_GREEN).addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
}

/** Plain #new-events post (no buttons), edited live as RSVPs change. Its photo goes along as `photoEmbeds`. */
export function newEventsMessage(ctx: RenderCtx, event: EventRow): string {
  if (event.status === 'cancelled') {
    return `~~**${escapeMarkdown(event.title)}**~~ — cancelled\n🗓️ ~~${boardDate(event.startAt, ctx.timezone)}~~`;
  }
  const site = ctx.websiteUrl ? `\n🌐 [See it on the website](<${sitePage(ctx.websiteUrl, event)}>)` : '';
  return eventLines(ctx, event).slice(0, 2000 - site.length) + site;
}

/**
 * The private signup card shown by Details: full info plus Join/Maybe/Leave.
 * With a website: a Calendar link for everyone, and a Settings link when the viewer is the host or a mod.
 */
export function signupCard(ctx: RenderCtx, event: EventRow, links: { websiteUrl?: string; canManage?: boolean } = {}): ContainerBuilder {
  const roster = ctx.rsvp.roster(event);
  const when = event.endAt
    ? `${discordTs(event.startAt, 'F')} – ${discordTs(event.endAt, 't')}`
    : discordTs(event.startAt, 'F');
  const head = [`## ${escapeMarkdown(event.title)}`];
  if (event.description) head.push(event.description.slice(0, 1500));
  head.push('', `🗓️ ${when}`);
  if (event.location) head.push(`📍 ${event.location}`);
  if (event.potluckEnabled && event.potluckSheetUrl) head.push(`🍲 [Potluck sheet](${event.potluckSheetUrl}): add what you’re bringing`);
  head.push(hostLine(event));
  if (allowedRoles(event).length) head.push(gateLine(event));
  const cap = ctx.rsvp.capOf(event);
  if (cap != null) head.push(`**RSVP limit:** ${cap}${ctx.rsvp.rolesSetCap(event) ? ' (the roles added up)' : ''}`);
  if (!event.signupsOpen) head.push('🔒 Signups are closed');

  const body = [`### Going — ${goingCount(ctx, event, roster)}`, names(ctx, event, roster.going) || 'Nobody yet.'];
  if (roster.maybe.length) body.push('', `**Maybe — ${roster.maybe.length}**`, names(ctx, event, roster.maybe));
  for (const w of ctx.rsvp.waitlists(event, roster)) {
    body.push('', `**${waitlistTitle(w.role)} — ${w.people.length}**`, names(ctx, event, w.people));
  }

  const card = new ContainerBuilder().setAccentColor(ACCENT);
  const photo = photoUrl(event);
  if (photo) card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(photo)));
  card
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(head.join('\n').slice(0, 1900)))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(body.join('\n').slice(0, 1500)))
    .addActionRowComponents(rsvpButtons(event.id, false));

  const roles = event.rolesEnabled ? ctx.rsvp.roles.list(event.id) : [];
  if (roles.length) {
    const nameOf = (id: string) => {
      const row = [...roster.going, ...roster.maybe, ...roster.waitlist].find((r) => r.userId === id);
      return escapeMarkdown(row ? ctx.rsvp.nameFor(row) : 'someone');
    };
    const lines = roles.map(
      (r) => `• **${escapeMarkdown(r.name)}** (${countText(r)})${r.userIds.length ? `: ${r.userIds.map(nameOf).join(', ')}` : ''}`,
    );
    card.addTextDisplayComponents(new TextDisplayBuilder().setContent(['**Roles**', ...lines].join('\n').slice(0, 1000)));
    card.addActionRowComponents(roleSelect(event, roles));
  }
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (links.websiteUrl && links.canManage) {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('⚙️ Settings').setURL(`${links.websiteUrl}/events/${event.id}`));
  }
  row.addComponents(calendarButtons(ctx, event));
  // The website's calendar page has the "Sync to my calendar" links (Google / Apple subscribe).
  if (links.websiteUrl) {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('🗓️ Calendar & sync').setURL(`${links.websiteUrl}/calendar`));
  }
  if (row.components.length) card.addActionRowComponents(row);
  return card;
}

export const roleSelectId = (eventId: number) => `rsvprole:${eventId}`;

/** "5/8", "8/8 · full", "8/8 · full, 2 waiting", "3" (no limit). */
export function countText(r: { userIds: string[]; waitingIds: string[]; cap: number | null }): string {
  const n = r.userIds.length;
  if (r.cap == null) return String(n);
  if (n < r.cap) return `${n}/${r.cap}`;
  return `${n}/${r.cap} · full${r.waitingIds.length ? `, ${r.waitingIds.length} waiting` : ''}`;
}

/** "🎭 **Players** 5/8 · **Audience** 3/10" */
export function roleSummary(roles: RoleWithPeople[]): string {
  return `🎭 ${roles.map((r) => `**${escapeMarkdown(r.name)}** ${countText(r)}`).join(' · ')}`;
}

/** The "Pick your role" menu (shared by the Details card, the thread and the Join reply). */
export function roleSelect(event: EventRow, roles: RoleWithPeople[]) {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(roleSelectId(event.id))
      .setPlaceholder('🎭 Pick your role (pick it again to drop it)')
      .addOptions(
        roles.slice(0, 25).map((r) => ({
          label: r.name.slice(0, 100),
          value: String(r.id),
          description: `${countText(r)}${hasRoom(r) ? ' taken' : ' · pick it to join its waitlist'}${
            r.countsTowardGoing ? '' : ' · extra job, separate from Going'
          }`.slice(0, 100),
        })),
      ),
  );
}

/** The role menu as a list of rows (empty when the event has no roles on). */
export function roleRow(ctx: RenderCtx, event: EventRow) {
  if (!event.rolesEnabled || (event.status !== 'scheduled' && event.status !== 'active')) return [];
  const roles = ctx.rsvp.roles.list(event.id);
  return roles.length ? [roleSelect(event, roles)] : [];
}
export function parseRoleSelectId(id: string): number | null {
  const m = /^rsvprole:(\d+)$/.exec(id);
  return m ? Number(m[1]) : null;
}

/** Forum post title, e.g. "Board game night — 1/15 6pm" or "[Full] Board game night — 1/15 6pm". Max 100 chars. */
export function forumThreadName(event: EventRow, full: boolean, timezone: string): string {
  const prefix = full && (event.status === 'scheduled' || event.status === 'active') ? '[Full] ' : '';
  const suffix = ` — ${shortDate(event.startAt, timezone)}`;
  const room = 100 - prefix.length - suffix.length;
  const title = event.title.length > room ? event.title.slice(0, room - 1) + '…' : event.title;
  return prefix + title + suffix;
}

/**
 * First message of the forum post. Mentions render but never ping (allowedMentions is empty).
 * With `intro` it's the roster we pin in an old bot's post: the intro instead of the description, which is already there.
 */
export function forumStarter(ctx: RenderCtx, event: EventRow, intro?: string): string {
  const roster = ctx.rsvp.roster(event);
  const when = event.endAt
    ? `${discordTs(event.startAt, 'F')} – ${discordTs(event.endAt, 't')}`
    : discordTs(event.startAt, 'F');
  const lines = [...(intro ? [intro, ''] : []), `## ${escapeMarkdown(event.title)}`];
  if (event.description && !intro) lines.push(event.description.slice(0, 900));
  lines.push('', `🗓️ ${when}`);
  if (event.location) lines.push(`📍 ${event.location}`);
  lines.push(hostLine(event));
  if (allowedRoles(event).length) lines.push(gateLine(event));
  if (event.discordEventId) lines.push(`[Open the Discord event](https://discord.com/events/${event.guildId}/${event.discordEventId})`);
  if (event.status === 'cancelled') return [...lines, '', '❌ **This event was cancelled.**'].join('\n').slice(0, 2000);

  const signed = roster.going.length;
  const cap = ctx.rsvp.capOf(event);
  // With roles, role-less people can use up the total while a role still has room. That role is still open.
  const room =
    cap == null
      ? 'no limit'
      : signed < cap
        ? `${cap - signed} of ${cap} spots left`
        : ctx.rsvp.isFull(event)
          ? `full (${cap} spots)`
          : 'pick a role that still has room';
  lines.push('', `**${signed} signed up** — ${room}`);
  if (!event.signupsOpen) lines.push('🔒 Signups are closed');
  const roles = event.rolesEnabled ? ctx.rsvp.roles.list(event.id) : [];
  if (roles.length) lines.push(roleSummary(roles));
  // Mentions (like the old bot) but never pings: posted and edited with allowedMentions { parse: [] }.
  // Keep the whole message under Discord's 2000 chars without cutting a mention in half.
  const potluck = potluckLines(ctx, event, roster, 600);
  let budget = 1900 - lines.join('\n').length - potluck.join('\n').length;
  const list = (title: string, rows: Pick<Roster['going'][number], 'userId'>[]) => {
    if (!rows.length) return;
    title = escapeMarkdown(title);
    budget -= title.length + 8;
    const shown: string[] = [];
    for (const r of rows) {
      const m = `<@${r.userId}>`;
      if (budget - (m.length + 2) < 20) break;
      budget -= m.length + 2;
      shown.push(m);
    }
    const more = rows.length - shown.length;
    lines.push('', `**${title}**`, (shown.join(', ') + (more ? ` +${more} more` : '')).trim());
  };
  if (roles.length) {
    // Going, grouped by what people picked (Players / Audience), then who hasn't picked yet.
    const going = new Set(roster.going.map((r) => r.userId));
    const counted = new Set<string>();
    for (const r of roles) {
      const rows = roster.going.filter((g) => r.userIds.includes(g.userId));
      if (r.countsTowardGoing) rows.forEach((g) => counted.add(g.userId));
      // Job roles (not counting toward Going) list whoever took them, Going or not.
      const people = r.countsTowardGoing ? rows : r.userIds.map((id) => ({ userId: id }) as Roster['going'][number]);
      list(`${r.name} (${countText(r)})`, people);
    }
    const noRole = roster.going.filter((g) => going.has(g.userId) && !counted.has(g.userId));
    if (roles.some((r) => r.countsTowardGoing)) list('Going, no role picked yet', noRole);
  } else {
    list('Going', roster.going);
  }
  list('Maybe', roster.maybe);
  for (const w of ctx.rsvp.waitlists(event, roster)) list(w.role ? `${w.role.name} waitlist` : 'Waitlist', w.people);
  // Waitlists for extra jobs: people there may not be signed up for the event itself.
  for (const r of roles) if (!r.countsTowardGoing) list(`${r.name} waitlist`, r.waitingIds.map((userId) => ({ userId })));
  if (potluck.length) lines.push('', ...potluck);
  if (event.status === 'finished') lines.push('', 'This event is over. Thanks for coming!');
  return lines.join('\n').slice(0, 2000);
}

/**
 * "🍲 Potluck" in the thread's first message, like the old bot: each category with a count, then who brings what.
 * Read from the sheet every couple of minutes (`syncPotluckItems`). A name that matches someone signed up becomes their
 * mention (never a ping: the message is edited with no mentions allowed). Cut to `max` characters.
 */
export function potluckLines(ctx: RenderCtx, event: EventRow, roster: Roster, max: number): string[] {
  if (!event.potluckEnabled || !event.potluckSheetUrl) return [];
  let items: PotluckItem[] = [];
  try {
    items = JSON.parse(event.potluckItems ?? '[]') as PotluckItem[];
  } catch {
    items = [];
  }
  const out = ['🍲 **Potluck**'];
  if (!items.length) return [...out, `Nobody’s said what they’re bringing yet. Add yours: <${event.potluckSheetUrl}>`];

  const byName = new Map<string, string>();
  for (const r of [...roster.going, ...roster.maybe, ...roster.waitlist]) {
    for (const n of [ctx.rsvp.nameFor(r), r.displayName]) if (n) byName.set(n.toLowerCase(), r.userId);
  }
  const who = (name: string) => {
    const id = byName.get(name.toLowerCase());
    return id ? `<@${id}>` : `**${escapeMarkdown(name)}**`;
  };
  const groups = new Map<string, { label: string; items: PotluckItem[] }>();
  for (const it of items) {
    const label = it.category || 'Other';
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, { label, items: [] });
    groups.get(key)!.items.push(it);
  }
  let used = out[0].length;
  let shown = 0;
  for (const g of groups.values()) {
    const emoji = categoryEmoji(g.label);
    const rows = [
      `${emoji} **${escapeMarkdown(g.label)}** ${g.items.length}`,
      ...g.items.map((it) => {
        const qty = it.qty && it.qty !== '1' ? ` ×${escapeMarkdown(it.qty)}` : '';
        return `${emoji} ${who(it.name)} ${escapeMarkdown(it.item)}${qty}`.trimEnd();
      }),
    ];
    for (const [n, line] of rows.entries()) {
      if (used + line.length + 1 > max - 40) {
        out.push(`…and ${items.length - shown} more on the sheet: <${event.potluckSheetUrl}>`);
        return out;
      }
      used += line.length + 1;
      out.push(line);
      if (n > 0) shown++;
    }
  }
  return out;
}

/**
 * Join / Leave / Edit under the thread's first message (Edit = the #event-management form; host and mods only),
 * then Add to Google Calendar / Add to Apple Calendar / See it on the website on a second row.
 */
export function forumButtons(event: EventRow, ctx?: RenderCtx) {
  if (event.status !== 'scheduled' && event.status !== 'active') return [];
  const links = ctx ? calendarButtons(ctx, event) : [];
  if (ctx?.websiteUrl) {
    links.push(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('See it on the website').setEmoji('🌐').setURL(sitePage(ctx.websiteUrl, event)),
    );
  }
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(customId('join', event.id)).setLabel('Join').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(customId('leave', event.id)).setLabel('Leave').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`mgmt:edit:${event.id}`).setLabel('Edit').setStyle(ButtonStyle.Secondary),
    ),
    ...(ctx ? roleRow(ctx, event) : []),
    ...(links.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(links)] : []),
  ];
}

/** How many user mentions go in one reminder message (Discord allows 100 and 2000 chars). */
export const MENTIONS_PER_MESSAGE = 80;

/**
 * #event-reminders post, like the old bot:
 *   ### Title starts in an hour
 *   🗓️ 11:00 AM · South Reno WinCo
 *   @a @b @c
 * Returns one message per chunk of mentions; the header only goes on the first.
 */
export function reminderMessages(event: EventRow, kind: 'hour' | 'start', goingIds: string[]): string[] {
  const head = [
    `### ${escapeMarkdown(event.title)} ${kind === 'hour' ? 'starts in an hour' : 'is starting now'}`,
    `🗓️ ${discordTs(event.startAt, 't')}${event.location ? ` · ${event.location}` : ''}`,
  ].join('\n');
  return withMentions(head, goingIds);
}

/** Splits a header plus user mentions into messages of at most MENTIONS_PER_MESSAGE mentions. */
export function withMentions(head: string, userIds: string[]): string[] {
  const chunks: string[][] = [];
  for (let i = 0; i < userIds.length; i += MENTIONS_PER_MESSAGE) chunks.push(userIds.slice(i, i + MENTIONS_PER_MESSAGE));
  if (chunks.length === 0) return [head];
  return chunks.map((ids, i) => {
    const mentions = ids.map((id) => `<@${id}>`).join(' ');
    return i === 0 ? `${head}\n\n${mentions}` : mentions;
  });
}

/**
 * #past-events line:
 *   **Title** - Sun 12/13 10pm (weekly) 📍 TBD 💬 #post · 7 👥 __David__, Jordan, Larry
 */
export function pastEventLine(ctx: RenderCtx, event: EventRow): string {
  const roster = ctx.rsvp.roster(event);
  const parts = [`**${escapeMarkdown(event.title)}** - ${boardDate(event.startAt, ctx.timezone)}${repeatLabel(event.repeat)}`];
  if (event.location) parts.push(`📍 ${event.location}`);
  if (event.forumThreadId) parts.push(`💬 <#${event.forumThreadId}>`);
  const line = `${parts.join(' ')} · ${goingCount(ctx, event, roster)} 👥 ${names(ctx, event, roster.going) || 'nobody'}`;
  return line.slice(0, 2000);
}
