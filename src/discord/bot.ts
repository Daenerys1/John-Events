import {
  Client,
  escapeMarkdown,
  Events,
  GatewayIntentBits,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  MessageFlags,
  Partials,
  Routes,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type MessageCreateOptions,
  type Guild,
  type GuildMember,
  type GuildScheduledEvent,
  type PartialGuildScheduledEvent,
  type TextChannel,
  type User,
} from 'discord.js';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import type { EventRow, EventStatus } from '../db/schema.js';
import { EventStore, NO_HOST, endsAt, isOver, type ScheduledEventInfo } from '../events/store.js';
import { RsvpService, type Promotion, type RsvpResult } from '../rsvp/service.js';
import { log } from '../util/log.js';
import { PagedChannel } from './board.js';
import { Announcer } from './announce.js';
import { Forum } from './forum.js';
import { startupChecks } from './checks.js';
import { ReplyAs, REPLY_COMMAND, isReplyModalId } from './replyAs.js';
import { Timers } from './timers.js';
import { Management, isAdmin, isMod, managementPages } from './manage.js';
import type { Directory, Member } from '../web/server.js';
import { GoogleSheets } from '../google/sheets.js';
import { EventActions, STARTED_TIME_LOCKED, UserError, type DiscordEdit, type NewDiscordEvent } from './actions.js';
import { localDate, nextKeptOccurrence, patternFromDiscord, repeatFromDiscord, type Pattern } from '../events/recurrence.js';
import { parseSeries, type DiscordSeries, type RawScheduledEvent } from './series.js';
import { boardPages, calendarRow, roleRow, newEventsMessage, photoEmbeds, parseCustomId, parseRoleSelectId, signupCard, type RenderCtx } from './render.js';
import { CALENDAR_HINT, ROLE_HINT, ROLE_WAIT_HINT, buttonReply, interestedDm, promotedDm, rolePickReply, waitingLine } from './text.js';
import { eventIcsSig } from '../web/session.js';
import { withThreadLink, withoutThreadLink } from '../events/threadLink.js';
import { allowedRoles, orList, passesGate } from '../events/gate.js';

type AnyScheduledEvent = GuildScheduledEvent | PartialGuildScheduledEvent;

/** How often everyone's server name is re-read. */
const NAME_REFRESH_MS = 15 * 60_000;
/** How often potluck sheets are re-read for the thread's Potluck list. */
const POTLUCK_SYNC_MS = 2 * 60_000;
const SKIP_SYNC_MS = 5 * 60_000;

export class EventBot {
  readonly client: Client;
  private readonly store: EventStore;
  private readonly rsvp: RsvpService;
  private readonly ctx: RenderCtx;
  private readonly board: PagedChannel;
  private readonly forum: Forum;
  private readonly timers: Timers;
  private readonly announcer: Announcer;
  private readonly manage: Management;
  private readonly replyAs: ReplyAs;
  readonly actions: EventActions;
  private readonly panel: PagedChannel | null;

