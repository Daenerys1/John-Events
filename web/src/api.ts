export interface Me {
  id: string;
  name: string;
  avatarUrl: string | null;
  isMod: boolean;
  isAdmin: boolean;
}

export interface EventSummary {
  id: number;
  title: string;
  photoUrl: string | null;
  startAt: number;
  when: string;
  location: string;
  status: string;
  signupsOpen: boolean;
  repeat: string | null;
  going: number;
  cap: number | null;
  /** Empty when nobody hosts it yet. */
  hostId: string;
}

export interface CalendarEvent {
  id: number;
  key: string;
  title: string;
  description: string;
  location: string;
  photoUrl: string | null;
  startAt: number;
  endAt: number | null;
  projected: boolean;
  skipped: boolean;
  status: string;
  repeat: string | null;
  hostName: string | null;
  going: number | null;
  maybe: number | null;
  cap: number | null;
  mine: 'going' | 'maybe' | 'waitlist' | null;
  canManage: boolean;
  discordUrl: string;
  forumUrl: string | null;
  potluckUrl: string | null;
}

export interface CalendarMonth {
  month: string;
  timezone: string;
  events: CalendarEvent[];
}

export interface ViewPerson {
  name: string;
  isHost: boolean;
  isMe: boolean;
  waitingFor: string | null;
}

/** An event as any member sees it. */
export interface EventView {
  id: number;
  title: string;
  about: string;
  location: string;
  mapUrl: string | null;
  photoUrl: string | null;
  startAt: number;
  endAt: number | null;
  timezone: string;
  status: string;
  signupsOpen: boolean;
  repeat: string | null;
  cap: number | null;
  hostName: string | null;
  onlyRoles: string[];
  going: ViewPerson[];
  maybe: ViewPerson[];
  waitlist: ViewPerson[];
  roles: { name: string; cap: number | null; people: string[] }[];
  potluckUrl: string | null;
  discordUrl: string;
  forumUrl: string | null;
  mine: 'going' | 'maybe' | 'waitlist' | null;
  canManage: boolean;
}

export interface Person {
  userId: string;
  name: string;
  /** Their own server name (differs from name when an admin renamed them). */
  serverName: string;
  isHost: boolean;
  /** Reacted to the latest "still coming?" request; null if none was sent (or Discord couldn't be read). */
  confirmed: boolean | null;
  /** The role they're on the waitlist for, if any. */
  waitingFor: string | null;
  at: number;
  source: string;
}

export interface Detail {
  event: {
    id: number;
    title: string;
    description: string;
    /** The description without the old bot's signup lines, for showing. */
    about: string;
    location: string;
    photoUrl: string | null;
    startAt: number;
    endAt: number | null;
    when: string;
    whenInput: string;
    endsInput: string;
    timezone: string;
    cap: number | null;
    effectiveCap: number | null;
    rolesSetCap: boolean;
    repeat: string | null;
    discordRepeats: boolean;
    allowedRoles: { id: string; name: string; color: string | null }[];
    dates: { date: string; startAt: number; label: string; skipped: boolean }[];
    signupsOpen: boolean;
    status: string;
    notifyHost: boolean;
    rolesEnabled: boolean;
    potluckEnabled: boolean;
    potluckUrl: string | null;
    potluckReady: boolean;
    /** null = nobody yet (a bot made the event). */
    host: { id: string; name: string } | null;
    discordUrl: string;
    forumUrl: string | null;
    mapUrl: string | null;
  };
  roster: { going: Person[]; maybe: Person[]; waitlist: Person[] };
  confirm: { askedAt: number; readable: boolean; count: number; of: number } | null;
  roles: { id: number; name: string; cap: number | null; countsTowardGoing: boolean; people: string[]; waiting: { userId: string; name: string }[] }[];
  log: { at: number; who: string; action: string; via: string }[];
  me: { id: string; isMod: boolean; isAdmin: boolean; isHost: boolean };
  limits: { messageText: number; images: number; imageBytes: number; pollAnswers: number; pollAnswerText: number; pollMaxHours: number };
  warning?: string;
}

