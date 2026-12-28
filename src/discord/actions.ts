import { escapeMarkdown, type MessageCreateOptions } from 'discord.js';
import type { Config } from '../config.js';
import type { EventRow, RsvpRow } from '../db/schema.js';
import { isLive, type EventStore } from '../events/store.js';
import type { RsvpResult, RsvpService } from '../rsvp/service.js';
import type { SheetsApi } from '../google/sheets.js';
import { potluckItems } from '../events/potluck.js';
import { PHOTO_MAX_BYTES, photoType } from '../events/photo.js';
import { log } from '../util/log.js';
import { boardDate, shortDate } from '../util/time.js';
import { DEFAULT_LENGTH_HOURS } from '../util/parseWhen.js';
import { MAX_ALLOWED_ROLES, allowedRoles, encodeAllowedRoles, orList } from '../events/gate.js';
import { atDate, localDate, nextKeptOccurrence, upcomingDates, type Repeat } from '../events/recurrence.js';
import { MENTIONS_PER_MESSAGE, withMentions } from './render.js';
import type { DiscordSeries } from './series.js';

/** A problem the person can fix (shown to them as is). */
export class UserError extends Error {}

export type Via = 'discord' | 'web';
export type Audience = 'going' | 'going+maybe';
export type Delivery = 'forum' | 'dm';

export interface DiscordEdit {
  name?: string;
  description?: string;
  location?: string;
  startAt?: number;
  endAt?: number | null;
  cancel?: boolean;
}

/** What the actions need from the running bot. */
export interface Bridge {
  afterChange(event: EventRow): Promise<void>;
  /** DM promoted people, add new Going people to the forum post, notify the host, redraw. */
  handleResult(event: EventRow, res: RsvpResult, userId?: string): Promise<void>;
  discordRecurs(event: EventRow): Promise<boolean>;
  /** Discord's own repeat of this event, or null if it has none. Throws if Discord can't be asked. */
  discordSeries(event: EventRow): Promise<DiscordSeries | null>;
  /** Cancels one date of an event Discord repeats, or brings it back. `startAt` is that date's normal start. */
  setDiscordSkip(event: EventRow, startAt: number, skip: boolean): Promise<void>;
  editDiscordEvent(event: EventRow, change: DiscordEdit): Promise<void>;
  refreshAll(): Promise<void>;
  /** Send to a channel or thread; resolves the new message's ID. Throws if it can't. */
  send(channelId: string, payload: MessageCreateOptions): Promise<string | void>;
  /** Makes a real Discord scheduled event (external, with a place) and imports it with `hostId` as host. */
  createDiscordEvent(input: NewDiscordEvent, hostId: string, cap: number | null): Promise<EventRow>;
  /** Sets the Discord event's cover image (a data: URI), or takes it off (null). Resolves its new hash. */
  setDiscordImage(event: EventRow, image: string | null): Promise<string | null>;
  /** Marks the Discord event as ended (starting it first if needed). Discord's update then archives it. */
  endDiscordEvent(event: EventRow): Promise<void>;
  /** Pin or unpin a message. Throws if it can't. */
  pin(channelId: string, messageId: string, pinned: boolean): Promise<void>;
  /** DM someone. Resolves false if their DMs are closed. */
  dm(userId: string, payload: MessageCreateOptions): Promise<boolean>;
  displayName(userId: string): Promise<string>;
  /** Someone in the server, or null if they aren't in it. */
  person(userId: string): Promise<{ name: string; bot: boolean } | null>;
  /** Add the bot's own reactions to a message. Optional (tests). */
  react?(channelId: string, messageId: string, emojis: string[]): Promise<void>;
  /** IDs of people (not the bot) who reacted with any of these emojis. Optional (tests). */
  reactors?(channelId: string, messageId: string, emojis: string[]): Promise<string[]>;
  /** Names of server roles, in the same order; unknown ones as "deleted role". Optional (tests). */
  roleNames?(roleIds: string[]): Promise<string[]>;
}

export interface NewDiscordEvent {
  name: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
}

/** New events made from the panel last this long unless changed on Discord. */
export const NEW_EVENT_HOURS = DEFAULT_LENGTH_HOURS;

export interface EditInput {
  title: string;
  description: string;
  location: string;
  startAt: number;
  /** New end. Undefined = keep the current length. */
  endAt?: number | null;
  cap: number | null;
}

export interface Attachment {
  name: string;
  data: Buffer;
}

export interface PollInput {
  question: string;
  answers: string[];
  hours: number;
  multi: boolean;
}

export const LIMITS = {
  messageText: 1500,
  images: 4,
  imageBytes: 8 * 1024 * 1024,
  imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  pollQuestion: 300,
  pollAnswers: 10,
  pollAnswerText: 55,
  pollMaxHours: 768,
};

/** Reactions that count as "still coming". */
export const CONFIRM_EMOJIS = ['👍', '❤️'];

export interface SendReport {
  /** Where it went: a channel mention for forum posts, or "DMs". */
  where: string;
  tagged: number;
  failed: number;
}

