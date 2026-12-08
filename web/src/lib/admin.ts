// The backoffice's client (pages/AdminPage.tsx; the server is services/auth/src/routes/admin.ts).
// The backoffice session lives in this module's memory only: never in storage, so it's gone with the
// tab or a reload (the server ends it after 15 idle minutes anyway), and it goes in its own header,
// never a cookie. A 403 on a data route means the session ended: the page asks for the password and
// a code again.
import { request, requestRaw } from './api';

let session: string | null = null;
let expiresAt = 0;
const listeners = new Set<() => void>();

export function adminSession(): { session: string | null; expiresAt: number } {
  return { session, expiresAt };
}
export function onAdminSession(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function setSession(s: string | null, until = 0): void {
  session = s;
  expiresAt = until;
  for (const fn of listeners) fn();
}

async function withSession<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  try {
    const r = await requestRaw<T>(method, path, body, { signal, timeoutMs: 20_000, headers: session ? { 'X-Admin-Session': session } : {} });
    // each answer moves the idle end on: the server says when
    const until = Number(r.headers.get('X-Admin-Session-Expires'));
    if (session && until && until !== expiresAt) setSession(session, until);
    return r.data;
  } catch (err) {
    if ((err as { status?: number }).status === 403) setSession(null);
    throw err;
  }
}

export type Days = 7 | 30 | 90;

export interface Overview {
  days: number;
  users: {
    total: number;
    confirmed: number;
    private: number;
    suspended: number;
    withPassword: number;
    providers: Record<string, number>;
    new: { d1: number; d7: number; d30: number };
    signedIn: { d1: number; d7: number; d30: number };
    signups: { day: string; n: number }[];
    supporters: number;
  };
  solves: {
    totals: { solves: number; solvers: number; sessions: number };
    active: { d1: number; d7: number; d30: number };
    days: { day: string; solves: number; solvers: number; imported: number }[];
    events: { event: string; solves: number; solvers: number }[];
    sources: { source: string; solves: number }[];
    daily: { day: string; players: number; finished: number }[];
    reminders: { browsers: number; cubers: number };
  } | null;
  services: { name: string; up: boolean; version: string | null; uptimeSec: number | null; deps: Record<string, string> }[];
  generatedAt: string;
}

export type Named = { name: string; n: number };
export type Traffic =
  | { configured: false }
  | {
      configured: true;
      days: { day: string; requests: number; pageViews: number; visitors: number; cached: number; threats: number; bytes: number }[];
      beacon: {
        days: { day: string; visits: number; pageLoads: number }[];
        pages: Named[];
        countries: Named[];
        referrers: Named[];
        devices: Named[];
        browsers: Named[];
      } | null;
      fetchedAt: string;
    };

export interface AdminUser {
  id: string;
  username: string;
  displayName: string | null;
  email: string;
  avatarUrl: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  private: boolean;
  suspended: boolean;
  emailVerified: boolean;
  hasPassword: boolean;
  providers: string[];
  admin: boolean;
  solves?: number | null;
  lastSolveAt?: string | null;
}

export interface AdminUserDetail extends AdminUser {
  bio: string | null;
  country: string | null;
  wcaId: string | null;
  suspendedAt: string | null;
  suspendedNote: string | null;
  identities: { provider: string; connectedAt: string; lastUsedAt: string | null }[];
}

export interface Solving {
  events: { event: string; solves: number; bestMs: number | null; first: string; last: string }[];
  recent: {
    id: string;
    event: string;
    timeMs: number;
    penalty: 'OK' | '+2' | 'DNF';
    source: string;
    createdAt: string;
    session: string;
    practice: boolean;
    daily?: true;
  }[];
  dailyDays: number;
  reminderBrowsers: number;
}

export interface LogEntry {
  id: number;
  at: string;
  action: string;
  userId: string | null;
  username: string | null;
  detail: string | null;
  actor: string | null;
  ip: string | null;
}

export type UserSort = 'new' | 'old' | 'login' | 'name';
export type UserFilter = 'all' | 'suspended' | 'private' | 'unconfirmed' | 'oauth';
export type UserAction = 'suspend' | 'unsuspend' | 'clear-profile' | 'remove-picture' | 'sign-out';

const qs = (p: Record<string, string | number | undefined>) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
};

export const adminApi = {
  /** 404 for anyone who isn't an admin */
  state: async (signal?: AbortSignal) => {
    const s = await request<{ username: string; twoFactor: boolean; session: { expiresAt: number } | null }>('GET', '/api/admin/session', undefined, {
      signal,
      headers: session ? { 'X-Admin-Session': session } : {},
    });
    if (!s.session && session) setSession(null);
    return s;
  },
  open: async (password: string, code: string) => {
    const r = await request<{ session: string; expiresAt: number }>('POST', '/api/admin/session', { password, code });
    setSession(r.session, r.expiresAt);
  },
  close: async () => {
    const s = session;
    setSession(null);
    if (s) await request<void>('DELETE', '/api/admin/session', undefined, { headers: { 'X-Admin-Session': s } }).catch(() => undefined);
  },
  setupTwoFactor: (password: string) => request<{ secret: string; uri: string; expiresInSec: number }>('POST', '/api/admin/two-factor/setup', { password }),
  confirmTwoFactor: async (password: string, code: string) => {
    const r = await request<{ session: string; expiresAt: number }>('POST', '/api/admin/two-factor', { password, code });
    setSession(r.session, r.expiresAt);
  },
  overview: (days: Days, signal?: AbortSignal) => withSession<Overview>('GET', `/api/admin/overview${qs({ days })}`, undefined, signal),
  traffic: (days: Days, signal?: AbortSignal) => withSession<Traffic>('GET', `/api/admin/traffic${qs({ days })}`, undefined, signal),
  users: (p: { q: string; sort: UserSort; filter: UserFilter; offset: number }, signal?: AbortSignal) =>
    withSession<{ total: number; offset: number; pageSize: number; users: AdminUser[] }>('GET', `/api/admin/users${qs(p)}`, undefined, signal),
  user: (id: string, signal?: AbortSignal) =>
    withSession<{ user: AdminUserDetail; log: { at: string; action: string; detail: string | null; actor: string | null }[]; solving: Solving | null }>(
      'GET',
      `/api/admin/users/${encodeURIComponent(id)}`,
      undefined,
      signal,
    ),
  email: (id: string) => withSession<{ email: string }>('GET', `/api/admin/users/${encodeURIComponent(id)}/email`),
  act: (id: string, action: UserAction, body: Record<string, string> = {}) =>
    withSession<{ user: AdminUser }>('POST', `/api/admin/users/${encodeURIComponent(id)}/${action}`, body),
  rename: (id: string, to: string) => withSession<{ user: AdminUser }>('POST', `/api/admin/users/${encodeURIComponent(id)}/rename`, { to }),
  deleteSolve: (id: string, solveId: string) =>
    withSession<{ solve: { id: string } }>('DELETE', `/api/admin/users/${encodeURIComponent(id)}/solves/${encodeURIComponent(solveId)}`),
  log: (p: { before?: number; userId?: string }, signal?: AbortSignal) => withSession<{ log: LogEntry[] }>('GET', `/api/admin/log${qs(p)}`, undefined, signal),
};
