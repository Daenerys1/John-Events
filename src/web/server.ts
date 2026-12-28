import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import type { Config } from '../config.js';
import type { EventRow } from '../db/schema.js';
import { photoUrl } from '../events/photo.js';
import { cleanAbout } from '../events/about.js';
import { monthRange, occurrencesIn } from '../events/calendar.js';
import type { EventStore } from '../events/store.js';
import type { RsvpService } from '../rsvp/service.js';
import { LIMITS, UserError, type Attachment, type Audience, type Delivery, type EventActions } from '../discord/actions.js';
import { log } from '../util/log.js';
import { SESSION_COOKIE, SESSION_DAYS, checkEventIcsSig, checkFeedToken, feedToken, makeSession, randomState, readSession } from './session.js';
import { buildEventIcs, buildIcs, googleAddLink, type FeedItem } from '../events/ics.js';
import { addPage, addPageMissing } from './addPage.js';
import { localDate } from '../events/recurrence.js';
import { DEFAULT_LENGTH_HOURS } from '../util/parseWhen.js';
import { allowedRoles } from '../events/gate.js';

export interface Member {
  id: string;
  name: string;
  avatarUrl: string | null;
  isMod: boolean;
  /** Administrator permission: the only people who can rename. */
  isAdmin: boolean;
}

/** Live lookups in the Discord server, provided by the bot. */
export interface Directory {
  /** null if they're not in the server. */
  member(userId: string): Promise<Member | null>;
  search(query: string): Promise<Member[]>;
  /** Best-effort name for log lines; never throws. */
  name(userId: string): Promise<string>;
  discordRecurs(event: EventRow): Promise<boolean>;
  /** Server roles for the role gate picker (no @everyone, no bot roles), highest first. */
  roles?(): Promise<{ id: string; name: string; color: string | null }[]>;
}

export interface WebDeps {
  config: Config;
  store: EventStore;
  rsvp: RsvpService;
  actions: EventActions;
  directory: Directory;
  /** Swappable in tests. */
  oauth?: OAuth;
}

export interface OAuth {
  /** Trades the login code for the Discord user ID. */
  exchange(code: string, redirectUri: string): Promise<string>;
}

const discordOAuth = (clientId: string, clientSecret: string): OAuth => ({
  async exchange(code, redirectUri) {
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!tokenRes.ok) throw new Error(`Discord token exchange failed: ${tokenRes.status}`);
    const token = (await tokenRes.json()) as { access_token: string; token_type: string };
    const meRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `${token.token_type} ${token.access_token}` },
    });
    if (!meRes.ok) throw new Error(`Discord /users/@me failed: ${meRes.status}`);
    const me = (await meRes.json()) as { id: string };
    return me.id;
  },
});

declare module 'fastify' {
  interface FastifyRequest {
    member: Member | null;
  }
}

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/site');