/**
 * Everything a host or mod can do to an event, shared by the #event-management panel and the website,
 * so both behave the same and both write the same log lines.
 */
export const STARTED_TIME_LOCKED =
  'This event has already started, so Discord won’t let its time change. You can still edit the title, where, RSVP limit and about.';

export class EventActions {
  constructor(
    private readonly config: Config,
    private readonly store: EventStore,
    private readonly rsvp: RsvpService,
    private readonly bridge: Bridge,
    /** Potluck sheets; null when Google isn't set up. */
    private readonly sheets: SheetsApi | null = null,
  ) {}

  async edit(e: EventRow, input: EditInput, actorId: string, via: Via): Promise<{ row: EventRow }> {
    const title = input.title.trim();
    if (!title) throw new UserError('The title can’t be empty.');
    if (title.length > 100) throw new UserError('The title can be at most 100 characters.');
    // Forms work in whole minutes, so a start within the same minute counts as unchanged.
    const startAt = Math.abs(input.startAt - e.startAt) < 60_000 ? e.startAt : input.startAt;
    if (startAt !== e.startAt && startAt < Date.now()) throw new UserError('That time is in the past.');
    if (input.cap != null && (!Number.isInteger(input.cap) || input.cap < 1)) {
      throw new UserError('RSVP limit has to be a number, like 10. Leave it empty for no limit.');
    }
    // Given an end: use it (same-minute = unchanged). Otherwise keep the event's length.
    let endAt = e.endAt != null ? startAt + (e.endAt - e.startAt) : null;
    if (input.endAt != null) endAt = e.endAt != null && Math.abs(input.endAt - e.endAt) < 60_000 && startAt === e.startAt ? e.endAt : input.endAt;
    if (endAt != null && endAt <= startAt) throw new UserError('The end has to be after the start.');
    const next = {
      title,
      description: input.description.trim().slice(0, 1000),
      location: input.location.trim().slice(0, 100),
      startAt,
      endAt,
      cap: input.cap,
    };
    if (next.startAt !== e.startAt && e.status === 'active') throw new UserError(STARTED_TIME_LOCKED);

    // Discord first, and only save if Discord took it, so our posts never show a time or title the event doesn't have.
    const discordChanged =
      next.title !== e.title ||
      next.description !== (e.description ?? '') ||
      next.location !== (e.location ?? '') ||
      next.startAt !== e.startAt ||
      next.endAt !== e.endAt;
    if (discordChanged) {
      try {
        await this.bridge.editDiscordEvent(e, {
          name: next.title,
          description: next.description,
          location: next.location,
          startAt: next.startAt,
          endAt: next.endAt,
        });
      } catch (err) {
        if (err instanceof UserError) throw err;
        log.warn(`Couldn't update the Discord event for #${e.id}`, err);
        throw new UserError('Nothing was changed: Discord refused to update the event. Check the bot has Manage Events, then try again.');
      }
    }
    const row = this.store.applyEdit(e, next);
    this.store.log(e.id, describeEdit(e, row), via, actorId);
    const promoted = row.cap !== e.cap ? this.rsvp.promote(row) : [];
    await this.bridge.handleResult(row, { outcome: 'already', promoted, changed: true });
    return { row: this.rsvp.getEvent(e.id) ?? row };
  }

  /** True if this person hosts any event that hasn't finished (for the Advanced Settings button). */
  hostsAnEvent(userId: string): boolean {
    return this.store.open().some((e) => e.hostId === userId);
  }

  /** "Create an event" in #event-management: a real Discord event, hosted by whoever made it. */
  async create(input: Omit<EditInput, 'startAt'> & { startAt: number }, hostId: string): Promise<EventRow> {
    const title = input.title.trim();
    if (!title) throw new UserError('The title can’t be empty.');
    if (title.length > 100) throw new UserError('The title can be at most 100 characters.');
    if (input.startAt < Date.now()) throw new UserError('That time is in the past.');
    if (input.endAt != null && input.endAt <= input.startAt) throw new UserError('The end has to be after the start.');
    if (input.cap != null && (!Number.isInteger(input.cap) || input.cap < 1)) {
      throw new UserError('RSVP limit has to be a number, like 10. Leave it empty for no limit.');
    }
    try {
      return await this.bridge.createDiscordEvent(
        {
          name: title,
          description: input.description.trim().slice(0, 1000),
          location: input.location.trim().slice(0, 100),
          startAt: input.startAt,
          endAt: input.endAt ?? input.startAt + NEW_EVENT_HOURS * 3_600_000,
        },
        hostId,
        input.cap,
      );
    } catch (err) {
      if (err instanceof UserError) throw err;
      log.error('Creating a Discord event failed', err);
      throw new UserError('Discord wouldn’t create the event. The bot needs the Create Events permission.');
    }
  }

