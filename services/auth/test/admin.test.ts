// The backoffice's pieces that need no database: authenticator codes (RFC 6238's own test vectors),
// the admin list, session lifetimes, the notices and the traffic from Cloudflare (a stand-in fetch).
import { describe, expect, it } from 'vitest';
import { ADMIN_IDLE_SEC, ADMIN_MAX_SEC, adminSessionKey, parseAdminIds, sessionTtl } from '../src/admin/access.js';
import { adminNotice } from '../src/admin/notices.js';
import { base32Decode, base32Encode, newTotpSecret, otpauthUri, totpCode, totpStep, verifyTotp } from '../src/admin/totp.js';
import { dayRange, fetchTraffic, loadTrafficConfig } from '../src/admin/traffic.js';

const RFC_SECRET = Buffer.from('12345678901234567890');
const RFC_BASE32 = base32Encode(RFC_SECRET);

describe('authenticator codes (TOTP)', () => {
  it("matches RFC 6238's SHA-1 test vectors", () => {
    const vectors: [number, string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [t, code] of vectors) expect(totpCode(RFC_SECRET, totpStep(t * 1000), 8)).toBe(code);
    // 6 digits are the last six
    expect(totpCode(RFC_SECRET, totpStep(59_000))).toBe('287082');
  });

  it('round-trips base32 and refuses what is not base32', () => {
    expect(RFC_BASE32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(RFC_BASE32)?.equals(RFC_SECRET)).toBe(true);
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq')?.equals(RFC_SECRET)).toBe(true);
    expect(base32Decode('not base32!')).toBeNull();
    expect(base32Decode('')).toBeNull();
    const fresh = newTotpSecret();
    expect(fresh).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(fresh)).toHaveLength(20);
  });

  it('takes the current code and one step either side, nothing further', () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const at = (s: number) => totpCode(RFC_SECRET, s);
    expect(verifyTotp(RFC_BASE32, at(step), now)).toBe(step);
    expect(verifyTotp(RFC_BASE32, at(step - 1), now)).toBe(step - 1);
    expect(verifyTotp(RFC_BASE32, at(step + 1), now)).toBe(step + 1);
    expect(verifyTotp(RFC_BASE32, at(step - 2), now)).toBeNull();
    expect(verifyTotp(RFC_BASE32, at(step + 2), now)).toBeNull();
    expect(verifyTotp(RFC_BASE32, ` ${at(step).slice(0, 3)} ${at(step).slice(3)} `, now)).toBe(step);
  });

  it('takes a code only once: never one from the step last used or before', () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const code = totpCode(RFC_SECRET, step);
    expect(verifyTotp(RFC_BASE32, code, now, step - 1)).toBe(step);
    expect(verifyTotp(RFC_BASE32, code, now, step)).toBeNull();
    expect(verifyTotp(RFC_BASE32, totpCode(RFC_SECRET, step - 1), now, step)).toBeNull();
  });

  it('refuses codes of the wrong shape', () => {
    const now = 1_700_000_000_000;
    for (const code of ['', '12345', '1234567', 'abcdef', '12345a', '123 45']) expect(verifyTotp(RFC_BASE32, code, now)).toBeNull();
    expect(verifyTotp('not base32!', '123456', now)).toBeNull();
  });

  it('writes the otpauth link authenticator apps read', () => {
    const uri = otpauthUri(RFC_BASE32, 'gorr027');
    expect(uri.startsWith('otpauth://totp/cubr%20backoffice%3Agorr027?')).toBe(true);
    const params = new URL(uri).searchParams;
    expect(params.get('secret')).toBe(RFC_BASE32);
    expect(params.get('issuer')).toBe('cubr backoffice');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
  });
});

describe('who is an admin (ADMIN_USER_IDS)', () => {
  const A = '107160ed-21f2-4996-8fd3-b322c0d16b89';
  const B = 'DBF20FCE-5342-47A4-8535-5B053748CA4E';

  it('reads account ids separated by commas or spaces, lower-cased', () => {
    const { ids, invalid } = parseAdminIds(` ${A}, ${B}\n`);
    expect([...ids]).toEqual([A, B.toLowerCase()]);
    expect(invalid).toEqual([]);
  });

  it('is nobody when unset or empty', () => {
    expect(parseAdminIds(undefined).ids.size).toBe(0);
    expect(parseAdminIds('').ids.size).toBe(0);
    expect(parseAdminIds(' , ').ids.size).toBe(0);
  });

  it('leaves out (and reports) anything that is not an id: a username, a wildcard, a near-id', () => {
    const { ids, invalid } = parseAdminIds(`gorr027,*,${A.slice(0, -1)},${A}x,${A}`);
    expect([...ids]).toEqual([A]);
    expect(invalid).toEqual(['gorr027', '*', A.slice(0, -1), `${A}x`]);
  });
});

