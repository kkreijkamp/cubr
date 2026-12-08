// The backoffice (/admin), for the accounts on the server's ADMIN_USER_IDS list only. To anyone else it
// is the not-found page, and the server answers every backoffice request with a 404 (services/auth/src/
// routes/admin.ts, admin/access.ts). Opening it asks for the password and a code from an authenticator
// app; the session that gives lives in this tab's memory (lib/admin.ts) and ends after 15 idle minutes.
// The web server marks its pages noindex, and robots.txt leaves them alone so crawlers can see that.
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { ChartConfiguration } from 'chart.js';
import { ArrowPathIcon, ClipboardDocumentListIcon, LockClosedIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import { Avatar } from '../components/Avatar';
import { ChartCanvas, themedScales, useThemeColors } from '../components/ChartCanvas';
import { Segmented } from '../components/live/ui';
import { Modal } from '../components/Modal';
import { ErrorState, Loading, PageLoading } from '../components/Spinner';
import {
  adminApi,
  adminSession,
  onAdminSession,
  type AdminUser,
  type Days,
  type LogEntry,
  type Named,
  type Overview,
  type UserAction,
  type UserFilter,
  type UserSort,
} from '../lib/admin';
import { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, formatDateTime, formatNumber, formatSolve, getEvent, timeAgo } from '../lib/format';
import { toast } from '../lib/toast';
import { useAsync } from '../lib/useAsync';
import { useNoIndex } from '../lib/useNoIndex';
import { usePageMeta } from '../lib/usePageMeta';
import NotFoundPage from './NotFoundPage';
import '../components/live/live.css';
import './admin.css';

type View = 'overview' | 'traffic' | 'accounts' | 'log';
const VIEWS: { value: View; label: ReactNode }[] = [
  { value: 'overview', label: 'overview' },
  { value: 'traffic', label: 'traffic' },
  { value: 'accounts', label: 'accounts' },
  { value: 'log', label: 'log' },
];
const DAYS: { value: Days; label: string }[] = [
  { value: 7, label: '7 days' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
];

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const eventName = (id: string) => getEvent(id)?.short ?? id;

function useAdminSession() {
  const [s, setS] = useState(adminSession);
  useEffect(() => onAdminSession(() => setS(adminSession())), []);
  return s;
}

export default function AdminPage() {
  useNoIndex();
  usePageMeta({ title: 'backoffice | cubr' });
  const { status, user } = useAuth();
  const session = useAdminSession();
  const state = useAsync((signal) => (user?.admin ? adminApi.state(signal) : Promise.resolve(null)), [user?.id, user?.admin, session.session === null]);

  if (status === 'loading' || (user?.admin && state.loading && !state.data)) return <PageLoading />;
  // not an admin, or the server says otherwise: a page that doesn't exist
  if (!user?.admin || (state.error instanceof ApiError && state.error.status === 404)) return <NotFoundPage />;
  if (state.error) return <ErrorState error={state.error} onRetry={state.reload} />;
  if (!state.data) return <PageLoading />;
  // the server checks the session on every request; one that has ended clears it here (lib/admin.ts)
  if (!session.session) return state.data.twoFactor ? <StepUp username={state.data.username} /> : <TwoFactorSetup username={state.data.username} />;
  return <Backoffice expiresAt={session.expiresAt} />;
}

// ---- getting in -------------------------------------------------------------------------------------------

function GateFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="admin-gate stack">
      <h1 className="h2">
        <ShieldCheckIcon /> {title}
      </h1>
      {children}
    </div>
  );
}

function CodeField({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <div className="field">
      <label htmlFor="admin-code">code from your authenticator app</label>
      <input
        id="admin-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]*"
        maxLength={7}
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9 ]/g, ''))}
        required
      />
    </div>
  );
}

function PasswordField({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <div className="field">
      <label htmlFor="admin-password">your password</label>
      <input
        id="admin-password"
        type="password"
        autoComplete="current-password"
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value)}
        required
      />
    </div>
  );
}