  /** "End" in #event-management: same as the host pressing End event on Discord (archived right away). */
  async end(e: EventRow, actorId: string, via: Via): Promise<void> {
    if (!isLive(e)) throw new UserError('It hasn’t started yet, so there’s nothing to end. Use Cancel to call it off.');
    try {
      await this.bridge.endDiscordEvent(e);
    } catch (err) {
      log.warn(`Couldn't end Discord event #${e.id}`, err);
      throw new UserError('Discord wouldn’t end the event (the bot needs Manage Events).');
    }
    this.store.log(e.id, 'ended the event', via, actorId);
  }

  /** The event's photo = the Discord event's cover image. null takes it off. */
  async setPhoto(e: EventRow, data: Buffer | null, actorId: string, via: Via): Promise<EventRow> {
    if (e.status !== 'scheduled' && e.status !== 'active') throw new UserError('This event is over, so its photo can’t change.');
    let image: string | null = null;
    if (data) {
      if (data.length > PHOTO_MAX_BYTES) throw new UserError('That photo is too big. It can be 8 MB at most.');
      const type = photoType(data);
      if (!type) throw new UserError('Discord only takes JPG, PNG or GIF photos. A screenshot of the photo works too.');
      image = `data:${type};base64,${data.toString('base64')}`;
    }
    let hash: string | null;
    try {
      hash = await this.bridge.setDiscordImage(e, image);
    } catch (err) {
      log.warn(`Couldn't change the photo of Discord event #${e.id}`, err);
      throw new UserError('Nothing was changed: Discord refused the photo. Try another one, or check the bot has Manage Events.');
    }
    const row = this.store.setImage(e.id, hash);
    this.store.log(e.id, data ? (e.imageHash ? 'changed the photo' : 'added a photo') : 'removed the photo', via, actorId);
    await this.bridge.afterChange(row);
    return row;
  }

  async setSignups(e: EventRow, open: boolean, actorId: string, via: Via): Promise<EventRow> {
    const row = this.store.setSignupsOpen(e.id, open);
    this.store.log(e.id, `changed signups: ${e.signupsOpen ? 'open' : 'closed'} → ${open ? 'open' : 'closed'}`, via, actorId);
    await this.bridge.afterChange(row);
    return row;
  }

  async setRepeat(e: EventRow, repeat: string | null, actorId: string, via: Via): Promise<EventRow> {
    if (repeat && !['weekly', 'biweekly', 'monthly'].includes(repeat)) throw new UserError('Unknown repeat option.');
    if (await this.bridge.discordRecurs(e)) {
      throw new UserError('This event repeats using Discord’s own repeat setting. Change it on the Discord event itself.');
    }
    const row = this.store.setRepeat(e.id, repeat);
    this.store.log(e.id, `changed repeats: ${e.repeat ?? 'does not repeat'} → ${repeat ?? 'does not repeat'}`, via, actorId);
    await this.bridge.afterChange(row);
    return row;
  }

  /** The next dates of a repeating event, for the skip pickers (panel + website). */
  async datesFor(e: EventRow, count = 8) {
    if (!e.repeat) return [];
    // If Discord can't be asked, our own idea of the dates is close enough to show; skipDate checks again.
    const series = await this.bridge.discordSeries(e).catch(() => null);
    return upcomingDates(e.startAt, series?.pattern ?? (e.repeat as Repeat), this.config.timezone, this.store.skipsFor(e.id), count);
  }

  /** Skips being saved right now, and a counter of finished ones, so a sync never acts on a list read mid-skip. */
  private skipping = 0;
  private skipCount = 0;

  /**
   * Skip one date of a repeating event, or bring it back. Skipping the date it's on now moves the event to the next
   * kept date right away (signups stay); bringing back an earlier date moves it back.
   * If Discord repeats the event itself, only that one date is cancelled there; the rest of the series isn't touched.
   */
  async skipDate(e: EventRow, date: string, skip: boolean, actorId: string, via: Via): Promise<EventRow> {
    this.skipping++;
    try {
      return await this.doSkip(e, date, skip, actorId, via);
    } finally {
      this.skipping--;
      this.skipCount++;
    }
  }

