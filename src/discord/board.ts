import { MessageFlags, type Client, type TextChannel } from 'discord.js';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { boardMessages } from '../db/schema.js';
import type { EventStore } from '../events/store.js';
import { log } from '../util/log.js';
import { boardPages, type RenderCtx } from './render.js';

/**
 * Keeps #events in sync: one message per board page, edited in place.
 * Redraws are debounced and run one at a time, so a burst of clicks costs one edit.
 */
export class Board {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: Client,
    private readonly db: Db,
    private readonly store: EventStore,
    private readonly ctx: RenderCtx,
    private readonly channelId: string,
  ) {}

  /** Ask for a redraw soon. */
  refresh(delayMs = 1500) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.running.then(() => this.redraw()).catch((e) => log.error('Board redraw failed', e));
    }, delayMs);
  }

  async redraw(): Promise<void> {
    const channel = (await this.client.channels.fetch(this.channelId)) as TextChannel | null;
    if (!channel?.isTextBased()) throw new Error(`EVENTS_CHANNEL_ID ${this.channelId} is not a text channel`);

    const pages = boardPages(this.ctx, this.store.upcoming());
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
        log.warn(`Board page ${i} could not be edited, reposting the board`, e);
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
