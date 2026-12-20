import 'dotenv/config';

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
    timezone: optional('TIMEZONE', 'America/Los_Angeles'),
    databasePath: optional('DATABASE_PATH', './data/events.sqlite'),
  };
}
