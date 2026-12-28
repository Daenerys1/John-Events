import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, type CalendarEvent, type CalendarMonth } from './api';
import { RichText } from './richText';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "2026-12-20" for an instant, in the server's timezone. */
function dayKey(ms: number, tz: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}
function time(ms: number, tz: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
    .format(ms)
    .replace(':00', '')
    .replace(' AM', 'am')
    .replace(' PM', 'pm');
}
function longWhen(e: CalendarEvent, tz: string) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' }).format(e.startAt);
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(e.startAt).find((p) => p.type === 'timeZoneName')?.value;
  return `${day} · ${time(e.startAt, tz)}${e.endAt ? `–${time(e.endAt, tz)}` : ''} ${zone ?? ''}`;
}
function shiftMonth(month: string, by: number) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function monthTitle(month: string) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function Calendar({ go }: { go: (to: string) => void }) {
  const initial = new URLSearchParams(location.search).get('month') ?? undefined;
  // /calendar?event=12 (the button in Discord): open that event's month with its details up.
  const wanted = useRef(Number(new URLSearchParams(location.search).get('event')) || undefined);
  const [month, setMonth] = useState<string | undefined>(initial);
  const [data, setData] = useState<CalendarMonth | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    setError('');
    api
      .calendar(month, wanted.current)
      .then((d) => {
        setData(d);
        if (wanted.current) setOpen(d.events.find((x) => x.id === wanted.current && !x.projected) ?? null);
        wanted.current = undefined;
        if (!month) setMonth(d.month);
      })
      .catch((e: ApiError) => setError(e.message));
  }, [month]);

  const move = (to: string) => {
    history.replaceState(null, '', `/calendar?month=${to}`);
    setOpen(null);
    setMonth(to);
  };

  const tz = data?.timezone ?? 'America/Los_Angeles';
  const today = dayKey(Date.now(), tz);
  const shown = data && data.month === month ? data : null;

  const byDay = useMemo(() => {
    const m = new Map<string, CalendarEvent[]>();
    for (const e of shown?.events ?? []) {
      const k = dayKey(e.startAt, tz);
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return m;
  }, [shown, tz]);

  // Weeks covering the month, Sunday first.
  const cells = useMemo(() => {
    if (!month) return [];
    const [y, m] = month.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 1, 1));
    const start = new Date(first);
    start.setUTCDate(1 - first.getUTCDay());
    const out: { key: string; day: number; inMonth: boolean }[] = [];
    for (let d = new Date(start); out.length < 42; d.setUTCDate(d.getUTCDate() + 1)) {
      if (out.length % 7 === 0 && out.length >= 28 && d.getUTCMonth() !== m - 1) break;
      out.push({ key: d.toISOString().slice(0, 10), day: d.getUTCDate(), inMonth: d.getUTCMonth() === m - 1 });
    }
    return out;
  }, [month]);

  const chip = (e: CalendarEvent) => {
    const past = (e.endAt ?? e.startAt + 3 * 3_600_000) < Date.now();
    const cls = ['chip', e.mine ? `mine ${e.mine}` : '', e.projected ? 'projected' : '', e.status === 'cancelled' || e.skipped ? 'cancelled' : '', past ? 'past' : '']
      .filter(Boolean)
      .join(' ');
    return (
      <button key={e.key} className={cls} onClick={() => setOpen(e)} title={e.title}>
        <span className="chip-time">{time(e.startAt, tz)}</span> {e.title}
      </button>
    );
  };

  return (
    <>
      <div className="row spread">
        <h1>{month ? monthTitle(month) : 'Calendar'}</h1>
        <div className="row">
          <button className="primary" onClick={() => setSyncing(true)}>
            📲 Sync to my calendar
          </button>
          <div className="month-nav">
            <button onClick={() => month && move(shiftMonth(month, -1))} aria-label="Previous month">
              ‹
            </button>
            <button onClick={() => move(today.slice(0, 7))}>Today</button>
            <button onClick={() => month && move(shiftMonth(month, 1))} aria-label="Next month">
              ›
            </button>
          </div>
        </div>
      </div>
      <p className="muted small legend">
        <span className="dot going" /> you’re going <span className="dot maybe" /> maybe / waitlist <span className="dot projected" /> repeats
        (future date)
      </p>
      {error && <p className="error">{error}</p>}
      {!shown && !error && <p className="muted">Loading…</p>}

      {shown && (
        <>
          <div className="cal">
            {WEEKDAYS.map((w) => (
              <div key={w} className="cal-head">
                {w}
              </div>
            ))}
            {cells.map((c) => (
              <div key={c.key} className={`cal-cell ${c.inMonth ? '' : 'out'} ${c.key === today ? 'today' : ''}`}>
                <div className="cal-day">{c.day}</div>
                {(byDay.get(c.key) ?? []).map(chip)}
              </div>
            ))}
          </div>

          <div className="agenda">
            {shown.events.length === 0 && <div className="card muted">Nothing this month.</div>}
            {[...byDay.entries()].map(([k, list]) => (
              <div key={k} className={`agenda-day ${k === today ? 'today' : ''}`}>
                <div className="agenda-date">
                  {new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(`${k}T12:00:00Z`))}
                </div>
                <div className="agenda-list">{list.map(chip)}</div>
              </div>
            ))}
          </div>
          {shown.events.length === 0 && <p className="muted cal-empty">Nothing on the calendar this month.</p>}
        </>
      )}

      {open && <EventPopup e={open} tz={tz} close={() => setOpen(null)} go={go} />}
      {syncing && <SyncPopup close={() => setSyncing(false)} />}
    </>
  );
}

