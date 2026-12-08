// The solve service's backoffice routes (routes/admin.ts), internal only: the stats, one account's
// solving, the counts for a page of accounts, and removing a solve the way its owner's delete would.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeIntegration, startTestServer, type TestServer } from '@cubr/testkit';
import { migrations } from '../src/migrations.js';
import { registerRoutes } from '../src/routes/index.js';

describeIntegration('solve backoffice routes', () => {
  let s: TestServer;
  const internal = () => ({ 'x-internal-token': s.config.internalToken });
  const user = { id: randomUUID(), username: 'flagged' };
  const other = { id: randomUUID(), username: 'bystander' };
  const solveIds: string[] = [];

  beforeAll(async () => {
    s = await startTestServer({
      service: 'solve',
      infoPrefixes: ['/api/solves'],
      schemas: [{ schema: 'solve', migrations }],
      routes: ({ app, config, pool, redis, auth }) => registerRoutes(app, { config, pool, redis, auth }),
    });
    for (const [u, times] of [
      [user, [2600, 15000, 16000]],
      [other, [20000]],
    ] as const) {
      const token = await s.token(u);
      const session = (await s.request('POST', '/api/sessions', { token, body: { name: 'main', event: '333' } })).json().session as { id: string };
      for (const timeMs of times) {
        const id = randomUUID();
        if (u === user) solveIds.push(id);
        const res = await s.request('POST', '/api/solves', { token, body: { id, sessionId: session.id, timeMs, scramble: "R U R' U'" } });
        expect(res.statusCode, res.body).toBe(201);
      }
    }
  });
  afterAll(async () => {
    await s?.close();
  });

  it('are refused without the internal token', async () => {
    for (const [method, url] of [
      ['GET', '/internal/admin/stats'],
      ['POST', '/internal/admin/counts'],
      ['GET', `/internal/admin/users/${user.id}`],
      ['DELETE', `/internal/admin/solves/${solveIds[0]}?userId=${user.id}&username=x`],
    ] as const) {
      expect((await s.request(method, url, { body: method === 'POST' ? { userIds: [] } : undefined })).statusCode, url).toBe(403);
    }
  });

  it('count solves, cubers and the days, zero-filled', async () => {
    const res = await s.request('GET', '/internal/admin/stats?days=7', { headers: internal() });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.totals).toEqual({ solves: 4, solvers: 2, sessions: expect.any(Number) });
    expect(body.active).toEqual({ d1: 2, d7: 2, d30: 2 });
    expect(body.days).toHaveLength(7);
    expect(body.days[6]).toMatchObject({ solves: 4, solvers: 2, imported: 0 });
    expect(body.days[0]).toMatchObject({ solves: 0, solvers: 0 });
    expect(body.events).toEqual([{ event: '333', solves: 4, solvers: 2 }]);
    expect(body.daily).toHaveLength(7);
    expect((await s.request('GET', '/internal/admin/stats?days=5000', { headers: internal() })).statusCode).toBe(400);
  });

  it("give a page of accounts' counts, and one account's solving", async () => {
    const counts = await s.request('POST', '/internal/admin/counts', { headers: internal(), body: { userIds: [user.id, other.id, randomUUID()] } });
    expect(counts.json().counts[user.id].solves).toBe(3);
    expect(Object.keys(counts.json().counts)).toHaveLength(2);
    const detail = (await s.request('GET', `/internal/admin/users/${user.id}`, { headers: internal() })).json();
    expect(detail.events).toEqual([expect.objectContaining({ event: '333', solves: 3, bestMs: 2600 })]);
    expect(detail.recent).toHaveLength(3);
    expect(detail.recent[0]).toMatchObject({ event: '333', session: 'main', practice: false });
  });

  it("remove a solve only with its owner's id, and send solve.deleted without a time zone", async () => {
    const wrong = await s.request('DELETE', `/internal/admin/solves/${solveIds[0]}?userId=${other.id}&username=bystander`, { headers: internal() });
    expect(wrong.statusCode).toBe(404);
    const res = await s.request('DELETE', `/internal/admin/solves/${solveIds[0]}?userId=${user.id}&username=flagged`, { headers: internal() });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().solve).toMatchObject({ id: solveIds[0], timeMs: 2600 });
    const { rows } = await s.pool.query(`select payload from solve.outbox where type = 'solve.deleted'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({ userId: user.id, username: 'flagged', solveId: solveIds[0], timeMs: 2600 });
    expect(rows[0].payload).not.toHaveProperty('tz');
    expect((await s.request('DELETE', `/internal/admin/solves/${solveIds[0]}?userId=${user.id}&username=flagged`, { headers: internal() })).statusCode).toBe(
      404,
    );
  });
});
