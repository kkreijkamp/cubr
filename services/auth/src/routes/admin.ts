import bcrypt from 'bcryptjs';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { TOKEN_TTL_SEC, conflict, forbidden, internalHeaders, notFound, parse, rateLimited, revokedUserKey, unavailable, type AuthUser } from '@cubr/common';
import type { Deps } from './index.js';
import {
  ADMIN_ATTEMPTS,
  ADMIN_SESSION_HEADER,
  ADMIN_SETUP_SEC,
  adminSetupKey,
  closeAdminSession,
  openAdminSession,
  parseAdminIds,
  useAdminSession,
} from '../admin/access.js';
import { adminNotice, type AdminNoticeKind } from '../admin/notices.js';
import { newTotpSecret, otpauthUri, verifyTotp } from '../admin/totp.js';
import { cachedTraffic, loadTrafficConfig } from '../admin/traffic.js';
import { loadMailConfig, maskEmail, sendMail } from '../mail.js';
import { usernameSchema, UUID_RE, avatarUrl } from '../users.js';
import { moderationActions, record, type Actor, type ModRow } from './moderation.js';

/**
 * The backoffice API (/api/admin), for the accounts in ADMIN_USER_IDS only: traffic, solves and
 * accounts at a glance, and managing an account (the moderation actions, signing it out, removing a
 * solve). How it's locked is in admin/access.ts; in short: the id list on the server, the usual
 * sign-in, the password and an authenticator code asked again, then a short backoffice session in
 * its own header. Everyone else gets a 404 for every route here. Every sign-in, failed attempt and
 * action goes in the moderation log with the admin's name and address; each new session and each
 * two-factor setup is emailed to the admin.
 */

const daysQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((d) => [7, 30, 90].includes(d), 'days: 7, 30 or 90')
    .default(30),
});
const stepUpBody = z.object({ password: z.string().min(1).max(128), code: z.string().trim().max(12) });
const passwordBody = z.object({ password: z.string().min(1).max(128) });
const usersQuery = z.object({
  q: z.string().trim().max(100).default(''),
  sort: z.enum(['new', 'old', 'login', 'name']).default('new'),
  filter: z.enum(['all', 'suspended', 'private', 'unconfirmed', 'oauth']).default('all'),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const logQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  before: z.coerce.number().int().min(1).optional(),
  userId: z.string().uuid().optional(),
});
const PAGE = 50;

const SORTS: Record<z.infer<typeof usersQuery>['sort'], string> = {
  new: 'u.created_at desc, u.id',
  old: 'u.created_at asc, u.id',
  login: 'u.last_login_at desc nulls last, u.id',
  name: 'lower(u.username), u.id',
};
const FILTERS: Record<z.infer<typeof usersQuery>['filter'], string> = {
  all: 'true',
  suspended: 'u.suspended_at is not null',
  private: 'u.profile_private',
  unconfirmed: 'u.email_verified_at is null',
  oauth: 'exists (select 1 from auth.user_identities i where i.user_id = u.id)',
};