  private async doSkip(e: EventRow, date: string, skip: boolean, actorId: string, via: Via): Promise<EventRow> {
    if (!e.repeat) throw new UserError('Only repeating events have dates to skip. Turn on Repeat first.');
    if (e.status !== 'scheduled' && e.status !== 'active') throw new UserError('This event is over.');
    // Never guess here: treating a Discord series as our own repeat would move the whole series.
    const series = await this.bridge.discordSeries(e).catch((err) => {
      log.warn(`Couldn't read Discord event #${e.id}`, err);
      throw new UserError('Nothing was changed: couldn’t reach Discord. Try again in a minute.');
    });
    const tz = this.config.timezone;
    const pattern = series?.pattern ?? (e.repeat as Repeat);
    const skips = this.store.skipsFor(e.id);
    const d = upcomingDates(e.startAt, pattern, tz, skips, 60).find((x) => x.date === date);
    if (!d) throw new UserError('That isn’t one of the coming dates of this event.');
    if (d.skipped === skip) return e;
    const current = localDate(e.startAt, tz);
    if (skip && date === current && (e.status === 'active' || isLive(e))) {
      throw new UserError('That date is happening right now. Use End instead.');
    }

    // Discord first, and only save if Discord took it.
    if (series) {
      try {
        await this.bridge.setDiscordSkip(e, d.startAt, skip);
      } catch (err) {
        log.warn(`Couldn't ${skip ? 'cancel' : 'bring back'} ${date} of Discord event #${e.id}`, err);
        throw new UserError(
          `Nothing was changed: Discord refused to ${skip ? 'skip' : 'bring back'} that date. Check the bot has Manage Events.`,
        );
      }
    }
    const move = async (startAt: number) => {
      const endAt = e.endAt != null ? startAt + (e.endAt - e.startAt) : null;
      if (!series) {
        try {
          await this.bridge.editDiscordEvent(e, { startAt, endAt });
        } catch (err) {
          if (err instanceof UserError) throw err;
          log.warn(`Couldn't move Discord event #${e.id}`, err);
          throw new UserError('Nothing was changed: Discord refused to move the event. Check the bot has Manage Events.');
        }
      }
      return this.store.rollTo(e.id, startAt, endAt);
    };

    let row = e;
    if (skip) {
      if (date === current) {
        row = await move(nextKeptOccurrence(e.startAt, pattern, tz, new Set([...skips, date]), Math.max(Date.now(), e.startAt)));
      }
      this.store.setSkip(e.id, date, true);
      this.store.log(e.id, `skipped ${boardDate(d.startAt, tz)}`, via, actorId);
      if (date === current) await this.postSkipNote(e, row);
    } else {
      if (date < current && d.startAt > Date.now() && e.status === 'scheduled') row = await move(d.startAt);
      this.store.setSkip(e.id, date, false);
      this.store.log(e.id, `brought back ${boardDate(d.startAt, tz)}`, via, actorId);
    }
    await this.bridge.afterChange(row);
    return row;
  }

  private async postSkipNote(before: EventRow, after: EventRow) {
    if (!before.forumThreadId) return;
    const tz = this.config.timezone;
    await this.bridge
      .send(before.forumThreadId, {
        content: `📅 Skipping ${boardDate(before.startAt, tz)}. The next one is **${boardDate(after.startAt, tz)}**. You're still signed up.`,
        allowedMentions: { parse: [] },
      })
      .catch((err) => log.warn(`Couldn't post the skip note for #${before.id}`, err));
  }

  /**
   * Copies single dates cancelled (or brought back) on Discord itself onto our skips, so nobody is reminded of a
   * cancelled date. Only for events Discord repeats. Returns the row as it is afterwards.
   */
  async syncDiscordSkips(event: EventRow): Promise<EventRow> {
    if (this.skipping) return event;
    const before = this.skipCount;
    const series = await this.bridge.discordSeries(event);
    // Someone skipped a date while we were reading: this list may be out of date. The next sync gets it.
    if (this.skipping || before !== this.skipCount) return this.rsvp.getEvent(event.id) ?? event;
    const e = this.rsvp.getEvent(event.id);
    if (!e || !series?.exceptions || (e.status !== 'scheduled' && e.status !== 'active')) return e ?? event;

    const tz = this.config.timezone;
    const now = Date.now();
    const today = localDate(now, tz);
    const cancelled = new Set(series.exceptions.filter((x) => x.cancelled).map((x) => localDate(x.originalStartAt, tz)));
    const known = this.store.skipsFor(e.id);
    const added = [...cancelled].filter((d) => d >= today && !known.has(d)).sort();
    const removed = [...known].filter((d) => d >= today && !cancelled.has(d)).sort();
    if (!added.length && !removed.length) return e;
    for (const [dates, skip] of [[added, true], [removed, false]] as const) {
      for (const date of dates) {
        this.store.setSkip(e.id, date, skip);
        this.store.log(e.id, `${skip ? 'skipped' : 'brought back'} ${boardDate(atDate(date, e.startAt, tz), tz)}`, 'discord');
      }
    }

    const roll = (startAt: number) => this.store.rollTo(e.id, startAt, e.endAt != null ? startAt + (e.endAt - e.startAt) : null);
    const skips = this.store.skipsFor(e.id);
    let row = e;
    if (e.status === 'scheduled' && e.startAt > now) {
      const current = localDate(e.startAt, tz);
      const earlier = removed.map((d) => ({ d, at: atDate(d, e.startAt, tz) })).find((x) => x.d < current && x.at > now);
      if (earlier) row = roll(earlier.at);
      else if (skips.has(current)) {
        row = roll(nextKeptOccurrence(e.startAt, series.pattern, tz, skips, e.startAt));
        await this.postSkipNote(e, row);
      }
    }
    await this.bridge.afterChange(row);
    return row;
  }

