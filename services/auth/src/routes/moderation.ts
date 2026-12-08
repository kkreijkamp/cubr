import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  PRIVATE_USERS_KEY,
  TOKEN_TTL_SEC,
  conflict,
  notFound,
  parse,
  requireInternal,
  revokedUserKey,
  unavailable,
  withTx,
  type Pool,
  type PoolClient,
  type Redis,
} from '@cubr/common';
import type { Deps } from './index.js';
import { maskEmail } from '../mail.js';
import { publishSafely, withTimeout } from '../safe.js';
import { USERNAME_RE, USER_COLUMNS, toPublicUser, userEventData, usernameSchema, UUID_RE, type UserRow } from '../users.js';

/**
 * Moderation, for whoever runs cubr (decided 2026-11-26). Two ways in, the same actions and the same log:
 * deploy/vps/moderate.sh calls the /internal routes below from inside the auth container, with its
 * internal token (/internal is never routed publicly), and the backoffice (routes/admin.ts) calls the
 * actions directly. Look an account up, rename it, clear its display name and bio, remove its picture,
 * suspend it (suspension.ts) or lift the suspension. Each change is logged with the account's id and who
 * did it, and published as user.updated so the other services (boards, stats, race names) follow.
 */
export type ModRow = UserRow & { suspended_at: Date | null; suspended_note: string | null };
export const MOD_COLUMNS = `${USER_COLUMNS}, suspended_at, suspended_note`;

/** How long the moderation log keeps a record (the online-safety codes, Tier 2: 2 years). */
export const MODERATION_LOG_DAYS = 730;

/** moderate.sh's name in the log; the backoffice's is `admin:<username>`. */
export const VM_ACTOR = 'moderate.sh';

export interface LogEntry {
  action: string;
  who?: { id: string; username: string } | null;
  detail?: string | null;
  actor: string;
  /** the address a backoffice request came from (its sign-ins and actions) */
  ip?: string | null;
}

/** Records what moderation (or the backoffice) did, and forgets records older than MODERATION_LOG_DAYS. */
export async function record(db: Pool | PoolClient, e: LogEntry): Promise<void> {
  await db.query('insert into auth.moderation_log (action, user_id, username, detail, actor, ip) values ($1, $2, $3, $4, $5, $6)', [
    e.action,
    e.who?.id ?? null,
    e.who?.username ?? null,
    e.detail ?? null,
    e.actor,
    e.ip ?? null,
  ]);
  await db.query(`delete from auth.moderation_log where at < now() - interval '${MODERATION_LOG_DAYS} days'`);
}

/** An account as moderate.sh shows it: enough to decide, the email masked. */
export function summary(row: ModRow) {
  return {
    id: row.id,
    username: row.username,
    email: maskEmail(row.email),
    displayName: row.display_name ?? null,
    bio: row.bio ?? null,
    picture: row.avatar_version !== null && row.avatar_version !== undefined,
    private: row.profile_private === true,
    suspendedAt: row.suspended_at,
    suspendedNote: row.suspended_note,
    createdAt: row.created_at,
  };
}

/** Who did it and from where, for the log. */
export interface Actor {
  name: string;
  ip?: string | null;
}

/** The actions, shared by moderate.sh's routes and the backoffice's. */
export function moderationActions(pool: Pool, redis: Redis) {
  async function byUsername(username: string): Promise<ModRow> {
    if (!USERNAME_RE.test(username)) throw notFound('No such account');
    const { rows } = await pool.query<ModRow>(`select ${MOD_COLUMNS} from auth.users where lower(username) = lower($1)`, [username]);
    if (!rows[0]) throw notFound('No such account');
    return rows[0];
  }

  async function byId(id: string): Promise<ModRow> {
    if (!UUID_RE.test(id)) throw notFound('No such account');
    const { rows } = await pool.query<ModRow>(`select ${MOD_COLUMNS} from auth.users where id = $1`, [id]);
    if (!rows[0]) throw notFound('No such account');
    return rows[0];
  }

  /** Publishes the account's public profile after a change, so the other services follow. */
  const changed = (row: ModRow, log: FastifyBaseLogger) => publishSafely(redis, log, 'user.updated', userEventData(toPublicUser(row)));

  // every session ends, sign-in is refused, the profile turns private; the times stay
  async function suspend(user: ModRow, note: string | undefined, by: Actor, log: FastifyBaseLogger): Promise<ModRow> {
    const row = await withTx(pool, async (c) => {
      const { rows } = await c.query<ModRow>(
        `update auth.users set suspended_at = coalesce(suspended_at, now()), suspended_note = $2, profile_private = true where id = $1 returning ${MOD_COLUMNS}`,
        [user.id, note ?? null],
      );
      await c.query('delete from auth.password_resets where user_id = $1', [user.id]);
      // its tokens stop working and the other services see it private, or nothing changes
      const at = Math.floor(Date.now() / 1000);
      const done = redis
        .multi()
        .set(revokedUserKey(user.id), String(at), 'EX', TOKEN_TTL_SEC)
        .sadd(PRIVATE_USERS_KEY, user.id.toLowerCase())
        .exec()
        .then((res) => (res ?? []).every(([err]) => !err));
      if (!(await withTimeout(done, 2000, false))) throw unavailable('Redis is unavailable: nothing changed');
      await record(c, { action: 'suspend', who: user, detail: note, actor: by.name, ip: by.ip });
      return rows[0];
    });
    log.warn({ userId: row.id, by: by.name }, 'moderation: account suspended');
    await changed(row, log);
    return row;
  }

  // it can sign in again; its profile stays private until it changes that
  async function unsuspend(user: ModRow, by: Actor, log: FastifyBaseLogger): Promise<ModRow> {
    const { rows } = await pool.query<ModRow>(`update auth.users set suspended_at = null, suspended_note = null where id = $1 returning ${MOD_COLUMNS}`, [
      user.id,
    ]);
    await record(pool, { action: 'unsuspend', who: user, actor: by.name, ip: by.ip });
    log.warn({ userId: user.id, by: by.name }, 'moderation: suspension lifted');
    return rows[0];
  }

  async function rename(user: ModRow, to: string, by: Actor, log: FastifyBaseLogger): Promise<ModRow> {
    let row: ModRow;
    try {
      ({
        rows: [row],
      } = await pool.query<ModRow>(`update auth.users set username = $2 where id = $1 returning ${MOD_COLUMNS}`, [user.id, to]));
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('Username is already taken');
      throw err;
    }
    await record(pool, { action: 'rename', who: user, detail: `${user.username} -> ${row.username}`, actor: by.name, ip: by.ip });
    log.warn({ userId: user.id, by: by.name }, 'moderation: account renamed');
    await changed(row, log);
    return row;
  }

  async function clearProfile(user: ModRow, by: Actor, log: FastifyBaseLogger): Promise<ModRow> {
    const { rows } = await pool.query<ModRow>(`update auth.users set display_name = null, bio = null where id = $1 returning ${MOD_COLUMNS}`, [user.id]);
    await record(pool, { action: 'clear-profile', who: user, actor: by.name, ip: by.ip });
    log.warn({ userId: user.id, by: by.name }, 'moderation: display name and bio cleared');
    await changed(rows[0], log);
    return rows[0];
  }

  async function removePicture(user: ModRow, by: Actor, log: FastifyBaseLogger): Promise<ModRow> {
    const row = await withTx(pool, async (c) => {
      await c.query('delete from auth.avatars where user_id = $1', [user.id]);
      const { rows } = await c.query<ModRow>(`update auth.users set avatar_version = null where id = $1 returning ${MOD_COLUMNS}`, [user.id]);
      await record(c, { action: 'remove-picture', who: user, actor: by.name, ip: by.ip });
      return rows[0];
    });
    log.warn({ userId: user.id, by: by.name }, 'moderation: profile picture removed');
    await changed(row, log);
    return row;
  }

  return { byUsername, byId, suspend, unsuspend, rename, clearProfile, removePicture };
}

