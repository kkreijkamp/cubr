import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { notFound, parse, requireInternal, withTx } from '@cubr/common';
import type { RouteContext } from '../context.js';
import { SOLVE_COLUMNS, type SolveRow } from '../mapping.js';
import { enqueue } from '../outbox.js';
import { solveDeletedPayload } from '../repo.js';
import { idParams, internalParams } from '../schemas.js';

/**
 * What the backoffice (the auth service's routes/admin.ts) reads from and does to solves, over the
 * internal routes only: /internal is never routed publicly and every call carries the internal token.
 * The auth service checks who's asking (an admin with an open backoffice session) before calling.
 *   GET    /internal/admin/stats?days=      solves, cubers and the daily challenge, day by day (UTC)
 *   POST   /internal/admin/counts           solves and the last solve of up to 200 accounts
 *   GET    /internal/admin/users/:userId    one account's solving: per event, the latest solves
 *   DELETE /internal/admin/solves/:id       removes a solve as its owner's delete would (stats and the
 *                                           boards follow the solve.deleted event)
 */
const daysQuery = z.object({ days: z.coerce.number().int().min(7).max(365).default(30) });
const countsBody = z.object({ userIds: z.array(z.string().uuid()).max(200) });
const deleteQuery = z.object({ userId: z.string().uuid(), username: z.string().min(1).max(64) });

type Day = { day: string };
const num = (v: string | number | null | undefined) => Number(v ?? 0);