function StepUp({ username }: { username: string }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await adminApi.open(password, code);
    } catch (err) {
      setError(errText(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <GateFrame title="backoffice">
      <p className="sub">
        signed in as {username}. the backoffice asks for your password and a code again; it stays open for 15 idle minutes, 2 hours at most.
      </p>
      <form className="stack" onSubmit={submit}>
        <PasswordField value={password} onChange={setPassword} autoFocus />
        <CodeField value={code} onChange={setCode} />
        {error && <div className="error small">{error}</div>}
        <button className="btn primary" disabled={busy}>
          <LockClosedIcon /> open the backoffice
        </button>
      </form>
    </GateFrame>
  );
}

function TwoFactorSetup({ username }: { username: string }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (e: FormEvent, step: () => Promise<void>) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await step();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <GateFrame title="set up the backoffice">
      <p className="sub">
        signed in as {username}. opening the backoffice takes your password and a code from an authenticator app (1Password, Google Authenticator, Authy, the
        iPhone's Passwords app...). set one up once; only the server can remove it again (<code>moderate.sh reset-admin-2fa</code>).
      </p>
      {!setup ? (
        <form className="stack" onSubmit={(e) => run(e, async () => setSetup(await adminApi.setupTwoFactor(password)))}>
          <PasswordField value={password} onChange={setPassword} autoFocus />
          {error && <div className="error small">{error}</div>}
          <button className="btn primary" disabled={busy}>
            continue
          </button>
        </form>
      ) : (
        <form className="stack" onSubmit={(e) => run(e, () => adminApi.confirmTwoFactor(password, code))}>
          <div className="stack admin-secret">
            <div className="label">add this setup key to your authenticator app (time-based, 6 digits, 30 seconds)</div>
            <code className="admin-key">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
            <a className="btn-text small" href={setup.uri}>
              or open it in the authenticator app on this device
            </a>
            <div className="hint sub small">the key is shown only now, for 10 minutes. keep it out of screenshots and chats.</div>
          </div>
          <CodeField value={code} onChange={setCode} autoFocus />
          {error && <div className="error small">{error}</div>}
          <button className="btn primary" disabled={busy}>
            <ShieldCheckIcon /> confirm and open
          </button>
        </form>
      )}
    </GateFrame>
  );
}

// ---- the backoffice -------------------------------------------------------------------------------------

function useCountdown(until: number): string {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 15_000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.round((until - now) / 60));
  return left <= 1 ? 'under a minute' : `${left} minutes`;
}

function Backoffice({ expiresAt }: { expiresAt: number }) {
  const { pathname } = useLocation();
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const sub = pathname.replace(/\/+$/, '').split('/')[2];
  const view: View = sub === 'traffic' || sub === 'accounts' || sub === 'log' ? sub : 'overview';
  // an account's own view: /admin/accounts?id=<id> (an id in the path would reach the error reports' route names)
  const accountId = view === 'accounts' ? sp.get('id') : null;
  const left = useCountdown(expiresAt);
  const [days, setDays] = useState<Days>(30);

  // the session ends with the tab: tell the server too, where the browser lets us
  useEffect(() => {
    const end = () => void adminApi.close();
    window.addEventListener('pagehide', end);
    return () => window.removeEventListener('pagehide', end);
  }, []);

  return (
    <div className="stack lg admin-page live-page">
      <div className="live-head">
        <div className="titles">
          <h1 className="h2">
            <ShieldCheckIcon /> backoffice
          </h1>
          <div className="subtitle">
            open for {left} without a request.{' '}
            <button className="btn-text small" onClick={() => void adminApi.close()}>
              <LockClosedIcon /> lock now
            </button>
          </div>
        </div>
        <Segmented label="section" value={view} onChange={(v) => navigate(v === 'overview' ? '/admin' : `/admin/${v}`)} options={VIEWS} />
      </div>
      {accountId ? (
        <AccountDetail id={accountId} />
      ) : view === 'overview' ? (
        <OverviewView days={days} setDays={setDays} />
      ) : view === 'traffic' ? (
        <TrafficView days={days} setDays={setDays} />
      ) : view === 'accounts' ? (
        <AccountsView />
      ) : (
        <LogView />
      )}
    </div>
  );
}

// ---- small pieces ---------------------------------------------------------------------------------------

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint !== undefined && <div className="hint">{hint}</div>}
    </div>
  );
}

const shortDay = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`);
  return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}`;
};

