import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, type Detail, type Person, type SendReport } from './api';
import { shrinkPhoto } from './photo';
import { StatusBadge } from './App';
import { RichText } from './richText';
import { useDismiss } from './useDismiss';
import { whenLines } from './when';

type Run = <T>(fn: () => Promise<T>, done?: (r: T) => string | void) => Promise<void>;

export function EventPage({ id, go }: { id: number; go: (to: string) => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.event(id).then(setD).catch((e: ApiError) => setError(e.message));
  }, [id]);

  /** Runs a change; if it returns a fresh Detail, show it. */
  const run: Run = async (fn, done) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await fn();
      if (r && typeof r === 'object' && 'event' in (r as object)) setD(r as unknown as Detail);
      const msg = done?.(r);
      if (msg) setNotice(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!d) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  const e = d.event;
  const live = e.status === 'scheduled' || e.status === 'active';

  return (
    <div className={busy ? 'busy' : ''}>
      <button className="link back" onClick={() => go('/events')}>
        ← {d.me.isMod ? 'All events' : 'My events'}
      </button>
      <div className="row spread event-head">
        <h1>{e.title}</h1>
        <StatusBadge status={e.status} signupsOpen={e.signupsOpen} />
      </div>
      <p className="muted">
        {e.host ? `Hosted by ${e.host.name}` : 'No host yet'} · <a href={e.discordUrl}>Discord event</a>
        {e.forumUrl && (
          <>
            {' '}
            · <a href={e.forumUrl}>Event thread</a>
          </>
        )}
      </p>
      <Toast error={error} notice={notice} close={() => (setError(''), setNotice(''))} />

      <div className="grid">
        <div className="col">
          <Banner d={d} run={run} live={live} />
          <Details d={d} run={run} live={live} />
          {live && e.repeat && e.dates.length > 0 && <Dates d={d} run={run} />}
          <Roster d={d} run={run} live={live} />
          {e.rolesEnabled && <Roles d={d} run={run} live={live} />}
          <MessagePeople d={d} run={run} />
        </div>
        <div className="col side">
          <Settings d={d} run={run} live={live} />
          <Log d={d} />
        </div>
      </div>
    </div>
  );
}

/** What just happened, pinned to the bottom of the screen so it's seen wherever the page is scrolled. */
function Toast({ error, notice, close }: { error: string; notice: string; close: () => void }) {
  useEffect(() => {
    if (!notice || error) return; // problems stay until they're closed
    const t = setTimeout(close, 6000);
    return () => clearTimeout(t);
  }, [error, notice]);
  return (
    <div className="toast-spot" role="status">
      {(error || notice) && (
        <div className={`toast ${error ? 'bad' : ''}`}>
          <span className="grow">{error || notice}</span>
          <button className="link" onClick={close} aria-label="Close">
            ✕
          </button>
        </div>
      )}
    </div>
  );
}

