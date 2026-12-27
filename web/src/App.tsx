import { useEffect, useState } from 'react';
import { ApiError, api, type EventSummary, type Me } from './api';
import { Calendar } from './Calendar';
import { EventPage } from './EventPage';
import { ThemeToggle } from './theme';

/** Tiny router: "/", "/events", "/events/:id", "/calendar". */
function usePath(): [string, (to: string) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  const go = (to: string) => {
    history.pushState(null, '', to);
    setPath(to);
    scrollTo(0, 0);
  };
  return [path, go];
}

/** Sign-in link that comes back to the page someone was opening (e.g. from a button in Discord). */
const signInUrl = () =>
  location.pathname === '/' ? '/auth/login' : `/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`;

export function App() {
  const [path, go] = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined);

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  if (me === undefined) return <div className="page center muted">Loading…</div>;
  if (me === null) return <SignIn />;

  const eventId = /^\/events\/(\d+)/.exec(path)?.[1];
  const onCalendar = path.startsWith('/calendar');
  const link = (to: string, label: string, active: boolean) => (
    <a
      href={to}
      className={active ? 'active' : ''}
      onClick={(e) => {
        e.preventDefault();
        go(to);
      }}
    >
      {label}
    </a>
  );
  return (
    <>
      <header className="topbar">
        <a
          className="brand"
          href="/events"
          onClick={(e) => {
            e.preventDefault();
            go('/events');
          }}
        >
          🗓️ Events
        </a>
        <nav className="nav">
          {link('/calendar', 'Calendar', onCalendar)}
          {link('/events', me.isMod ? 'All events' : 'My events', !onCalendar)}
        </nav>
        <div className="who">
          <ThemeToggle />
          {me.avatarUrl && <img src={me.avatarUrl} alt="" />}
          <span>{me.name}</span>
          {me.isMod && <span className="badge">MOD</span>}
          <button
            className="link"
            onClick={async () => {
              await api.logout();
              location.href = '/';
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="page">
        {eventId ? <EventPage id={Number(eventId)} go={go} /> : onCalendar ? <Calendar go={go} /> : <EventList me={me} go={go} />}
      </main>
    </>
  );
}

function SignIn() {
  const reason = new URLSearchParams(location.search).get('login');
  return (
    <div className="page center">
      <div className="card signin">
        <h1>🗓️ Events</h1>
        <p className="muted">See what’s coming up and manage the events you host. Mods can manage all of them.</p>
        {reason === 'not-a-member' && <p className="error">You need to be in the server to sign in.</p>}
        {reason === 'failed' && <p className="error">Sign in didn’t work. Try again.</p>}
        <a className="button primary big" href={signInUrl()}>
          Sign in with Discord
        </a>
      </div>
    </div>
  );
}

function EventList({ me, go }: { me: Me; go: (to: string) => void }) {
  const [past, setPast] = useState(false);
  const [events, setEvents] = useState<EventSummary[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setEvents(null);
    api
      .events(past)
      .then(setEvents)
      .catch((e: ApiError) => setError(e.message));
  }, [past]);

  return (
    <>
      <div className="row spread">
        <h1>{me.isMod ? 'All events' : 'My events'}</h1>
        <div className="tabs">
          <button className={!past ? 'active' : ''} onClick={() => setPast(false)}>
            Upcoming
          </button>
          <button className={past ? 'active' : ''} onClick={() => setPast(true)}>
            Past
          </button>
        </div>
      </div>
      {error && <p className="error">{error}</p>}
      {!events && !error && <p className="muted">Loading…</p>}
      {events?.length === 0 && (
        <div className="card muted">
          {me.isMod ? 'No events here.' : 'You’re not hosting anything yet. Make an event from the Events tab in Discord and it shows up here.'}{' '}
          <a
            href="/calendar"
            onClick={(ev) => {
              ev.preventDefault();
              go('/calendar');
            }}
          >
            See everything on the calendar →
          </a>
        </div>
      )}
      <div className="list">
        {events?.map((e) => (
          <a
            key={e.id}
            className="card event-card"
            href={`/events/${e.id}`}
            onClick={(ev) => {
              ev.preventDefault();
              go(`/events/${e.id}`);
            }}
          >
            <DateBadge ms={e.startAt} />
            {e.photoUrl && <img className="thumb" src={e.photoUrl} alt="" loading="lazy" />}
            <div className="grow">
              <div className="title">{e.title}</div>
              <div className="muted">
                {e.when}
                {e.location && ` · ${e.location}`}
                {e.repeat && ` · 🔁 ${e.repeat}`}
                {!e.hostId && ' · ⚠️ no host yet'}
              </div>
            </div>
            <div className="stats">
              <StatusBadge status={e.status} signupsOpen={e.signupsOpen} />
              <div className="muted">
                ✅ {e.going}
                {e.cap != null && `/${e.cap}`} going
              </div>
            </div>
          </a>
        ))}
      </div>
    </>
  );
}

export function DateBadge({ ms }: { ms: number }) {
  const d = new Date(ms);
  return (
    <div className="date-badge">
      <div>{d.toLocaleString('en-US', { month: 'short', timeZone: 'America/Los_Angeles' })}</div>
      <strong>{d.toLocaleString('en-US', { day: 'numeric', timeZone: 'America/Los_Angeles' })}</strong>
    </div>
  );
}

export function StatusBadge({ status, signupsOpen }: { status: string; signupsOpen: boolean }) {
  if (status === 'cancelled') return <span className="badge red">CANCELLED</span>;
  if (status === 'finished') return <span className="badge">FINISHED</span>;
  return signupsOpen ? <span className="badge green">SIGNUPS OPEN</span> : <span className="badge amber">SIGNUPS CLOSED</span>;
}
