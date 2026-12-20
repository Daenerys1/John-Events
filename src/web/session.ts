import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Stateless login cookie: "<userId>.<expiresAtMs>.<hmac>". The secret is SESSION_SECRET, so changing it
 * logs everyone out. Nothing else about the person is stored; names and permissions are looked up live.
 */
export const SESSION_COOKIE = 'je_session';
export const SESSION_DAYS = 30;

function sign(secret: string, payload: string) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function makeSession(secret: string, userId: string, now = Date.now()): string {
  const payload = `${userId}.${now + SESSION_DAYS * 86_400_000}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** Returns the user ID, or null if the cookie is missing, tampered with or expired. */
export function readSession(secret: string, value: string | undefined, now = Date.now()): string | null {
  if (!value) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [userId, exp, mac] = parts;
  if (!/^\d{5,25}$/.test(userId) || !/^\d+$/.test(exp)) return null;
  const expected = Buffer.from(sign(secret, `${userId}.${exp}`));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (Number(exp) < now) return null;
  return userId;
}

export function randomState() {
  return randomBytes(18).toString('base64url');
}
