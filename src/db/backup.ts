import type Database from 'better-sqlite3';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { log } from '../util/log.js';

const DAY = 86_400_000;

/** Folder the daily copies go in: `backups/` next to the database file. */
export function backupDir(databasePath: string): string {
  return join(dirname(resolve(databasePath)), 'backups');
}

/**
 * Copies the live database to `dest` (safe while the bot is running; SQLite's own online backup).
 * The copy is a single self-contained file.
 */
export async function backupTo(sqlite: Database.Database, dest: string): Promise<string> {
  mkdirSync(dirname(resolve(dest)), { recursive: true });
  await sqlite.backup(dest);
  return dest;
}

/** Keeps the newest `keep` files named events-YYYY-MM-DD.sqlite in `dir`. */
export function pruneBackups(dir: string, keep: number) {
  const files = readdirSync(dir)
    .filter((f) => /^events-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f))
    .sort()
    .reverse();
  for (const f of files.slice(keep)) rmSync(join(dir, f), { force: true });
}

/**
 * One copy a day in data/backups (events-YYYY-MM-DD.sqlite), last 14 kept. Runs at start and then daily,
 * so a dead disk or a bad update on a volunteer's PC costs at most a day.
 */
export function startDailyBackups(sqlite: Database.Database, databasePath: string, keep = 14): () => void {
  if (databasePath === ':memory:') return () => undefined;
  const dir = backupDir(databasePath);
  const run = async () => {
    try {
      const dest = join(dir, `events-${new Date().toISOString().slice(0, 10)}.sqlite`);
      await backupTo(sqlite, dest);
      pruneBackups(dir, keep);
      log.info(`Database backed up to ${dest}`);
    } catch (err) {
      log.error('Daily database backup failed', err);
    }
  };
  void run();
  const handle = setInterval(() => void run(), DAY);
  handle.unref();
  return () => clearInterval(handle);
}
