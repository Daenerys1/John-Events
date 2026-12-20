import { MessageFlags, type Client, type TextChannel } from 'discord.js';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { boardMessages } from '../db/schema.js';
import { log } from '../util/log.js';
import type { ContainerBuilder } from 'discord.js';

/**
 * A channel the bot keeps as a list of its own Components V2 messages, one per page, edited in place.
 * Used for the #events board and the #event-management panel.
 * Keeps it in sync: one message per board page, edited in place.
 * Redraws are debounced and run one at a time, so a burst of clicks costs one edit.
 */
export class PagedChannel {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: Client,
    private readonly db: Db,
    private readonly channelId: string,
    private readonly render: () => ContainerBuilder[],
  ) {}

  /** Ask for a redraw soon. */
  refresh(delayMs = 1500) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.running.then(() => this.redraw()).catch((e) => log.error(`Redraw of channel ${this.channelId} failed`, e));
    }, delayMs);
  }

  async redraw(): Promise<void> {
    const channel = (await this.client.channels.fetch(this.channelId)) as TextChannel | null;
    if (!channel?.isTextBased()) throw new Error(`Channel ${this.channelId} is not a text channel`);

    const pages = this.render();
    const stored = this.db
      .select()
      .from(boardMessages)
      .where(eq(boardMessages.channelId, this.channelId))
      .orderBy(asc(boardMessages.page))
      .all();

    // Edit existing pages in place. If one went missing, repost the whole board so the order stays right.
    let broken = false;
    for (let i = 0; i < Math.min(pages.length, stored.length); i++) {
      try {
        const msg = await channel.messages.fetch(stored[i].messageId);
        await msg.edit({ components: [pages[i]], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
      } catch (e) {
        log.warn(`Page ${i} in ${this.channelId} could not be edited, reposting all pages`, e);
        broken = true;
        break;
      }
    }

    if (broken) {
      for (const s of stored) await channel.messages.delete(s.messageId).catch(() => undefined);
      this.db.delete(boardMessages).where(eq(boardMessages.channelId, this.channelId)).run();
      return this.redraw();
    }

    for (let i = stored.length; i < pages.length; i++) {
      const msg = await channel.send({
        components: [pages[i]],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      });
      this.db.insert(boardMessages).values({ channelId: this.channelId, messageId: msg.id, page: i }).run();
    }

    for (let i = pages.length; i < stored.length; i++) {
      await channel.messages.delete(stored[i].messageId).catch(() => undefined);
      this.db.delete(boardMessages).where(eq(boardMessages.messageId, stored[i].messageId)).run();
    }
  }
}
