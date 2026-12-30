import { sql } from 'drizzle-orm';
import { integer, primaryKey, sqliteTable, text, index, uniqueIndex } from 'drizzle-orm/sqlite-core';

export type EventStatus = 'scheduled' | 'active' | 'finished' | 'cancelled';
export type RsvpStatus = 'going' | 'maybe' | 'waitlist';
export type RsvpSource = 'interested' | 'button' | 'host' | 'admin' | 'web';

/** One row per Discord scheduled event the bot manages. */
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    discordEventId: text('discord_event_id').notNull().unique(),
    guildId: text('guild_id').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    location: text('location').notNull().default(''),
    /** Discord's hash of the event's cover image (see `photoUrl` in src/events/photo.ts). Null = no photo. */
    imageHash: text('image_hash'),
    /** Epoch milliseconds (UTC). */
    startAt: integer('start_at').notNull(),
    endAt: integer('end_at'),
    /** Empty = no host yet (NO_HOST): the event was created by a bot, so a mod has to pick one. */
    hostId: text('host_id').notNull(),
    /** Max Going. null = no limit. */
    cap: integer('cap'),
    signupsOpen: integer('signups_open', { mode: 'boolean' }).notNull().default(true),
    status: text('status').$type<EventStatus>().notNull().default('scheduled'),
    /** 'weekly' | 'biweekly' | 'monthly' | null. Used from build step 4. */
    repeat: text('repeat'),
    forumThreadId: text('forum_thread_id'),
    /** Our pinned roster in a post the old bot made (its own first message can't be edited). Null in our own posts. */
    forumRosterMessageId: text('forum_roster_message_id'),
    newEventsMessageId: text('new_events_message_id'),
    /**
     * Imported on the bot's very first run (it already existed, e.g. made under the old bot).
     * These never get a #new-events post or a forum post, so going live doesn't spam the server.
     */
    /** Reminder flags for the current occurrence; reset when a recurring event rolls over. */
    reminderHourSent: integer('reminder_hour_sent', { mode: 'boolean' }).notNull().default(false),
    reminderStartSent: integer('reminder_start_sent', { mode: 'boolean' }).notNull().default(false),
    /** Settings-page toggles. */
    notifyHost: integer('notify_host', { mode: 'boolean' }).notNull().default(false),
    rolesEnabled: integer('roles_enabled', { mode: 'boolean' }).notNull().default(false),
    potluckEnabled: integer('potluck_enabled', { mode: 'boolean' }).notNull().default(false),
    /** Role gate: comma-separated Discord role IDs; a person needs one of them to sign up. Empty = everyone. */
    allowedRoles: text('allowed_roles').notNull().default(''),
    /** Potluck Google Sheet (kept when the toggle goes off, reused when it comes back on). */
    potluckSheetId: text('potluck_sheet_id'),
    potluckSheetUrl: text('potluck_sheet_url'),
    /** The pinned "potluck sheet" message in the forum post. */
    potluckMessageId: text('potluck_message_id'),
    /** "Bring something" reminder sent for the current occurrence. */
    potluckReminderSent: integer('potluck_reminder_sent', { mode: 'boolean' }).notNull().default(false),
    /** Last read of the sheet's rows (JSON PotluckItem[]), shown in the forum post's first message. */
    potluckItems: text('potluck_items'),
    /** The "happening now" card used to go in #events too. Only read to take down one still up; liveAnnounced is unused. */
    liveAnnounced: integer('live_announced', { mode: 'boolean' }).notNull().default(false),
    liveMessageId: text('live_message_id'),
    /** "Happening now" card in #event-reminders: posted for this occurrence, and its message (deleted when it ends). */
    liveReminderAnnounced: integer('live_reminder_announced', { mode: 'boolean' }).notNull().default(false),
    liveReminderMessageId: text('live_reminder_message_id'),
    /** "Still coming? React 👍 or ❤️" message for the current occurrence (reactions on it = confirmed). */
    confirmChannelId: text('confirm_channel_id'),
    confirmMessageId: text('confirm_message_id'),
    confirmAskedAt: integer('confirm_asked_at'),
    quietImport: integer('quiet_import', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => [index('events_start_idx').on(t.startAt)],
);

