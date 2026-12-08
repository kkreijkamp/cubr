// The backoffice API (routes/admin.ts) against a real Postgres and Redis: who gets in (only an id in
// ADMIN_USER_IDS, signed in, with the password and an authenticator code), how long a session lasts and
// what ends it, the limits on wrong attempts, and the actions and their log.
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { revokedUserKey, signToken } from '@cubr/common';
import { describeIntegration, startTestServer, type TestServer } from '@cubr/testkit';
import { adminSessionKey, ADMIN_IDLE_SEC } from '../src/admin/access.js';
import { totpCode, totpStep, base32Decode } from '../src/admin/totp.js';
import { migrations } from '../src/migrations.js';
import { registerRoutes } from '../src/routes/index.js';

const outbox = vi.hoisted(() => [] as { to: string; subject: string; text: string }[]);
vi.mock('../src/mail.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mail.js')>();
  return {
    ...real,
    sendMail: (...args: Parameters<typeof real.sendMail>) => {
      outbox.push(args[1]);
      return Promise.resolve();
    },
  };
});

const ADMIN_ID = '0a0a0a0a-1111-4222-8333-444444444444';
const SECOND_ADMIN_ID = '0b0b0b0b-1111-4222-8333-444444444444';
const PASSWORD = 'admin password 1';

let ipCount = 0;
const freshIp = () => `10.9.${Math.floor(++ipCount / 250)}.${(ipCount % 250) + 1}`;

