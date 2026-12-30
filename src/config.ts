import { config as loadDotenv } from 'dotenv';
import { DateTime } from 'luxon';

// .env is the source of truth: it beats leftover variables from the shell or Windows settings.
loadDotenv({ override: true });

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required env var ${name}. See .env.example.`);
  return v;
}

function optional(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

export interface Config {
  token: string;
  guildId: string;
  eventsChannelId: string;
  newEventsChannelId: string;
  /** #event-forum. Optional: without it, no forum posts. */
  forumChannelId?: string;
  /** #event-reminders. Optional: without it, no reminders. */
  remindersChannelId?: string;
  /** #past-events. Optional: without it, no archive lines. */
  pastEventsChannelId?: string;
  /** #event-management panel. Optional. */
  managementChannelId?: string;
  /** The @everyone list of upcoming events every 2 weeks. Off unless ANNOUNCEMENTS_CHANNEL_ID is set. */
  announcements?: {
    channelId: string;
    /** The first post; the rest follow every 2 weeks at the same local time. */
    first: DateTime;
  };
  /** Base URL of the settings website, for the Settings → links (step 6). Optional. */
  websiteUrl?: string;
  /** Extra roles that count as mods (besides Administrator / Manage Server / Manage Events). */
  modRoleIds: string[];
  /** Settings website. Off unless all of these are set (plus WEBSITE_URL). */
  web?: {
    clientId: string;
    clientSecret: string;
    sessionSecret: string;
    port: number;
    host: string;
  };
  /** Potluck sheets: the owner's Google account (`npm run google:auth`). Off unless all three are set. */
  google?: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  };
  /** Discord user ID of the one person who can reply as the bot. Empty = whoever owns the bot's Discord application. */
  ownerId?: string;
  timezone: string;
  databasePath: string;
}

export function loadConfig(): Config {
  return {
    token: required('DISCORD_TOKEN'),
    guildId: required('GUILD_ID'),
    eventsChannelId: required('EVENTS_CHANNEL_ID'),
    newEventsChannelId: required('NEW_EVENTS_CHANNEL_ID'),
    forumChannelId: process.env.FORUM_CHANNEL_ID?.trim() || undefined,
    remindersChannelId: process.env.REMINDERS_CHANNEL_ID?.trim() || undefined,
    pastEventsChannelId: process.env.PAST_EVENTS_CHANNEL_ID?.trim() || undefined,
    managementChannelId: process.env.MANAGEMENT_CHANNEL_ID?.trim() || undefined,
    announcements: announcementsConfig(),
    websiteUrl: process.env.WEBSITE_URL?.trim().replace(/\/+$/, '') || undefined,
    web: webConfig(),
    google: googleConfig(),
    modRoleIds: (process.env.MOD_ROLE_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ownerId: process.env.OWNER_ID?.trim() || undefined,
    timezone: optional('TIMEZONE', 'America/Los_Angeles'),
    databasePath: optional('DATABASE_PATH', './data/events.sqlite'),
  };
}

function announcementsConfig(): Config['announcements'] {
  const channelId = process.env.ANNOUNCEMENTS_CHANNEL_ID?.trim();
  if (!channelId) return undefined;
  const text = optional('ANNOUNCEMENTS_FIRST', '2027-01-03 19:00');
  const first = DateTime.fromFormat(text, 'yyyy-MM-dd HH:mm', { zone: optional('TIMEZONE', 'America/Los_Angeles') });
  if (!first.isValid) throw new Error(`ANNOUNCEMENTS_FIRST should look like 2027-01-03 19:00, not "${text}".`);
  return { channelId, first };
}

function webConfig(): Config['web'] {
  const clientId = process.env.DISCORD_CLIENT_ID?.trim();
  const clientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();
  const sessionSecret = process.env.SESSION_SECRET?.trim();
  const url = process.env.WEBSITE_URL?.trim();
  if (!clientId || !clientSecret || !sessionSecret || !url) return undefined;
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters (any long random string).');
  return {
    clientId,
    clientSecret,
    sessionSecret,
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST?.trim() || '0.0.0.0',
  };
}

function googleConfig(): Config['google'] {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) return undefined;
  return { clientId, clientSecret, refreshToken };
}