export function registerAdminRoutes(app: FastifyInstance, { config, pool }: RouteContext): void {
  const internalOnly = { preHandler: requireInternal(config.internalToken, app.log) };

  app.get('/internal/admin/stats', internalOnly, async (req) => {
    const { days } = parse(daysQuery, req.query ?? {});
    const [totals, active, perDay, events, sources, daily, reminders] = await Promise.all([
      pool.query<{ solves: string; solvers: string; sessions: string }>(
        `SELECT (SELECT count(*) FROM solve.solves) AS solves,
                (SELECT count(DISTINCT user_id) FROM solve.solves) AS solvers,
                (SELECT count(*) FROM solve.sessions) AS sessions`,
      ),
      // cubers who added a solve (any way: timer, race, daily, import) in the last day, week, month
      pool.query<{ d1: string; d7: string; d30: string }>(
        `SELECT count(DISTINCT user_id) FILTER (WHERE inserted_at > now() - interval '1 day') AS d1,
                count(DISTINCT user_id) FILTER (WHERE inserted_at > now() - interval '7 days') AS d7,
                count(DISTINCT user_id) AS d30
           FROM solve.solves WHERE inserted_at > now() - interval '30 days'`,
      ),
      // by the day the solve reached the server (imports count on the day they came in)
      pool.query<Day & { solves: string; solvers: string; imported: string }>(
        `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(s.id) AS solves, count(DISTINCT s.user_id) AS solvers,
                count(s.id) FILTER (WHERE s.source = 'import') AS imported
           FROM generate_series((now() AT TIME ZONE 'UTC')::date - ($1::int - 1), (now() AT TIME ZONE 'UTC')::date, interval '1 day') AS d(day)
           LEFT JOIN solve.solves s ON (s.inserted_at AT TIME ZONE 'UTC')::date = d.day::date
          GROUP BY d.day ORDER BY d.day`,
        [days],
      ),
      pool.query<{ event: string; solves: string; solvers: string }>(
        `SELECT event, count(*) AS solves, count(DISTINCT user_id) AS solvers
           FROM solve.solves WHERE inserted_at > now() - make_interval(days => $1::int) AND source <> 'import'
          GROUP BY event ORDER BY count(*) DESC`,
        [days],
      ),
      pool.query<{ source: string; solves: string }>(
        `SELECT source, count(*) AS solves FROM solve.solves WHERE inserted_at > now() - make_interval(days => $1::int)
          GROUP BY source ORDER BY count(*) DESC`,
        [days],
      ),
      pool.query<Day & { players: string; finished: string }>(
        `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(DISTINCT a.user_id) AS players,
                (SELECT count(*) FROM (SELECT 1 FROM solve.daily_attempts f WHERE f.daily_date = d.day::date
                   GROUP BY f.user_id, f.event HAVING count(*) >= 5) done) AS finished
           FROM generate_series((now() AT TIME ZONE 'UTC')::date - ($1::int - 1), (now() AT TIME ZONE 'UTC')::date, interval '1 day') AS d(day)
           LEFT JOIN solve.daily_attempts a ON a.daily_date = d.day::date
          GROUP BY d.day ORDER BY d.day`,
        [days],
      ),
      pool.query<{ browsers: string; cubers: string }>('SELECT count(*) AS browsers, count(DISTINCT user_id) AS cubers FROM solve.push_subscriptions'),
    ]);
    const t = totals.rows[0];
    const a = active.rows[0];
    return {
      totals: { solves: num(t.solves), solvers: num(t.solvers), sessions: num(t.sessions) },
      active: { d1: num(a.d1), d7: num(a.d7), d30: num(a.d30) },
      days: perDay.rows.map((r) => ({ day: r.day, solves: num(r.solves), solvers: num(r.solvers), imported: num(r.imported) })),
      events: events.rows.map((r) => ({ event: r.event, solves: num(r.solves), solvers: num(r.solvers) })),
      sources: sources.rows.map((r) => ({ source: r.source, solves: num(r.solves) })),
      daily: daily.rows.map((r) => ({ day: r.day, players: num(r.players), finished: num(r.finished) })),
      reminders: { browsers: num(reminders.rows[0].browsers), cubers: num(reminders.rows[0].cubers) },
    };
  });

  app.post('/internal/admin/counts', internalOnly, async (req) => {
    const { userIds } = parse(countsBody, req.body ?? {});
    if (userIds.length === 0) return { counts: {} };
    const { rows } = await pool.query<{ user_id: string; solves: string; last: Date | null }>(
      `SELECT user_id, count(*) AS solves, max(inserted_at) AS last FROM solve.solves WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
      [userIds.map((id) => id.toLowerCase())],
    );
    return { counts: Object.fromEntries(rows.map((r) => [r.user_id, { solves: num(r.solves), lastSolveAt: r.last }])) };
  });

  app.get('/internal/admin/users/:userId', internalOnly, async (req) => {
    const { userId } = parse(internalParams, req.params);
    const id = userId.toLowerCase();
    const [events, recent, daily, reminders] = await Promise.all([
      pool.query<{ event: string; solves: string; best: number | null; first: Date; last: Date }>(
        `SELECT s.event, count(*) AS solves,
                min(CASE WHEN s.penalty = 'OK' THEN s.time_ms WHEN s.penalty = '+2' THEN s.time_ms + 2000 END)
                  FILTER (WHERE NOT ss.practice) AS best,
                min(s.created_at) AS first, max(s.created_at) AS last
           FROM solve.solves s JOIN solve.sessions ss ON ss.id = s.session_id
          WHERE s.user_id = $1 GROUP BY s.event ORDER BY count(*) DESC`,
        [id],
      ),
      pool.query<SolveRow & { session_name: string; practice: boolean }>(
        `SELECT s.id, s.event, s.time_ms, s.penalty, s.source, s.daily_date, s.created_at, ss.name AS session_name, ss.practice
           FROM solve.solves s JOIN solve.sessions ss ON ss.id = s.session_id
          WHERE s.user_id = $1 ORDER BY s.created_at DESC, s.id DESC LIMIT 50`,
        [id],
      ),
      pool.query<{ days: string }>('SELECT count(DISTINCT daily_date) AS days FROM solve.daily_attempts WHERE user_id = $1', [id]),
      pool.query<{ n: string }>('SELECT count(*) AS n FROM solve.push_subscriptions WHERE user_id = $1', [id]),
    ]);
    return {
      events: events.rows.map((r) => ({ event: r.event, solves: num(r.solves), bestMs: r.best, first: r.first, last: r.last })),
      recent: recent.rows.map((r) => ({
        id: r.id,
        event: r.event,
        timeMs: r.time_ms,
        penalty: r.penalty,
        source: r.source,
        createdAt: r.created_at,
        session: r.session_name,
        practice: r.practice,
        ...(r.daily_date ? { daily: true } : {}),
      })),
      dailyDays: num(daily.rows[0].days),
      reminderBrowsers: num(reminders.rows[0].n),
    };
  });

  // the owner's id and name come with it: the solve must be theirs, and solve.deleted carries the name.
  // No time zone: stats keeps the one it has for them.
  app.delete('/internal/admin/solves/:id', internalOnly, async (req) => {
    const { id } = parse(idParams, req.params);
    const { userId, username } = parse(deleteQuery, req.query ?? {});
    const owner = { id: userId.toLowerCase(), username, jti: '', exp: 0 };
    const row = await withTx(pool, async (client) => {
      const { rows } = await client.query<SolveRow>(`DELETE FROM solve.solves WHERE id = $1 AND user_id = $2 RETURNING ${SOLVE_COLUMNS}`, [id, owner.id]);
      if (!rows[0]) throw notFound('solve not found');
      const payload = solveDeletedPayload(owner, rows[0], '');
      delete payload.tz;
      await enqueue(client, 'solve.deleted', payload);
      return rows[0];
    });
    req.log.warn({ userId: owner.id, solveId: row.id }, 'backoffice: solve removed');
    return { solve: { id: row.id, event: row.event, timeMs: row.time_ms, penalty: row.penalty, createdAt: row.created_at } };
  });
}