  /** Role gate: who can sign up. Empty = everyone. People already signed up are kept. */
  async setAllowedRoles(e: EventRow, roleIds: string[], actorId: string, via: Via): Promise<EventRow> {
    if (roleIds.length > MAX_ALLOWED_ROLES) throw new UserError(`Pick at most ${MAX_ALLOWED_ROLES} roles.`);
    const next = encodeAllowedRoles(roleIds);
    if (next === e.allowedRoles) return e;
    const describe = async (ids: string[]) =>
      ids.length ? orList((await this.bridge.roleNames?.(ids)) ?? ids) : 'everyone';
    const row = this.store.setAllowedRoles(e.id, next);
    this.store.log(e.id, `changed who can sign up: ${await describe(allowedRoles(e))} → ${await describe(allowedRoles(row))}`, via, actorId);
    await this.bridge.afterChange(row);
    return row;
  }

  async setToggles(
    e: EventRow,
    t: Partial<{ notifyHost: boolean; rolesEnabled: boolean; potluckEnabled: boolean }>,
    actorId: string,
    via: Via,
  ): Promise<EventRow> {
    const names = { notifyHost: 'tell me who joins and leaves', rolesEnabled: 'the roles', potluckEnabled: 'the potluck sheet' };
    let row = e;
    // Make the sheet first, so the toggle only turns on if there's a sheet to show.
    if (t.potluckEnabled && !e.potluckEnabled) row = await this.openPotluck(row);
    if (t.potluckEnabled === false && e.potluckEnabled) await this.pinPotluck(row, false);
    for (const key of Object.keys(names) as (keyof typeof names)[]) {
      const v = t[key];
      if (v === undefined || v === e[key]) continue;
      row = this.store.setFlag(row.id, key, v);
      this.store.log(e.id, `changed ${names[key]}: ${e[key] ? 'on' : 'off'} → ${v ? 'on' : 'off'}`, via, actorId);
    }
    if (row !== e) {
      // Roles on/off can change how many fit (role limits take over), so promote from the waitlist if there's room.
      if (t.rolesEnabled !== undefined) await this.promoteAndRefresh(row);
      else await this.bridge.afterChange(row);
    }
    return row;
  }

  /** After something that can change the total (role limits, roles on/off): move waitlisted people up, then redraw. */
  async promoteAndRefresh(e: EventRow) {
    const row = this.rsvp.getEvent(e.id) ?? e;
    const promoted = this.rsvp.promote(row);
    await this.bridge.handleResult(row, { outcome: 'already', promoted, changed: promoted.length > 0 });
    await this.bridge.afterChange(this.rsvp.getEvent(e.id) ?? row);
  }

  // ---------------------------------------------------------------- potluck

  /** Makes the event's sheet if it has none, and posts + pins it in the forum post (or re-pins the old one). */
  private async openPotluck(e: EventRow): Promise<EventRow> {
    let row = e;
    if (!row.potluckSheetId) {
      if (!this.sheets) {
        throw new UserError('Potluck sheets aren’t set up yet: the bot needs the Google settings in .env (see the README).');
      }
      let sheet: { id: string; url: string };
      try {
        sheet = await this.sheets.create(`Potluck: ${e.title} (${shortDate(e.startAt, this.config.timezone)})`);
      } catch (err) {
        log.error(`Couldn't create the potluck sheet for #${e.id}`, err);
        throw new UserError('Google wouldn’t make the sheet. Check the bot’s log; the Google sign-in may need redoing (npm run google:auth).');
      }
      row = this.store.setPotluck(e.id, { potluckSheetId: sheet.id, potluckSheetUrl: sheet.url });
    }
    if (row.forumThreadId && !row.potluckMessageId) {
      try {
        const id = await this.bridge.send(row.forumThreadId, { content: potluckPost(row), allowedMentions: { parse: [] } });
        if (id) row = this.store.setPotluck(row.id, { potluckMessageId: id });
      } catch (err) {
        log.warn(`Couldn't post the potluck sheet in the forum post for #${e.id}`, err);
      }
    }
    await this.pinPotluck(row, true);
    return row;
  }

  private async pinPotluck(e: EventRow, pinned: boolean) {
    if (!e.forumThreadId || !e.potluckMessageId) return;
    await this.bridge
      .pin(e.forumThreadId, e.potluckMessageId, pinned)
      .catch((err) => log.warn(`Couldn't ${pinned ? 'pin' : 'unpin'} the potluck message for #${e.id} (needs Pin Messages)`, err));
  }

  /** The one "bring something" reminder, tagging everyone Going. Called by the timers. */
  async potluckReminder(e: EventRow): Promise<void> {
    this.store.setPotluck(e.id, { potluckReminderSent: true });
    if (!e.potluckEnabled || !e.potluckSheetUrl) return;
    const ids = this.rsvp.roster(e).going.map((r) => r.userId);
    if (ids.length === 0) return;
    const head = [
      `🍲 **${escapeMarkdown(e.title)}** is a potluck! Don’t forget to bring something.`,
      `Add what you’re bringing so we don’t end up with six bags of chips: ${e.potluckSheetUrl}`,
    ].join('\n');
    await this.postToEvent(e, head, ids);
    this.store.log(e.id, 'sent the potluck reminder', 'auto');
  }