export interface SendReport {
  where: string;
  tagged: number;
  failed: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      'x-requested-with': 'john-events',
      ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return data as T;
}

export const api = {
  me: () => call<Me>('GET', '/api/me'),
  logout: () => call('POST', '/auth/logout'),
  events: (past = false) => call<EventSummary[]>('GET', `/api/events${past ? '?past=1' : ''}`),
  calendar: (month?: string) => call<CalendarMonth>('GET', `/api/calendar${month ? `?month=${month}` : ''}`),
  view: (id: number) => call<EventView>('GET', `/api/events/${id}/view`),
  event: (id: number) => call<Detail>('GET', `/api/events/${id}`),
  edit: (id: number, body: { title: string; description: string; location: string; when: string; ends: string; cap: number | null; repeat: string | null }) =>
    call<Detail>('PATCH', `/api/events/${id}`, body),
  settings: (id: number, body: Partial<{ signupsOpen: boolean; notifyHost: boolean; rolesEnabled: boolean; potluckEnabled: boolean }>) =>
    call<Detail>('POST', `/api/events/${id}/settings`, body),
  skip: (id: number, date: string, skip: boolean) => call<Detail>('POST', `/api/events/${id}/skip`, { date, skip }),
  setPhoto: (id: number, photo: Blob) => {
    const form = new FormData();
    form.set('photo', photo, 'photo');
    return call<Detail>('POST', `/api/events/${id}/photo`, form);
  },
  removePhoto: (id: number) => call<Detail>('DELETE', `/api/events/${id}/photo`),
  roles: () => call<{ id: string; name: string; color: string | null }[]>('GET', '/api/roles'),
  gate: (id: number, roleIds: string[]) => call<Detail>('POST', `/api/events/${id}/gate`, { roleIds }),
  feeds: () => call<{ mine: string; all: string }>('GET', '/api/feeds'),
  cancel: (id: number, message: string) => call<Detail & { report: SendReport | null }>('POST', `/api/events/${id}/cancel`, { message }),
  addPerson: (id: number, userId: string) => call<Detail & { outcome: string }>('POST', `/api/events/${id}/people`, { userId }),
  /** From the waitlist to Going, even if that goes over the limit. */
  /** `roleId`: into that role, from its waitlist. */
  letIn: (id: number, userId: string, roleId?: number) =>
    call<Detail>('POST', `/api/events/${id}/people/${userId}/let-in`, roleId == null ? undefined : { roleId }),
  removePerson: (id: number, userId: string) => call<Detail & { outcome: string }>('DELETE', `/api/events/${id}/people/${userId}`),
  members: (q: string) => call<{ id: string; name: string; avatarUrl: string | null }[]>('GET', `/api/members?q=${encodeURIComponent(q)}`),
  message: (id: number, form: FormData) => call<{ report: SendReport }>('POST', `/api/events/${id}/message`, form),
  poll: (id: number, body: { question: string; answers: string[]; hours: number; multi: boolean; who: string; how: string }) =>
    call<{ report: SendReport }>('POST', `/api/events/${id}/poll`, body),
  addRole: (id: number, body: { name: string; cap: number | null; countsTowardGoing: boolean }) => call<Detail>('POST', `/api/events/${id}/roles`, body),
  editRole: (id: number, roleId: number, body: Partial<{ name: string; cap: number | null; countsTowardGoing: boolean }>) =>
    call<Detail>('PATCH', `/api/events/${id}/roles/${roleId}`, body),
  deleteRole: (id: number, roleId: number) => call<Detail>('DELETE', `/api/events/${id}/roles/${roleId}`),
  setHost: (id: number, userId: string) => call<Detail>('POST', `/api/events/${id}/host`, { userId }),
  setName: (eventId: number, userId: string, name: string | null) => call<Detail>('POST', `/api/events/${eventId}/name`, { userId, name }),
  askConfirm: (id: number) => call<{ report: SendReport; detail: Detail }>('POST', `/api/events/${id}/confirm`),
};