  constructor(
    private readonly config: Config,
    private readonly db: Db,
  ) {
    this.client = new Client({
      // GuildMembers is NOT needed: names come from interaction.member or a single member fetch.
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildScheduledEvents],
      partials: [Partials.GuildScheduledEvent, Partials.User],
      // Hard rule: the bot never pings @everyone/@here or roles (only the 2-week announcement may, in announce.ts). Anyone it should ping is listed explicitly.
      allowedMentions: { parse: [], repliedUser: false },
    });
    this.store = new EventStore(db);
    this.rsvp = new RsvpService(db);
    const web = config.web;
    const site = config.websiteUrl;
    this.ctx = {
      rsvp: this.rsvp,
      timezone: config.timezone,
      guildId: config.guildId,
      icsUrl: web && site ? (e) => `${site}/add/${e.id}/${eventIcsSig(web.sessionSecret, e.id)}` : undefined,
      websiteUrl: web && site ? site : undefined,
    };
    this.board = new PagedChannel(this.client, db, config.eventsChannelId, () => boardPages(this.ctx, this.store.upcoming()));
    this.forum = new Forum(this.client, this.store, this.ctx, config.forumChannelId);
    this.timers = new Timers(this.client, config, this.store, this.rsvp, this.ctx, {
      afterChange: (e) => this.afterChange(e),
      discordRecurs: (e) => this.discordRecurs(e),
      discordPattern: async (e) => (await this.discordSeries(e).catch(() => null))?.pattern ?? null,
      moveDiscordEvent: (e, startAt, endAt) => this.editDiscordEvent(e, { startAt, endAt }),
      potluckReminder: (e) => this.actions.potluckReminder(e),
      resetPotluck: (e) => this.actions.resetPotluck(e),
    });
    this.announcer = new Announcer(this.client, config, db, this.store, this.rsvp, this.ctx);
    this.actions = new EventActions(config, this.store, this.rsvp, {
      afterChange: (e) => this.afterChange(e),
      handleResult: (e, res, userId) => this.handleResult(e, res, userId),
      discordRecurs: (e) => this.discordRecurs(e),
      discordSeries: (e) => this.discordSeries(e),
      setDiscordSkip: (e, startAt, skip) => this.setDiscordSkip(e, startAt, skip),
      editDiscordEvent: (e, change) => this.editDiscordEvent(e, change),
      refreshAll: async () => {
        for (const e of this.store.upcoming()) await this.afterChange(e);
      },
      send: async (channelId, payload) => {
        const ch = await this.client.channels.fetch(channelId);
        if (!ch?.isSendable()) throw new Error(`Can't send to ${channelId}`);
        return (await ch.send(payload)).id;
      },
      pin: async (channelId, messageId, pinned) => {
        const ch = await this.client.channels.fetch(channelId);
        if (!ch?.isTextBased()) throw new Error(`Can't pin in ${channelId}`);
        const msg = await ch.messages.fetch(messageId);
        if (pinned && !msg.pinned) await msg.pin();
        if (!pinned && msg.pinned) await msg.unpin();
      },
      dm: (userId, payload) => this.dm(userId, payload),
      react: async (channelId, messageId, emojis) => {
        const ch = await this.client.channels.fetch(channelId);
        if (!ch?.isTextBased()) throw new Error(`Can't react in ${channelId}`);
        const msg = await ch.messages.fetch(messageId);
        for (const e of emojis) await msg.react(e);
      },
      reactors: async (channelId, messageId, emojis) => {
        const ch = await this.client.channels.fetch(channelId);
        if (!ch?.isTextBased()) throw new Error(`Can't read ${channelId}`);
        const msg = await ch.messages.fetch({ message: messageId, force: true });
        const strip = (x: string | null) => (x ?? '').replace(/\uFE0F/g, '');
        const wanted = new Set(emojis.map(strip));
        const ids = new Set<string>();
        for (const reaction of msg.reactions.cache.values()) {
          if (!wanted.has(strip(reaction.emoji.name))) continue;
          let after: string | undefined;
          for (;;) {
            const page = await reaction.users.fetch({ limit: 100, after });
            for (const u of page.values()) if (!u.bot) ids.add(u.id);
            if (page.size < 100) break;
            after = page.lastKey();
          }
        }
        return [...ids];
      },
      createDiscordEvent: (input, hostId, cap) => this.createDiscordEvent(input, hostId, cap),
      setDiscordImage: (e, image) => this.setDiscordImage(e, image),
      endDiscordEvent: (e) => this.endDiscordEvent(e),
      roleNames: (ids) => this.roleNames(ids),
      displayName: async (userId) => {
        const user = await this.client.users.fetch(userId);
        return this.displayName(user);
      },
      person: async (userId) => {
        const m = await (await this.guild()).members.fetch(userId).catch(() => null);
        return m ? { name: m.displayName, bot: m.user.bot } : null;
      },
    }, config.google ? new GoogleSheets(config.google) : null);
    this.manage = new Management(config, this.rsvp, this.ctx, this.actions);
    this.replyAs = new ReplyAs(this.client, config);
    this.panel = config.managementChannelId
      ? new PagedChannel(this.client, db, config.managementChannelId, () =>
          managementPages(this.ctx, this.store.upcoming(), config.websiteUrl),
        )
      : null;
    this.wire();
  }

  /** Live server lookups for the website. */
  readonly directory: Directory = {
    member: async (userId) => {
      const g = await this.guild();
      const m = await g.members.fetch(userId).catch(() => null);
      return m ? this.toMember(m) : null;
    },
    search: async (query) => {
      const g = await this.guild();
      const found = await g.members.search({ query, limit: 10 });
      return found.filter((m) => !m.user.bot).map((m) => this.toMember(m));
    },
    name: async (userId) => {
      try {
        return await this.displayName(await this.client.users.fetch(userId));
      } catch {
        return 'someone';
      }
    },
    discordRecurs: (e) => this.discordRecurs(e),
    roles: async () => {
      const g = await this.guild();
      const all = await g.roles.fetch();
      return [...all.values()]
        .filter((r) => r.id !== g.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name, color: r.hexColor === '#000000' ? null : r.hexColor }));
    },
  };

  private toMember(m: GuildMember): Member {
    return {
      id: m.id,
      name: m.displayName,
      avatarUrl: m.displayAvatarURL({ size: 64 }),
      isMod: isMod(m, this.config.modRoleIds),
      isAdmin: isAdmin(m),
    };
  }

  get services() {
    return { store: this.store, rsvp: this.rsvp };
  }

  async start() {
    await this.client.login(this.config.token);
  }

  async stop() {
    this.timers.stop();
    this.announcer.stop();
    await this.client.destroy();
  }

  // ---------------------------------------------------------------- wiring

  private wire() {
    const c = this.client;
    c.once(Events.ClientReady, (ready) => {
      log.info(`Logged in as ${ready.user.tag}`);
      void this.replyAs.init().catch((e) => log.error(`Setting up "${REPLY_COMMAND}" failed`, e));
      startupChecks(this.client, this.config)
        .catch((e) => log.error('Startup checks failed to run', e))
        .then(() => this.forum.init())
        .catch((e) => log.error('Forum setup failed', e))
        .then(() => this.reconcile())
        .catch((e) => log.error('Startup sync failed', e))
        .finally(() => {
          this.timers.start();
          this.announcer.start();
          // Server nicknames change: re-read everyone's name now and every 15 minutes.
          void this.refreshNames().catch((e) => log.error('Name refresh failed', e));
          setInterval(() => void this.refreshNames().catch((e) => log.error('Name refresh failed', e)), NAME_REFRESH_MS).unref();
          // Potluck sheets: Google doesn't tell us about edits, so re-read them every couple of minutes.
          const potluck = () => void this.actions.syncPotluckItems().catch((e) => log.error('Potluck sheet sync failed', e));
          potluck();
          setInterval(potluck, POTLUCK_SYNC_MS).unref();
          // Dates cancelled on Discord normally arrive as they happen (below); this catches any that didn't.
          setInterval(() => void this.syncAllSkips(), SKIP_SYNC_MS).unref();
        });
    });

    const guard =
      <A extends unknown[]>(name: string, fn: (...args: A) => Promise<void>) =>
      (...args: A) =>
        fn(...args).catch((e) => log.error(`${name} failed`, e));

    c.on(Events.GuildScheduledEventCreate, guard('eventCreate', (e) => this.onEventCreate(e)));
    c.on(Events.GuildScheduledEventUpdate, guard('eventUpdate', (_old, e) => this.onEventUpdate(e)));
    c.on(Events.GuildScheduledEventDelete, guard('eventDelete', (e) => this.onEventDelete(e)));
    c.on(Events.GuildScheduledEventUserAdd, guard('interestedAdd', (e, u) => this.onInterested(e, u)));
    c.on(Events.GuildScheduledEventUserRemove, guard('interestedRemove', (e, u) => this.onUninterested(e, u)));
    // One date of a repeating event cancelled, moved or brought back. discord.js has no event for these.
    c.on(
      Events.Raw,
      guard('eventException', async (packet: { t?: string | null; d?: { event_id?: string } | null }) => {
        if (!packet.t?.startsWith('GUILD_SCHEDULED_EVENT_EXCEPTION_') || !packet.d?.event_id) return;
        const row = this.rsvp.getEventByDiscordId(packet.d.event_id);
        if (row) await this.actions.syncDiscordSkips(row);
      }),
    );
    c.on(
      Events.InteractionCreate,
      guard('interaction', async (i) => {
        // Buttons carry only our row number, so a click in another server would act on an unrelated event here. No reply
        // either: another copy of the bot may be serving that server. DMs have no server (the role menu in signup DMs).
        if (i.guildId && !this.ours(i.guildId)) return;
        if ((i.isButton() || i.isModalSubmit() || i.isStringSelectMenu()) && i.customId.startsWith('mgmt:')) {
          if (!i.inCachedGuild()) return;
          await this.manage.handle(i);
          return;
        }
        if (i.isStringSelectMenu() && parseRoleSelectId(i.customId) != null) {
          await this.onRoleSelect(i);
          return;
        }
        if (i.isMessageContextMenuCommand() && i.commandName === REPLY_COMMAND) {
          await this.replyAs.onCommand(i);
          return;
        }
        if (i.isModalSubmit() && isReplyModalId(i.customId)) {
          await this.replyAs.onModal(i);
          return;
        }
        if (i.isButton()) await this.onButton(i);
      }),
    );
    c.on(Events.Error, (e) => log.error('Discord client error', e));
  }

  private ours(guildId: string | null | undefined) {
    return guildId === this.config.guildId;
  }

  // ---------------------------------------------------------------- scheduled events

  private async onEventCreate(e: GuildScheduledEvent) {
    if (!this.ours(e.guildId)) return;
    if (this.rsvp.getEventByDiscordId(e.id)) return;
    let row = await this.importEvent(e);
    log.info(`New event "${row.title}" (#${row.id})`);
    row = await this.openForumPost(row);
    await this.postNewEvent(row);
    this.board.refresh();
    await this.linkThread(e, row);
  }

  private async onEventUpdate(e: GuildScheduledEvent) {
    if (!this.ours(e.guildId)) return;
    const existing = this.rsvp.getEventByDiscordId(e.id);
    if (!existing) return this.onEventCreate(e);
    const { row, capChanged } = await this.applyDiscordUpdate(
      e.recurrenceRule ? await this.syncSkips(existing) : existing,
      toInfo(e),
      patternFromDiscord(e.recurrenceRule),
    );
    // Host pressed "End event": archive now (#past-events line, finished tag / recurring reset) instead of hours later.
    const open = existing.status === 'scheduled' || existing.status === 'active';
    if (open && e.status === GuildScheduledEventStatus.Completed) {
      await this.timers.rollover(row);
      return;
    }
    if (capChanged) await this.handleResult(row, { outcome: 'already', promoted: this.rsvp.promote(row), changed: true });
    else await this.afterChange(row);
    await this.linkThread(e, row);
  }

  /** Copies a Discord-side edit onto our row, archiving/resetting first if Discord rolled a recurring event on. */
  private async applyDiscordUpdate(existing: EventRow, info: ScheduledEventInfo, pattern: Pattern | null) {
    // Discord can keep a repeating event on a date that was skipped. We're on the next kept one.
    if (pattern && info.startAt !== existing.startAt) {
      const tz = this.config.timezone;
      const skips = this.store.skipsFor(existing.id);
      if (skips.has(localDate(info.startAt, tz))) {
        const startAt = nextKeptOccurrence(info.startAt, pattern, tz, skips, info.startAt);
        info = { ...info, startAt, endAt: info.endAt != null ? startAt + (info.endAt - info.startAt) : null };
      }
    }
    const open = existing.status === 'scheduled' || existing.status === 'active';
    // Host ended it on Discord: now is the end time (onEventUpdate then archives it right away).
    if (open && info.status === 'finished') {
      info = { ...info, status: 'active', endAt: Math.min(info.endAt ?? Date.now(), Date.now()) };
    }
    // Discord moved a recurring event to its next date before our end-of-occurrence pass ran:
    // archive and reset the finished occurrence first.
    if (
      info.startAt > existing.startAt &&
      endsAt(existing) <= Date.now() &&
      (existing.status === 'scheduled' || existing.status === 'active')
    ) {
      await this.timers.rollover({ ...existing, repeat: existing.repeat ?? info.repeat ?? null }, {
        startAt: info.startAt,
        endAt: info.endAt,
      });
    }
    const fresh = this.rsvp.getEvent(existing.id) ?? existing;
    return this.store.update(fresh, info);
  }

  private async onEventDelete(e: AnyScheduledEvent) {
    if (!this.ours(e.guildId)) return;
    const existing = this.rsvp.getEventByDiscordId(e.id);
    if (!existing || existing.status === 'finished') return;
    // Discord removes events some time after they end; that isn't a cancellation. Archive it instead.
    if (isOver(existing)) {
      await this.timers.rollover({ ...existing, repeat: null });
      return;
    }
    await this.afterChange(this.store.setStatus(existing.id, 'cancelled'));
  }

  private async onInterested(e: AnyScheduledEvent, user: User) {
    if (!this.ours(e.guildId) || user.bot) return;
    const event = this.rsvp.getEventByDiscordId(e.id);
    if (!event) return;
    if (!(await this.passesGate(event, user.id))) {
      await this.dm(user.id, await this.gateMessage(event, 'dm'));
      return;
    }
    const displayName = await this.displayName(user);
    const res = this.rsvp.join(event, { userId: user.id, displayName, source: 'interested' });
    const dm = interestedDm(res.outcome, event.title);
    if (dm) await this.dm(user.id, this.withCalendar(dm, event, res.outcome, user.id));
    await this.handleResult(event, res, user.id);
  }

  private async onUninterested(e: AnyScheduledEvent, user: User) {
    if (!this.ours(e.guildId) || user.bot) return;
    const event = this.rsvp.getEventByDiscordId(e.id);
    if (!event) return;
    await this.handleResult(event, this.rsvp.leave(event, { userId: user.id, source: 'interested' }), user.id);
  }

  // ---------------------------------------------------------------- buttons

  private async onButton(i: ButtonInteraction) {
    const parsed = parseCustomId(i.customId);
    if (!parsed) return;
    const event = this.rsvp.getEvent(parsed.eventId);
    if (!event) {
      await i.reply({ content: "That event doesn't exist anymore.", flags: MessageFlags.Ephemeral });
      return;
    }

    if (parsed.action === 'details') {
      await i.reply({
        components: [
          signupCard(this.ctx, event, {
            websiteUrl: this.config.web ? this.config.websiteUrl : undefined,
            canManage: i.user.id === event.hostId || (i.inCachedGuild() && isMod(i.member, this.config.modRoleIds)),
          }),
        ],
        flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
      });
      return;
    }

    if ((parsed.action === 'join' || parsed.action === 'maybe') && !(await this.passesGate(event, i.user.id, i.inCachedGuild() ? i.member : null))) {
      await i.reply({ content: await this.gateMessage(event, 'button'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    const displayName = i.inCachedGuild() ? i.member.displayName : (i.user.globalName ?? i.user.username);
    this.noteName(i.user.id, displayName);
    const actor = { userId: i.user.id, displayName, source: 'button' as const };
    const res =
      parsed.action === 'join'
        ? this.rsvp.join(event, actor)
        : parsed.action === 'maybe'
          ? this.rsvp.maybe(event, actor)
          : this.rsvp.leave(event, actor);

    // A fresh signup gets the calendar buttons with its confirmation.
    const signedUp = res.changed && (res.outcome === 'going' || res.outcome === 'waitlist' || res.outcome === 'maybe');
    const roles = this.rolePrompt(event, res.outcome, i.user.id);
    // Join again while waiting for a role: say where they are instead of "no change".
    const waiting = parsed.action === 'join' && res.outcome === 'already' ? waitingLine(this.rsvp, event, i.user.id) : '';
    await i.reply({
      content:
        (waiting || buttonReply(res.outcome, event.title)) +
        roles.text +
        (signedUp ? `\n${CALENDAR_HINT}` : ''),
      components: [
        ...roles.rows,
        ...(signedUp ? calendarRow(this.ctx, event) : []),
      ],
      flags: MessageFlags.Ephemeral,
    });
    await this.handleResult(event, res, i.user.id);
  }

  /** The role menu: takes or drops the role, or joins / leaves its waitlist when it's full (`RsvpService.pickRole`). */
  private async onRoleSelect(i: StringSelectMenuInteraction) {
    const event = this.rsvp.getEvent(parseRoleSelectId(i.customId)!);
    const roleId = Number(i.values[0]);
    const role = this.rsvp.roles.get(roleId);
    if (!event || !role || role.eventId !== event.id || !event.rolesEnabled) {
      await i.reply({ content: 'That role isn’t available anymore.', flags: MessageFlags.Ephemeral });
      return;
    }
    const now = this.rsvp.roles.list(event.id).find((r) => r.id === roleId)!;
    // Dropping it, or leaving its waitlist, is always allowed.
    const taking = !now.userIds.includes(i.user.id) && !now.waitingIds.includes(i.user.id);
    if (taking && !(await this.passesGate(event, i.user.id, i.inCachedGuild() ? i.member : null))) {
      await i.reply({ content: await this.gateMessage(event, 'button'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    const displayName = i.inCachedGuild() ? i.member.displayName : (i.user.globalName ?? i.user.username);
    this.noteName(i.user.id, displayName);
    const pick = this.rsvp.pickRole(event, roleId, { userId: i.user.id, displayName, source: 'button' });
    await i.reply({ content: rolePickReply(this.rsvp, event, i.user.id, roleId, pick), flags: MessageFlags.Ephemeral });
    await this.handleResult(event, pick.rsvp, i.user.id);
  }

  // ---------------------------------------------------------------- shared

  private async handleResult(event: EventRow, res: RsvpResult, userId?: string) {
    const fresh = this.rsvp.getEvent(event.id) ?? event;
    const toAdd = res.promoted.filter((p) => p.joined).map((p) => p.userId);
    if (res.outcome === 'going' && userId) toAdd.push(userId);
    this.forum.addGoing(fresh, toAdd);
    if (res.outcome === 'left' && res.changed && userId) this.forum.left(fresh, userId);
    await this.notifyPromoted(fresh, res.promoted);
    await this.notifyHost(fresh, res, userId);
    if (res.changed) await this.afterChange(fresh);
  }

  private async notifyPromoted(event: EventRow, promoted: Promotion[]) {
    for (const p of promoted) {
      const roles = this.rolePrompt(event, p.joined ? 'going' : 'already', p.userId);
      await this.dm(p.userId, { content: promotedDm(event.title, p) + roles.text, components: roles.rows });
    }
  }

  /** "Tell me who joins and leaves": DMs the host about RSVP changes made by other people. */
  private async notifyHost(event: EventRow, res: RsvpResult, userId?: string) {
    if (!event.notifyHost || !event.hostId) return;
    const nameOf = async (id: string) => {
      const row = this.rsvp.roster(event).going.find((r) => r.userId === id);
      if (row) return this.rsvp.nameFor(row);
      return this.displayName(await this.client.users.fetch(id));
    };
    const what: Partial<Record<RsvpResult['outcome'], string>> = {
      going: 'is Going to',
      maybe: 'is a Maybe for',
      waitlist: 'joined the waitlist for',
      left: 'left',
    };
    const lines: string[] = [];
    if (userId && userId !== event.hostId && what[res.outcome]) {
      lines.push(`👋 **${escapeMarkdown(await nameOf(userId))}** ${what[res.outcome]} **${escapeMarkdown(event.title)}**.`);
    }
    for (const p of res.promoted) {
      if (p.userId === event.hostId) continue;
      const who = `⬆️ **${escapeMarkdown(p.displayName ? this.rsvp.nameFor(p) : await nameOf(p.userId))}**`;
      const title = `**${escapeMarkdown(event.title)}**`;
      lines.push(
        p.role
          ? `${who} moved up from the waitlist and is now **${escapeMarkdown(p.role)}** for ${title}${p.from ? ` (was ${escapeMarkdown(p.from)})` : ''}.`
          : `${who} moved up from the waitlist for ${title}.`,
      );
    }
    if (lines.length) await this.dm(event.hostId, lines.join('\n'));
  }

  /** Opens the #event-forum post if there isn't one yet. Never blocks the rest on a failure. */
  private async openForumPost(event: EventRow): Promise<EventRow> {
    if (!this.forum.enabled || event.forumThreadId) return event;
    // Never open posts for events that are over, or that existed before the bot's first run.
    if (event.quietImport || isOver(event)) return event;
    try {
      return await this.forum.create(event);
    } catch (e) {
      log.error(`Couldn't open forum post for event #${event.id}`, e);
      return event;
    }
  }

  /**
   * Keeps the link to the forum post in the Discord event's description (`src/events/threadLink.ts`). Our edit comes back
   * as an event update, which finds the link in place and stops there.
   */
  private async linkThread(d: GuildScheduledEvent, event: EventRow) {
    if (!event.forumThreadId || isOver(event)) return;
    if (d.status !== GuildScheduledEventStatus.Scheduled && d.status !== GuildScheduledEventStatus.Active) return;
    const now = d.description ?? '';
    if (now.includes(event.forumThreadId)) return;
    const description = withThreadLink(now, event.guildId, event.forumThreadId);
    if (!description.includes(event.forumThreadId)) log.warn(`No room for the thread link in the description of "${event.title}"`);
    if (description === now) return;
    try {
      await d.edit({ description });
    } catch (e) {
      log.warn(`Couldn't add the thread link to Discord event #${event.id} (bot needs Manage Events)`, e);
    }
  }

  /** Redraw everything that shows this event. */
  private async afterChange(event: EventRow) {
    this.board.refresh();
    this.panel?.refresh();
    this.announcer.refresh();
    this.forum.sync(event);
    await this.editNewEvent(event);
  }

  private async postNewEvent(event: EventRow) {
    const channel = await this.textChannel(this.config.newEventsChannelId);
    const msg = await channel.send({ content: newEventsMessage(this.ctx, event), embeds: photoEmbeds(event), allowedMentions: { parse: [] } });
    this.store.setNewEventsMessage(event.id, msg.id);
  }

  private async editNewEvent(event: EventRow) {
    if (!event.newEventsMessageId) return;
    try {
      const channel = await this.textChannel(this.config.newEventsChannelId);
      const msg = await channel.messages.fetch(event.newEventsMessageId);
      await msg.edit({ content: newEventsMessage(this.ctx, event), embeds: photoEmbeds(event), allowedMentions: { parse: [] } });
    } catch (e) {
      log.warn(`Couldn't edit #new-events post for event #${event.id}`, e);
    }
  }

  private async textChannel(id: string): Promise<TextChannel> {
    const ch = await this.client.channels.fetch(id);
    if (!ch?.isTextBased() || ch.isDMBased()) throw new Error(`Channel ${id} is not a server text channel`);
    return ch as TextChannel;
  }

  /** Signup DMs carry the Add to Google / Apple Calendar buttons. */
  private withCalendar(text: string, event: EventRow, outcome: string, userId: string): MessageCreateOptions {
    if (outcome !== 'going' && outcome !== 'waitlist') return { content: text };
    const roles = this.rolePrompt(event, outcome, userId);
    return {
      content: `${text}${roles.text && `\n${roles.text}`}\n\n${CALENDAR_HINT}`,
      components: [...roles.rows, ...calendarRow(this.ctx, event)],
    };
  }

  private async dm(userId: string, message: string | MessageCreateOptions): Promise<boolean> {
    try {
      const user = await this.client.users.fetch(userId);
      const payload = typeof message === 'string' ? { content: message } : message;
      await user.send({ ...payload, allowedMentions: { parse: [] } });
      return true;
    } catch (e) {
      // Usually the person has DMs from server members turned off.
      log.warn(`Couldn't DM ${userId}`, e);
      return false;
    }
  }

  /** Saves someone's current server name on their signups and redraws the lists it changed. */
  private noteName(userId: string, name: string) {
    for (const id of this.rsvp.updateName(userId, name)) {
      const e = this.rsvp.getEvent(id);
      if (e) void this.afterChange(e).catch((err) => log.warn(`Redraw after a name change failed for #${id}`, err));
    }
  }

  /**
   * Re-reads the server name (nickname, else display name, else username) of everyone signed up for an open event.
   * Without the privileged Server Members intent the bot isn't told about nickname changes, so it checks itself.
   */
  private async refreshNames() {
    const g = await this.guild();
    const touched = new Set<number>();
    for (const userId of this.rsvp.openSignupUserIds()) {
      const m = await g.members.fetch({ user: userId, force: true }).catch(() => null);
      if (!m) continue;
      for (const id of this.rsvp.updateName(userId, m.displayName)) touched.add(id);
    }
    for (const id of touched) {
      const e = this.rsvp.getEvent(id);
      if (e) await this.afterChange(e);
    }
    if (touched.size) log.info(`Updated names on ${touched.size} event(s)`);
  }

  private async displayName(user: User): Promise<string> {
    try {
      const guild = await this.guild();
      const member = await guild.members.fetch(user.id);
      return member.displayName;
    } catch {
      return user.globalName ?? user.username;
    }
  }

  private async discordRecurs(e: EventRow): Promise<boolean> {
    const g = await this.guild();
    const d = await g.scheduledEvents.fetch(e.discordEventId).catch(() => null);
    return !!d?.recurrenceRule;
  }

  private async rawEventRoute(e: EventRow): Promise<`/${string}`> {
    return Routes.guildScheduledEvent((await this.guild()).id, e.discordEventId);
  }

  private async discordSeries(e: EventRow): Promise<DiscordSeries | null> {
    return parseSeries((await this.client.rest.get(await this.rawEventRoute(e))) as RawScheduledEvent);
  }

  /** Cancels one date of a Discord repeating event, or undoes that. The series and Interested marks aren't touched. */
  private async setDiscordSkip(e: EventRow, startAt: number, skip: boolean) {
    const route = `${await this.rawEventRoute(e)}/exceptions` as const;
    const tz = this.config.timezone;
    const series = await this.discordSeries(e);
    const found = series?.exceptions?.find((x) => localDate(x.originalStartAt, tz) === localDate(startAt, tz));
    if (skip) {
      if (found?.cancelled) return;
      if (found) await this.client.rest.patch(`${route}/${found.id}`, { body: { is_canceled: true } });
      else {
        await this.client.rest.post(route, {
          body: { original_scheduled_start_time: new Date(startAt).toISOString(), is_canceled: true },
        });
      }
    } else if (found?.cancelled) {
      // A date that was also given its own time keeps that time.
      if (found.retimed) await this.client.rest.patch(`${route}/${found.id}`, { body: { is_canceled: false } });
      else await this.client.rest.delete(`${route}/${found.id}`);
    }
  }

  /** Dates cancelled on Discord → our skips. A failed read never blocks the caller. */
  private async syncSkips(e: EventRow): Promise<EventRow> {
    return this.actions.syncDiscordSkips(e).catch((err) => {
      log.warn(`Couldn't check "${e.title}" for skipped dates`, err);
      return this.rsvp.getEvent(e.id) ?? e;
    });
  }

  private async syncAllSkips() {
    for (const e of this.store.upcoming()) if (e.repeat) await this.syncSkips(e);
  }

  /** Pushes our changes to the Discord event (needs Manage Events). */
  private async editDiscordEvent(e: EventRow, change: DiscordEdit) {
    const g = await this.guild();
    const d = await g.scheduledEvents.fetch(e.discordEventId);
    if (change.cancel) {
      if (d.status === GuildScheduledEventStatus.Scheduled) await d.setStatus(GuildScheduledEventStatus.Canceled);
      else if (d.status === GuildScheduledEventStatus.Active) await d.setStatus(GuildScheduledEventStatus.Completed);
      return;
    }
    // After a skip, Discord's series can still sit on an earlier date than ours: keep that distance, so an edit to the
    // title or length doesn't drag the whole series along.
    const behind = d.recurrenceRule && d.scheduledStartTimestamp != null ? d.scheduledStartTimestamp - e.startAt : 0;
    if (behind) {
      change = {
        ...change,
        ...(change.startAt !== undefined ? { startAt: change.startAt + behind } : {}),
        ...(change.endAt != null ? { endAt: change.endAt + behind } : {}),
      };
    }
    const movesStart = change.startAt !== undefined && change.startAt !== d.scheduledStartTimestamp;
    if (movesStart && d.status !== GuildScheduledEventStatus.Scheduled) throw new UserError(STARTED_TIME_LOCKED);
    await d.edit({
      ...(change.name !== undefined ? { name: change.name } : {}),
      ...(change.description !== undefined ? { description: withThreadLink(change.description, e.guildId, e.forumThreadId) } : {}),
      ...(movesStart ? { scheduledStartTime: change.startAt } : {}),
      ...(change.endAt != null ? { scheduledEndTime: change.endAt } : {}),
      ...(change.location !== undefined && d.entityType === GuildScheduledEventEntityType.External
        ? { entityMetadata: { location: change.location || 'TBD' } }
        : {}),
    });
  }

  /** Events the bot is creating for someone: Discord's create event can arrive before our API call returns. */
  private pendingCreates = new Map<string, { hostId: string; cap: number | null }>();
  private static pendingKey = (name: string, startAt: number) => `${name}|${startAt}`;

  private async createDiscordEvent(input: NewDiscordEvent, hostId: string, cap: number | null): Promise<EventRow> {
    const g = await this.guild();
    const key = EventBot.pendingKey(input.name, input.startAt);
    this.pendingCreates.set(key, { hostId, cap });
    try {
      const d = await g.scheduledEvents.create({
        name: input.name,
        description: input.description || undefined,
        scheduledStartTime: input.startAt,
        scheduledEndTime: input.endAt,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        entityMetadata: { location: input.location || 'TBD' },
      });
      await this.onEventCreate(d);
      return this.rsvp.getEventByDiscordId(d.id)!;
    } finally {
      this.pendingCreates.delete(key);
    }
  }

  private async setDiscordImage(e: EventRow, image: string | null): Promise<string | null> {
    const g = await this.guild();
    return (await g.scheduledEvents.edit(e.discordEventId, { image })).image;
  }

  private async endDiscordEvent(e: EventRow) {
    const g = await this.guild();
    const d = await g.scheduledEvents.fetch(e.discordEventId);
    if (d.status === GuildScheduledEventStatus.Scheduled) await d.setStatus(GuildScheduledEventStatus.Active);
    await d.setStatus(GuildScheduledEventStatus.Completed);
  }

  /** The role menu for someone just Going or waitlisted who has no role yet and isn't waiting for one. Else empty. */
  private rolePrompt(event: EventRow, outcome: string, userId: string): { text: string; rows: ReturnType<typeof roleRow> } {
    const roles = this.rsvp.countingRoles(event);
    const none = { text: '', rows: [] };
    if ((outcome !== 'going' && outcome !== 'waitlist') || !roles.length) return none;
    if (roles.some((r) => r.userIds.includes(userId) || r.waitingIds.includes(userId))) return none;
    return { text: `\n🎭 ${outcome === 'going' ? ROLE_HINT : ROLE_WAIT_HINT}`, rows: roleRow(this.ctx, event) };
  }

  // ---------------------------------------------------------------- role gate

  /** Can this person sign up? (Role gate: one of the event's allowed roles; host and mods always can.) */
  private async passesGate(event: EventRow, userId: string, member?: GuildMember | null): Promise<boolean> {
    if (!allowedRoles(event).length) return true;
    const m = member ?? (await (await this.guild()).members.fetch(userId).catch(() => null));
    if (!m) return false;
    return passesGate(event, userId, m.roles.cache.keys(), isMod(m, this.config.modRoleIds));
  }

  private async roleNames(ids: string[]): Promise<string[]> {
    const g = await this.guild();
    if (ids.some((id) => !g.roles.cache.has(id))) await g.roles.fetch().catch(() => undefined);
    return ids.map((id) => g.roles.cache.get(id)?.name ?? 'deleted role');
  }

  /** Why someone can't sign up. Buttons can show role mentions; DMs can't, so they get names. */
  private async gateMessage(event: EventRow, where: 'button' | 'dm'): Promise<string> {
    const ids = allowedRoles(event);
    const roles =
      where === 'button'
        ? ids.map((id) => `<@&${id}>`)
        : (await this.roleNames(ids)).map((n) => `**${escapeMarkdown(n)}**`);
    const who = ids.length === 1 ? `the ${roles[0]} role` : `one of these roles: ${orList(roles)}`;
    return where === 'button'
      ? `🔒 Signups for **${escapeMarkdown(event.title)}** are only for people with ${who}. If you think you should have it, ask a mod.`
      : `🔒 **${escapeMarkdown(event.title)}** is only for people with ${who}, so marking Interested didn't sign you up. If you think you should have it, ask a mod.`;
  }

  private async guild(): Promise<Guild> {
    return this.client.guilds.fetch(this.config.guildId);
  }

  /**
   * Adds the event to the DB with the host as Going. An event some bot created (the old event bot, or ours without
   * a known maker) gets no host and nobody Going; a mod sets the host later.
   */
  private async importEvent(e: GuildScheduledEvent, quiet = false): Promise<EventRow> {
    const info = toInfo(e);
    // Made by the bot from "Create an event": the person who filled in the form is the host.
    const pending = e.creatorId === this.client.user?.id ? this.pendingCreates.get(EventBot.pendingKey(info.title, info.startAt)) : undefined;
    if (pending) info.hostId = pending.hostId;
    const host = info.hostId ? await this.client.users.fetch(info.hostId).catch(() => null) : null;
    if (host?.bot) info.hostId = NO_HOST;
    let row = this.store.create(info, { quiet });
    if (pending && pending.cap != null) {
      row = this.store.applyEdit(row, { title: row.title, description: row.description, location: row.location, startAt: row.startAt, endAt: row.endAt, cap: pending.cap });
    }
    if (!row.hostId) return row;
    this.rsvp.join(row, {
      userId: row.hostId,
      displayName: host ? await this.displayName(host) : 'Host',
      source: 'host',
      bypassClosed: true,
    });
    return row;
  }

  // ---------------------------------------------------------------- startup sync

  /**
   * Catches up on anything that happened while the bot was offline: new, edited and removed events,
   * and Interested changes. On the very first run existing events are imported quietly
   * (no #new-events post, no forum post, no DMs) so going live in the main server doesn't spam anyone.
   * Events that are already over never get a #new-events or forum post.
   */
  private async reconcile() {
    const firstRun = this.store.count() === 0;
    const guild = await this.guild();
    const live = await guild.scheduledEvents.fetch();
    log.info(`Startup sync: ${live.size} scheduled events on Discord${firstRun ? ' (first run, importing quietly)' : ''}`);

    await this.forum
      .adoptOldPosts(this.store.open().filter((e) => e.quietImport && !e.forumThreadId))
      .catch((e) => log.error('Linking the old forum posts failed', e));

    for (const e of live.values()) {
      let row = this.rsvp.getEventByDiscordId(e.id);
      const isNew = !row;
      if (!row) {
        row = await this.importEvent(e, firstRun);
        row = await this.openForumPost(row);
        if (!firstRun && !isOver(row)) await this.postNewEvent(row);
      } else {
        if (e.recurrenceRule) row = await this.syncSkips(row);
        const { row: updated, capChanged } = await this.applyDiscordUpdate(row, toInfo(e), patternFromDiscord(e.recurrenceRule));
        row = await this.openForumPost(updated);
        if (capChanged) await this.handleResult(row, { outcome: 'already', promoted: this.rsvp.promote(row), changed: true });
      }
      await this.syncInterested(e, row, firstRun && isNew);
      const fresh = this.rsvp.getEvent(row.id) ?? row;
      this.forum.sync(fresh);
      await this.editNewEvent(fresh);
      await this.linkThread(e, fresh);
    }

    // Events we still think are open but Discord no longer has.
    for (const row of this.store.open()) {
      if (live.has(row.discordEventId)) continue;
      if (isOver(row)) await this.timers.rollover({ ...row, repeat: null });
      else await this.afterChange(this.store.setStatus(row.id, 'cancelled'));
    }

    await this.board.redraw();
    await this.panel?.redraw().catch((e) => log.error('Management panel redraw failed', e));
    log.info('Startup sync done');
  }

  private async syncInterested(e: GuildScheduledEvent, event: EventRow, quiet: boolean) {
    const subscribers = new Map<string, User>();
    let after: string | undefined;
    for (;;) {
      const page = await e.fetchSubscribers({ limit: 100, after, withMember: true });
      for (const s of page.values()) {
        if (!s.user.bot) subscribers.set(s.user.id, s.user);
      }
      if (page.size < 100) break;
      after = page.lastKey();
    }

    const roster = this.rsvp.roster(event);
    const onList = new Set([...roster.going, ...roster.maybe, ...roster.waitlist].map((r) => r.userId));

    for (const [id, user] of subscribers) {
      if (onList.has(id) || this.rsvp.hasOptedOut(event.id, id)) continue;
      const fresh = this.rsvp.getEvent(event.id) ?? event;
      // Gated out: skip quietly (they got a DM when they marked Interested).
      if (!(await this.passesGate(fresh, id))) continue;
      const res = this.rsvp.join(fresh, {
        userId: id,
        displayName: await this.displayName(user),
        source: 'interested',
      });
      if (!quiet) {
        const dm = interestedDm(res.outcome, fresh.title);
        if (dm) await this.dm(id, this.withCalendar(dm, fresh, res.outcome, id));
      }
      if (res.outcome === 'going') this.forum.addGoing(fresh, [id]);
      await this.notifyPromoted(fresh, res.promoted);
    }

    // People who signed up via Interested and have since un-marked it.
    for (const r of [...roster.going, ...roster.maybe, ...roster.waitlist]) {
      if (r.source !== 'interested' || subscribers.has(r.userId)) continue;
      const fresh = this.rsvp.getEvent(event.id) ?? event;
      const res = this.rsvp.leave(fresh, { userId: r.userId, source: 'interested' });
      this.forum.addGoing(fresh, res.promoted.filter((p) => p.joined).map((p) => p.userId));
      await this.notifyPromoted(fresh, res.promoted);
    }
  }
}

function toStatus(s: GuildScheduledEventStatus): EventStatus {
  switch (s) {
    case GuildScheduledEventStatus.Active:
      return 'active';
    case GuildScheduledEventStatus.Completed:
      return 'finished';
    case GuildScheduledEventStatus.Canceled:
      return 'cancelled';
    default:
      return 'scheduled';
  }
}

export function toInfo(e: GuildScheduledEvent): ScheduledEventInfo {
  const location =
    e.entityType === GuildScheduledEventEntityType.External
      ? (e.entityMetadata?.location ?? '')
      : e.channelId
        ? `<#${e.channelId}>`
        : '';
  return {
    discordEventId: e.id,
    guildId: e.guildId,
    title: e.name,
    description: withoutThreadLink(e.description ?? ''),
    location,
    imageHash: e.image ?? null,
    startAt: e.scheduledStartTimestamp ?? Date.now(),
    endAt: e.scheduledEndTimestamp ?? null,
    hostId: e.creatorId ?? NO_HOST,
    status: toStatus(e.status),
    repeat: e.recurrenceRule ? repeatFromDiscord(e.recurrenceRule) : undefined,
  };
}
