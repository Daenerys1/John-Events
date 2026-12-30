import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { announceWindow, Announcer } from '../src/discord/announce.js';
import type { Config } from '../src/config.js';
import { openDb } from '../src/db/client.js';
import { EventStore } from '../src/events/store.js';
import { RsvpService } from '../src/rsvp/service.js';

const tz = 'America/Los_Angeles';
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();
// Far ahead, so events count as upcoming whenever the tests run.
const first = DateTime.fromISO('2090-01-01T19:00', { zone: tz }); // a Sunday
const from = first.toMillis();
const M = 60_000;
const H = 60 * M;
const D = 24 * H;

function setup() {
  const db = openDb(':memory:');
  const store = new EventStore(db);
  const rsvp = new RsvpService(db);
  const sent: { id: string; body: any; text: string }[] = [];
  const edits: { id: string; body: any; text: string }[] = [];
  const text = (m: any) => m.content ?? JSON.stringify(m.components.map((c: any) => c.toJSON()));
  let fail = false;
  const client = {
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        isDMBased: () => false,
        send: async (body: any) => {
          if (fail) throw new Error('Missing Access');
          const id = `m${sent.length}`;
          sent.push({ id, body, text: text(body) });
          return { id };
        },
        messages: { edit: async (id: string, body: any) => void edits.push({ id, body, text: text(body) }) },
      }),
    },
  } as never;
  const config = { announcements: { channelId: 'ann', first }, timezone: tz } as Config;
  const make = () => new Announcer(client, config, db, store, rsvp, { rsvp, timezone: tz, guildId: 'g' });
  let n = 0;
  const mk = (title: string, startAt: number, repeat?: string) =>
    store.create({
      discordEventId: String(++n), guildId: 'g', title, description: '', location: 'Lo-Bar',
      startAt, endAt: startAt + 2 * H, hostId: 'host', status: 'scheduled', repeat,
    });
  return { store, rsvp, sent, edits, make, mk, setFail: (f: boolean) => (fail = f) };
}

describe('announceWindow', () => {
  const start = DateTime.fromISO('2027-01-03T19:00', { zone: tz });
  it('runs from one post to the next', () => {
    expect(announceWindow(start, at('2027-01-03T18:59'))).toBeNull();
    const w = { from: at('2027-01-03T19:00'), to: at('2027-01-17T19:00') };
    expect(announceWindow(start, w.from)).toEqual(w);
    expect(announceWindow(start, w.to - 1)).toEqual(w);
    expect(announceWindow(start, w.to)!.from).toBe(w.to);
  });
  it('stays at 7pm through both clock changes', () => {
    for (let n = 0; n < 60; n++) {
      const due = start.plus({ weeks: 2 * n });
      expect(announceWindow(start, due.toMillis())!.from).toBe(due.toMillis());
      expect(due.hour).toBe(19);
      expect(announceWindow(start, due.toMillis() - 1)?.from ?? null).toBe(n ? start.plus({ weeks: 2 * n - 2 }).toMillis() : null);
    }
  });
});

