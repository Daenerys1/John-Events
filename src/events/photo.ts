import type { EventRow } from '../db/schema.js';

/**
 * An event's photo is the Discord event's own cover image, so it's the same picture everywhere and we store no files.
 * These links are public and don't expire (unlike message attachments).
 */
export const PHOTO_BASE = 'https://cdn.discordapp.com/guild-events/';

export function photoUrl(e: Pick<EventRow, 'discordEventId' | 'imageHash'>, size: 512 | 1024 = 1024): string | null {
  return e.imageHash ? `${PHOTO_BASE}${e.discordEventId}/${e.imageHash}.png?size=${size}` : null;
}

export const PHOTO_MAX_BYTES = 8 * 1024 * 1024;

/** Discord takes JPG, PNG and GIF covers. Goes by the file's first bytes, since names and types can be wrong. */
export function photoType(data: Buffer): 'image/jpeg' | 'image/png' | 'image/gif' | null {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  return null;
}