describeIntegration('backoffice API', () => {
  let s: TestServer;
  let adminToken: string;
  let secret = '';
  /**
   * A code from the authenticator app, half a minute after the last one: a code works once and only
   * near its moment, so the tests move the clock on (Date.now, which the codes, sessions and tokens read).
   */
  const realNow = Date.now.bind(Date);
  let offset = 0;
  function nextCode(): string {
    offset += 30_000;
    return totpCode(base32Decode(secret)!, totpStep(Date.now()));
  }

  beforeAll(async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('ADMIN_USER_IDS', `${ADMIN_ID}, ${SECOND_ADMIN_ID}, not-an-id`);
    s = await startTestServer({
      service: 'auth',
      infoPrefixes: ['/api/auth'],
      schemas: [{ schema: 'auth', migrations }],
      routes: ({ app, config, pool, redis, auth }) => registerRoutes(app, { config, pool, redis, auth }),
    });
    const hash = await bcrypt.hash(PASSWORD, 4);
    await s.pool.query(
      `insert into auth.users (id, username, email, password_hash) values ($1, 'boss', 'boss@example.com', $3), ($2, 'boss2', 'boss2@example.com', $3)`,
      [ADMIN_ID, SECOND_ADMIN_ID, hash],
    );
    adminToken = await s.token({ id: ADMIN_ID, username: 'boss' });
  });
  afterAll(async () => {
    await s?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  let n = 0;
  async function signUp() {
    const i = ++n;
    const res = await s.request('POST', '/api/auth/register', {
      body: { username: `member_${i}`, email: `member${i}@example.com`, password: 'member password' },
      ip: freshIp(),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as { token: string; user: { id: string; username: string } };
  }

  const asAdmin = (method: 'GET' | 'POST' | 'DELETE', url: string, session?: string, body?: unknown, token = adminToken, ip = freshIp()) =>
    s.request(method, url, { token, ip, ...(body === undefined ? {} : { body }), ...(session ? { headers: { 'x-admin-session': session } } : {}) });

  /** Opens a backoffice session with the password and a fresh code. */
  async function open(token = adminToken): Promise<string> {
    const res = await asAdmin('POST', '/api/admin/session', undefined, { password: PASSWORD, code: nextCode() }, token);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { session: string }).session;
  }

  describe('to anyone else it does not exist', () => {
    const routes: ['GET' | 'POST' | 'DELETE', string][] = [
      ['GET', '/api/admin/session'],
      ['POST', '/api/admin/session'],
      ['POST', '/api/admin/two-factor/setup'],
      ['GET', '/api/admin/overview'],
      ['GET', '/api/admin/users'],
      ['GET', `/api/admin/users/${ADMIN_ID}`],
      ['POST', `/api/admin/users/${ADMIN_ID}/suspend`],
      ['GET', '/api/admin/log'],
    ];

    it('answers 404, exactly as for a route that does not exist: signed out, or signed in as a member', async () => {
      const member = await signUp();
      for (const [method, url] of routes) {
        for (const token of [undefined, member.token, 'not.a.token']) {
          const res = await s.request(method, url, { token, ip: freshIp(), body: method === 'GET' ? undefined : {} });
          expect(res.statusCode, `${method} ${url}`).toBe(404);
          expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: `Route ${method} ${url} not found` } });
        }
      }
    });

    it('even with a token naming an admin, signed with another key', async () => {
      const forged = (await signToken('some-other-secret', { id: ADMIN_ID, username: 'boss' })).token;
      expect((await s.request('GET', '/api/admin/session', { token: forged })).statusCode).toBe(404);
    });

    it("even for a member who takes an admin's old username", async () => {
      await s.pool.query(`update auth.users set username = 'boss_old' where id = $1`, [ADMIN_ID]);
      const member = await signUp();
      await s.pool.query(`update auth.users set username = 'boss' where id = $1`, [member.user.id]);
      const token = await s.token({ id: member.user.id, username: 'boss' });
      expect((await s.request('GET', '/api/admin/session', { token })).statusCode).toBe(404);
      await s.pool.query(`update auth.users set username = $2 where id = $1`, [member.user.id, member.user.username]);
      await s.pool.query(`update auth.users set username = 'boss' where id = $1`, [ADMIN_ID]);
    });

    it('/api/auth/me tells only an admin', async () => {
      const member = await signUp();
      expect((await s.request('GET', '/api/auth/me', { token: member.token })).json().user.admin).toBeUndefined();
      expect((await s.request('GET', '/api/auth/me', { token: adminToken })).json().user.admin).toBe(true);
    });
  });

  describe('two-factor setup, then sessions', () => {
    it('starts without two-factor, and no session can open before it', async () => {
      const res = await asAdmin('GET', '/api/admin/session');
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({ username: 'boss', twoFactor: false, session: null });
      expect((await asAdmin('POST', '/api/admin/session', undefined, { password: PASSWORD, code: '000000' })).statusCode).toBe(409);
    });

    it('sets up with the password and the first code, which opens a session and emails the admin', async () => {
      expect((await asAdmin('POST', '/api/admin/two-factor/setup', undefined, { password: 'wrong' })).statusCode).toBe(403);
      const setup = await asAdmin('POST', '/api/admin/two-factor/setup', undefined, { password: PASSWORD });
      expect(setup.statusCode, setup.body).toBe(200);
      ({ secret } = setup.json() as { secret: string });
      expect(setup.json().uri).toContain(`secret=${secret}`);
      // the first code needs the password again
      expect((await asAdmin('POST', '/api/admin/two-factor', undefined, { password: 'wrong', code: nextCode() })).statusCode).toBe(403);
      const confirm = await asAdmin('POST', '/api/admin/two-factor', undefined, { password: PASSWORD, code: nextCode() });
      expect(confirm.statusCode, confirm.body).toBe(200);
      expect(confirm.json().session).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(outbox.map((m) => m.subject)).toEqual(
        expect.arrayContaining(['Two-factor sign-in was set up for the cubr backoffice', 'The cubr backoffice was opened']),
      );
      // set up once; only the server can take it away
      expect((await asAdmin('POST', '/api/admin/two-factor/setup', undefined, { password: PASSWORD })).statusCode).toBe(409);
      await s.redis.del('rl:admin-fail:' + ADMIN_ID);
    });

    it('opens with the password and a code; a session is needed for everything else', async () => {
      expect((await asAdmin('GET', '/api/admin/overview')).statusCode).toBe(403);
      expect((await asAdmin('GET', '/api/admin/overview', 'x'.repeat(43))).statusCode).toBe(403);
      const session = await open();
      const res = await asAdmin('GET', '/api/admin/overview', session);
      expect(res.statusCode, res.body).toBe(200);
      expect(Number(res.headers['x-admin-session-expires'])).toBeGreaterThan(Date.now() / 1000);
      expect((await asAdmin('GET', '/api/admin/session', session)).json().session).not.toBeNull();
    });

    it('takes a code only once', async () => {
      const code = nextCode();
      expect((await asAdmin('POST', '/api/admin/session', undefined, { password: PASSWORD, code })).statusCode).toBe(200);
      expect((await asAdmin('POST', '/api/admin/session', undefined, { password: PASSWORD, code })).statusCode).toBe(403);
      await s.redis.del('rl:admin-fail:' + ADMIN_ID);
    });

    it('is only good with the sign-in token it was opened with, and only for its admin', async () => {
      const session = await open();
      const otherToken = await s.token({ id: ADMIN_ID, username: 'boss' });
      expect((await asAdmin('GET', '/api/admin/users', session, undefined, otherToken)).statusCode).toBe(403);
      const secondAdmin = await s.token({ id: SECOND_ADMIN_ID, username: 'boss2' });
      expect((await asAdmin('GET', '/api/admin/users', session, undefined, secondAdmin)).statusCode).toBe(403);
      expect((await asAdmin('GET', '/api/admin/users', session)).statusCode).toBe(200);
    });

    it('ends on closing it, on signing out everywhere, and when its time is up', async () => {
      const closed = await open();
      expect((await asAdmin('DELETE', '/api/admin/session', closed)).statusCode).toBe(204);
      expect((await asAdmin('GET', '/api/admin/users', closed)).statusCode).toBe(403);

      const expired = await open();
      const key = adminSessionKey(expired);
      expect(await s.redis.ttl(key)).toBeLessThanOrEqual(ADMIN_IDLE_SEC);
      // opened over 2 hours ago: over, however recently it was used
      const stored = JSON.parse((await s.redis.get(key))!) as { at: number };
      await s.redis.set(key, JSON.stringify({ ...stored, at: stored.at - 2 * 3600 - 1 }), 'EX', 60);
      expect((await asAdmin('GET', '/api/admin/users', expired)).statusCode).toBe(403);
      expect(await s.redis.exists(key)).toBe(0);

      const token = await s.token({ id: ADMIN_ID, username: 'boss' });
      const revoked = await open(token);
      await s.redis.set(revokedUserKey(ADMIN_ID), String(Math.floor(Date.now() / 1000)), 'EX', 60);
      expect((await asAdmin('GET', '/api/admin/users', revoked, undefined, token)).statusCode).toBe(404);
      await s.redis.del(revokedUserKey(ADMIN_ID));
      adminToken = await s.token({ id: ADMIN_ID, username: 'boss' });
    });

    it('refuses after 5 wrong attempts per account for 15 minutes, logs them, and emails the admin once', async () => {
      await s.redis.del('rl:admin-fail:' + ADMIN_ID);
      const before = outbox.length;
      for (let i = 0; i < 5; i++) {
        expect((await asAdmin('POST', '/api/admin/session', undefined, { password: 'nope', code: '123456' })).statusCode).toBe(403);
      }
      // now even the right password and code are refused
      expect((await asAdmin('POST', '/api/admin/session', undefined, { password: PASSWORD, code: nextCode() })).statusCode).toBe(429);
      expect(outbox.slice(before).map((m) => m.subject)).toEqual(['Wrong passwords or codes for the cubr backoffice']);
      expect(await s.redis.ttl('rl:admin-fail:' + ADMIN_ID)).toBeGreaterThan(14 * 60);
      const { rows } = await s.pool.query(`select count(*)::int as n from auth.moderation_log where action = 'admin-sign-in-failed' and ip is not null`);
      expect(rows[0].n).toBeGreaterThanOrEqual(5);
      await s.redis.del('rl:admin-fail:' + ADMIN_ID);
    });

    it('refuses a suspended admin account (suspended from the VM)', async () => {
      await s.pool.query('update auth.users set suspended_at = now() where id = $1', [SECOND_ADMIN_ID]);
      const token = await s.token({ id: SECOND_ADMIN_ID, username: 'boss2' });
      expect((await s.request('GET', '/api/admin/session', { token })).statusCode).toBe(404);
      await s.pool.query('update auth.users set suspended_at = null where id = $1', [SECOND_ADMIN_ID]);
    });
  });

  describe('accounts', () => {
    it('lists and searches accounts, emails masked', async () => {
      const session = await open();
      const member = await signUp();
      const list = await asAdmin('GET', `/api/admin/users?q=${member.user.username}`, session);
      expect(list.statusCode, list.body).toBe(200);
      const body = list.json() as { total: number; users: { username: string; email: string; solves: number | null }[] };
      expect(body.total).toBe(1);
      expect(body.users[0]).toMatchObject({ username: member.user.username, email: 'm***@example.com', solves: null });
      // a LIKE wildcard is searched as itself
      expect((await asAdmin('GET', '/api/admin/users?q=%25', session)).json().total).toBe(0);
      expect((await asAdmin('GET', '/api/admin/users?sort=nope', session)).statusCode).toBe(400);
    });

    it('suspends, renames, clears, signs out and lifts, each in the log with the admin and address', async () => {
      const session = await open();
      const member = await signUp();
      const id = member.user.id;
      const ip = '198.51.100.23';
      const act = (path: string, body?: unknown) => asAdmin('POST', `/api/admin/users/${id}/${path}`, session, body ?? {}, adminToken, ip);

      expect((await act('suspend', { note: 'spam' })).json().user.suspended).toBe(true);
      expect((await s.request('GET', '/api/auth/me', { token: member.token })).statusCode).toBe(401);
      expect((await act('rename', { to: `renamed_${n}` })).json().user.username).toBe(`renamed_${n}`);
      expect((await act('rename', { to: 'boss' })).statusCode).toBe(409);
      expect((await act('clear-profile')).statusCode).toBe(200);
      expect((await act('remove-picture')).statusCode).toBe(200);
      expect((await act('sign-out')).statusCode).toBe(200);
      expect((await act('unsuspend')).json().user.suspended).toBe(false);

      const email = await asAdmin('GET', `/api/admin/users/${id}/email`, session, undefined, adminToken, ip);
      expect(email.json()).toEqual({ email: `member${n}@example.com` });

      const log = (await asAdmin('GET', `/api/admin/log?userId=${id}`, session)).json() as { log: { action: string; actor: string; ip: string }[] };
      expect(log.log.map((e) => e.action)).toEqual(['view-email', 'unsuspend', 'sign-out-everywhere', 'remove-picture', 'clear-profile', 'rename', 'suspend']);
      expect(log.log.every((e) => e.actor === 'admin:boss' && e.ip === ip)).toBe(true);

      const detail = await asAdmin('GET', `/api/admin/users/${id}`, session);
      expect(detail.statusCode).toBe(200);
      expect(detail.json().log).toHaveLength(7);
      expect(detail.json().solving).toBeNull(); // no solve service in this test
    });

    it("never acts on an admin's account", async () => {
      const session = await open();
      for (const id of [ADMIN_ID, SECOND_ADMIN_ID]) {
        expect((await asAdmin('POST', `/api/admin/users/${id}/suspend`, session, {})).statusCode).toBe(409);
      }
    });

    it('moderate.sh can still do it all, and is named in the log', async () => {
      const member = await signUp();
      const res = await s.request('POST', `/internal/moderation/users/${member.user.username}/suspend`, {
        headers: { 'x-internal-token': s.config.internalToken },
        body: {},
      });
      expect(res.statusCode).toBe(200);
      const { rows } = await s.pool.query(`select actor from auth.moderation_log where user_id = $1`, [member.user.id]);
      expect(rows).toEqual([{ actor: 'moderate.sh' }]);
    });

    it('two-factor can be removed from the VM only, and the next opening sets it up again', async () => {
      const res = await s.request('POST', '/internal/moderation/users/boss/reset-admin-two-factor', {
        headers: { 'x-internal-token': s.config.internalToken },
      });
      expect(res.json()).toEqual({ removed: true });
      expect((await asAdmin('GET', '/api/admin/session')).json().twoFactor).toBe(false);
    });
  });
});