/** One series per day, in the theme's main colour (no legend: the heading names it). */
function DayBars({ title, days, values, unit, peak }: { title: string; days: string[]; values: number[]; unit: string; peak?: boolean }) {
  const c = useThemeColors();
  // people per day don't add up (the same cuber on many days): the busiest day instead
  const summary = peak ? `${formatNumber(Math.max(0, ...values))} at most` : `${formatNumber(values.reduce((a, b) => a + b, 0))} in total`;
  const config = useMemo<ChartConfiguration<'bar'>>(
    () => ({
      type: 'bar',
      data: {
        labels: days.map(shortDay),
        datasets: [
          {
            data: values,
            backgroundColor: c.main,
            hoverBackgroundColor: c.text,
            borderRadius: 4,
            maxBarThickness: 18,
            categoryPercentage: 0.8,
            barPercentage: 0.9,
          },
        ],
      },
      options: {
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: c.bg,
            titleColor: c.text,
            bodyColor: c.sub,
            borderColor: c.sub,
            borderWidth: 1,
            titleFont: { family: c.font },
            bodyFont: { family: c.font },
            displayColors: false,
            callbacks: { label: (item) => `${formatNumber(item.parsed.y)} ${unit}` },
          },
        },
        scales: themedScales(c, {
          x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } },
          y: { beginAtZero: true, ticks: { precision: 0, maxTicksLimit: 5 } },
        }),
      },
    }),
    [c, days, values, unit],
  );
  return (
    <section className="admin-chart" aria-label={`${title}: ${summary}, ${days.length} days`}>
      <div className="row between">
        <div className="h3">{title}</div>
        <div className="sub small mono-nums">{summary}</div>
      </div>
      <ChartCanvas config={config} height={170} />
    </section>
  );
}