/** Subscribe links for Google / Apple Calendar (a private .ics feed per person). */
function SyncPopup({ close }: { close: () => void }) {
  const [feeds, setFeeds] = useState<{ mine: string; all: string } | null>(null);
  const [error, setError] = useState('');
  const [which, setWhich] = useState<'mine' | 'all'>('mine');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api.feeds().then(setFeeds).catch((e: ApiError) => setError(e.message));
    const onKey = (k: KeyboardEvent) => k.key === 'Escape' && close();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [close]);
  const url = feeds?.[which] ?? '';
  const webcal = url.replace(/^https?:/, 'webcal:');
  // Google answers "Unable to add calendar. Check the URL." to an https:// address here; it wants webcal://.
  const google = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`;
  return (
    <div className="overlay" onClick={close}>
      <div className="card dialog" onClick={(x) => x.stopPropagation()} role="dialog" aria-label="Sync to my calendar">
        <div className="row spread">
          <h2>Sync to my calendar</h2>
          <button className="link" onClick={close} aria-label="Close">
            ✕
          </button>
        </div>
        <p className="muted small">
          Events show up in your own calendar app and stay updated: new times, skipped dates and cancellations come
          through on their own.
        </p>
        <div className="row">
          <label>
            <input type="radio" checked={which === 'mine'} onChange={() => setWhich('mine')} /> Events I’m going to or hosting
          </label>
          <label>
            <input type="radio" checked={which === 'all'} onChange={() => setWhich('all')} /> Every event
          </label>
        </div>
        {error && <p className="error">{error}</p>}
        {feeds && (
          <>
            <div className="row">
              <a className="button primary" href={google} target="_blank" rel="noreferrer">
                Add to Google Calendar
              </a>
              <a className="button" href={webcal}>
                Add to Apple Calendar
              </a>
              <button
                onClick={() => {
                  void navigator.clipboard?.writeText(url).then(() => setCopied(true));
                }}
              >
                {copied ? 'Copied ✓' : 'Copy link'}
              </button>
            </div>
            <input className="feed-url" readOnly value={url} onFocus={(x) => x.target.select()} />
            <p className="muted small">
              Google refreshes subscribed calendars every few hours, so changes can take a while to show there. Apple is
              quicker. This link is yours only: anyone who has it can see these events, so don’t post it.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function EventPopup({ e, tz, close, go }: { e: CalendarEvent; tz: string; close: () => void; go: (to: string) => void }) {
  useEffect(() => {
    const onKey = (k: KeyboardEvent) => k.key === 'Escape' && close();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [close]);
  const map = e.location ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(e.location)}` : null;
  return (
    <div className="overlay" onClick={close}>
      <div className="card dialog" onClick={(x) => x.stopPropagation()} role="dialog" aria-label={e.title}>
        <div className="row spread">
          <h2>{e.title}</h2>
          <button className="link" onClick={close} aria-label="Close">
            ✕
          </button>
        </div>
        {e.photoUrl && <img className="photo" src={e.photoUrl} alt="" />}
        {e.status === 'cancelled' && <span className="badge red">CANCELLED</span>}
        {e.skipped && <span className="badge red">SKIPPED</span>}
        <div>🗓️ {longWhen(e, tz)}</div>
        {e.location && (
          <div>
            📍 {e.location}{' '}
            {map && (
              <a href={map} target="_blank" rel="noreferrer" className="small">
                map ↗
              </a>
            )}
          </div>
        )}
        {e.hostName && <div>Host: {e.hostName}</div>}
        {e.skipped ? (
          <p className="muted small">The host skipped this date.</p>
        ) : e.projected ? (
          <p className="muted small">
            🔁 Repeats {e.repeat}. Signups for this date open after the one before it is over.
          </p>
        ) : (
          <div>
            ✅ {e.going}
            {e.cap != null && `/${e.cap}`} going{e.maybe ? ` · 🙋 ${e.maybe} maybe` : ''}
            {e.repeat && <span className="muted"> · 🔁 {e.repeat}</span>}
            {e.mine && <div className="notice">You’re {e.mine === 'waitlist' ? 'on the waitlist' : e.mine === 'maybe' ? 'a maybe' : 'going'}.</div>}
          </div>
        )}
        {e.description && <p className="pre muted small clamp"><RichText text={e.description} threadUrl={e.forumUrl} /></p>}
        <div className="row">
          <a className="button primary" href={e.discordUrl} target="_blank" rel="noreferrer">
            Open in Discord
          </a>
          {e.forumUrl && (
            <a className="button" href={e.forumUrl} target="_blank" rel="noreferrer">
              Event thread
            </a>
          )}
          {e.potluckUrl && (
            <a className="button" href={e.potluckUrl} target="_blank" rel="noreferrer">
              🍲 Potluck sheet
            </a>
          )}
          {e.canManage && (
            <button
              onClick={() => {
                close();
                go(`/events/${e.id}`);
              }}
            >
              Settings
            </button>
          )}
        </div>
        {!e.projected && !e.skipped && e.status !== 'cancelled' && !e.mine && (
          <p className="muted small">To sign up, open it in Discord and mark yourself Interested.</p>
        )}
      </div>
    </div>
  );
}