/** A promise that rejects after `ms`: the backoffice refuses when Redis doesn't answer. */
function strict<T>(p: Promise<T>, ms = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(t);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

const n = (v: string | number | null | undefined) => Number(v ?? 0);

interface AdminCtx {
  user: AuthUser;
  username: string;
  email: string;
}

type ListRow = ModRow & { providers: string[] | null; total: string; has_password: boolean; email_verified: boolean };

export async function registerAdminRoutes(app: FastifyInstance, { config, pool, redis, auth }: Deps) {
  const { ids: adminIds, invalid } = parseAdminIds(process.env.ADMIN_USER_IDS);
  if (invalid.length) app.log.warn({ left_out: invalid.length }, 'ADMIN_USER_IDS: entries that are not account ids were left out');
  if (adminIds.size) app.log.info({ admins: adminIds.size }, 'backoffice: on');
  const mail = loadMailConfig();
  const traffic = loadTrafficConfig();
  const mod = moderationActions(pool, redis);
  const ctx = new WeakMap<FastifyRequest, AdminCtx>();

  /** The same answer as a route that doesn't exist. */
  const hidden = (req: FastifyRequest) => notFound(`Route ${req.method} ${req.url} not found`);

  /** An admin's valid sign-in (an id on the list, an account that exists and isn't suspended), or a 404. */
  async function admin(req: FastifyRequest, reply: FastifyReply): Promise<AdminCtx> {
    reply.header('Cache-Control', 'no-store');
    if (adminIds.size === 0) throw hidden(req);
    const user = await auth.resolve(req);
    if (!user || !UUID_RE.test(user.id) || !adminIds.has(user.id.toLowerCase())) throw hidden(req);
    const { rows } = await pool.query<{ username: string; email: string; suspended: boolean }>(
      'select username, email, suspended_at is not null as suspended from auth.users where id = $1',
      [user.id],
    );
    if (!rows[0] || rows[0].suspended) throw hidden(req);
    const c = { user: { ...user, id: user.id.toLowerCase() }, username: rows[0].username, email: rows[0].email };
    ctx.set(req, c);
    req.user = user;
    return c;
  }

  const signedIn = { preHandler: async (req: FastifyRequest, reply: FastifyReply) => void (await admin(req, reply)) };

  /** ...and an open backoffice session, sent in its header. 403 once it has ended (never 401: that signs the app out). */
  const withSession = {
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      const c = await admin(req, reply);
      const header = req.headers[ADMIN_SESSION_HEADER];
      let s;
      try {
        s = await strict(useAdminSession(redis, typeof header === 'string' ? header : undefined, c.user));
      } catch {
        throw unavailable('The backoffice needs Redis, which is unavailable');
      }
      if (!s) throw forbidden('The backoffice session has ended');
      reply.header('X-Admin-Session-Expires', String(s.expiresAt));
    },
  };

  const me = (req: FastifyRequest) => ctx.get(req)!;
  const actor = (req: FastifyRequest): Actor => ({ name: `admin:${me(req).username}`, ip: req.ip });

  // ---- wrong passwords and codes: 5 per account and 10 per address in 15 minutes, then refused --------------
  const failKeys = (userId: string, ip: string) => [`rl:admin-fail:${userId}`, `rl:admin-fail-ip:${ip}`] as const;

  async function attemptsLeft(c: AdminCtx, ip: string): Promise<void> {
    let counts: (string | null)[];
    try {
      counts = await strict(redis.mget(...failKeys(c.user.id, ip)));
    } catch {
      throw unavailable('The backoffice needs Redis, which is unavailable');
    }
    if (n(counts[0]) >= ADMIN_ATTEMPTS.perAccount || n(counts[1]) >= ADMIN_ATTEMPTS.perAddress) {
      throw rateLimited('Too many wrong attempts: try again in 15 minutes');
    }
  }

  async function failed(req: FastifyRequest, c: AdminCtx, what: string): Promise<never> {
    const [k1, k2] = failKeys(c.user.id, req.ip);
    const res = await strict(
      redis.multi().incr(k1).expire(k1, ADMIN_ATTEMPTS.windowSec, 'NX').incr(k2).expire(k2, ADMIN_ATTEMPTS.windowSec, 'NX').exec(),
    ).catch(() => null);
    await record(pool, {
      action: 'admin-sign-in-failed',
      who: { id: c.user.id, username: c.username },
      detail: what,
      actor: `admin:${c.username}`,
      ip: req.ip,
    });
    req.log.warn({ userId: c.user.id }, `backoffice: ${what}`);
    const count = n(res?.[0]?.[1] as number | undefined);
    if (count === ADMIN_ATTEMPTS.perAccount) notify(c, 'locked', req);
    throw forbidden('Wrong password or code');
  }

  function notify(c: AdminCtx, kind: AdminNoticeKind, req: FastifyRequest): void {
    const notice = adminNotice({ username: c.username, kind, ip: req.ip, at: new Date(), userAgent: req.headers['user-agent'] });
    sendMail(mail, { to: c.email, ...notice }, req.log).catch((err: Error) => req.log.error({ err: err.message }, 'backoffice: the notice failed'));
  }

  async function checkPassword(req: FastifyRequest, c: AdminCtx, password: string): Promise<boolean> {
    const { rows } = await pool.query<{ password_hash: string | null }>('select password_hash from auth.users where id = $1', [c.user.id]);
    const hash = rows[0]?.password_hash;
    if (!hash) throw forbidden('The backoffice asks for your password: set one on the account page first');
    return bcrypt.compare(password, hash);
  }

  async function startSession(req: FastifyRequest, c: AdminCtx, how: string) {
    let opened;
    try {
      opened = await strict(openAdminSession(redis, { userId: c.user.id, jti: c.user.jti, ip: req.ip }));
    } catch {
      throw unavailable('The backoffice needs Redis, which is unavailable');
    }
    await strict(redis.del(failKeys(c.user.id, req.ip)[0])).catch(() => undefined);
    await record(pool, { action: 'admin-sign-in', who: { id: c.user.id, username: c.username }, detail: how, actor: `admin:${c.username}`, ip: req.ip });
    req.log.warn({ userId: c.user.id }, 'backoffice: session opened');
    notify(c, 'session', req);
    return opened;
  }

  // ---- the session ------------------------------------------------------------------------------------

  // whether two-factor is set up, and whether the session in the header (if any) is still open
  app.get('/api/admin/session', signedIn, async (req) => {
    const c = me(req);
    const { rows } = await pool.query('select 1 from auth.admin_two_factor where user_id = $1', [c.user.id]);
    const header = req.headers[ADMIN_SESSION_HEADER];
    const s = await strict(useAdminSession(redis, typeof header === 'string' ? header : undefined, c.user)).catch(() => null);
    return { username: c.username, twoFactor: rows.length > 0, session: s ? { expiresAt: s.expiresAt } : null };
  });

  app.post('/api/admin/session', signedIn, async (req) => {
    const c = me(req);
    const { password, code } = parse(stepUpBody, req.body ?? {});
    await attemptsLeft(c, req.ip);
    const { rows } = await pool.query<{ secret: string; last_step: string }>('select secret, last_step from auth.admin_two_factor where user_id = $1', [
      c.user.id,
    ]);
    if (!rows[0]) throw conflict('Set up two-factor first');
    const passwordOk = await checkPassword(req, c, password);
    const step = verifyTotp(rows[0].secret, code, Date.now(), n(rows[0].last_step));
    if (!passwordOk || step === null) return failed(req, c, passwordOk ? 'wrong code' : 'wrong password');
    // the code is used up, once: a second request with it at the same moment finds last_step moved on
    const used = await pool.query('update auth.admin_two_factor set last_step = $2 where user_id = $1 and last_step < $2', [c.user.id, step]);
    if (!used.rowCount) return failed(req, c, 'a code used before');
    return startSession(req, c, 'password and code');
  });

  app.delete('/api/admin/session', signedIn, async (req, reply) => {
    const header = req.headers[ADMIN_SESSION_HEADER];
    await strict(closeAdminSession(redis, typeof header === 'string' ? header : undefined)).catch(() => undefined);
    return reply.code(204).send();
  });

  // ---- two-factor setup: the password, a new secret for the app, then its first code ------------------

  app.post('/api/admin/two-factor/setup', signedIn, async (req) => {
    const c = me(req);
    const { password } = parse(passwordBody, req.body ?? {});
    await attemptsLeft(c, req.ip);
    const { rows } = await pool.query('select 1 from auth.admin_two_factor where user_id = $1', [c.user.id]);
    if (rows.length) throw conflict('Two-factor is set up already: it can only be removed from the server');
    if (!(await checkPassword(req, c, password))) return failed(req, c, 'wrong password (two-factor setup)');
    const secret = newTotpSecret();
    await strict(redis.set(adminSetupKey(c.user.id), secret, 'EX', ADMIN_SETUP_SEC)).catch(() => {
      throw unavailable('The backoffice needs Redis, which is unavailable');
    });
    return { secret, uri: otpauthUri(secret, c.username), expiresInSec: ADMIN_SETUP_SEC };
  });

  app.post('/api/admin/two-factor', signedIn, async (req) => {
    const c = me(req);
    const { password, code } = parse(stepUpBody, req.body ?? {});
    await attemptsLeft(c, req.ip);
    const secret = await strict(redis.get(adminSetupKey(c.user.id))).catch(() => {
      throw unavailable('The backoffice needs Redis, which is unavailable');
    });
    if (!secret) throw conflict('The setup has expired: start it again');
    const passwordOk = await checkPassword(req, c, password);
    const step = verifyTotp(secret, code, Date.now());
    if (!passwordOk || step === null) return failed(req, c, passwordOk ? 'wrong code (two-factor setup)' : 'wrong password (two-factor setup)');
    const { rowCount } = await pool.query('insert into auth.admin_two_factor (user_id, secret, last_step) values ($1, $2, $3) on conflict do nothing', [
      c.user.id,
      secret,
      step,
    ]);
    if (!rowCount) throw conflict('Two-factor is set up already: it can only be removed from the server');
    await strict(redis.del(adminSetupKey(c.user.id))).catch(() => undefined);
    await record(pool, { action: 'admin-two-factor-set-up', who: { id: c.user.id, username: c.username }, actor: `admin:${c.username}`, ip: req.ip });
    notify(c, 'two-factor', req);
    return startSession(req, c, 'two-factor setup');
  });

  // ---- what the other services know (internal routes, with the internal token) --------------------------

  async function internal<T>(service: 'solve', path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(`${config.urls[service]}${path}`, {
      method: init.method ?? 'GET',
      headers: { ...internalHeaders(config.internalToken), ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) throw notFound('Not found');
    if (!res.ok) throw unavailable(`The ${service} service answered ${res.status}`);
    return (await res.json()) as T;
  }
  const orNull = <T>(p: Promise<T>, log: FastifyBaseLogger, what: string): Promise<T | null> =>
    p.catch((err: Error) => {
      log.warn({ err: err.message }, `backoffice: ${what} unavailable`);
      return null;
    });

  /** Each service's version, uptime and dependencies (its _info route). */
  const INFO: Record<keyof typeof config.urls, string> = {
    auth: '/api/auth',
    scramble: '/api/scrambles',
    solve: '/api/solves',
    stats: '/api/stats',
    leaderboard: '/api/leaderboards',
    wca: '/api/wca',
    race: '/api/race',
  };
  async function services() {
    return Promise.all(
      (Object.keys(INFO) as (keyof typeof INFO)[]).map(async (name) => {
        try {
          const res = await fetch(`${config.urls[name]}${INFO[name]}/_info`, { signal: AbortSignal.timeout(2500) });
          const info = (await res.json()) as { version?: string; uptimeSec?: number; deps?: Record<string, string> };
          return { name, up: res.ok, version: info.version ?? null, uptimeSec: info.uptimeSec ?? null, deps: info.deps ?? {} };
        } catch {
          return { name, up: false, version: null, uptimeSec: null, deps: {} };
        }
      }),
    );
  }

  // ---- overview -----------------------------------------------------------------------------------------

  app.get('/api/admin/overview', withSession, async (req) => {
    const { days } = parse(daysQuery, req.query ?? {});
    const [users, providers, signups, supporters, solves, svc] = await Promise.all([
      pool.query<Record<string, string>>(
        `select count(*) as total,
                count(*) filter (where email_verified_at is not null) as confirmed,
                count(*) filter (where profile_private) as private,
                count(*) filter (where suspended_at is not null) as suspended,
                count(*) filter (where password_hash is not null) as with_password,
                count(*) filter (where created_at > now() - interval '1 day') as new1,
                count(*) filter (where created_at > now() - interval '7 days') as new7,
                count(*) filter (where created_at > now() - interval '30 days') as new30,
                count(*) filter (where last_login_at > now() - interval '1 day') as login1,
                count(*) filter (where last_login_at > now() - interval '7 days') as login7,
                count(*) filter (where last_login_at > now() - interval '30 days') as login30
           from auth.users`,
      ),
      pool.query<{ provider: string; n: string }>('select provider, count(*) as n from auth.user_identities group by provider order by provider'),
      pool.query<{ day: string; n: string }>(
        `select to_char(d.day, 'YYYY-MM-DD') as day, count(u.id) as n
           from generate_series((now() at time zone 'UTC')::date - ($1::int - 1), (now() at time zone 'UTC')::date, interval '1 day') as d(day)
           left join auth.users u on (u.created_at at time zone 'UTC')::date = d.day::date
          group by d.day order by d.day`,
        [days],
      ),
      pool.query<{ n: string }>('select count(*) as n from auth.supporters'),
      orNull(internal<Record<string, unknown>>('solve', `/internal/admin/stats?days=${days}`), req.log, 'solve stats'),
      services(),
    ]);
    const u = users.rows[0];
    return {
      days,
      users: {
        total: n(u.total),
        confirmed: n(u.confirmed),
        private: n(u.private),
        suspended: n(u.suspended),
        withPassword: n(u.with_password),
        providers: Object.fromEntries(providers.rows.map((r) => [r.provider, n(r.n)])),
        new: { d1: n(u.new1), d7: n(u.new7), d30: n(u.new30) },
        signedIn: { d1: n(u.login1), d7: n(u.login7), d30: n(u.login30) },
        signups: signups.rows.map((r) => ({ day: r.day, n: n(r.n) })),
        supporters: n(supporters.rows[0].n),
      },
      solves,
      services: svc,
      generatedAt: new Date().toISOString(),
    };
  });

  app.get('/api/admin/traffic', withSession, async (req) => {
    const { days } = parse(daysQuery, req.query ?? {});
    if (!traffic) return { configured: false };
    try {
      return await cachedTraffic(redis, traffic, days);
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'backoffice: traffic unavailable');
      throw unavailable(`Cloudflare's analytics didn't answer: ${(err as Error).message}`);
    }
  });

  // ---- accounts -------------------------------------------------------------------------------------------

  const listItem = (r: ListRow) => ({
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    email: maskEmail(r.email),
    avatarUrl: avatarUrl(r.id, r.avatar_version),
    createdAt: r.created_at,
    lastLoginAt: r.last_login_at ?? null,
    private: r.profile_private === true,
    suspended: r.suspended_at !== null,
    emailVerified: r.email_verified,
    hasPassword: r.has_password,
    providers: r.providers ?? [],
    admin: adminIds.has(r.id.toLowerCase()),
  });

  app.get('/api/admin/users', withSession, async (req) => {
    const { q, sort, filter, offset } = parse(usersQuery, req.query ?? {});
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const { rows } = await pool.query<ListRow>(
      `select u.id, u.username, u.display_name, u.email, u.created_at, u.last_login_at, u.avatar_version, u.profile_private, u.suspended_at,
              u.password_hash is not null as has_password, u.email_verified_at is not null as email_verified,
              (select array_agg(i.provider order by i.provider) from auth.user_identities i where i.user_id = u.id) as providers,
              count(*) over () as total
         from auth.users u
        where (${FILTERS[filter]})
          and ($1 = '' or u.username ilike $2 or u.display_name ilike $2 or u.email ilike $2 or u.id::text = lower($1))
        order by ${SORTS[sort]}
        limit ${PAGE} offset $3`,
      [q, like, offset],
    );
    const counts = await orNull(
      internal<{ counts: Record<string, { solves: number; lastSolveAt: string | null }> }>('solve', '/internal/admin/counts', {
        method: 'POST',
        body: { userIds: rows.map((r) => r.id) },
      }),
      req.log,
      'solve counts',
    );
    return {
      total: n(rows[0]?.total),
      offset,
      pageSize: PAGE,
      users: rows.map((r) => ({
        ...listItem(r),
        solves: counts?.counts[r.id]?.solves ?? (counts ? 0 : null),
        lastSolveAt: counts?.counts[r.id]?.lastSolveAt ?? null,
      })),
    };
  });

  type ById = { Params: { id: string } };

  async function account(id: string) {
    if (!UUID_RE.test(id)) throw notFound('No such account');
    const { rows } = await pool.query<ListRow & { country: string | null; wca_id: string | null; bio: string | null; suspended_note: string | null }>(
      `select u.id, u.username, u.display_name, u.email, u.bio, u.country, u.wca_id, u.created_at, u.last_login_at, u.avatar_version,
              u.profile_private, u.suspended_at, u.suspended_note, u.password_hash is not null as has_password, u.email_verified_at is not null as email_verified,
              (select array_agg(i.provider order by i.provider) from auth.user_identities i where i.user_id = u.id) as providers, '0' as total
         from auth.users u where u.id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound('No such account');
    return rows[0];
  }

  app.get<ById>('/api/admin/users/:id', withSession, async (req) => {
    const r = await account(req.params.id);
    const [identities, log, solving] = await Promise.all([
      pool.query<{ provider: string; created_at: Date; last_used_at: Date | null }>(
        'select provider, created_at, last_used_at from auth.user_identities where user_id = $1 order by provider',
        [r.id],
      ),
      pool.query<{ at: Date; action: string; detail: string | null; actor: string | null }>(
        'select at, action, detail, actor from auth.moderation_log where user_id = $1 order by at desc, id desc limit 50',
        [r.id],
      ),
      orNull(internal<Record<string, unknown>>('solve', `/internal/admin/users/${r.id}`), req.log, 'solve detail'),
    ]);
    return {
      user: {
        ...listItem(r),
        bio: r.bio,
        country: r.country,
        wcaId: r.wca_id,
        suspendedAt: r.suspended_at,
        suspendedNote: r.suspended_note,
        identities: identities.rows.map((i) => ({ provider: i.provider, connectedAt: i.created_at, lastUsedAt: i.last_used_at })),
      },
      log: log.rows,
      solving,
    };
  });

  // the full address, for answering someone: shown on request, and the request is logged
  app.get<ById>('/api/admin/users/:id/email', withSession, async (req) => {
    const r = await account(req.params.id);
    await record(pool, { action: 'view-email', who: r, actor: actor(req).name, ip: req.ip });
    return { email: r.email };
  });

  /** An action on an account; never on an admin's (the list on the server decides those). */
  async function target(req: FastifyRequest<ById>): Promise<ModRow> {
    const row = await mod.byId(req.params.id);
    if (adminIds.has(row.id.toLowerCase())) throw conflict("An admin's account isn't managed from the backoffice");
    return row;
  }
  const done = async (id: string) => ({ user: listItem(await account(id)) });

  app.post<ById>('/api/admin/users/:id/suspend', withSession, async (req) => {
    const { note } = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {});
    const row = await mod.suspend(await target(req), note || undefined, actor(req), req.log);
    return done(row.id);
  });
  app.post<ById>('/api/admin/users/:id/unsuspend', withSession, async (req) => done((await mod.unsuspend(await target(req), actor(req), req.log)).id));
  app.post<ById>('/api/admin/users/:id/rename', withSession, async (req) => {
    const { to } = parse(z.object({ to: usernameSchema }), req.body ?? {});
    return done((await mod.rename(await target(req), to, actor(req), req.log)).id);
  });
  app.post<ById>('/api/admin/users/:id/clear-profile', withSession, async (req) => done((await mod.clearProfile(await target(req), actor(req), req.log)).id));
  app.post<ById>('/api/admin/users/:id/remove-picture', withSession, async (req) => done((await mod.removePicture(await target(req), actor(req), req.log)).id));

  // every device signed out (as a password change does); the account can sign in again
  app.post<ById>('/api/admin/users/:id/sign-out', withSession, async (req) => {
    const row = await target(req);
    const ok = await strict(redis.set(revokedUserKey(row.id), String(Math.floor(Date.now() / 1000)), 'EX', TOKEN_TTL_SEC)).catch(() => null);
    if (!ok) throw unavailable('Redis is unavailable: nothing changed');
    await record(pool, { action: 'sign-out-everywhere', who: row, actor: actor(req).name, ip: req.ip });
    req.log.warn({ userId: row.id }, 'backoffice: account signed out everywhere');
    return done(row.id);
  });

  // a solve removed (a fake time on the boards): stats and the leaderboards follow
  app.delete<{ Params: { id: string; solveId: string } }>('/api/admin/users/:id/solves/:solveId', withSession, async (req) => {
    const row = await target(req);
    if (!UUID_RE.test(req.params.solveId)) throw notFound('solve not found');
    const qs = new URLSearchParams({ userId: row.id, username: row.username });
    const { solve } = await internal<{ solve: { id: string; event: string; timeMs: number; penalty: string } }>(
      'solve',
      `/internal/admin/solves/${req.params.solveId}?${qs.toString()}`,
      { method: 'DELETE' },
    );
    const time = `${(solve.timeMs / 1000).toFixed(2)}${solve.penalty === 'OK' ? '' : ` ${solve.penalty}`}`;
    await record(pool, { action: 'delete-solve', who: row, detail: `${solve.event} ${time} (${solve.id})`, actor: actor(req).name, ip: req.ip });
    return { solve };
  });

  // ---- the log ------------------------------------------------------------------------------------------

  app.get('/api/admin/log', withSession, async (req) => {
    const { limit, before, userId } = parse(logQuery, req.query ?? {});
    const values: unknown[] = [limit];
    let where = 'true';
    if (before) where += ` and id < $${values.push(before)}`;
    if (userId) where += ` and user_id = $${values.push(userId)}`;
    const { rows } = await pool.query<{
      id: string;
      at: Date;
      action: string;
      user_id: string | null;
      username: string | null;
      detail: string | null;
      actor: string | null;
      ip: string | null;
    }>(`select id, at, action, user_id, username, detail, actor, ip from auth.moderation_log where ${where} order by id desc limit $1`, values);
    return {
      log: rows.map((r) => ({ id: n(r.id), at: r.at, action: r.action, userId: r.user_id, username: r.username, detail: r.detail, actor: r.actor, ip: r.ip })),
    };
  });
}