function TopList({ title, rows, unit = 'page loads' }: { title: string; rows: Named[]; unit?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <section>
      <div className="h3">{title}</div>
      {rows.length === 0 ? (
        <div className="sub small">nothing yet</div>
      ) : (
        <table className="table admin-top">
          <thead>
            <tr>
              <th className="left">name</th>
              <th>{unit}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <td className="left">
                  <span className="admin-meter" style={{ width: `${(r.n / max) * 100}%` }} aria-hidden />
                  <span className="admin-top-name">{r.name}</span>
                </td>
                <td>{formatNumber(r.n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Uptime({ sec }: { sec: number | null }) {
  if (sec === null) return <>-</>;
  if (sec < 3600) return <>{Math.round(sec / 60)} min</>;
  if (sec < 86400) return <>{Math.round(sec / 3600)} h</>;
  return <>{Math.round(sec / 86400)} d</>;
}

// ---- overview -------------------------------------------------------------------------------------------

function OverviewView({ days, setDays }: { days: Days; setDays: (d: Days) => void }) {
  const o = useAsync((signal) => adminApi.overview(days, signal), [days]);
  return (
    <div className="stack lg">
      <div className="row between wrap">
        <Segmented label="period" value={days} onChange={setDays} options={DAYS} />
        <button className="btn-text small" onClick={o.reload} disabled={o.loading}>
          <ArrowPathIcon /> refresh
        </button>
      </div>
      {o.error && !o.data ? <ErrorState error={o.error} onRetry={o.reload} /> : !o.data ? <Loading /> : <OverviewBody o={o.data} />}
    </div>
  );
}

function OverviewBody({ o }: { o: Overview }) {
  const u = o.users;
  const s = o.solves;
  const solveDays = s?.days.map((d) => d.day) ?? [];
  const today = s?.daily[s.daily.length - 1];
  const providers = Object.entries(u.providers)
    .map(([p, n]) => `${p} ${n}`)
    .join(', ');
  return (
    <>
      <section className="stat-grid" aria-label="at a glance">
        <Stat label="accounts" value={formatNumber(u.total)} hint={`+${u.new.d1} today, +${u.new.d7} this week, +${u.new.d30} in 30 days`} />
        <Stat
          label="cubers solving"
          value={s ? formatNumber(s.active.d7) : '-'}
          hint={s ? `${s.active.d1} today, ${s.active.d30} in 30 days` : 'solve service unavailable'}
        />
        <Stat
          label="solves"
          value={s ? formatNumber(s.totals.solves) : '-'}
          hint={s ? `${formatNumber(s.days.reduce((a, d) => a + d.solves, 0))} in ${o.days} days` : undefined}
        />
        <Stat
          label="daily challenge today"
          value={today ? formatNumber(today.players) : '-'}
          hint={today ? `${today.finished} finished an event` : undefined}
        />
        <Stat label="signed in this week" value={formatNumber(u.signedIn.d7)} hint={`${u.signedIn.d1} today, ${u.signedIn.d30} in 30 days`} />
        <Stat label="confirmed emails" value={formatNumber(u.confirmed)} hint={`${u.total - u.confirmed} unconfirmed`} />
        <Stat label="private / suspended" value={`${u.private} / ${u.suspended}`} />
        <Stat label="sign-in methods" value={formatNumber(u.withPassword)} hint={`with a password${providers ? `; ${providers}` : ''}`} />
        {s && <Stat label="daily reminders" value={formatNumber(s.reminders.cubers)} hint={`cubers, ${s.reminders.browsers} browsers`} />}
        <Stat label="supporters" value={formatNumber(u.supporters)} hint="Ko-fi" />
      </section>

      <div className="grid-2">
        {s && <DayBars title="solves per day" days={solveDays} values={s.days.map((d) => d.solves)} unit="solves" />}
        {s && <DayBars title="cubers solving per day" days={solveDays} values={s.days.map((d) => d.solvers)} unit="cubers" peak />}
        <DayBars title="new accounts per day" days={u.signups.map((d) => d.day)} values={u.signups.map((d) => d.n)} unit="accounts" />
        {s && <DayBars title="daily challenge players per day" days={s.daily.map((d) => d.day)} values={s.daily.map((d) => d.players)} unit="players" peak />}
      </div>
      <p className="sub small">days are UTC. solves count on the day they reached the server, imports included (shown under "how").</p>

      {s && (
        <div className="grid-2">
          <section>
            <div className="h3">events, last {o.days} days (imports left out)</div>
            <table className="table">
              <thead>
                <tr>
                  <th className="left">event</th>
                  <th>solves</th>
                  <th>cubers</th>
                </tr>
              </thead>
              <tbody>
                {s.events.map((e) => (
                  <tr key={e.event}>
                    <td className="left">{eventName(e.event)}</td>
                    <td>{formatNumber(e.solves)}</td>
                    <td>{formatNumber(e.solvers)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {s.events.length === 0 && <div className="sub small">no solves in this period</div>}
          </section>
          <TopList title={`how, last ${o.days} days`} rows={s.sources.map((r) => ({ name: r.source, n: r.solves }))} unit="solves" />
        </div>
      )}

      <section>
        <div className="h3">services</div>
        <table className="table">
          <thead>
            <tr>
              <th className="left">service</th>
              <th>version</th>
              <th>up for</th>
              <th className="left">dependencies</th>
            </tr>
          </thead>
          <tbody>
            {o.services.map((svc) => (
              <tr key={svc.name}>
                <td className="left">
                  <span className={svc.up ? 'main' : 'error'}>{svc.up ? '●' : '○'}</span> {svc.name}
                </td>
                <td>{svc.version ?? '-'}</td>
                <td>
                  <Uptime sec={svc.uptimeSec} />
                </td>
                <td className="left sub small">
                  {Object.entries(svc.deps)
                    .map(([k, v]) => `${k} ${v}`)
                    .join(', ') || (svc.up ? '-' : 'not answering')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

// ---- traffic --------------------------------------------------------------------------------------------

function TrafficView({ days, setDays }: { days: Days; setDays: (d: Days) => void }) {
  const t = useAsync((signal) => adminApi.traffic(days, signal), [days]);
  const data = t.data;
  return (
    <div className="stack lg">
      <div className="row between wrap">
        <Segmented label="period" value={days} onChange={setDays} options={DAYS} />
        {data?.configured && <span className="sub small">from Cloudflare, {timeAgo(data.fetchedAt)} (kept 10 minutes)</span>}
      </div>
      {t.error && !data ? (
        <ErrorState error={t.error} onRetry={t.reload} />
      ) : !data ? (
        <Loading />
      ) : !data.configured ? (
        <p className="sub">
          Traffic comes from Cloudflare&apos;s analytics, which needs a read-only API token on the server (CLOUDFLARE_ANALYTICS_TOKEN, with CLOUDFLARE_ZONE_ID,
          CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_WEB_ANALYTICS_SITE). None is set.
        </p>
      ) : (
        <>
          <section className="stat-grid" aria-label="traffic at a glance">
            <Stat
              label="requests"
              value={formatNumber(data.days.reduce((a, d) => a + d.requests, 0))}
              hint={`${days} days, everything that reached cubr.dev`}
            />
            <Stat label="page views" value={formatNumber(data.days.reduce((a, d) => a + d.pageViews, 0))} hint="Cloudflare's count of HTML pages" />
            <Stat
              label="visitors a day"
              value={formatNumber(Math.round(data.days.reduce((a, d) => a + d.visitors, 0) / data.days.length))}
              hint="unique addresses, on average"
            />
            <Stat label="threats stopped" value={formatNumber(data.days.reduce((a, d) => a + d.threats, 0))} />
            {data.beacon && (
              <Stat
                label="visits"
                value={formatNumber(data.beacon.days.reduce((a, d) => a + d.visits, 0))}
                hint="Web Analytics (people with tracking allowed)"
              />
            )}
          </section>
          <div className="grid-2">
            <DayBars title="unique visitors per day" days={data.days.map((d) => d.day)} values={data.days.map((d) => d.visitors)} unit="visitors" peak />
            <DayBars title="requests per day" days={data.days.map((d) => d.day)} values={data.days.map((d) => d.requests)} unit="requests" />
            {data.beacon && (
              <DayBars
                title="visits per day (Web Analytics)"
                days={data.beacon.days.map((d) => d.day)}
                values={data.beacon.days.map((d) => d.visits)}
                unit="visits"
              />
            )}
            {data.beacon && (
              <DayBars
                title="page loads per day (Web Analytics)"
                days={data.beacon.days.map((d) => d.day)}
                values={data.beacon.days.map((d) => d.pageLoads)}
                unit="page loads"
              />
            )}
          </div>
          {data.beacon && (
            <div className="grid-3">
              <TopList title="pages" rows={data.beacon.pages} />
              <TopList title="referrers" rows={data.beacon.referrers} />
              <TopList title="countries" rows={data.beacon.countries} />
              <TopList title="devices" rows={data.beacon.devices} />
              <TopList title="browsers" rows={data.beacon.browsers} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---- accounts -------------------------------------------------------------------------------------------

const FILTERS: { value: UserFilter; label: string }[] = [
  { value: 'all', label: 'all' },
  { value: 'suspended', label: 'suspended' },
  { value: 'private', label: 'private' },
  { value: 'unconfirmed', label: 'unconfirmed' },
  { value: 'oauth', label: 'google / github' },
];

function Flags({ u }: { u: AdminUser }) {
  const flags = [u.admin && 'admin', u.suspended && 'suspended', u.private && 'private', !u.emailVerified && 'unconfirmed'].filter(Boolean) as string[];
  return (
    <>
      {flags.map((f) => (
        <span key={f} className={`admin-flag ${f}`}>
          {f}
        </span>
      ))}
    </>
  );
}

function AccountsView() {
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<UserFilter>('all');
  const [sort, setSort] = useState<UserSort>('new');
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(input.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [input]);
  const list = useAsync((signal) => adminApi.users({ q, sort, filter, offset }, signal), [q, sort, filter, offset]);
  const d = list.data;

  return (
    <div className="stack">
      <div className="row wrap admin-filters">
        <input
          type="search"
          aria-label="search accounts"
          placeholder="username, name, email or id"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          className="admin-search"
        />
        <Segmented
          label="filter"
          value={filter}
          onChange={(f) => {
            setFilter(f);
            setOffset(0);
          }}
          options={FILTERS}
        />
        <select aria-label="sort" value={sort} onChange={(e) => setSort(e.target.value as UserSort)}>
          <option value="new">newest first</option>
          <option value="old">oldest first</option>
          <option value="login">last signed in</option>
          <option value="name">by username</option>
        </select>
      </div>
      {list.error && !d ? (
        <ErrorState error={list.error} onRetry={list.reload} />
      ) : !d ? (
        <Loading />
      ) : (
        <>
          <div className="sub small">
            {formatNumber(d.total)} account{d.total === 1 ? '' : 's'}
          </div>
          <div className="table-wrap">
            <table className="table admin-users">
              <thead>
                <tr>
                  <th className="left">account</th>
                  <th className="left">email</th>
                  <th>joined</th>
                  <th>signed in</th>
                  <th>solves</th>
                  <th>last solve</th>
                </tr>
              </thead>
              <tbody>
                {d.users.map((u) => (
                  <tr key={u.id}>
                    <td className="left">
                      <Link to={`/admin/accounts?id=${u.id}`} className="admin-user">
                        <Avatar user={u} size={20} />
                        <span className="text">{u.username}</span>
                        {u.displayName && <span className="sub small">{u.displayName}</span>}
                      </Link>{' '}
                      <Flags u={u} />
                    </td>
                    <td className="left sub">{u.email}</td>
                    <td>{formatDate(u.createdAt)}</td>
                    <td>{u.lastLoginAt ? timeAgo(u.lastLoginAt) : '-'}</td>
                    <td>{u.solves === null || u.solves === undefined ? '-' : formatNumber(u.solves)}</td>
                    <td>{u.lastSolveAt ? timeAgo(u.lastSolveAt) : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {d.total > d.pageSize && (
            <div className="row">
              <button className="btn-text" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - d.pageSize))}>
                previous
              </button>
              <span className="sub small mono-nums">
                {offset + 1}-{Math.min(offset + d.pageSize, d.total)} of {formatNumber(d.total)}
              </span>
              <button className="btn-text" disabled={offset + d.pageSize >= d.total} onClick={() => setOffset(offset + d.pageSize)}>
                next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** What each action does, in the confirmation. */
const ACTIONS: Record<UserAction | 'rename', { label: string; explain: string; danger?: boolean }> = {
  suspend: { label: 'suspend', explain: 'Every session ends, sign-in is refused and the profile turns private. The times stay.', danger: true },
  unsuspend: { label: 'lift the suspension', explain: 'It can sign in again. The profile stays private until its owner changes that.' },
  rename: { label: 'rename', explain: 'The new username shows everywhere at once (boards, races, the profile address).' },
  'clear-profile': { label: 'clear name and bio', explain: 'The display name and bio are removed.', danger: true },
  'remove-picture': { label: 'remove the picture', explain: 'The profile picture is deleted.', danger: true },
  'sign-out': { label: 'sign out everywhere', explain: 'Every device is signed out; the account can sign in again.' },
};

function Confirm({
  title,
  explain,
  danger,
  input,
  onConfirm,
  onClose,
}: {
  title: string;
  explain: string;
  danger?: boolean;
  input?: { label: string; required?: boolean; initial?: string };
  onConfirm: (value: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(input?.initial ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onConfirm(value.trim());
      onClose();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="sub">{explain}</p>
        {input && (
          <div className="field">
            <label htmlFor="admin-confirm-input">{input.label}</label>
            <input id="admin-confirm-input" value={value} onChange={(e) => setValue(e.target.value)} required={input.required} maxLength={500} autoFocus />
          </div>
        )}
        {error && <div className="error small">{error}</div>}
        <div className="row">
          <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}>
            {title}
          </button>
          <button type="button" className="btn-text" onClick={onClose}>
            cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

function AccountDetail({ id }: { id: string }) {
  const d = useAsync((signal) => adminApi.user(id, signal), [id]);
  const [email, setEmail] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<UserAction | 'rename' | { solveId: string; label: string } | null>(null);
  useEffect(() => setEmail(null), [id]);

  const act = useCallback(
    async (action: UserAction | 'rename', value: string) => {
      if (action === 'rename') await adminApi.rename(id, value);
      else await adminApi.act(id, action, action === 'suspend' && value ? { note: value } : {});
      toast.success(`${ACTIONS[action].label}: done`);
      d.reload();
    },
    [id, d],
  );

  if (d.error && !d.data) return <ErrorState error={d.error} onRetry={d.reload} />;
  if (!d.data) return <Loading />;
  const { user: u, log, solving } = d.data;

  return (
    <div className="stack lg">
      <Link to="/admin/accounts" className="btn-text small admin-back">
        &larr; accounts
      </Link>
      <section className="row wrap admin-account-head">
        <Avatar user={u} size={64} />
        <div className="stack" style={{ gap: '0.25rem' }}>
          <div className="h2">
            {u.username} <Flags u={u} />
          </div>
          {u.displayName && <div className="sub">{u.displayName}</div>}
          <Link to={`/profile/${u.username}`} className="btn-text small admin-back">
            public profile
          </Link>
        </div>
      </section>

      <dl className="admin-facts">
        <dt>id</dt>
        <dd className="mono-nums small">{u.id}</dd>
        <dt>email</dt>
        <dd>
          {email ?? u.email} {u.emailVerified ? <span className="sub small">confirmed</span> : <span className="error small">unconfirmed</span>}{' '}
          {!email && (
            <button
              className="btn-text small"
              onClick={() =>
                adminApi.email(u.id).then(
                  (r) => setEmail(r.email),
                  (err: unknown) => toast.error(errText(err)),
                )
              }
            >
              show (logged)
            </button>
          )}
        </dd>
        <dt>joined</dt>
        <dd>{formatDateTime(u.createdAt)}</dd>
        <dt>last sign-in</dt>
        <dd>{u.lastLoginAt ? `${formatDateTime(u.lastLoginAt)} (${timeAgo(u.lastLoginAt)})` : '-'}</dd>
        <dt>signs in with</dt>
        <dd>
          {[u.hasPassword && 'password', ...u.identities.map((i) => `${i.provider}${i.lastUsedAt ? ` (last ${timeAgo(i.lastUsedAt)})` : ''}`)]
            .filter(Boolean)
            .join(', ') || '-'}
        </dd>
        {u.country && (
          <>
            <dt>country</dt>
            <dd>{u.country}</dd>
          </>
        )}
        {u.wcaId && (
          <>
            <dt>WCA id</dt>
            <dd>{u.wcaId}</dd>
          </>
        )}
        {u.bio && (
          <>
            <dt>bio</dt>
            <dd className="admin-bio">{u.bio}</dd>
          </>
        )}
        {u.suspendedAt && (
          <>
            <dt>suspended</dt>
            <dd className="error">
              {formatDateTime(u.suspendedAt)}
              {u.suspendedNote ? `: ${u.suspendedNote}` : ''}
            </dd>
          </>
        )}
      </dl>

      {u.admin ? (
        <p className="sub small">an admin&apos;s account isn&apos;t managed from the backoffice: admins are listed on the server.</p>
      ) : (
        <section>
          <div className="h3">manage</div>
          <div className="config-card admin-actions">
            {u.suspended ? (
              <button className="btn-text" onClick={() => setConfirm('unsuspend')}>
                lift the suspension
              </button>
            ) : (
              <button className="btn-text danger" onClick={() => setConfirm('suspend')}>
                suspend
              </button>
            )}
            <button className="btn-text" onClick={() => setConfirm('rename')}>
              rename
            </button>
            <button className="btn-text danger" onClick={() => setConfirm('clear-profile')} disabled={!u.displayName && !u.bio}>
              clear name and bio
            </button>
            <button className="btn-text danger" onClick={() => setConfirm('remove-picture')} disabled={!u.avatarUrl}>
              remove the picture
            </button>
            <button className="btn-text" onClick={() => setConfirm('sign-out')}>
              sign out everywhere
            </button>
          </div>
        </section>
      )}

      {solving ? (
        <div className="grid-2">
          <section>
            <div className="h3">solving</div>
            <table className="table">
              <thead>
                <tr>
                  <th className="left">event</th>
                  <th>solves</th>
                  <th>best single</th>
                  <th>last</th>
                </tr>
              </thead>
              <tbody>
                {solving.events.map((e) => (
                  <tr key={e.event}>
                    <td className="left">{eventName(e.event)}</td>
                    <td>{formatNumber(e.solves)}</td>
                    <td>{e.bestMs === null ? '-' : formatSolve(e.bestMs, 'OK')}</td>
                    <td>{timeAgo(e.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {solving.events.length === 0 && <div className="sub small">no solves</div>}
            <p className="sub small">
              daily challenge on {solving.dailyDays} day{solving.dailyDays === 1 ? '' : 's'}; reminders in {solving.reminderBrowsers} browser
              {solving.reminderBrowsers === 1 ? '' : 's'}.
            </p>
          </section>
          <section>
            <div className="h3">latest solves</div>
            <div className="table-wrap admin-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th className="left">when</th>
                    <th className="left">event</th>
                    <th>time</th>
                    <th className="left">how</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {solving.recent.map((r) => (
                    <tr key={r.id}>
                      <td className="left">{formatDateTime(r.createdAt)}</td>
                      <td className="left">
                        {eventName(r.event)}
                        {r.practice && <span className="sub small"> practice</span>}
                      </td>
                      <td>{formatSolve(r.timeMs, r.penalty)}</td>
                      <td className="left sub small">{r.daily ? 'daily' : r.source}</td>
                      <td>
                        {!u.admin && (
                          <button
                            className="btn-text small danger"
                            aria-label={`remove the ${formatSolve(r.timeMs, r.penalty)} solve of ${formatDateTime(r.createdAt)}`}
                            onClick={() =>
                              setConfirm({
                                solveId: r.id,
                                label: `${eventName(r.event)} ${formatSolve(r.timeMs, r.penalty)} of ${formatDateTime(r.createdAt)}`,
                              })
                            }
                          >
                            remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : (
        <p className="sub">the solve service didn&apos;t answer: no solves to show.</p>
      )}

      <section>
        <div className="h3">log</div>
        {log.length === 0 ? (
          <div className="sub small">nothing recorded for this account</div>
        ) : (
          <table className="table">
            <tbody>
              {log.map((e, i) => (
                <tr key={i}>
                  <td className="left">{formatDateTime(e.at)}</td>
                  <td className="left">{e.action}</td>
                  <td className="left sub">{e.detail ?? ''}</td>
                  <td className="left sub small">{e.actor ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {confirm && typeof confirm === 'object' && (
        <Confirm
          title="remove this solve"
          explain={`${confirm.label}: removed as if its owner deleted it; personal bests and the leaderboards follow.`}
          danger
          onConfirm={async () => {
            await adminApi.deleteSolve(u.id, confirm.solveId);
            toast.success('solve removed');
            d.reload();
          }}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm && typeof confirm === 'string' && (
        <Confirm
          title={ACTIONS[confirm].label}
          explain={`${u.username}: ${ACTIONS[confirm].explain}`}
          danger={ACTIONS[confirm].danger}
          input={
            confirm === 'suspend'
              ? { label: 'why (kept in the log; optional)' }
              : confirm === 'rename'
                ? { label: 'new username (3-20 letters, digits or _)', required: true, initial: u.username }
                : undefined
          }
          onConfirm={(value) => act(confirm, value)}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

// ---- the log --------------------------------------------------------------------------------------------

function LogView() {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [more, setMore] = useState(true);
  const first = useAsync((signal) => adminApi.log({}, signal), []);
  useEffect(() => {
    if (first.data) {
      setEntries(first.data.log);
      setMore(first.data.log.length === 100);
    }
  }, [first.data]);
  const older = async () => {
    try {
      const next = await adminApi.log({ before: entries[entries.length - 1]?.id });
      setEntries((e) => [...e, ...next.log]);
      setMore(next.log.length === 100);
    } catch (err) {
      toast.error(errText(err));
    }
  };
  if (first.error && !first.data) return <ErrorState error={first.error} onRetry={first.reload} />;
  if (!first.data) return <Loading />;
  return (
    <section className="stack">
      <p className="sub small">
        <ClipboardDocumentListIcon className="inline-icon" /> what the backoffice and moderate.sh did, and every opening of the backoffice (kept 2 years).
      </p>
      <div className="table-wrap">
        <table className="table admin-log">
          <thead>
            <tr>
              <th className="left">when</th>
              <th className="left">who</th>
              <th className="left">what</th>
              <th className="left">account</th>
              <th className="left">detail</th>
              <th className="left">from</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id} className={e.action === 'admin-sign-in-failed' ? 'error' : undefined}>
                <td className="left">{formatDateTime(e.at)}</td>
                <td className="left sub">{e.actor ?? ''}</td>
                <td className="left">{e.action}</td>
                <td className="left">{e.userId ? <Link to={`/admin/accounts?id=${e.userId}`}>{e.username ?? e.userId}</Link> : (e.username ?? '')}</td>
                <td className="left sub">{e.detail ?? ''}</td>
                <td className="left sub small">{e.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {entries.length === 0 && <div className="sub small">nothing recorded yet</div>}
      {more && entries.length > 0 && (
        <button className="btn-text" onClick={() => void older()}>
          older
        </button>
      )}
    </section>
  );
}
