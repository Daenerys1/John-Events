import { SnowflakeUtil } from 'discord.js';
import { patternFromDiscord, type Pattern } from '../events/recurrence.js';

/** One date of a Discord repeating event that was cancelled or moved. */
export interface SeriesException {
  id: string;
  /** When that date would have started (Discord encodes it in the ID). */
  originalStartAt: number;
  cancelled: boolean;
  /** It also has its own start or end time. */
  retimed: boolean;
}

/** A Discord event that repeats by Discord's own rule. */
export interface DiscordSeries {
  pattern: Pattern;
  /** Null if Discord didn't say, which is not the same as "none". */
  exceptions: SeriesException[] | null;
}

/** The fields we read from Discord's raw event; discord.js doesn't know about exceptions. */
export interface RawScheduledEvent {
  recurrence_rule?: {
    frequency: number;
    interval: number;
    by_weekday?: number[] | null;
    by_n_weekday?: unknown[] | null;
  } | null;
  guild_scheduled_event_exceptions?: {
    event_exception_id: string;
    is_canceled: boolean;
    scheduled_start_time?: string | null;
    scheduled_end_time?: string | null;
  }[];
}

/** Null if the event doesn't repeat on Discord. */
export function parseSeries(raw: RawScheduledEvent): DiscordSeries | null {
  const rule = raw.recurrence_rule;
  if (!rule) return null;
  const pattern = patternFromDiscord({
    frequency: rule.frequency,
    interval: rule.interval,
    byWeekday: rule.by_weekday,
    byNWeekday: rule.by_n_weekday,
  });
  if (!pattern) throw new Error(`Unknown Discord repeat frequency ${rule.frequency}`);
  return {
    pattern,
    exceptions:
      raw.guild_scheduled_event_exceptions?.map((x) => ({
        id: x.event_exception_id,
        originalStartAt: SnowflakeUtil.timestampFrom(x.event_exception_id),
        cancelled: x.is_canceled,
        retimed: Boolean(x.scheduled_start_time || x.scheduled_end_time),
      })) ?? null,
  };
}
