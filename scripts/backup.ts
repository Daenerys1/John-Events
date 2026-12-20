/**
 * Safe copy of the database while the bot keeps running. Run: npm run backup [-- <file>]
 * Default file: backups/events-<date-time>.sqlite (in the project folder).
 */
import { config as loadDotenv } from 'dotenv';

// .env is the source of truth: it beats leftover variables from the shell or Windows settings.
loadDotenv({ override: true });
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { backupTo } from '../src/db/backup.js';

const dbPath = resolve(process.env.DATABASE_PATH?.trim() || './data/events.sqlite');
if (!existsSync(dbPath)) {
  console.error(`No database at ${dbPath}. Run this from the bot's folder.`);
  process.exit(1);
}
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const dest = resolve(process.argv[2] ?? `backups/events-${stamp}.sqlite`);
const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
await backupTo(sqlite, dest);
sqlite.close();
console.log(dest);