  /**
   * Re-reads every open potluck sheet and redraws the forum post's first message when what people are bringing changed.
   * Google doesn't tell us about edits, so the bot calls this every couple of minutes.
   */
  async syncPotluckItems(now = Date.now()): Promise<void> {
    if (!this.sheets?.rows) return;
    for (const e of this.store.upcoming(now)) {
      if (!e.potluckEnabled || !e.potluckSheetId) continue;
      let rows: string[][];
      try {
        rows = await this.sheets.rows(e.potluckSheetId);
      } catch (err) {
        log.warn(`Couldn't read the potluck sheet for #${e.id}`, err);
        continue;
      }
      const json = JSON.stringify(potluckItems(rows));
      if (json === (e.potluckItems ?? '[]')) continue;
      const row = this.store.setPotluckItems(e.id, json);
      await this.bridge.afterChange(row);
    }
  }

  /** A recurring event's next occurrence starts with an empty sheet (same link, so the pin still works). */
  async resetPotluck(e: EventRow): Promise<void> {
    if (!e.potluckSheetId || !this.sheets) return;
    await this.sheets.clear(e.potluckSheetId).catch((err) => log.warn(`Couldn't clear the potluck sheet for #${e.id}`, err));
  }

  async cancel(e: EventRow, message: string, actorId: string, via: Via): Promise<SendReport | null> {
    if (e.status === 'cancelled') throw new UserError('That event is already cancelled.');
    const ids = everyone(this.rsvp, e).map((r) => r.userId);
    const row = this.store.setStatus(e.id, 'cancelled');
    this.store.log(e.id, `cancelled the event${message ? `: ${message}` : ''}`, via, actorId);
    await this.bridge.editDiscordEvent(row, { cancel: true }).catch((err) => log.warn(`Couldn't cancel Discord event #${e.id}`, err));
    const head = [`❌ **${escapeMarkdown(e.title)}** has been cancelled.`, ...(message ? ['', message.slice(0, LIMITS.messageText)] : [])].join('\n');
    const report = await this.postToEvent(row, head, ids);
    await this.bridge.afterChange(row);
    return report;
  }

  /** Message people: in the forum post with pings, or a DM to each person. */
  async message(
    e: EventRow,
    input: { text: string; who: Audience; how: Delivery; files?: Attachment[] },
    actorId: string,
    via: Via,
  ): Promise<SendReport> {
    const text = input.text.trim();
    if (!text) throw new UserError('Write a message first.');
    if (text.length > LIMITS.messageText) throw new UserError(`Messages can be at most ${LIMITS.messageText} characters.`);
    const files = input.files ?? [];
    if (files.length > LIMITS.images) throw new UserError(`At most ${LIMITS.images} images.`);
    if (files.reduce((n, f) => n + f.data.length, 0) > LIMITS.imageBytes) throw new UserError('Images can be 8 MB in total.');

    const ids = this.audience(e, input.who);
    if (input.how === 'dm' && ids.length === 0) throw new UserError('Nobody is signed up yet, so there’s no one to DM.');
    const head = `📣 **${escapeMarkdown(e.title)}** — from <@${actorId}>\n${text}`;
    const extra: MessageCreateOptions = files.length ? { files: files.map((f) => ({ attachment: f.data, name: f.name })) } : {};
    const report =
      input.how === 'dm' ? await this.dmEach(ids, { content: head, ...extra }) : await this.postToEvent(e, head, ids, extra);
    if (!report) throw new UserError('This event has no forum post to send to. Try sending as DMs.');
    this.store.log(e.id, `messaged ${input.who === 'going' ? 'Going' : 'Going and Maybe'} by ${input.how === 'dm' ? 'DM' : 'forum post'}`, via, actorId);
    return report;
  }

  /**
   * "Still coming?": one message in the forum post (or #event-reminders) asking Going to react 👍 or ❤️, then pings of
   * each Going person by ID (never @everyone). Asking again replaces the old request; nobody is removed automatically.
   */
  async askConfirm(e: EventRow, actorId: string, via: Via): Promise<SendReport> {
    const ids = this.rsvp.roster(e).going.map((r) => r.userId).filter((id) => id !== e.hostId);
    if (ids.length === 0) throw new UserError('Nobody besides the host is Going yet, so there’s no one to ask.');
    const target = e.forumThreadId ?? this.config.remindersChannelId;
    if (!target) throw new UserError('This event has no forum post to ask in.');
    const head = [
      `✋ **Still coming to ${escapeMarkdown(e.title)}?** (from <@${actorId}>)`,
      `React ${CONFIRM_EMOJIS.join(' or ')} on this message to confirm your spot.`,
    ].join('\n');
    const messageId = await this.bridge.send(target, { content: head, allowedMentions: { parse: [] } });
    if (!messageId) throw new UserError('Couldn’t post the request.');
    await this.bridge.react?.(target, messageId, CONFIRM_EMOJIS).catch((err) => log.warn(`Couldn't add confirm reactions for #${e.id}`, err));
    for (let n = 0; n < ids.length; n += MENTIONS_PER_MESSAGE) {
      const users = ids.slice(n, n + MENTIONS_PER_MESSAGE);
      await this.bridge.send(target, { content: users.map((id) => `<@${id}>`).join(' '), allowedMentions: { parse: [], users } });
    }
    this.store.setConfirm(e.id, { confirmChannelId: target, confirmMessageId: messageId, confirmAskedAt: Date.now() });
    this.confirmCache.delete(e.id);
    this.store.log(e.id, `asked Going to confirm (${ids.length} pinged)`, via, actorId);
    return { where: `<#${target}>`, tagged: ids.length, failed: 0 };
  }