export async function buildServer(deps: WebDeps): Promise<FastifyInstance> {
  const { config, store, rsvp, actions, directory } = deps;
  const web = config.web!;
  const baseUrl = config.websiteUrl!;
  const redirectUri = `${baseUrl}/auth/callback`;
  const oauth = deps.oauth ?? discordOAuth(web.clientId, web.clientSecret);
  const secure = baseUrl.startsWith('https://');
  const tz = config.timezone;

  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 * 1024 });
  await app.register(cookie);
  await app.register(multipart, {
    limits: { files: LIMITS.images, fileSize: LIMITS.imageBytes, fields: 10, fieldSize: 8 * 1024 },
  });

  app.decorateRequest('member', null);
  app.addHook('onRequest', async (req) => {
    const uid = readSession(web.sessionSecret, req.cookies[SESSION_COOKIE]);
    req.member = uid ? await directory.member(uid).catch(() => null) : null;
  });

  // CSRF: writes must come from our own page (a custom header can't be sent cross-site without CORS).
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'GET' && req.url.startsWith('/api/') && req.headers['x-requested-with'] !== 'john-events') {
      return reply.code(403).send({ error: 'Missing request header.' });
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof UserError) return reply.code(400).send({ error: err.message });
    const code = (err as { statusCode?: number }).statusCode;
    if (code && code < 500) return reply.code(code).send({ error: (err as Error).message });
    log.error('Web request failed', err);
    return reply.code(500).send({ error: 'Something went wrong on our side.' });
  });

  // ------------------------------------------------------------ auth

  app.get('/auth/login', async (req: FastifyRequest<{ Querystring: { next?: string } }>, reply) => {
    const state = randomState();
    // Where to go after signing in (someone who followed a link from Discord). Kept in a cookie, checked again on use.
    reply.setCookie('je_next', nextPage(req.query.next), { path: '/auth', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
    reply.setCookie('je_oauth_state', state, { path: '/auth', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: web.clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'identify',
      state,
      prompt: 'none',
    }).toString();
    return reply.redirect(url.toString());
  });

  app.get('/auth/callback', async (req: FastifyRequest<{ Querystring: { code?: string; state?: string } }>, reply) => {
    const { code, state } = req.query;
    if (!code || !state || state !== req.cookies.je_oauth_state) return reply.redirect('/?login=failed');
    let userId: string;
    try {
      userId = await oauth.exchange(code, redirectUri);
    } catch (e) {
      log.warn('Login failed', e);
      return reply.redirect('/?login=failed');
    }
    const member = await directory.member(userId).catch(() => null);
    if (!member) return reply.redirect('/?login=not-a-member');
    reply.clearCookie('je_oauth_state', { path: '/auth' });
    reply.clearCookie('je_next', { path: '/auth' });
    reply.setCookie(SESSION_COOKIE, makeSession(web.sessionSecret, userId), {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      maxAge: SESSION_DAYS * 86_400,
    });
    return reply.redirect(nextPage(req.cookies.je_next));
  });

  app.post('/auth/logout', async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // ------------------------------------------------------------ helpers

  const requireMember = (req: FastifyRequest, reply: FastifyReply): Member | null => {
    if (!req.member) {
      void reply.code(401).send({ error: 'Sign in first.' });
      return null;
    }
    return req.member;
  };

  const canManage = (me: Member, e: EventRow) => me.isMod || me.id === e.hostId;

  /** The event, if this person may manage it (host or mod). Sends the error otherwise. */
  const managed = (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply): { me: Member; e: EventRow } | null => {
    const me = requireMember(req, reply);
    if (!me) return null;
    const e = rsvp.getEvent(Number(req.params.id));
    if (!e) {
      void reply.code(404).send({ error: 'No such event.' });
      return null;
    }
    if (!canManage(me, e)) {
      void reply.code(403).send({ error: 'Only the host or a mod can manage this event.' });
      return null;
    }
    return { me, e };
  };

  const summary = (e: EventRow) => {
    const r = rsvp.roster(e);
    return {
      id: e.id,
      title: e.title,
      photoUrl: photoUrl(e, 512),
      startAt: e.startAt,
      when: DateTime.fromMillis(e.startAt, { zone: tz }).toFormat('ccc, LLL d · h:mm a ZZZZ'),
      location: e.location,
      status: e.status,
      signupsOpen: e.signupsOpen,
      repeat: e.repeat,
      going: r.going.length,
      cap: rsvp.capOf(e),
      hostId: e.hostId,
    };
  };

  const detail = async (e: EventRow, me: Member) => {
    const r = rsvp.roster(e);
    const confirmed = await actions.confirmedIds(e);
    const person = (row: (typeof r.going)[number]) => ({
      userId: row.userId,
      name: rsvp.nameFor(row),
      serverName: row.displayName,
      isHost: row.userId === e.hostId,
      at: row.createdAt,
      source: row.source,
      confirmed: confirmed ? confirmed.has(row.userId) : null,
      waitingFor: rsvp.waitingFor(e, row.userId)?.role.name ?? null,
    });
    const names = new Map<string, string>();
    for (const row of [...r.going, ...r.maybe, ...r.waitlist]) names.set(row.userId, rsvp.nameFor(row));
    const nameOf = async (id: string | null) => {
      if (!id) return 'automatic';
      if (!names.has(id)) names.set(id, await directory.name(id));
      return names.get(id)!;
    };
    const logRows = store.logFor(e.id, 200);
    const log = [];
    for (const l of logRows) log.push({ at: l.at, who: await nameOf(l.actorId), action: l.action, via: l.via });
    const roles = [];
    for (const role of rsvp.roles.list(e.id)) {
      const people = [];
      for (const id of role.userIds) people.push(await nameOf(id));
      const waiting = [];
      for (const id of role.waitingIds) waiting.push({ userId: id, name: await nameOf(id) });
      roles.push({ id: role.id, name: role.name, cap: role.cap, countsTowardGoing: role.countsTowardGoing, people, waiting });
    }
    const serverRoles = await (directory.roles?.() ?? Promise.resolve([])).catch(() => []);
    const allowed = allowedRoles(e).map((id) => serverRoles.find((r) => r.id === id) ?? { id, name: 'deleted role', color: null });
    const start = DateTime.fromMillis(e.startAt, { zone: tz });
    const discordRepeats = await directory.discordRecurs(e).catch(() => false);
    return {
      event: {
        id: e.id,
        title: e.title,
        description: e.description,
        about: cleanAbout(e.description),
        location: e.location,
        photoUrl: photoUrl(e),
        startAt: e.startAt,
        endAt: e.endAt,
        when: e.endAt
          ? `${start.toFormat('ccc, LLL d, yyyy, h:mm a')} – ${DateTime.fromMillis(e.endAt, { zone: tz }).toFormat(
              DateTime.fromMillis(e.endAt, { zone: tz }).hasSame(start, 'day') ? 'h:mm a ZZZZ' : 'ccc, LLL d, h:mm a ZZZZ',
            )}`
          : start.toFormat('ccc, LLL d, yyyy, h:mm a ZZZZ'),
        whenInput: start.toFormat("yyyy-MM-dd'T'HH:mm"),
        endsInput: DateTime.fromMillis(e.endAt ?? e.startAt + DEFAULT_LENGTH_HOURS * 3_600_000, { zone: tz }).toFormat("yyyy-MM-dd'T'HH:mm"),
        timezone: tz,
        cap: e.cap,
        effectiveCap: rsvp.capOf(e),
        rolesSetCap: rsvp.rolesSetCap(e),
        repeat: e.repeat,
        discordRepeats,
        allowedRoles: allowed,
        dates: (await actions.datesFor(e, 8)).map((d) => ({
          date: d.date,
          startAt: d.startAt,
          label: DateTime.fromMillis(d.startAt, { zone: tz }).toFormat('ccc, LLL d · h:mm a'),
          skipped: d.skipped,
        })),
        signupsOpen: e.signupsOpen,
        status: e.status,
        notifyHost: e.notifyHost,
        rolesEnabled: e.rolesEnabled,
        potluckEnabled: e.potluckEnabled,
        potluckUrl: e.potluckSheetUrl,
        potluckReady: Boolean(config.google) || Boolean(e.potluckSheetId),
        host: e.hostId ? { id: e.hostId, name: await nameOf(e.hostId) } : null,
        discordUrl: `https://discord.com/events/${e.guildId}/${e.discordEventId}`,
        forumUrl: e.forumThreadId ? `https://discord.com/channels/${e.guildId}/${e.forumThreadId}` : null,
        mapUrl: mapUrl(e),
      },
      roster: { going: r.going.map(person), maybe: r.maybe.map(person), waitlist: r.waitlist.map(person) },
      confirm: e.confirmAskedAt
        ? {
            askedAt: e.confirmAskedAt,
            readable: confirmed != null,
            count: confirmed ? r.going.filter((g) => g.userId !== e.hostId && confirmed.has(g.userId)).length : 0,
            of: r.going.filter((g) => g.userId !== e.hostId).length,
          }
        : null,
      roles,
      log,
      me: { id: me.id, isMod: me.isMod, isAdmin: me.isAdmin, isHost: me.id === e.hostId },
      limits: LIMITS,
    };
  };

  /**
   * The event as any member may see it: what the forum post already shows everyone. Built field by field, so host-only
   * things (log, settings, who confirmed, account IDs) can't slip in with a later change to `detail`.
   */
  const publicView = async (e: EventRow, me: Member) => {
    const r = rsvp.roster(e);
    const people = (list: typeof r.going) =>
      list.map((row) => ({
        name: rsvp.nameFor(row),
        isHost: row.userId === e.hostId,
        isMe: row.userId === me.id,
        waitingFor: rsvp.waitingFor(e, row.userId)?.role.name ?? null,
      }));
    const names = new Map([...r.going, ...r.maybe, ...r.waitlist].map((row) => [row.userId, rsvp.nameFor(row)]));
    const nameOf = async (id: string) => names.get(id) ?? (await directory.name(id));
    const allowed = allowedRoles(e);
    const serverRoles = allowed.length ? await (directory.roles?.() ?? Promise.resolve([])).catch(() => []) : [];
    const mine = (['going', 'maybe', 'waitlist'] as const).find((k) => r[k].some((row) => row.userId === me.id)) ?? null;
    return {
      id: e.id,
      title: e.title,
      about: cleanAbout(e.description),
      location: e.location,
      mapUrl: mapUrl(e),
      photoUrl: photoUrl(e),
      startAt: e.startAt,
      endAt: e.endAt,
      timezone: tz,
      status: e.status,
      signupsOpen: e.signupsOpen,
      repeat: e.repeat,
      cap: rsvp.capOf(e),
      hostName: e.hostId ? await nameOf(e.hostId) : null,
      onlyRoles: allowed.map((id) => serverRoles.find((x) => x.id === id)?.name ?? 'deleted role'),
      going: people(r.going),
      maybe: people(r.maybe),
      waitlist: people(r.waitlist),
      roles: e.rolesEnabled
        ? await Promise.all(
            rsvp.roles.list(e.id).map(async (role) => ({ name: role.name, cap: role.cap, people: await Promise.all(role.userIds.map(nameOf)) })),
          )
        : [],
      potluckUrl: e.potluckEnabled ? e.potluckSheetUrl : null,
      discordUrl: `https://discord.com/events/${e.guildId}/${e.discordEventId}`,
      forumUrl: e.forumThreadId ? `https://discord.com/channels/${e.guildId}/${e.forumThreadId}` : null,
      mine,
      canManage: canManage(me, e),
    };
  };

  // ------------------------------------------------------------ API

  app.get('/api/me', async (req, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    return me;
  });

  /** My events: the ones I host. Mods see every event. */
  app.get('/api/events', async (req: FastifyRequest<{ Querystring: { past?: string } }>, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    const list = req.query.past ? store.recent(100) : store.upcoming();
    return list.filter((e) => me.isMod || e.hostId === me.id).map(summary);
  });

  // Calendar: every signed-in member sees every event (they're public in Discord anyway).
  app.get('/api/calendar', async (req: FastifyRequest<{ Querystring: { month?: string } }>, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    const month = req.query.month ?? DateTime.now().setZone(tz).toFormat('yyyy-MM');
    const range = monthRange(month, tz);
    if (!range) throw new UserError('Month should look like 2026-12.');
    const occurrences = occurrencesIn(store.forCalendar(range.from, range.to), range.from, range.to, tz, store.allSkips());
    const rosters = new Map<number, ReturnType<typeof rsvp.roster>>();
    const rosterOf = (e: EventRow) => {
      if (!rosters.has(e.id)) rosters.set(e.id, rsvp.roster(e));
      return rosters.get(e.id)!;
    };
    return {
      month,
      timezone: tz,
      events: occurrences.map(({ event: e, startAt, endAt, projected, skipped }) => {
        const r = rosterOf(e);
        const mine = r.going.some((x) => x.userId === me.id)
          ? 'going'
          : r.maybe.some((x) => x.userId === me.id)
            ? 'maybe'
            : r.waitlist.some((x) => x.userId === me.id)
              ? 'waitlist'
              : null;
        const host = r.going.find((x) => x.userId === e.hostId);
        return {
          id: e.id,
          key: `${e.id}-${startAt}`,
          title: e.title,
          description: cleanAbout(e.description),
          location: e.location,
          photoUrl: photoUrl(e),
          startAt,
          endAt,
          projected,
          skipped: Boolean(skipped),
          status: projected ? 'scheduled' : e.status,
          repeat: e.repeat,
          hostName: host ? rsvp.nameFor(host) : null,
          // Counts and your status only mean something for the date people are signing up for.
          going: projected ? null : r.going.length,
          maybe: projected ? null : r.maybe.length,
          cap: rsvp.capOf(e),
          mine: projected ? null : mine,
          canManage: canManage(me, e),
          discordUrl: `https://discord.com/events/${e.guildId}/${e.discordEventId}`,
          forumUrl: e.forumThreadId ? `https://discord.com/channels/${e.guildId}/${e.forumThreadId}` : null,
          potluckUrl: e.potluckEnabled ? e.potluckSheetUrl : null,
        };
      }),
    };
  });

  // ------------------------------------------------------------ calendar feeds (Google / Apple subscribe)

  /** Private feed links for the signed-in person. */
  app.get('/api/feeds', async (req, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    const base = `${baseUrl}/feed/${me.id}/${feedToken(web.sessionSecret, me.id)}`;
    return { mine: `${base}/mine.ics`, all: `${base}/all.ics` };
  });

  /**
   * The feed itself. No cookie (calendar apps can't sign in): the link's token proves who it's for, and the person
   * must still be in the server. mine = events they're Going to or hosting; all = every event.
   */
  app.get(
    '/feed/:userId/:token/:file',
    async (req: FastifyRequest<{ Params: { userId: string; token: string; file: string } }>, reply) => {
      const { userId, token, file } = req.params;
      const scope = file === 'mine.ics' ? 'mine' : file === 'all.ics' ? 'all' : null;
      if (!scope || !checkFeedToken(web.sessionSecret, userId, token) || !(await directory.member(userId).catch(() => null))) {
        return reply.code(404).send({ error: 'Not found.' });
      }
      const now = Date.now();
      const from = now - 30 * 86_400_000;
      const to = now + 180 * 86_400_000;
      const going = new Map<number, boolean>();
      const isGoing = (e: EventRow) => {
        if (!going.has(e.id)) going.set(e.id, rsvp.roster(e).going.some((r) => r.userId === userId));
        return going.get(e.id)!;
      };
      const items: FeedItem[] = occurrencesIn(store.forCalendar(from, to), from, to, tz, store.allSkips())
        .filter((o) => !o.skipped)
        // Signups reset after each date, so future dates of a repeat only count as "mine" for the host.
        .filter((o) => scope === 'all' || o.event.hostId === userId || (!o.projected && isGoing(o.event)))
        .map(({ event: e, startAt, endAt, projected }) => ({
          uid: `${e.id}-${localDate(startAt, tz)}@john-events`,
          startAt,
          endAt,
          title: e.title,
          location: e.location,
          description: [
            e.description,
            e.forumThreadId ? `Forum post: https://discord.com/channels/${e.guildId}/${e.forumThreadId}` : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          url: `https://discord.com/events/${e.guildId}/${e.discordEventId}`,
          cancelled: !projected && e.status === 'cancelled',
        }));
      return reply
        .header('content-type', 'text/calendar; charset=utf-8')
        .header('cache-control', 'private, max-age=300')
        .send(buildIcs(scope === 'mine' ? 'My Discord events' : 'All Discord events', items, now));
    },
  );

  /** The event behind a signed single-event link, or null. The signature stops people guessing other events by ID. */
  const signedEvent = (idText: string, sig: string): EventRow | null => {
    const id = Number(idText);
    if (!Number.isInteger(id) || !checkEventIcsSig(web.sessionSecret, id, sig)) return null;
    return rsvp.getEvent(id) ?? null;
  };
  const calendarItem = (e: EventRow): FeedItem => ({
    uid: `${e.id}-${localDate(e.startAt, tz)}@john-events`,
    startAt: e.startAt,
    endAt: e.endAt,
    title: e.title,
    location: e.location,
    description: [e.description, e.forumThreadId ? `Forum post: https://discord.com/channels/${e.guildId}/${e.forumThreadId}` : '']
      .filter(Boolean)
      .join('\n\n'),
    url: `https://discord.com/events/${e.guildId}/${e.discordEventId}`,
    cancelled: e.status === 'cancelled',
  });

  /** Where "Add to Apple Calendar" in Discord goes: a page that gets the event file opened by Safari (see addPage.ts). */
  app.get('/add/:id/:sig', async (req: FastifyRequest<{ Params: { id: string; sig: string } }>, reply) => {
    const { id, sig } = req.params;
    const e = signedEvent(id, sig);
    if (!e) return reply.code(404).type('text/html; charset=utf-8').send(addPageMissing());
    const item = calendarItem(e);
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .send(addPage({ item, timezone: tz, fileUrl: `${baseUrl}/ics/${id}/${sig}.ics?file=1`, googleUrl: googleAddLink(item) }));
  });

  /**
   * One event as .ics. Our page links here with ?file=1. Buttons posted before that page existed come here without it:
   * a browser is sent to the page, anything else (a calendar app) gets the file.
   */
  app.get('/ics/:id/:file', async (req: FastifyRequest<{ Params: { id: string; file: string }; Querystring: { file?: string } }>, reply) => {
    const { id, file } = req.params;
    const sig = file.replace(/\.ics$/, '');
    const e = file.endsWith('.ics') ? signedEvent(id, sig) : null;
    if (!e) return reply.code(404).send({ error: 'Not found.' });
    reply.header('cache-control', 'no-cache').header('vary', 'accept');
    if (!req.query.file && req.headers.accept?.includes('text/html')) return reply.redirect(`${baseUrl}/add/${id}/${sig}`);
    const filename = e.title.replace(/[^\w -]+/g, '').trim().slice(0, 60) || 'event';
    return reply
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', `inline; filename="${filename}.ics"`)
      .send(buildEventIcs(calendarItem(e)));
  });

  /** View only, for anyone in the server. */
  app.get('/api/events/:id/view', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    const e = rsvp.getEvent(Number(req.params.id));
    if (!e) return reply.code(404).send({ error: 'No such event.' });
    return publicView(e, me);
  });

  app.get('/api/events/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    return detail(ok.e, ok.me);
  });

  app.patch(
    '/api/events/:id',
    async (
      req: FastifyRequest<{
        Params: { id: string };
        Body: { title: string; description: string; location: string; when: string; ends?: string | null; cap: number | null; repeat?: string | null };
      }>,
      reply,
    ) => {
      const ok = managed(req, reply);
      if (!ok) return;
      const b = req.body ?? ({} as never);
      const start = DateTime.fromISO(String(b.when ?? ''), { zone: tz });
      if (!start.isValid) throw new UserError('Pick a date and time.');
      let endAt: number | undefined;
      if (b.ends) {
        const end = DateTime.fromISO(String(b.ends), { zone: tz });
        if (!end.isValid) throw new UserError('Pick when it ends.');
        endAt = end.toMillis();
      }
      const cap = b.cap == null || (b.cap as unknown) === '' ? null : Number(b.cap);
      const { row } = await actions.edit(
        ok.e,
        {
          title: String(b.title ?? ''),
          description: String(b.description ?? ''),
          location: String(b.location ?? ''),
          startAt: start.toMillis(),
          endAt,
          cap,
        },
        ok.me.id,
        'web',
      );
      let fresh = row;
      if (b.repeat !== undefined && (b.repeat || null) !== (row.repeat || null)) {
        fresh = await actions.setRepeat(row, b.repeat || null, ok.me.id, 'web');
      }
      return { ...(await detail(fresh, ok.me)) };
    },
  );

  app.post(
    '/api/events/:id/settings',
    async (
      req: FastifyRequest<{
        Params: { id: string };
        Body: Partial<{ signupsOpen: boolean; notifyHost: boolean; rolesEnabled: boolean; potluckEnabled: boolean }>;
      }>,
      reply,
    ) => {
      const ok = managed(req, reply);
      if (!ok) return;
      const b = req.body ?? {};
      let e = ok.e;
      if (typeof b.signupsOpen === 'boolean' && b.signupsOpen !== e.signupsOpen) {
        e = await actions.setSignups(e, b.signupsOpen, ok.me.id, 'web');
      }
      const toggles = Object.fromEntries(
        (['notifyHost', 'rolesEnabled', 'potluckEnabled'] as const)
          .filter((k) => typeof b[k] === 'boolean')
          .map((k) => [k, b[k]]),
      );
      e = await actions.setToggles(e, toggles, ok.me.id, 'web');
      return detail(e, ok.me);
    },
  );

  app.post('/api/events/:id/skip', async (req: FastifyRequest<{ Params: { id: string }; Body: { date?: string; skip?: boolean } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const date = String(req.body?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError('Pick a date.');
    const row = await actions.skipDate(ok.e, date, req.body?.skip !== false, ok.me.id, 'web');
    return detail(row, ok.me);
  });

  // The event's photo (Discord's cover image): one uploaded file, or DELETE to take it off.
  app.post('/api/events/:id/photo', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const file = req.isMultipart() ? await req.file() : undefined;
    if (!file) throw new UserError('Pick a photo.');
    const data = await file.toBuffer();
    return detail(await actions.setPhoto(ok.e, data, ok.me.id, 'web'), ok.me);
  });

  app.delete('/api/events/:id/photo', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    return detail(await actions.setPhoto(ok.e, null, ok.me.id, 'web'), ok.me);
  });

  /** Role gate: everyone can sign up (empty list) or only people with one of these roles. */
  app.post('/api/events/:id/gate', async (req: FastifyRequest<{ Params: { id: string }; Body: { roleIds?: unknown } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const ids = Array.isArray(req.body?.roleIds) ? req.body.roleIds.map(String) : [];
    const known = new Set(((await directory.roles?.()) ?? []).map((r) => r.id));
    if (directory.roles && ids.some((id) => !known.has(id))) throw new UserError('One of those roles isn’t in the server anymore.');
    const row = await actions.setAllowedRoles(ok.e, ids, ok.me.id, 'web');
    return detail(row, ok.me);
  });

  // "Still coming?" request to Going (host or mods)
  app.post('/api/events/:id/confirm', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const report = await actions.askConfirm(ok.e, ok.me.id, 'web');
    return { report, detail: await detail(rsvp.getEvent(ok.e.id) ?? ok.e, ok.me) };
  });

  // Set or change the host: mods only.
  app.post('/api/events/:id/host', async (req: FastifyRequest<{ Params: { id: string }; Body: { userId?: unknown } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    if (!ok.me.isMod) return reply.code(403).send({ error: 'Only mods can change the host.' });
    const userId = String(req.body?.userId ?? '');
    if (!/^\d{5,25}$/.test(userId)) throw new UserError('Pick someone to host.');
    const row = await actions.setHost(ok.e, userId, ok.me.id, 'web');
    return detail(row, ok.me);
  });

  // Renaming: server admins only (Dec 21: renaming got abused, so mods and hosts can't).
  app.post('/api/events/:id/name', async (req: FastifyRequest<{ Params: { id: string }; Body: { userId?: unknown; name?: unknown } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    if (!ok.me.isAdmin) return reply.code(403).send({ error: 'Only server admins can rename people.' });
    const userId = String(req.body?.userId ?? '');
    if (!/^\d{5,25}$/.test(userId)) throw new UserError('Pick someone to rename.');
    await actions.setName(ok.e, userId, typeof req.body?.name === 'string' ? req.body.name : null, ok.me.id, 'web');
    return detail(rsvp.getEvent(ok.e.id) ?? ok.e, ok.me);
  });

  app.get('/api/roles', async (req, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    return (await directory.roles?.()) ?? [];
  });

  app.post('/api/events/:id/cancel', async (req: FastifyRequest<{ Params: { id: string }; Body: { message?: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const report = await actions.cancel(ok.e, String(req.body?.message ?? '').trim(), ok.me.id, 'web');
    return { ...(await detail(rsvp.getEvent(ok.e.id)!, ok.me)), report };
  });

  app.post('/api/events/:id/people', async (req: FastifyRequest<{ Params: { id: string }; Body: { userId: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const userId = String(req.body?.userId ?? '');
    if (!(await directory.member(userId))) throw new UserError('That person isn’t in the server.');
    const outcome = await actions.addPerson(ok.e, userId, ok.me.id, 'web');
    return { ...(await detail(rsvp.getEvent(ok.e.id)!, ok.me)), outcome };
  });

  /** `roleId`: from that role's waitlist into the role. Left out: from the event's waitlist (or the role they wait for). */
  type LetIn = { Params: { id: string; userId: string }; Body: { roleId?: number } | undefined };
  app.post('/api/events/:id/people/:userId/let-in', async (req: FastifyRequest<LetIn>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const roleId = req.body?.roleId;
    await actions.letIn(ok.e, req.params.userId, ok.me.id, 'web', roleId == null ? undefined : Number(roleId));
    return detail(rsvp.getEvent(ok.e.id)!, ok.me);
  });

  app.delete('/api/events/:id/people/:userId', async (req: FastifyRequest<{ Params: { id: string; userId: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const outcome = await actions.removePerson(ok.e, req.params.userId, ok.me.id, 'web');
    return { ...(await detail(rsvp.getEvent(ok.e.id)!, ok.me)), outcome };
  });

  app.get('/api/members', async (req: FastifyRequest<{ Querystring: { q?: string } }>, reply) => {
    const me = requireMember(req, reply);
    if (!me) return;
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) return [];
    return (await directory.search(q)).map(({ id, name, avatarUrl }) => ({ id, name, avatarUrl }));
  });

  app.post('/api/events/:id/message', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const fields: Record<string, string> = {};
    const files: Attachment[] = [];
    if (req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (!LIMITS.imageTypes.includes(part.mimetype)) throw new UserError('Images must be JPEG, PNG, GIF or WebP.');
          const data = await part.toBuffer();
          if (part.file.truncated) throw new UserError('Images can be 8 MB in total.');
          files.push({ name: part.filename || 'image', data });
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
    } else {
      Object.assign(fields, req.body ?? {});
    }
    const report = await actions.message(
      ok.e,
      { text: fields.text ?? '', who: audience(fields.who), how: delivery(fields.how), files },
      ok.me.id,
      'web',
    );
    return { report };
  });

  app.post(
    '/api/events/:id/poll',
    async (
      req: FastifyRequest<{
        Params: { id: string };
        Body: { question: string; answers: string[]; hours: number; multi: boolean; who: string; how: string };
      }>,
      reply,
    ) => {
      const ok = managed(req, reply);
      if (!ok) return;
      const b = req.body ?? ({} as never);
      const report = await actions.poll(
        ok.e,
        {
          question: String(b.question ?? ''),
          answers: Array.isArray(b.answers) ? b.answers.map(String) : [],
          hours: Number(b.hours ?? 24),
          multi: !!b.multi,
          who: audience(b.who),
          how: delivery(b.how),
        },
        ok.me.id,
        'web',
      );
      return { report };
    },
  );

  // Roles. With roles on, the role limits set the event's total (see RsvpService.capOf), so there's no
  // "role can't exceed the RSVP limit" rule anymore.
  app.post(
    '/api/events/:id/roles',
    async (req: FastifyRequest<{ Params: { id: string }; Body: { name: string; cap?: number | null; countsTowardGoing?: boolean } }>, reply) => {
      const ok = managed(req, reply);
      if (!ok) return;
      const input = roleInput(req.body);
      rsvp.roles.create(ok.e.id, { name: input.name!, cap: input.cap ?? null, countsTowardGoing: input.countsTowardGoing ?? true });
      store.log(ok.e.id, `added the role ${input.name}`, 'web', ok.me.id);
      await actions.promoteAndRefresh(ok.e);
      return detail(ok.e, ok.me);
    },
  );

  app.patch(
    '/api/events/:id/roles/:roleId',
    async (
      req: FastifyRequest<{ Params: { id: string; roleId: string }; Body: { name?: string; cap?: number | null; countsTowardGoing?: boolean } }>,
      reply,
    ) => {
      const ok = managed(req, reply);
      if (!ok) return;
      const role = rsvp.roles.get(Number(req.params.roleId));
      if (!role || role.eventId !== ok.e.id) return reply.code(404).send({ error: 'No such role.' });
      const input = roleInput(req.body, true);
      rsvp.roles.update(role.id, input);
      store.log(ok.e.id, `changed the role ${role.name}`, 'web', ok.me.id);
      await actions.promoteAndRefresh(ok.e);
      return detail(ok.e, ok.me);
    },
  );

  app.delete('/api/events/:id/roles/:roleId', async (req: FastifyRequest<{ Params: { id: string; roleId: string } }>, reply) => {
    const ok = managed(req, reply);
    if (!ok) return;
    const role = rsvp.roles.get(Number(req.params.roleId));
    if (!role || role.eventId !== ok.e.id) return reply.code(404).send({ error: 'No such role.' });
    rsvp.roles.delete(role.id);
    store.log(ok.e.id, `removed the role ${role.name}`, 'web', ok.me.id);
    await actions.promoteAndRefresh(ok.e);
    return detail(ok.e, ok.me);
  });


  // ------------------------------------------------------------ the React app

  if (existsSync(resolve(webRoot, 'index.html'))) {
    await app.register(fastifyStatic, { root: webRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/auth/')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not found.' });
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply.type('text/html').send('<p>The website isn’t built yet. Run <code>npm run build</code>, then restart.</p>'),
    );
  }

  return app;
}

/** Only our own pages, so a crafted sign-in link can't send people to another site. */
function nextPage(v: unknown): string {
  return typeof v === 'string' && /^\/(events(\/\d+)?|calendar)(\?[\w=&-]*)?$/.test(v) ? v : '/events';
}

function mapUrl(e: EventRow): string | null {
  return e.location ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(e.location)}` : null;
}

function audience(v: unknown): Audience {
  return v === 'going+maybe' ? 'going+maybe' : 'going';
}

function delivery(v: unknown): Delivery {
  return v === 'dm' ? 'dm' : 'forum';
}

function roleInput(b: { name?: string; cap?: number | null; countsTowardGoing?: boolean } | undefined, partial = false) {
  const out: { name?: string; cap?: number | null; countsTowardGoing?: boolean } = {};
  if (b?.name !== undefined || !partial) {
    const name = String(b?.name ?? '').trim();
    if (!name) throw new UserError('Give the role a name.');
    if (name.length > 80) throw new UserError('Role names can be at most 80 characters.');
    out.name = name;
  }
  if (b?.cap !== undefined) {
    const cap = b.cap == null || (b.cap as unknown) === '' ? null : Number(b.cap);
    if (cap != null && (!Number.isInteger(cap) || cap < 1)) throw new UserError('A role limit has to be a whole number, or empty.');
    out.cap = cap;
  }
  if (b?.countsTowardGoing !== undefined) out.countsTowardGoing = !!b.countsTowardGoing;
  return out;
}
