import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';

/** A lock not refreshed for this long is stale (the copy that held it was killed; its PID may be reused). */
const STALE_MS = 3 * 60_000;
import { dirname, join, resolve } from 'node:path';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = it exists but belongs to another user (e.g. the SYSTEM service vs. your own window).
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Makes sure only one copy of the bot runs against this database. Two copies (say `npm run dev` in an old window
 * plus the background service) would both answer every button, with whatever settings each started with.
 * Returns the other copy's PID if one is running, otherwise takes the lock and returns null.
 */
export function takeInstanceLock(databasePath: string): { otherPid: number; lockFile: string } | null {
  if (databasePath === ':memory:') return null;
  const lockFile = join(dirname(resolve(databasePath)), 'bot.lock');
  try {
    const pid = Number(readFileSync(lockFile, 'utf8').trim());
    const fresh = Date.now() - statSync(lockFile).mtimeMs < STALE_MS;
    if (pid && pid !== process.pid && fresh && alive(pid)) return { otherPid: pid, lockFile };
  } catch {
    // no lock yet
  }
  mkdirSync(dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, String(process.pid));
  const touch = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockFile, now, now);
    } catch {
      // folder gone; nothing to keep fresh
    }
  }, 60_000);
  touch.unref();
  process.on('exit', () => {
    try {
      if (readFileSync(lockFile, 'utf8').trim() === String(process.pid)) rmSync(lockFile, { force: true });
    } catch {
      // already gone
    }
  });
  return null;
}
