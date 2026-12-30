import { ChannelType, PermissionFlagsBits as P, type Client, type GuildBasedChannel } from 'discord.js';
import type { Config } from '../config.js';
import { log } from '../util/log.js';

interface Want {
  label: string;
  envVar: string;
  id: string | undefined;
  type: ChannelType;
  /** Another kind of channel that works too. */
  altType?: ChannelType;
  typeName: string;
  perms: [bigint, string][];
  optional?: boolean;
  /** Event photos go here as embeds. */
  photos?: boolean;
}

/**
 * Logs a clear checklist at startup: is each channel ID set, does it exist, is it the right kind of
 * channel, and does the bot have the permissions it needs there. Returns false if anything is wrong.
 */
export async function startupChecks(client: Client, config: Config): Promise<boolean> {
  const wants: Want[] = [
    {
      label: '#events board',
      envVar: 'EVENTS_CHANNEL_ID',
      id: config.eventsChannelId,
      type: ChannelType.GuildText,
      typeName: 'text channel',
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
        [P.ReadMessageHistory, 'Read Message History'],
      ],
    },
    {
      label: '#new-events',
      envVar: 'NEW_EVENTS_CHANNEL_ID',
      id: config.newEventsChannelId,
      type: ChannelType.GuildText,
      typeName: 'text channel',
      photos: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
        [P.ReadMessageHistory, 'Read Message History'],
      ],
    },
    {
      label: 'event forum',
      envVar: 'FORUM_CHANNEL_ID',
      id: config.forumChannelId,
      type: ChannelType.GuildForum,
      typeName: 'Forum channel',
      photos: true,
      optional: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Create Posts'],
        [P.SendMessagesInThreads, 'Send Messages in Posts'],
        [P.ManageThreads, 'Manage Threads'],
        [P.AddReactions, 'Add Reactions'],
        [P.ReadMessageHistory, 'Read Message History'],
      ],
    },
    {
      label: '#event-reminders',
      envVar: 'REMINDERS_CHANNEL_ID',
      id: config.remindersChannelId,
      type: ChannelType.GuildText,
      typeName: 'text channel',
      optional: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
        [P.AddReactions, 'Add Reactions'],
        [P.ReadMessageHistory, 'Read Message History'],
      ],
    },
    {
      label: '#past-events',
      envVar: 'PAST_EVENTS_CHANNEL_ID',
      id: config.pastEventsChannelId,
      type: ChannelType.GuildText,
      typeName: 'text channel',
      optional: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
      ],
    },
    {
      label: '#event-management',
      envVar: 'MANAGEMENT_CHANNEL_ID',
      id: config.managementChannelId,
      type: ChannelType.GuildText,
      typeName: 'text channel',
      optional: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
        [P.ReadMessageHistory, 'Read Message History'],
      ],
    },
    {
      label: 'announcements',
      envVar: 'ANNOUNCEMENTS_CHANNEL_ID',
      id: config.announcements?.channelId,
      type: ChannelType.GuildText,
      altType: ChannelType.GuildAnnouncement,
      typeName: 'text or announcement channel',
      optional: true,
      perms: [
        [P.ViewChannel, 'View Channel'],
        [P.SendMessages, 'Send Messages'],
        [P.ReadMessageHistory, 'Read Message History'],
        [P.MentionEveryone, 'Mention @everyone, @here and All Roles (without it the post goes out but pings nobody)'],
      ],
    },
  ];

  let ok = true;
  const lines: string[] = ['Startup checks:'];
  const guild = await client.guilds.fetch(config.guildId).catch(() => null);
  if (!guild) {
    log.error(`❌ GUILD_ID ${config.guildId}: the bot isn't in that server (or the ID is wrong).`);
    return false;
  }
  lines.push(`  ✅ Server: ${guild.name}`);
  const me = await guild.members.fetchMe();

  if (!me.permissions.has(P.ManageEvents)) {
    lines.push('  ⚠️ Server: bot lacks Manage Events (needed to edit, cancel and move events from #event-management)');
  }

  for (const w of wants) {
    if (!w.id) {
      lines.push(`  ${w.optional ? '⚠️' : '❌'} ${w.label}: ${w.envVar} is not set in .env${w.optional ? ' (feature off)' : ''}`);
      if (!w.optional) ok = false;
      continue;
    }
    const ch = (await guild.channels.fetch(w.id).catch(() => null)) as GuildBasedChannel | null;
    if (!ch) {
      lines.push(`  ❌ ${w.label}: ${w.envVar}=${w.id} not found in ${guild.name}, or the bot can't see it. Recheck the ID.`);
      ok = false;
      continue;
    }
    if (ch.type !== w.type && ch.type !== w.altType) {
      const hint =
        w.type === ChannelType.GuildForum
          ? ' It must be a Forum channel (Create Channel → Forum), not a text channel.'
          : '';
      lines.push(`  ❌ ${w.label}: #${ch.name} is not a ${w.typeName}.${hint}`);
      ok = false;
      continue;
    }
    const perms = ch.permissionsFor(me);
    const missing = w.perms.filter(([flag]) => !perms.has(flag)).map(([, name]) => name);
    if (missing.length) {
      lines.push(`  ❌ ${w.label}: #${ch.name} is missing permissions: ${missing.join(', ')}`);
      ok = false;
    } else {
      lines.push(`  ✅ ${w.label}: #${ch.name}`);
    }
    if (w.photos && !perms.has(P.EmbedLinks)) {
      lines.push(`  ⚠️ ${w.label}: no Embed Links, so event photos won’t show there`);
    }
    if (w.type === ChannelType.GuildForum && !perms.has(P.ManageChannels)) {
      lines.push(
        `  ⚠️ ${w.label}: no Manage Channels, so make the tags open, full, finished, cancelled yourself`,
      );
    }
  }

  (ok ? log.info : log.error)(lines.join('\n'));
  return ok;
}
