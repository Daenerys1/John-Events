import type { EventView as View, ViewPerson } from './api';
import { StatusBadge } from './App';
import { RichText } from './richText';
import { whenLines } from './when';

/** An event's page for people who don't run it: everything to read, nothing to change. */
export function EventView({ e, go }: { e: View; go: (to: string) => void }) {
  const when = whenLines(e.startAt, e.endAt, e.timezone);
  const live = e.status === 'scheduled' || e.status === 'active';
  const people = (list: ViewPerson[]) => (
    <ul className="people">
      {list.map((p, i) => (
        <li key={i}>
          <span className="grow">
            {p.name} {p.isHost && <span className="badge">HOST</span>} {p.isMe && <span className="muted small">(you)</span>}
            {p.waitingFor && <div className="muted small">waiting for {p.waitingFor}</div>}
          </span>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <button className="link back" onClick={() => go('/calendar')}>
        ← Calendar
      </button>
      <div className="row spread event-head">
        <h1>{e.title}</h1>
        <StatusBadge status={e.status} signupsOpen={e.signupsOpen} />
      </div>

      <div className="grid">
        <div className="col">
          {e.photoUrl && <img className="photo banner" src={e.photoUrl} alt="" />}
          <section className="card">
            <h2>Event details</h2>
            <dl className="details">
              <dt>When</dt>
              <dd>
                <strong className="when-day">{when.day}</strong>
                <div>{when.time}</div>
                {when.ends && <div className="muted">{when.ends}</div>}
                {e.repeat && <div className="muted">Repeats {e.repeat === 'biweekly' ? 'every 2 weeks' : e.repeat}</div>}
              </dd>
              <dt>Where</dt>
              <dd>
                {e.location || <span className="muted">not set</span>}
                {e.mapUrl && (
                  <>
                    {' '}
                    · <a href={e.mapUrl}>Map</a>
                  </>
                )}
              </dd>
              <dt>Host</dt>
              <dd>{e.hostName ?? <span className="muted">nobody yet</span>}</dd>
            </dl>
            {e.about && (
              <div className="about">
                <h3>About</h3>
                <div className="pre">
                  <RichText text={e.about} threadUrl={e.forumUrl} />
                </div>
              </div>
            )}
          </section>
          {live && <SignUp e={e} />}
        </div>

        <div className="col side">
          <section className="card">
            <h2>
              Going ({e.going.length}
              {e.cap != null && `/${e.cap}`})
            </h2>
            {e.going.length ? people(e.going) : <p className="muted">Nobody yet.</p>}
            {e.maybe.length > 0 && (
              <>
                <h3>Maybe ({e.maybe.length})</h3>
                {people(e.maybe)}
              </>
            )}
            {e.waitlist.length > 0 && (
              <>
                <h3>Waitlist ({e.waitlist.length})</h3>
                {people(e.waitlist)}
              </>
            )}
          </section>
          {e.roles.length > 0 && (
            <section className="card">
              <h2>Roles</h2>
              <ul className="people">
                {e.roles.map((r) => (
                  <li key={r.name}>
                    <span className="grow">
                      <strong>{r.name}</strong> {r.people.length}
                      {r.cap != null && `/${r.cap}`}
                      <div className="muted small">{r.people.join(', ') || 'Nobody yet'}</div>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

/** Where this person stands, and the way into Discord, which is where signing up happens. */
function SignUp({ e }: { e: View }) {
  const full = e.cap != null && e.going.length >= e.cap;
  const status = {
    going: 'You’re going.',
    maybe: 'You’re a maybe.',
    waitlist: 'You’re on the waitlist.',
  };
  const how = e.forumUrl ? 'Open the event thread in Discord and press Join.' : 'Open the event in Discord and mark yourself Interested.';
  return (
    <section className="card">
      <h2>{e.mine ? status[e.mine] : e.signupsOpen ? 'Want to come?' : 'Signups are closed'}</h2>
      {e.mine ? (
        <p className="muted">To change it, open the event in Discord.</p>
      ) : (
        e.signupsOpen && (
          <p className="muted">
            {how}
            {full && ' It’s full right now, so you’d go on the waitlist.'}
          </p>
        )
      )}
      {!e.mine && e.onlyRoles.length > 0 && <p className="muted">🔒 Only {e.onlyRoles.map((r) => `@${r}`).join(', ')} can sign up.</p>}
      <div className="row">
        <a className="button primary" href={e.forumUrl ?? e.discordUrl} target="_blank" rel="noreferrer">
          {e.forumUrl ? 'Open event thread' : 'Open in Discord'}
        </a>
        {e.potluckUrl && (
          <a className="button" href={e.potluckUrl} target="_blank" rel="noreferrer">
            🍲 Potluck sheet
          </a>
        )}
      </div>
    </section>
  );
}
