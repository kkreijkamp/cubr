import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from '@cubr/common';

// ---------------------------------------------------------------------------------------------
// Who may open the backoffice, and its sessions (routes/admin.ts). Four locks, all needed:
//   1. the account's id is in ADMIN_USER_IDS, the auth service's environment on the VM: no request,
//      database row or token can make anyone an admin, and a renamed account stays what it was;
//   2. a valid sign-in token that isn't revoked (the usual sign-in);
//   3. the password and a code from an authenticator app, asked again on opening the backoffice;
//   4. a backoffice session, sent in its own header (never a cookie, so another site can't make the
//      browser send it), kept in Redis for 15 idle minutes and 2 hours at most, tied to the sign-in
//      token it was opened with: signing out or a password change ends it too. Redis down: refused.
// To anyone else every backoffice route is a 404, the same as a route that doesn't exist.
// ---------------------------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The header the web app sends the backoffice session in. */
export const ADMIN_SESSION_HEADER = 'x-admin-session';
/** A session ends after this long without a request... */
export const ADMIN_IDLE_SEC = 15 * 60;
/** ...and this long after it was opened, whatever happens. */
export const ADMIN_MAX_SEC = 2 * 3600;
/** Wrong passwords or codes before the backoffice refuses for a while, per account and per address. */
export const ADMIN_ATTEMPTS = { perAccount: 5, perAddress: 10, windowSec: 15 * 60 };
/** A two-factor setup waits this long for its first code. */
export const ADMIN_SETUP_SEC = 10 * 60;

/**
 * ADMIN_USER_IDS: account ids (not usernames), separated by commas or spaces. Anything that isn't an id
 * is left out and reported, so a typo can't widen the list.
 */
export function parseAdminIds(raw: string | undefined): { ids: ReadonlySet<string>; invalid: string[] } {
  const ids = new Set<string>();
  const invalid: string[] = [];
  for (const part of (raw ?? '').split(/[\s,]+/)) {
    if (!part) continue;
    if (UUID_RE.test(part)) ids.add(part.toLowerCase());
    else invalid.push(part);
  }
  return { ids, invalid };
}

export interface AdminSession {
  userId: string;
  /** the sign-in token's id: the session is only good with that token */
  jti: string;
  /** opened, unix seconds */
  at: number;
  ip: string;
}

/** Only the session's SHA-256 is a key: a look at Redis gives nobody a working session. */
export function adminSessionKey(session: string): string {
  return `auth:admin:session:${createHash('sha256').update(session).digest('hex')}`;
}

export function adminSetupKey(userId: string): string {
  return `auth:admin:totp-setup:${userId}`;
}

/** How long a session has left from `now` (unix seconds): idle time, capped by its last moment. */
export function sessionTtl(at: number, now: number): number {
  return Math.min(ADMIN_IDLE_SEC, at + ADMIN_MAX_SEC - now);
}

/** Opens a session: a random 256-bit value, returned once; only its hash is kept. */
export async function openAdminSession(
  redis: Redis,
  s: Omit<AdminSession, 'at'>,
  now = Math.floor(Date.now() / 1000),
): Promise<{ session: string; expiresAt: number }> {
  const session = randomBytes(32).toString('base64url');
  const value: AdminSession = { ...s, at: now };
  await redis.set(adminSessionKey(session), JSON.stringify(value), 'EX', ADMIN_IDLE_SEC);
  return { session, expiresAt: now + ADMIN_IDLE_SEC };
}

/**
 * The session, if it's alive and belongs to this sign-in token, with its idle time renewed (never past
 * ADMIN_MAX_SEC). Throws when Redis can't answer: the caller refuses rather than let anyone in.
 */
export async function useAdminSession(
  redis: Redis,
  session: string | undefined,
  token: { id: string; jti: string },
  now = Math.floor(Date.now() / 1000),
): Promise<(AdminSession & { expiresAt: number }) | null> {
  if (!session || session.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(session)) return null;
  const key = adminSessionKey(session);
  const raw = await redis.get(key);
  if (!raw) return null;
  let s: AdminSession;
  try {
    s = JSON.parse(raw) as AdminSession;
  } catch {
    return null;
  }
  if (s.userId !== token.id || s.jti !== token.jti) return null;
  const ttl = sessionTtl(s.at, now);
  if (ttl <= 0) {
    await redis.del(key);
    return null;
  }
  await redis.expire(key, ttl);
  return { ...s, expiresAt: now + ttl };
}

export async function closeAdminSession(redis: Redis, session: string | undefined): Promise<void> {
  if (session) await redis.del(adminSessionKey(session));
}