/** One row per person per event. Position in line = createdAt (then id). */
export const rsvps = sqliteTable(
  'rsvps',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    status: text('status').$type<RsvpStatus>().notNull(),
    source: text('source').$type<RsvpSource>().notNull(),
    /** Snapshot of the server display name, refreshed whenever they act. */
    displayName: text('display_name').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('rsvps_event_user_idx').on(t.eventId, t.userId)],
);

/**
 * People who left with the Leave button while still marked Interested on Discord
 * (the bot can't un-mark them). Startup sync skips them so they aren't re-added.
 * Cleared when they sign up again.
 */
export const optOuts = sqliteTable(
  'opt_outs',
  {
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.userId] })],
);

/** Names set by a server admin, shown in every list instead of the person's server name. */
export const nameOverrides = sqliteTable('name_overrides', {
  userId: text('user_id').primaryKey(),
  displayName: text('display_name').notNull(),
});

/** Messages the bot owns for the #events board, in page order. */
export const boardMessages = sqliteTable(
  'board_messages',
  {
    channelId: text('channel_id').notNull(),
    messageId: text('message_id').notNull(),
    page: integer('page').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.page] })],
);

/** One row per 2-week announcement slot, written before posting so a slot is never posted (or pinged) twice. */
export const announcements = sqliteTable('announcements', {
  /** When it was due, epoch milliseconds. */
  slotAt: integer('slot_at').primaryKey(),
  channelId: text('channel_id').notNull(),
  /** The card messages and the events on each: JSON { id, eventIds }[]. Empty if nothing was posted. */
  messages: text('messages').notNull().default('[]'),
});

/** Activity history per event, shown on the settings page later. */
export const eventLog = sqliteTable('event_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: integer('event_id')
    .notNull()
    .references(() => events.id, { onDelete: 'cascade' }),
  at: integer('at').notNull(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  detail: text('detail').notNull().default(''),
  via: text('via').notNull(),
});

export type EventRow = typeof events.$inferSelect;
export type RsvpRow = typeof rsvps.$inferSelect;

/**
 * Host-defined jobs people can sign up for ("Setup (6:00)", "teardown"). Turning roles off on an event
 * only hides them (events.roles_enabled); rows are kept so they come back when turned on again.
 */
export const eventRoles = sqliteTable('event_roles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: integer('event_id')
    .notNull()
    .references(() => events.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  /** null = no limit */
  cap: integer('cap'),
  /** true: taking the role also signs you up as Going. false: tracked separately (e.g. "coming for part of it"). */
  countsTowardGoing: integer('counts_toward_going', { mode: 'boolean' }).notNull().default(true),
  position: integer('position').notNull().default(0),
});

export const roleSignups = sqliteTable(
  'role_signups',
  {
    roleId: integer('role_id')
      .notNull()
      .references(() => eventRoles.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.userId] })],
);

/** Waitlist of one full role, first come first served (by id). One role that counts toward Going at a time per person. */
export const roleWaitlist = sqliteTable(
  'role_waitlist',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    roleId: integer('role_id')
      .notNull()
      .references(() => eventRoles.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('role_waitlist_role_user_idx').on(t.roleId, t.userId)],
);

export type EventRoleRow = typeof eventRoles.$inferSelect;

/**
 * Dates of a repeating event that won't happen ("skip one date"). `date` is the local calendar day
 * (YYYY-MM-DD in the server timezone), so it survives a change of the event's time of day.
 */
export const eventSkips = sqliteTable(
  'event_skips',
  {
    eventId: integer('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    createdAt: integer('created_at').notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.date] })],
);
