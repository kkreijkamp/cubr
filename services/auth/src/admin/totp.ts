import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------------------------
// One-time codes from an authenticator app (TOTP, RFC 6238: HMAC-SHA1, 6 digits, a new code every
// 30 seconds), the backoffice's second factor (routes/admin.ts). Built on node:crypto alone; the
// RFC's own test vectors are in test/totp.test.ts.
// ---------------------------------------------------------------------------------------------

export const TOTP_STEP_SEC = 30;
export const TOTP_DIGITS = 6;
/** A code from the step before or after also counts: a phone's clock a little off, a code typed as it changed. */
export const TOTP_WINDOW = 1;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, without padding: how authenticator apps take a secret. */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** The bytes of a base32 secret (spaces, padding and case ignored); null if it isn't base32. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret: 20 random bytes (160 bits, RFC 4226's recommended length), in base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** Which 30-second step a moment (ms since the epoch) falls in. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SEC);
}

/** The code for one step (RFC 4226's HOTP with the step as the counter). */
export function totpCode(secret: Buffer, step: number, digits = TOTP_DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * The step a code belongs to, if it's right for now (or one step either side) and newer than
 * `lastStep`, the step of the last code used: a code works once, so one seen over a shoulder or in a
 * log can't be used again. null otherwise. Every candidate is compared in constant time.
 */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastStep = 0): number | null {
  const secret = base32Decode(secretBase32);
  const given = code.replace(/\s/g, '');
  if (!secret || !/^\d{6}$/.test(given)) return null;
  const now = totpStep(nowMs);
  let found: number | null = null;
  for (let step = now - TOTP_WINDOW; step <= now + TOTP_WINDOW; step++) {
    const match = timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(given));
    if (match && step > lastStep && found === null) found = step;
  }
  return found;
}

/**
 * The otpauth:// link authenticator apps read (Google's Key URI format): tapping it on a phone opens
 * the app with everything filled in; elsewhere the secret is typed in as a "setup key".
 */
export function otpauthUri(secretBase32: string, account: string, issuer = 'cubr backoffice'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SEC) });
  return `otpauth://totp/${label}?${params.toString()}`;
}