function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="card">
      <div className="row spread card-head">
        <h2>{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------ photo

/** The photo, with one Edit button on it. Tapping the photo opens the same choices. */
function Banner({ d, run, live }: { d: Detail; run: Run; live: boolean }) {
  const e = d.event;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(open, () => setOpen(false), box, button);
  if (!e.photoUrl) return null;
  if (!live) return <img className="photo banner" src={e.photoUrl} alt="" />;
  return (
    <div className="banner" ref={box}>
      <img className="photo tappable" src={e.photoUrl} alt="" onClick={() => setOpen(!open)} />
      <button ref={button} className="banner-edit" aria-label="Edit photo" aria-expanded={open} onClick={() => setOpen(!open)}>
        ✏️<span className="banner-edit-text"> Edit photo</span>
      </button>
      {open && (
        <div className="menu">
          <PhotoButton id={e.id} run={run} label="Change photo" onPicked={() => setOpen(false)} />
          <button
            className="danger-quiet"
            onClick={() => {
              setOpen(false);
              void run(() => api.removePhoto(e.id), () => 'Photo deleted.');
            }}
          >
            🗑️ Delete photo
          </button>
        </div>
      )}
    </div>
  );
}

/** Picks a photo for the event: it becomes the Discord event's cover image, also shown in the bot's posts. */
function PhotoButton({ id, run, label, onPicked }: { id: number; run: Run; label: string; onPicked?: () => void }) {
  return (
    <label className="button">
      📷 {label}
      <input
        type="file"
        accept="image/*"
        className="hidden-file"
        onChange={(x) => {
          const file = x.target.files?.[0];
          x.target.value = ''; // so picking the same file again still counts
          if (!file) return;
          onPicked?.();
          void run(async () => api.setPhoto(id, await shrinkPhoto(file)), () => 'Photo saved. Discord shows it too.');
        }}
      />
    </label>
  );
}

// ------------------------------------------------------------------ details

function Details({ d, run, live }: { d: Detail; run: Run; live: boolean }) {
  const e = d.event;
  const [editing, setEditing] = useState(false);
  const [pickingHost, setPickingHost] = useState(false);
  const [f, setF] = useState(() => formFrom(d));
  useEffect(() => setF(formFrom(d)), [d]);

  if (editing) {
    return (
      <Section title="Event details">
        <form
          className="form"
          onSubmit={(ev) => {
            ev.preventDefault();
            void run(
              () =>
                api.edit(e.id, {
                  title: f.title,
                  description: f.description,
                  location: f.location,
                  when: f.when,
                  ends: f.ends,
                  cap: f.cap === '' ? null : Number(f.cap),
                  repeat: e.discordRepeats ? e.repeat : f.repeat || null,
                }),
              () => {
                setEditing(false);
                return 'Saved. The Discord event is updated too.';
              },
            );
          }}
        >
          <label>
            Title
            <input value={f.title} maxLength={100} required onChange={(x) => setF({ ...f, title: x.target.value })} />
          </label>
          <label>
            When <span className="muted">({e.timezone.replace('_', ' ')})</span>
            <input
              type="datetime-local"
              value={f.when}
              required
              onChange={(x) => {
                // Moving the start moves the end with it, keeping the length.
                const shift = Date.parse(x.target.value) - Date.parse(f.when);
                const ends = Number.isFinite(shift) ? toLocalInput(Date.parse(f.ends) + shift) : f.ends;
                setF({ ...f, when: x.target.value, ends });
              }}
            />
          </label>
          <label>
            Ends <span className="muted">(new events last 3 hours unless you change it)</span>
            <input type="datetime-local" value={f.ends} min={f.when} required onChange={(x) => setF({ ...f, ends: x.target.value })} />
          </label>
          <label>
            Where
            <input value={f.location} maxLength={100} onChange={(x) => setF({ ...f, location: x.target.value })} />
          </label>
          <label>
            RSVP limit{' '}
            <span className="muted">
              {e.rolesSetCap ? '(roles are on, so the role limits set the total)' : '(max people Going, empty = no limit)'}
            </span>
            <input type="number" min={1} value={f.cap} disabled={e.rolesSetCap} onChange={(x) => setF({ ...f, cap: x.target.value })} />
          </label>
          <label>
            Repeats
            <select value={f.repeat} disabled={e.discordRepeats} onChange={(x) => setF({ ...f, repeat: x.target.value })}>
              <option value="">does not repeat</option>
              <option value="weekly">weekly</option>
              <option value="biweekly">every 2 weeks</option>
              <option value="monthly">monthly</option>
            </select>
            {e.discordRepeats && <span className="muted small">Set by the Discord event’s own repeat option.</span>}
          </label>
          <label>
            About
            <textarea rows={4} maxLength={1000} value={f.description} onChange={(x) => setF({ ...f, description: x.target.value })} />
          </label>
          <div className="row">
            <button className="primary" type="submit">
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)}>
              Never mind
            </button>
          </div>
        </form>
      </Section>
    );
  }

  const when = whenLines(e.startAt, e.endAt, e.timezone);
  return (
    <Section
      title="Event details"
      right={
        live && (
          <button className="link" onClick={() => setEditing(true)}>
            ✏️ Edit
          </button>
        )
      }
    >
      <dl className="details">
        <dt>When</dt>
        <dd>
          <strong className="when-day">{when.day}</strong>
          <div>{when.time}</div>
          {when.ends && <div className="muted">{when.ends}</div>}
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
        <dd>
          {e.host ? e.host.name : <span className="muted">nobody yet</span>}
          {live && d.me.isMod && (
            <>
              {' '}
              ·{' '}
              <button className="link" onClick={() => setPickingHost(!pickingHost)}>
                {pickingHost ? 'Never mind' : e.host ? 'Change' : 'Set host'}
              </button>
            </>
          )}
          {live && pickingHost && (
            <MemberSearch
              action="Make host"
              onPick={(m) => {
                setPickingHost(false);
                void run(() => api.setHost(e.id, m.id), () => `${m.name} is the host now.`);
              }}
            />
          )}
        </dd>
        <dt>RSVP limit</dt>
        <dd>
          {e.effectiveCap ?? 'No limit'}
          {e.rolesSetCap && <span className="muted small"> · set by the roles</span>}
        </dd>
        <dt>Repeats</dt>
        <dd>{e.repeat ?? 'does not repeat'}</dd>
      </dl>
      <div className="about">
        <h3>About</h3>
        {e.about ? (
          <div className="pre">
            <RichText text={e.about} threadUrl={e.forumUrl} />
          </div>
        ) : (
          <p className="muted">nothing yet</p>
        )}
      </div>
      {live && !e.photoUrl && (
        <div className="add-photo">
          <PhotoButton id={e.id} run={run} label="Add photo" />
          <span className="muted small">Shows on the Discord event, #events, #new-events and the event thread. Wide ones look best.</span>
        </div>
      )}
    </Section>
  );
}

