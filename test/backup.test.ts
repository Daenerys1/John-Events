import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, sqliteOf } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { backupTo, pruneBackups } from '../src/db/backup.js';

describe('database backups', () => {
  it('copies the live database into one file that opens on its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'je-'));
    const db = openDb(join(dir, 'events.sqlite'));
    new EventStore(db).create({
      discordEventId: 'd', guildId: 'g', title: 'Kept', description: '', location: '', startAt: 1, endAt: null, hostId: 'h', status: 'scheduled',
    });
    const dest = await backupTo(sqliteOf(db), join(dir, 'backups', 'copy.sqlite'));
    const copy = new Database(dest, { readonly: true });
    expect(copy.prepare('select title from events').all()).toEqual([{ title: 'Kept' }]);
  });

  it('keeps only the newest daily copies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'je-'));
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) writeFileSync(join(dir, `events-${d}.sqlite`), '');
    writeFileSync(join(dir, 'other.txt'), '');
    pruneBackups(dir, 2);
    expect(readdirSync(dir).sort()).toEqual(['events-2026-12-03.sqlite', 'events-2026-12-04.sqlite', 'other.txt']);
  });
});