export async function registerModerationRoutes(app: FastifyInstance, { config, pool, redis }: Deps) {
  const internalOnly = { preHandler: requireInternal(config.internalToken, app.log) };
  type Named = { Params: { username: string } };
  const mod = moderationActions(pool, redis);
  const vm: Actor = { name: VM_ACTOR };

  app.get<Named>('/internal/moderation/users/:username', internalOnly, async (req) => ({ user: summary(await mod.byUsername(req.params.username)) }));

  // the moderation log, newest first
  app.get('/internal/moderation/log', internalOnly, async (req) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }), req.query ?? {});
    const { rows } = await pool.query<{
      at: Date;
      action: string;
      user_id: string | null;
      username: string | null;
      detail: string | null;
      actor: string | null;
    }>('select at, action, user_id, username, detail, actor from auth.moderation_log order by at desc, id desc limit $1', [limit]);
    return { log: rows.map((r) => ({ at: r.at, action: r.action, userId: r.user_id, username: r.username, detail: r.detail, actor: r.actor })) };
  });

  // what another service did (a race room's chat cleared): moderate.sh records it here
  app.post('/internal/moderation/log', internalOnly, async (req, reply) => {
    const { action, detail } = parse(z.object({ action: z.enum(['clear-chat']), detail: z.string().trim().max(200).optional() }), req.body ?? {});
    await record(pool, { action, detail, actor: VM_ACTOR });
    return reply.code(204).send();
  });

  app.post<Named>('/internal/moderation/users/:username/suspend', internalOnly, async (req) => {
    const { note } = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {});
    return { user: summary(await mod.suspend(await mod.byUsername(req.params.username), note, vm, req.log)) };
  });

  app.post<Named>('/internal/moderation/users/:username/unsuspend', internalOnly, async (req) => ({
    user: summary(await mod.unsuspend(await mod.byUsername(req.params.username), vm, req.log)),
  }));

  app.post<Named>('/internal/moderation/users/:username/rename', internalOnly, async (req) => {
    const { to } = parse(z.object({ to: usernameSchema }), req.body ?? {});
    return { user: summary(await mod.rename(await mod.byUsername(req.params.username), to, vm, req.log)) };
  });

  app.post<Named>('/internal/moderation/users/:username/clear-profile', internalOnly, async (req) => ({
    user: summary(await mod.clearProfile(await mod.byUsername(req.params.username), vm, req.log)),
  }));

  app.post<Named>('/internal/moderation/users/:username/remove-picture', internalOnly, async (req) => ({
    user: summary(await mod.removePicture(await mod.byUsername(req.params.username), vm, req.log)),
  }));

  // the backoffice's authenticator app, removed (a lost phone): the next opening sets up a new one.
  // Only from the VM: the backoffice itself can't take its own second factor away.
  app.post<Named>('/internal/moderation/users/:username/reset-admin-two-factor', internalOnly, async (req) => {
    const user = await mod.byUsername(req.params.username);
    const { rowCount } = await pool.query('delete from auth.admin_two_factor where user_id = $1', [user.id]);
    if (rowCount) await record(pool, { action: 'admin-two-factor-reset', who: user, actor: VM_ACTOR });
    req.log.warn({ userId: user.id }, 'backoffice: two-factor removed from the VM');
    return { removed: (rowCount ?? 0) > 0 };
  });
}