/** "2027-07-11T20:00" in the browser's clock, for shifting a datetime-local value. */
function toLocalInput(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formFrom(d: Detail) {
  return {
    title: d.event.title,
    when: d.event.whenInput,
    ends: d.event.endsInput,
    location: d.event.location,
    cap: d.event.cap == null ? '' : String(d.event.cap),
    repeat: d.event.repeat ?? '',
    description: d.event.description,
  };
}

// ------------------------------------------------------------------ repeating dates

function Dates({ d, run }: { d: Detail; run: Run }) {
  const e = d.event;
  return (
    <Section title="Coming dates">
      <p className="muted small">
        Skip a date and nobody gets reminders for it. Skipping the next one moves the event to the date after, and
        everyone stays signed up.
      </p>
      <ul className="dates">
        {e.dates.map((x, i) => (
          <li key={x.date} className={x.skipped ? 'skipped' : ''}>
            <span>
              {x.skipped ? <s>{x.label}</s> : x.label}
              {x.skipped ? <span className="muted small"> · skipped</span> : i === e.dates.findIndex((y) => !y.skipped) ? <span className="muted small"> · next</span> : null}
            </span>
            <button
              className="link"
              onClick={() =>
                run(
                  () => api.skip(e.id, x.date, !x.skipped),
                  () => (x.skipped ? `Brought back ${x.label}.` : `Skipped ${x.label}.`),
                )
              }
            >
              {x.skipped ? 'Bring back' : 'Skip'}
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

// ------------------------------------------------------------------ role gate

type ServerRole = { id: string; name: string; color: string | null };

/** Who can sign up: everyone, or only people with one of the picked roles (host and mods always can). */
function Gate({ d, run }: { d: Detail; run: Run }) {
  const e = d.event;
  const [roles, setRoles] = useState<ServerRole[] | null>(null);
  useEffect(() => {
    api.roles().then(setRoles).catch(() => setRoles([]));
  }, []);
  const picked = e.allowedRoles.map((r) => r.id);
  const save = (ids: string[]) => run(() => api.gate(e.id, ids), () => (ids.length ? 'Saved who can sign up.' : 'Anyone can sign up now.'));
  const left = (roles ?? []).filter((r) => !picked.includes(r.id));
  return (
    <div className="toggle-row gate">
      <div>
        <div>Who can sign up</div>
        <div className="muted small">
          {picked.length
            ? 'Only people with one of these roles. The host and mods always can, and anyone already signed up stays.'
            : 'Everyone in the server. Pick roles to limit it.'}
        </div>
        <div className="chips">
          {e.allowedRoles.map((r) => (
            <span key={r.id} className="role-chip" style={r.color ? { borderColor: r.color, color: r.color } : undefined}>
              @{r.name}
              <button className="link" aria-label={`Remove ${r.name}`} onClick={() => save(picked.filter((id) => id !== r.id))}>
                ✕
              </button>
            </span>
          ))}
          {!picked.length && <span className="role-chip everyone">Everyone</span>}
        </div>
        {left.length > 0 && picked.length < 10 && (
          <select value="" onChange={(x) => x.target.value && save([...picked, x.target.value])}>
            <option value="">+ Only people with role…</option>
            {left.map((r) => (
              <option key={r.id} value={r.id}>
                @{r.name}
              </option>
            ))}
          </select>
        )}
        {picked.length > 0 && (
          <button className="link small" onClick={() => save([])}>
            Let everyone sign up
          </button>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ settings

function Settings({ d, run, live }: { d: Detail; run: Run; live: boolean }) {
  const e = d.event;
  const [confirmRolesOff, setConfirmRolesOff] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelMsg, setCancelMsg] = useState('');
  const set = (body: Parameters<typeof api.settings>[1]) => run(() => api.settings(e.id, body));

  return (
    <Section title="Settings">
      <Toggle label="Signups" on={e.signupsOpen} onText="Open" offText="Closed" disabled={!live} onChange={(v) => set({ signupsOpen: v })} />
      <Toggle
        label="Tell me who joins and leaves"
        hint="DMs the host when someone signs up or drops."
        on={e.notifyHost}
        onText="By DM"
        offText="Off"
        onChange={(v) => set({ notifyHost: v })}
      />
      <Toggle
        label="Roles to sign up to"
        hint="Jobs like setup or teardown, picked from the event’s Details card."
        on={e.rolesEnabled}
        onChange={(v) => (v ? set({ rolesEnabled: true }) : setConfirmRolesOff(true))}
      />
      <Toggle
        label="Potluck sheet"
        hint={
          e.potluckReady
            ? 'A Google Sheet anyone can edit for who brings what, pinned in the forum post. Everyone Going gets one reminder the day before.'
            : 'Needs the Google setup first (README → Potluck sheets).'
        }
        on={e.potluckEnabled}
        disabled={!e.potluckReady && !e.potluckEnabled}
        onChange={(v) => set({ potluckEnabled: v })}
      />
      {e.potluckEnabled && e.potluckUrl && (
        <p className="small">
          <a href={e.potluckUrl} target="_blank" rel="noreferrer">
            Open the potluck sheet ↗
          </a>
        </p>
      )}
      <Gate d={d} run={run} />
      {live && (
        <div className="toggle-row">
          <div className="grow">
            <div>Cancel this event</div>
            <div className="muted small">Asks you to confirm first. Everyone signed up gets tagged in the forum post.</div>
          </div>
          <button className="danger-quiet" onClick={() => setCancelling(true)}>
            Cancel event
          </button>
        </div>
      )}

      {confirmRolesOff && (
        <Dialog
          text="Take the roles off the event? The roles and who took them are kept, and come back if you turn them on again."
          onCancel={() => setConfirmRolesOff(false)}
          onOk={() => {
            setConfirmRolesOff(false);
            void set({ rolesEnabled: false });
          }}
        />
      )}
      {cancelling && (
        <Dialog
          text={`Cancel ${e.title}? Everyone signed up gets tagged in the forum post.`}
          okText="Cancel the event"
          danger
          onCancel={() => setCancelling(false)}
          onOk={() => {
            setCancelling(false);
            void run(
              () => api.cancel(e.id, cancelMsg),
              (r) => (r.report ? `Cancelled. Posted in the forum, tagging ${r.report.tagged} people.` : 'Cancelled.'),
            );
          }}
        >
          <textarea rows={3} placeholder="Message (optional)" maxLength={1500} value={cancelMsg} onChange={(x) => setCancelMsg(x.target.value)} />
        </Dialog>
      )}
    </Section>
  );
}

function Toggle(p: { label: string; hint?: string; on: boolean; onText?: string; offText?: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="toggle-row">
      <div className="grow">
        <div>{p.label}</div>
        {p.hint && <div className="muted small">{p.hint}</div>}
      </div>
      <button className={`switch ${p.on ? 'on' : ''}`} disabled={p.disabled} onClick={() => p.onChange(!p.on)} aria-pressed={p.on}>
        {p.on ? (p.onText ?? 'On') : (p.offText ?? 'Off')}
      </button>
    </div>
  );
}

function Dialog(p: { text: string; okText?: string; danger?: boolean; children?: ReactNode; onOk: () => void; onCancel: () => void }) {
  return (
    <div className="overlay" onClick={p.onCancel}>
      <div className="card dialog" onClick={(e) => e.stopPropagation()}>
        <p>{p.text}</p>
        {p.children}
        <div className="row end">
          <button onClick={p.onCancel}>Never mind</button>
          <button className={p.danger ? 'danger' : 'primary'} onClick={p.onOk}>
            {p.okText ?? 'Go ahead'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ roster

function Roster({ d, run, live }: { d: Detail; run: Run; live: boolean }) {
  const e = d.event;
  const [sort, setSort] = useState<'order' | 'az'>('order');
  const sorted = (list: Person[]) =>
    sort === 'az' ? [...list].sort((a, b) => Number(b.isHost) - Number(a.isHost) || a.name.localeCompare(b.name)) : list;
  const remove = (p: Person) => run(() => api.removePerson(e.id, p.userId), () => `${p.name} is off the list.`);
  const [renaming, setRenaming] = useState<Person | null>(null);
  const [asking, setAsking] = useState(false);
  const [lettingIn, setLettingIn] = useState<Person | null>(null);
  const going = d.roster.going.length;
  const letIn = (p: Person) => run(() => api.letIn(e.id, p.userId), () => `${p.name} is Going now.`);
  const askConfirm = () => {
    setAsking(false);
    let tagged = 0;
    void run(
      async () => {
        const r = await api.askConfirm(e.id);
        tagged = r.report.tagged;
        return r.detail;
      },
      () => `Asked ${tagged} ${tagged === 1 ? 'person' : 'people'} to react 👍 or ❤️ in the forum post.`,
    );
  };
  const c = d.confirm;
  const [newName, setNewName] = useState('');

  const list = (people: Person[], empty: string, waiting = false) =>
    people.length === 0 ? (
      <p className="muted">{empty}</p>
    ) : (
      <ul className={`people ${waiting ? 'waiting' : ''}`}>
        {sorted(people).map((p) => (
          <li key={p.userId}>
            <span className="grow">
              {p.confirmed && !p.isHost && <span title="Confirmed they're still coming">✅ </span>}
              {p.name} {p.isHost && <span className="badge">HOST</span>}
              {waiting && p.waitingFor && <div className="muted small">waiting for {p.waitingFor}</div>}
              {d.me.isAdmin && p.name !== p.serverName && <div className="muted small">server name: {p.serverName}</div>}
            </span>
            {waiting && live && (
              <button className="small move-up" onClick={() => (p.waitingFor || (e.effectiveCap != null && going >= e.effectiveCap) ? setLettingIn(p) : void letIn(p))}>
                Move to Going
              </button>
            )}
            {d.me.isAdmin && (
              <button
                className="link small"
                onClick={() => {
                  setRenaming(p);
                  setNewName(p.name === p.serverName ? '' : p.name);
                }}
              >
                rename
              </button>
            )}
            {!p.isHost && (
              <button className="link small" onClick={() => remove(p)}>
                remove
              </button>
            )}
          </li>
        ))}
      </ul>
    );

  return (
    <Section
      title={`Going (${d.roster.going.length}${e.effectiveCap != null ? `/${e.effectiveCap}` : ''})`}
      right={
        <div className="tabs small">
          <button className={sort === 'order' ? 'active' : ''} onClick={() => setSort('order')}>
            Signup order
          </button>
          <button className={sort === 'az' ? 'active' : ''} onClick={() => setSort('az')}>
            A to Z
          </button>
        </div>
      }
    >
      {list(d.roster.going, 'Nobody yet.')}
      <div className="row spread confirm-row">
        <span className="muted small">
          {c
            ? c.readable
              ? `✅ ${c.count} of ${c.of} confirmed · asked ${new Date(c.askedAt).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
              : 'Asked to confirm, but the reactions couldn’t be read right now.'
            : 'Check who’s still coming: they get pinged and react 👍 or ❤️.'}
        </span>
        <span className="row">
          {c && (
            <button className="link small" onClick={() => void run(() => api.event(e.id))}>
              Refresh
            </button>
          )}
          <button disabled={d.roster.going.every((p) => p.isHost)} onClick={() => setAsking(true)}>
            🙋 {c ? 'Ask again' : 'Ask Going to confirm'}
          </button>
        </span>
      </div>
      {asking && (
        <Dialog
          text={`Ping everyone Going in the forum post and ask them to react 👍 or ❤️ to confirm they're still coming?${c ? ' This replaces the last request, so people who already reacted there will need to react again.' : ''} Nobody gets removed automatically.`}
          okText="Ping them"
          onCancel={() => setAsking(false)}
          onOk={askConfirm}
        />
      )}
      <h3>Waitlist ({d.roster.waitlist.length})</h3>
      {list(d.roster.waitlist, 'Nobody waiting.', true)}
      {lettingIn && (
        <Dialog
          text={
            lettingIn.waitingFor
              ? overLimitText(lettingIn.name, d.roles.find((r) => r.name === lettingIn.waitingFor))
              : `Move ${lettingIn.name} to Going? The event is full (${going}/${e.effectiveCap}), so this makes it ${going + 1}/${e.effectiveCap}. The limit stays the same, and ${lettingIn.name} gets a DM saying they're in.`
          }
          okText="Move to Going"
          onCancel={() => setLettingIn(null)}
          onOk={() => {
            setLettingIn(null);
            void letIn(lettingIn);
          }}
        />
      )}
      <h3>Maybe ({d.roster.maybe.length})</h3>
      {list(d.roster.maybe, 'Nobody.')}
      <AddPerson d={d} run={run} />
      {renaming && (
        <Dialog
          text={`What name should show for ${renaming.serverName} in every event list? Only admins can do this, and it's logged.`}
          okText="Save"
          onCancel={() => setRenaming(null)}
          onOk={() => {
            const p = renaming;
            setRenaming(null);
            void run(() => api.setName(e.id, p.userId, newName.trim() || null), () => 'Name updated.');
          }}
        >
          <input value={newName} maxLength={32} placeholder="Leave empty for their server name" onChange={(x) => setNewName(x.target.value)} />
        </Dialog>
      )}
    </Section>
  );
}

function AddPerson({ d, run }: { d: Detail; run: Run }) {
  return (
    <div className="add-person">
      <h3>Add or invite someone</h3>
      <MemberSearch
        action="Add"
        onPick={(m) => void run(() => api.addPerson(d.event.id, m.id), (r) => `${m.name}: ${r.outcome === 'already' ? 'already on the list' : r.outcome}.`)}
      />
    </div>
  );
}

type FoundMember = { id: string; name: string; avatarUrl: string | null };

/** Search the server by name; each result gets a button with the `action` label. */
function MemberSearch({ action, onPick }: { action: string; onPick: (m: FoundMember) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<FoundMember[]>([]);
  useEffect(() => {
    if (q.trim().length < 2) return setFound([]);
    const t = setTimeout(() => api.members(q).then(setFound).catch(() => setFound([])), 250);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <>
      <input placeholder="Search the server by name" value={q} onChange={(x) => setQ(x.target.value)} />
      {found.length > 0 && (
        <ul className="people">
          {found.map((m) => (
            <li key={m.id}>
              {m.avatarUrl && <img className="avatar" src={m.avatarUrl} alt="" />}
              <span className="grow">{m.name}</span>
              <button
                className="small"
                onClick={() => {
                  setQ('');
                  onPick(m);
                }}
              >
                {action}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ------------------------------------------------------------------ roles

type Role = Detail['roles'][number];

function overLimitText(who: string, r: Role | undefined) {
  if (!r) return `Move ${who} up from the waitlist?`;
  return `Move ${who} to ${r.name}? ${r.name} is full (${r.people.length}/${r.cap}), so this makes it ${r.people.length + 1}/${r.cap}. The limit stays the same, and ${who} gets a DM saying they're in.`;
}

function Roles({ d, run, live }: { d: Detail; run: Run; live: boolean }) {
  const e = d.event;
  const [lettingIn, setLettingIn] = useState<{ role: Role; userId: string; name: string } | null>(null);
  const [name, setName] = useState('');
  const [cap, setCap] = useState('');
  const counting = d.roles.filter((r) => r.countsTowardGoing);
  return (
    <Section title="Roles">
      {d.roles.length === 0 && (
        <p className="muted">
          No roles yet. Add what people come as, like “Player” (limit 8) and “Audience” (limit 10), or jobs like “Setup (6:00)”.
        </p>
      )}
      {counting.length > 0 && (
        <p className="muted small">
          People pick one role when they join (in the Join reply or the event thread).{' '}
          {e.effectiveCap != null
            ? `The roles add up to ${e.effectiveCap} spots, so that’s the event’s total.`
            : 'A role has no limit, so the event has no total limit.'}{' '}
          Each full role has its own waitlist. People can have another role while they wait, and they move up by themselves.{' '}
          “Separate from Going” roles are extra jobs people can take on top.
        </p>
      )}
      <ul className="roles">
        {d.roles.map((r) => (
          <li key={r.id}>
            <div className="row spread">
              <strong>{r.name}</strong>
              <span className="muted">
                {r.people.length}
                {r.cap != null && `/${r.cap}`} taken
              </span>
            </div>
            <div className="muted small">{r.people.join(', ') || 'Nobody yet.'}</div>
            {r.waiting.length > 0 && (
              <div className="role-waitlist">
                <strong className="small">
                  {r.name} waitlist ({r.waiting.length})
                </strong>
                <ul className="people waiting">
                  {r.waiting.map((w, n) => (
                    <li key={w.userId}>
                      <span className="grow">
                        {n + 1}. {w.name}
                      </span>
                      {live && (
                        <button className="small move-up" onClick={() => setLettingIn({ role: r, ...w })}>
                          Move to {r.name}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="row">
              <select
                value={r.countsTowardGoing ? 'yes' : 'no'}
                onChange={(x) => run(() => api.editRole(e.id, r.id, { countsTowardGoing: x.target.value === 'yes' }))}
              >
                <option value="yes">Counts toward Going</option>
                <option value="no">Separate from Going</option>
              </select>
              <input
                className="narrow"
                type="number"
                min={1}
                placeholder="no limit"
                key={`${r.id}-${r.cap}`}
                defaultValue={r.cap ?? ''}
                onBlur={(x) => {
                  const v = x.target.value === '' ? null : Number(x.target.value);
                  if (v !== r.cap) void run(() => api.editRole(e.id, r.id, { cap: v }));
                }}
              />
              <button className="link small" onClick={() => run(() => api.deleteRole(e.id, r.id))}>
                delete
              </button>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="row"
        onSubmit={(x) => {
          x.preventDefault();
          void run(
            () => api.addRole(e.id, { name, cap: cap === '' ? null : Number(cap), countsTowardGoing: true }),
            () => {
              setName('');
              setCap('');
            },
          );
        }}
      >
        <input className="grow" placeholder="New role, e.g. Setup (6:00)" maxLength={80} value={name} onChange={(x) => setName(x.target.value)} required />
        <input className="narrow" type="number" min={1} placeholder="limit (empty = none)" value={cap} onChange={(x) => setCap(x.target.value)} />
        <button type="submit">Add</button>
      </form>
      {lettingIn && (
        <Dialog
          text={overLimitText(lettingIn.name, lettingIn.role)}
          okText={`Move to ${lettingIn.role.name}`}
          onCancel={() => setLettingIn(null)}
          onOk={() => {
            const { role, userId, name: who } = lettingIn;
            setLettingIn(null);
            void run(() => api.letIn(e.id, userId, role.id), () => `${who} is ${role.name} now.`);
          }}
        />
      )}
    </Section>
  );
}

// ------------------------------------------------------------------ message people

function MessagePeople({ d, run }: { d: Detail; run: Run }) {
  const e = d.event;
  const [tab, setTab] = useState<'message' | 'poll'>('message');
  const [maybe, setMaybe] = useState(false);
  const [how, setHow] = useState<'forum' | 'dm'>(e.forumUrl ? 'forum' : 'dm');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [question, setQuestion] = useState('');
  const [answers, setAnswers] = useState(['', '', '']);
  const [hours, setHours] = useState(24);
  const [multi, setMulti] = useState(false);
  const who = maybe ? 'going+maybe' : 'going';
  const count = d.roster.going.length + (maybe ? d.roster.maybe.length : 0);
  // A forum post still makes sense with nobody to tag; DMs need someone to go to.
  const nobody = how === 'dm' && count === 0;
  const done = (r: { report: SendReport }) =>
    `Sent ${r.report.where === 'DMs' ? `as DMs to ${r.report.tagged - r.report.failed} people` : `in the forum post, tagging ${r.report.tagged} people`}${
      r.report.failed ? ` (${r.report.failed} have DMs turned off)` : ''
    }.`;

  const audience = (
    <div className="audience">
      <div className="to">
        To: <strong>Going</strong>{' '}
        <label className="inline">
          <input type="checkbox" checked={maybe} onChange={(x) => setMaybe(x.target.checked)} /> add Maybe
        </label>{' '}
        <span className="muted">({count} {count === 1 ? 'person' : 'people'})</span>
      </div>
      {count === 0 && (
        <p className="muted small">
          {how === 'dm'
            ? 'Nobody is signed up yet, so there’s no one to DM. Send it in the forum post instead.'
            : 'Nobody is signed up yet, so it’ll post in the forum without tagging anyone.'}
        </p>
      )}
      <div className="how">
        How:
        <label className="inline">
          <input type="radio" disabled={!e.forumUrl} checked={how === 'forum'} onChange={() => setHow('forum')} /> in the forum post, with pings
        </label>
        <label className="inline">
          <input type="radio" checked={how === 'dm'} onChange={() => setHow('dm')} /> a private DM to each person
        </label>
      </div>
    </div>
  );

  return (
    <Section
      title="Message people"
      right={
        <div className="tabs small">
          <button className={tab === 'message' ? 'active' : ''} onClick={() => setTab('message')}>
            Message
          </button>
          <button className={tab === 'poll' ? 'active' : ''} onClick={() => setTab('poll')}>
            Poll
          </button>
        </div>
      }
    >
      {tab === 'message' ? (
        <form
          className="form"
          onSubmit={(x) => {
            x.preventDefault();
            const form = new FormData();
            form.set('text', text);
            form.set('who', who);
            form.set('how', how);
            for (const f of files) form.append('images', f, f.name);
            void run(
              () => api.message(e.id, form),
              (r) => {
                setText('');
                setFiles([]);
                return done(r);
              },
            );
          }}
        >
          <textarea rows={4} maxLength={d.limits.messageText} value={text} onChange={(x) => setText(x.target.value)} placeholder="What do you want to tell them?" required />
          <div className="muted small right">
            {text.length}/{d.limits.messageText}
          </div>
          <Attachments files={files} setFiles={setFiles} limits={d.limits} />
          {audience}
          <button className="primary" type="submit" disabled={nobody || totalSize(files) > d.limits.imageBytes}>
            Send
          </button>
        </form>
      ) : (
        <form
          className="form"
          onSubmit={(x) => {
            x.preventDefault();
            void run(
              () => api.poll(e.id, { question, answers: answers.filter((a) => a.trim()), hours, multi, who, how }),
              (r) => {
                setQuestion('');
                setAnswers(['', '', '']);
                return done(r);
              },
            );
          }}
        >
          <label>
            What do you want to ask?
            <input value={question} maxLength={300} onChange={(x) => setQuestion(x.target.value)} required />
          </label>
          {answers.map((a, i) => (
            <input
              key={i}
              placeholder={`Answer ${i + 1}`}
              maxLength={d.limits.pollAnswerText}
              value={a}
              onChange={(x) => setAnswers(answers.map((v, j) => (j === i ? x.target.value : v)))}
            />
          ))}
          {answers.length < d.limits.pollAnswers && (
            <button type="button" className="link" onClick={() => setAnswers([...answers, ''])}>
              + Another answer
            </button>
          )}
          <div className="row">
            <label className="inline">
              Open for{' '}
              <input className="narrow" type="number" min={1} max={d.limits.pollMaxHours} value={hours} onChange={(x) => setHours(Number(x.target.value))} /> hours
            </label>
            <label className="inline">
              <input type="checkbox" checked={multi} onChange={(x) => setMulti(x.target.checked)} /> More than one answer
            </label>
          </div>
          {audience}
          <p className="muted small">Discord counts the votes.</p>
          <button className="primary" type="submit" disabled={nobody}>
            Send poll
          </button>
        </form>
      )}
    </Section>
  );
}

const totalSize = (files: File[]) => files.reduce((n, f) => n + f.size, 0);

/** Pictures for a message: a normal-looking button, then what was picked with a way to take each one off. */
function Attachments({ files, setFiles, limits }: { files: File[]; setFiles: (f: File[]) => void; limits: Detail['limits'] }) {
  const [left, setLeft] = useState(0);
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  const total = totalSize(files);
  const full = files.length >= limits.images;
  return (
    <div className="attachments">
      <div className="row">
        <label className={`button ${full ? 'off' : ''}`}>
          📎 Add images
          <input
            type="file"
            accept="image/jpeg,image/png,image/gif,image/webp"
            multiple
            disabled={full}
            className="hidden-file"
            onChange={(x) => {
              const all = [...files, ...Array.from(x.target.files ?? [])];
              x.target.value = ''; // so an image that was taken off can be picked again
              setFiles(all.slice(0, limits.images));
              setLeft(Math.max(0, all.length - limits.images));
            }}
          />
        </label>
        <span className="muted small grow">Up to {limits.images}, 8 MB total. JPEG, PNG, GIF or WebP.</span>
      </div>
      {files.length > 0 && (
        <ul className="people">
          {files.map((f, i) => (
            <li key={`${i}-${f.name}`}>
              <span className="file-name">{f.name}</span>
              <span className="file-size muted small nowrap">{mb(f.size)} MB</span>
              <button
                type="button"
                className="link small"
                aria-label={`Remove ${f.name}`}
                onClick={() => {
                  setFiles(files.filter((_, j) => j !== i));
                  setLeft(0);
                }}
              >
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {left > 0 && files.length > 0 && (
        <p className="error small">
          Only {limits.images} fit in one message, so {left} {left === 1 ? 'was' : 'were'} left out.
        </p>
      )}
      {total > limits.imageBytes && <p className="error small">These add up to {mb(total)} MB. Remove some to get to 8 MB or less.</p>}
    </div>
  );
}

// ------------------------------------------------------------------ log

function Log({ d }: { d: Detail }) {
  return (
    <details className="card log">
      <summary>
        <h2>Log ({d.log.length})</h2>
        <span className="muted small">Who joined, left or changed something</span>
      </summary>
      <ul className="people">
        {d.log.map((l, i) => (
          <li key={i}>
            <div>
              <strong>{l.who}</strong> {l.action} <span className="muted">({l.via})</span>
              <div className="muted small">
                {new Date(l.at).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}