describe('Announcer', () => {
  it('pings @everyone once in the intro only, and lists exactly the 2 weeks', async () => {
    const { sent, make, mk } = setup();
    mk('Too early', from - 5 * H);
    mk('At seven', from);
    mk('Last minute @everyone', from + 14 * D - M);
    mk('Next time', from + 14 * D);
    const a = make();
    await a.tick(from - M);
    expect(sent).toHaveLength(0);
    await a.tick(from + M);
    await a.tick(from + 2 * M);
    await make().tick(from + 3 * M); // after a restart
    expect(sent).toHaveLength(2);
    expect(sent[0].text).toBe('Hey @everyone Here are the upcoming events for the next 2 weeks:');
    expect(sent[0].body.allowedMentions).toEqual({ parse: ['everyone'] });
    expect(sent[1].body.allowedMentions).toEqual({ parse: [] });
    expect(sent[1].text).toContain('At seven');
    expect(sent[1].text).toContain('Last minute');
    expect(sent[1].text).not.toMatch(/Too early|Next time/);
    expect(sent[1].text).toContain('rsvp:join:');
    await a.tick(from + 14 * D);
    expect(sent).toHaveLength(4);
    expect(sent[3].text).toContain('Next time');
  });

  it('pings nobody when there is nothing on, when far too late, or again after a failure', async () => {
    const none = setup();
    await none.make().tick(from);
    expect(none.sent).toHaveLength(0);

    const late = setup();
    late.mk('X', from + D);
    await late.make().tick(from + 4 * H);
    expect(late.sent).toHaveLength(0);

    const broken = setup();
    broken.mk('X', from + D);
    broken.setFail(true);
    await broken.make().tick(from);
    broken.setFail(false);
    await broken.make().tick(from + M);
    expect(broken.sent).toHaveLength(0);
  });

  it('shows a repeating event once with its other dates, minus skipped ones', async () => {
    const { store, sent, make, mk } = setup();
    mk('Trivia', at('2090-01-03T20:00'), 'weekly');
    const skipped = mk('Yoga', at('2090-01-04T20:00'), 'weekly');
    store.setSkip(skipped.id, '2090-01-11', true);
    await make().tick(from);
    expect(sent[1].text.match(/Trivia/g)).toHaveLength(1);
    expect(sent[1].text).toContain('🔁 Also Tue 1/10 8pm');
    expect(sent[1].text.match(/🔁/g)).toHaveLength(1);
  });

  it('has no signup buttons for a repeating event whose current date is still on', async () => {
    const { store, sent, edits, make, mk } = setup();
    const e = mk('Sunday dinner', from - H, 'weekly');
    const a = make();
    await a.tick(from);
    expect(sent[1].text).toContain('🗓️ Sun 1/8 6pm');
    expect(sent[1].text).not.toContain('rsvp:');
    store.rollTo(e.id, at('2090-01-08T18:00'), null);
    await a.redraw();
    expect(edits[0].text).toContain('rsvp:join:');
  });

  it('keeps the posted cards up to date without pinging', async () => {
    const { store, rsvp, sent, edits, make, mk } = setup();
    const rows = Array.from({ length: 5 }, (_, i) => mk(`Event ${i}`, from + (i + 1) * D));
    const a = make();
    await a.tick(from);
    expect(sent).toHaveLength(3); // intro, 4 cards, 1 card
    await a.redraw();
    expect(edits).toHaveLength(0);
    rsvp.join(rows[4], { userId: 'z', displayName: 'Zoe', source: 'button' });
    await a.redraw();
    expect(edits.map((e) => e.id)).toEqual([sent[2].id]);
    expect(edits[0].text).toContain('Zoe');
    expect(edits[0].body.allowedMentions).toEqual({ parse: [] });
    store.setStatus(rows[0].id, 'cancelled');
    await a.redraw();
    expect(edits[1].id).toBe(sent[1].id);
    expect(edits[1].text).toContain('~~**Event 0**~~ — cancelled');
  });

  it('stays inside Discord limits with photos and long lists', async () => {
    const { store, rsvp, sent, make, mk } = setup();
    for (let i = 0; i < 4; i++) {
      const e = mk('T'.repeat(100), from + (i + 1) * D);
      store.setImage(e.id, 'hash');
      for (let p = 0; p < 60; p++) rsvp.join(e, { userId: `u${p}`, displayName: `Somebody long ${p}`, source: 'button' });
    }
    await make().tick(from);
    const json = sent[1].body.components[0].toJSON();
    let count = 0;
    let chars = 0;
    const walk = (c: any) => {
      count++;
      if (c.type === 10) chars += c.content.length;
      [...(c.components ?? []), ...(c.accessory ? [c.accessory] : [])].forEach(walk);
    };
    walk(json);
    expect(count).toBeLessThanOrEqual(40);
    expect(chars).toBeLessThanOrEqual(4000);
  });
});
