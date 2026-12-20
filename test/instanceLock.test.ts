import { describe, expect, it } from 'vitest';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeInstanceLock } from '../src/util/instanceLock.js';

describe('single instance lock', () => {
  it('refuses while another live copy holds a fresh lock, ignores dead or stale ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'je-'));
    const db = join(dir, 'events.sqlite');
    const lock = join(dir, 'bot.lock');

    writeFileSync(lock, String(process.ppid)); // a live process that isn't us
    expect(takeInstanceLock(db)).toMatchObject({ otherPid: process.ppid });

    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old); // stale: holder was killed, PID may be reused
    expect(takeInstanceLock(db)).toBeNull();

    writeFileSync(lock, '99999999'); // dead PID
    expect(takeInstanceLock(db)).toBeNull();
    expect(takeInstanceLock(':memory:')).toBeNull();
  });
});
