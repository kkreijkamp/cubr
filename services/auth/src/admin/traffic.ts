import type { Redis } from '@cubr/common';

// ---------------------------------------------------------------------------------------------
// Traffic for the backoffice, from Cloudflare's GraphQL Analytics API: what reached cubr.dev each day
// (requests, page views, unique visitors, cached, threats; the zone's own counts) and what Web
// Analytics' beacon measured (visits and page loads, top pages, countries, referrers, devices,
// browsers). Both are on Cloudflare's free plan. Needs a token that can only read analytics
// (CLOUDFLARE_ANALYTICS_TOKEN); without one the backoffice says traffic isn't set up. Answers are
// kept 10 minutes in Redis, so opening the backoffice repeatedly doesn't call Cloudflare each time.
// ---------------------------------------------------------------------------------------------

export interface TrafficConfig {
  token: string;
  zoneId: string;
  accountId: string;
  /** Web Analytics' site tag (not the beacon token in the page) */
  siteTag: string;
}

export function loadTrafficConfig(env: NodeJS.ProcessEnv = process.env): TrafficConfig | null {
  const token = env.CLOUDFLARE_ANALYTICS_TOKEN ?? '';
  const zoneId = env.CLOUDFLARE_ZONE_ID ?? '';
  const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? '';
  const siteTag = env.CLOUDFLARE_WEB_ANALYTICS_SITE ?? '';
  return token && zoneId ? { token, zoneId, accountId, siteTag } : null;
}

export interface Traffic {
  configured: true;
  days: { day: string; requests: number; pageViews: number; visitors: number; cached: number; threats: number; bytes: number }[];
  /** null when Web Analytics isn't set up (no account id or site tag) */
  beacon: {
    days: { day: string; visits: number; pageLoads: number }[];
    pages: { name: string; n: number }[];
    countries: { name: string; n: number }[];
    referrers: { name: string; n: number }[];
    devices: { name: string; n: number }[];
    browsers: { name: string; n: number }[];
  } | null;
  fetchedAt: string;
}

const ZONE_QUERY = `query($zone: String!, $from: Date!) { viewer { zones(filter: {zoneTag: $zone}) {
  httpRequests1dGroups(limit: 400, filter: {date_geq: $from}, orderBy: [date_ASC]) {
    dimensions { date } sum { requests pageViews cachedRequests threats bytes } uniq { uniques } } } } }`;

const top = (alias: string, dim: string) =>
  `${alias}: rumPageloadEventsAdaptiveGroups(limit: 10, filter: {date_geq: $from, siteTag: $site}, orderBy: [count_DESC]) { count dimensions { ${dim} } }`;
const BEACON_QUERY = `query($account: String!, $site: String!, $from: Date!) { viewer { accounts(filter: {accountTag: $account}) {
  days: rumPageloadEventsAdaptiveGroups(limit: 400, filter: {date_geq: $from, siteTag: $site}, orderBy: [date_ASC]) { count sum { visits } dimensions { date } }
  ${top('pages', 'requestPath')} ${top('countries', 'countryName')} ${top('referrers', 'refererHost')}
  ${top('devices', 'deviceType')} ${top('browsers', 'userAgentBrowser')} } } }`;

async function graphql<T>(cfg: TrafficConfig, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch): Promise<T> {
  const res = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] | null };
  if (body.errors?.length) throw new Error(`Cloudflare: ${body.errors[0].message.slice(0, 200)}`);
  if (!body.data) throw new Error('Cloudflare: no data');
  return body.data;
}

type Group<D> = { count?: number; dimensions: D; sum?: Record<string, number>; uniq?: Record<string, number> };

/** Every day from `from` to `to` (YYYY-MM-DD, UTC), so days without traffic show as zero. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

const named = (groups: Group<Record<string, string>>[] | undefined, dim: string) =>
  (groups ?? []).map((g) => ({ name: g.dimensions[dim] || '(none)', n: g.count ?? 0 }));

export async function fetchTraffic(cfg: TrafficConfig, days: number, now = new Date(), fetchImpl: typeof fetch = fetch): Promise<Traffic> {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const range = dayRange(from, to);
  const beaconWanted = Boolean(cfg.accountId && cfg.siteTag);
  const [zone, beacon] = await Promise.all([
    graphql<{ viewer: { zones: { httpRequests1dGroups: Group<{ date: string }>[] }[] } }>(cfg, ZONE_QUERY, { zone: cfg.zoneId, from }, fetchImpl),
    beaconWanted
      ? graphql<{ viewer: { accounts: Record<string, Group<Record<string, string>>[]>[] } }>(
          cfg,
          BEACON_QUERY,
          { account: cfg.accountId, site: cfg.siteTag, from },
          fetchImpl,
        )
      : null,
  ]);
  const byDay = new Map((zone.viewer.zones[0]?.httpRequests1dGroups ?? []).map((g) => [g.dimensions.date, g]));
  const b = beacon?.viewer.accounts[0];
  const beaconDays = new Map((b?.days ?? []).map((g) => [g.dimensions.date, g]));
  return {
    configured: true,
    days: range.map((day) => {
      const g = byDay.get(day);
      return {
        day,
        requests: g?.sum?.requests ?? 0,
        pageViews: g?.sum?.pageViews ?? 0,
        visitors: g?.uniq?.uniques ?? 0,
        cached: g?.sum?.cachedRequests ?? 0,
        threats: g?.sum?.threats ?? 0,
        bytes: g?.sum?.bytes ?? 0,
      };
    }),
    beacon: beaconWanted
      ? {
          days: range.map((day) => ({ day, visits: beaconDays.get(day)?.sum?.visits ?? 0, pageLoads: beaconDays.get(day)?.count ?? 0 })),
          pages: named(b?.pages, 'requestPath'),
          countries: named(b?.countries, 'countryName'),
          referrers: named(b?.referrers, 'refererHost'),
          devices: named(b?.devices, 'deviceType'),
          browsers: named(b?.browsers, 'userAgentBrowser'),
        }
      : null,
    fetchedAt: now.toISOString(),
  };
}

const CACHE_SEC = 600;

/** The traffic, from Redis if it was fetched in the last 10 minutes. */
export async function cachedTraffic(redis: Redis, cfg: TrafficConfig, days: number, fetchImpl: typeof fetch = fetch): Promise<Traffic> {
  const key = `auth:admin:traffic:${days}`;
  const hit = await redis.get(key).catch(() => null);
  if (hit) return JSON.parse(hit) as Traffic;
  const traffic = await fetchTraffic(cfg, days, new Date(), fetchImpl);
  await redis.set(key, JSON.stringify(traffic), 'EX', CACHE_SEC).catch(() => undefined);
  return traffic;
}