describe('backoffice sessions', () => {
  it('last 15 idle minutes, and never past 2 hours from opening', () => {
    const at = 1_000_000;
    expect(sessionTtl(at, at)).toBe(ADMIN_IDLE_SEC);
    expect(sessionTtl(at, at + ADMIN_MAX_SEC - 60)).toBe(60);
    expect(sessionTtl(at, at + ADMIN_MAX_SEC)).toBe(0);
    expect(sessionTtl(at, at + ADMIN_MAX_SEC + 5)).toBeLessThan(0);
  });

  it('are kept under their hash, never the session itself', () => {
    const session = 'a'.repeat(43);
    expect(adminSessionKey(session)).toMatch(/^auth:admin:session:[0-9a-f]{64}$/);
    expect(adminSessionKey(session)).not.toContain(session);
  });
});

describe('backoffice notices', () => {
  const at = new Date('2026-12-08T03:04:05Z');

  it('say what happened, when, from where, and what to do if it was not you', () => {
    const mail = adminNotice({ username: 'gorr027', kind: 'session', ip: '203.0.113.7', at, userAgent: 'Mozilla/5.0 <Mac>' });
    expect(mail.subject).toBe('The cubr backoffice was opened');
    expect(mail.text).toContain('2026-12-08 03:04:05 UTC');
    expect(mail.text).toContain('203.0.113.7');
    expect(mail.text).toContain('ADMIN_USER_IDS');
    expect(mail.html).toContain('Mozilla/5.0 &lt;Mac&gt;');
    expect(mail.html).not.toContain('<Mac>');
  });

  it('have their own subject for a two-factor setup and for a lockout', () => {
    expect(adminNotice({ username: 'x', kind: 'two-factor', ip: '::1', at }).subject).toContain('Two-factor');
    expect(adminNotice({ username: 'x', kind: 'locked', ip: '::1', at }).text).toContain('15 minutes');
  });
});

describe('traffic from Cloudflare', () => {
  const cfg = { token: 't', zoneId: 'zone', accountId: 'acct', siteTag: 'site' };

  it('is off without a token or a zone', () => {
    expect(loadTrafficConfig({})).toBeNull();
    expect(loadTrafficConfig({ CLOUDFLARE_ANALYTICS_TOKEN: 't' })).toBeNull();
    expect(loadTrafficConfig({ CLOUDFLARE_ANALYTICS_TOKEN: 't', CLOUDFLARE_ZONE_ID: 'z' })).toEqual({ token: 't', zoneId: 'z', accountId: '', siteTag: '' });
  });

  it('lists every day, zero where Cloudflare has none', () => {
    expect(dayRange('2026-02-27', '2026-03-02')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  });

  it('turns both answers into days and top lists, and asks with the token', async () => {
    const asked: { auth: string | null; variables: Record<string, unknown> }[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
      asked.push({ auth: new Headers(init.headers).get('authorization'), variables: body.variables });
      const data = body.query.includes('httpRequests1dGroups')
        ? {
            viewer: {
              zones: [
                {
                  httpRequests1dGroups: [
                    { dimensions: { date: '2026-12-07' }, sum: { requests: 10, pageViews: 4, cachedRequests: 2, threats: 1, bytes: 99 }, uniq: { uniques: 3 } },
                  ],
                },
              ],
            },
          }
        : {
            viewer: {
              accounts: [
                {
                  days: [{ count: 5, sum: { visits: 2 }, dimensions: { date: '2026-12-08' } }],
                  pages: [{ count: 5, dimensions: { requestPath: '/' } }],
                  countries: [{ count: 5, dimensions: { countryName: 'AU' } }],
                  referrers: [{ count: 5, dimensions: { refererHost: '' } }],
                  devices: [],
                  browsers: [],
                },
              ],
            },
          };
      return new Response(JSON.stringify({ data, errors: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const t = await fetchTraffic(cfg, 7, new Date('2026-12-08T12:00:00Z'), fakeFetch);
    expect(asked.every((a) => a.auth === 'Bearer t')).toBe(true);
    expect(asked[0].variables).toMatchObject({ zone: 'zone', from: '2026-12-02' });
    expect(t.days).toHaveLength(7);
    expect(t.days[5]).toEqual({ day: '2026-12-07', requests: 10, pageViews: 4, visitors: 3, cached: 2, threats: 1, bytes: 99 });
    expect(t.days[6].requests).toBe(0);
    expect(t.beacon?.days[6]).toEqual({ day: '2026-12-08', visits: 2, pageLoads: 5 });
    expect(t.beacon?.referrers).toEqual([{ name: '(none)', n: 5 }]);
  });

  it("passes Cloudflare's errors on", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ data: null, errors: [{ message: 'not authorized' }] }))) as unknown as typeof fetch;
    await expect(fetchTraffic({ ...cfg, siteTag: '' }, 7, new Date(), fakeFetch)).rejects.toThrow('not authorized');
  });
});