  private confirmCache = new Map<number, { at: number; messageId: string; ids: Set<string> }>();

  /** Who reacted 👍/❤️ on the current request; null if none was sent or Discord can't be reached. Cached 15s. */
  async confirmedIds(e: EventRow): Promise<Set<string> | null> {
    if (!e.confirmChannelId || !e.confirmMessageId || !this.bridge.reactors) return null;
    const hit = this.confirmCache.get(e.id);
    if (hit && hit.messageId === e.confirmMessageId && Date.now() - hit.at < 15_000) return hit.ids;
    try {
      const ids = new Set(await this.bridge.reactors(e.confirmChannelId, e.confirmMessageId, CONFIRM_EMOJIS));
      this.confirmCache.set(e.id, { at: Date.now(), messageId: e.confirmMessageId, ids });
      return ids;
    } catch (err) {
      log.warn(`Couldn't read confirm reactions for #${e.id}`, err);
      return null;
    }
  }

  /** A native Discord poll ("Discord counts the votes"). */
  async poll(e: EventRow, input: PollInput & { who: Audience; how: Delivery }, actorId: string, via: Via): Promise<SendReport> {
    const question = input.question.trim();
    const answers = input.answers.map((a) => a.trim()).filter(Boolean);
    if (!question) throw new UserError('Ask a question first.');
    if (question.length > LIMITS.pollQuestion) throw new UserError(`The question can be at most ${LIMITS.pollQuestion} characters.`);
    if (answers.length < 1) throw new UserError('Add at least one answer.');
    if (answers.length > LIMITS.pollAnswers) throw new UserError(`At most ${LIMITS.pollAnswers} answers.`);
    if (answers.some((a) => a.length > LIMITS.pollAnswerText)) throw new UserError(`Answers can be at most ${LIMITS.pollAnswerText} characters.`);
    const hours = Math.round(input.hours);
    if (!(hours >= 1 && hours <= LIMITS.pollMaxHours)) throw new UserError(`Polls can stay open 1 to ${LIMITS.pollMaxHours} hours.`);

    const ids = this.audience(e, input.who);
    if (input.how === 'dm' && ids.length === 0) throw new UserError('Nobody is signed up yet, so there’s no one to DM.');
    const poll: MessageCreateOptions = {
      poll: {
        question: { text: question },
        answers: answers.map((text) => ({ text })),
        duration: hours,
        allowMultiselect: input.multi,
      },
    };
    const head = `📊 **${escapeMarkdown(e.title)}** — poll from <@${actorId}>`;
    const report =
      input.how === 'dm' ? await this.dmEach(ids, { content: head, ...poll }) : await this.postToEvent(e, head, ids, poll);
    if (!report) throw new UserError('This event has no forum post to send to. Try sending as DMs.');
    this.store.log(e.id, `sent a poll: ${question}`, via, actorId);
    return report;
  }

  async addPerson(e: EventRow, userId: string, actorId: string, via: Via) {
    const displayName = await this.bridge.displayName(userId);
    const res = this.rsvp.join(e, { userId, displayName, source: via === 'web' ? 'web' : 'admin', bypassClosed: true });
    if (res.changed) this.store.log(e.id, `added ${displayName} → ${res.outcome}`, via, actorId);
    await this.bridge.handleResult(e, res, userId);
    return res.outcome;
  }

  /** The host picks someone from the waitlist (or a role's) to be in, even if that goes over the limit. */
  async letIn(e: EventRow, userId: string, actorId: string, via: Via, roleId?: number) {
    const res = this.rsvp.letIn(e, userId, roleId);
    if (res.outcome === 'event_over') throw new UserError('This event is over.');
    const [row] = res.promoted;
    if (!row) throw new UserError('They aren’t on the waitlist anymore.');
    const name = row.displayName ? this.rsvp.nameFor(row) : await this.bridge.displayName(userId);
    this.store.log(e.id, `moved ${name} from the waitlist → ${row.role ?? 'going'}${row.from ? ` (was ${row.from})` : ''}`, via, actorId);
    await this.bridge.handleResult(e, res);
  }

  /**
   * Mods only (the caller checks): makes a server member the host. They go on the Going list even if it's full;
   * the previous host stays signed up as a regular person.
   */
  async setHost(e: EventRow, userId: string, actorId: string, via: Via): Promise<EventRow> {
    if (e.status !== 'scheduled' && e.status !== 'active') throw new UserError('This event is over.');
    const person = await this.bridge.person(userId);
    if (!person) throw new UserError('That person isn’t in the server.');
    if (person.bot) throw new UserError('A bot can’t be the host. Pick a person.');
    if (userId === e.hostId) return e;
    const before = e.hostId ? (this.rsvp.nameOverride(e.hostId) ?? (await this.bridge.displayName(e.hostId).catch(() => 'someone'))) : 'nobody';
    const row = this.store.setHost(e.id, userId);
    this.store.log(e.id, `changed the host: ${before} → ${this.rsvp.nameOverride(userId) ?? person.name}`, via, actorId);
    const res = this.rsvp.join(row, { userId, displayName: person.name, source: 'host', bypassClosed: true, bypassCap: true });
    // The host changed even if they were already Going, so always redraw.
    await this.bridge.handleResult(row, { ...res, changed: true }, userId);
    return this.rsvp.getEvent(e.id) ?? row;
  }

  async removePerson(e: EventRow, userId: string, actorId: string, via: Via) {
    const res = this.rsvp.leave(e, { userId, source: 'admin' });
    await this.bridge.handleResult(e, res, userId);
    return res.outcome;
  }

  /**
   * Admins only (the caller checks): show someone under another name in every list; empty goes back to their server
   * name. Logged on the event it was done from, so there's a trail.
   */
  async setName(e: EventRow, userId: string, name: string | null, actorId: string, via: Via) {
    const clean = name?.replace(/\s+/g, ' ').trim().slice(0, 32) || null;
    const before = this.rsvp.nameOverride(userId) ?? (await this.bridge.displayName(userId));
    this.rsvp.setNameOverride(userId, clean);
    this.store.log(e.id, clean ? `renamed ${before} → ${clean}` : `reset ${before} to their server name`, via, actorId);
    await this.bridge.refreshAll();
    return clean;
  }

  /** Redraw everything that shows the event (after role changes and the like). */
  async refresh(e: EventRow) {
    await this.bridge.afterChange(this.rsvp.getEvent(e.id) ?? e);
  }


  // ---- helpers

  private audience(e: EventRow, who: Audience): string[] {
    const r = this.rsvp.roster(e);
    return (who === 'going+maybe' ? [...r.going, ...r.maybe] : r.going).map((x) => x.userId);
  }

  /**
   * Posts in the event's forum post (or #event-reminders if it has none), pinging only these user IDs.
   * `extra` (files or a poll) rides on the first message. Returns null if there's nowhere to post.
   */
  async postToEvent(e: EventRow, head: string, ids: string[], extra: MessageCreateOptions = {}): Promise<SendReport | null> {
    const target = e.forumThreadId ?? this.config.remindersChannelId;
    if (!target) return null;
    const hasExtra = Object.keys(extra).length > 0;
    // Long text, files and polls go on their own so header + mentions never pass Discord's 2000 characters.
    const separate = hasExtra || head.length > 250;
    if (separate) await this.bridge.send(target, { content: head.slice(0, 2000), ...extra, allowedMentions: { parse: [] } });
    const messages = withMentions(separate ? '' : head, ids).map((m) => m.trim()).filter(Boolean);
    for (let n = 0; n < messages.length; n++) {
      const users = ids.slice(n * MENTIONS_PER_MESSAGE, (n + 1) * MENTIONS_PER_MESSAGE);
      await this.bridge.send(target, { content: messages[n], allowedMentions: { parse: [], users } });
    }
    return { where: `<#${target}>`, tagged: ids.length, failed: 0 };
  }

  private async dmEach(ids: string[], payload: MessageCreateOptions): Promise<SendReport> {
    let failed = 0;
    for (const id of ids) {
      if (!(await this.bridge.dm(id, { ...payload, allowedMentions: { parse: [] } }))) failed++;
    }
    return { where: 'DMs', tagged: ids.length, failed };
  }
}

export function potluckPost(e: EventRow): string {
  return [
    `🍲 **Potluck sheet for ${escapeMarkdown(e.title)}**`,
    `Add your name and what you’re bringing (Name, Category, Item, Qty): ${e.potluckSheetUrl}`,
    'Anyone with the link can edit, so please only change your own row.',
  ].join('\n');
}

function everyone(rsvp: RsvpService, e: EventRow): RsvpRow[] {
  const r = rsvp.roster(e);
  return [...r.going, ...r.maybe, ...r.waitlist];
}

function describeEdit(before: EventRow, after: EventRow): string {
  const changed: string[] = [];
  if (before.title !== after.title) changed.push('title');
  if (before.startAt !== after.startAt) changed.push('time');
  else if (before.endAt !== after.endAt) changed.push('end time');
  if (before.location !== after.location) changed.push('place');
  if (before.cap !== after.cap) changed.push(`RSVP limit: ${before.cap ?? 'no limit'} → ${after.cap ?? 'no limit'}`);
  if (before.description !== after.description) changed.push('about');
  return changed.length ? `edited ${changed.join(', ')}` : 'saved the details (no changes)';
}
