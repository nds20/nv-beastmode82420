// Two-factor authentication primitives — RFC 4226 HOTP / RFC 6238
// TOTP on WebCrypto, plus the one-time backup codes that ride with
// it. Zero dependencies: HMAC-SHA1 is a WebCrypto built-in, and the
// base32 codec is forty lines.
//
// Design notes:
//   - Secrets are 20 random bytes, base32-encoded (32 chars) — the
//     size every authenticator app expects. The secret is stored in
//     D1 as-is (this codebase has no AES-GCM helper to encrypt it
//     with; D1 access is already gated behind the account's password
//     hash, the same trust level as the salt/hash columns beside
//     it). See docs/TWO_FACTOR.md.
//   - Verification accepts the neighbouring steps (±1 × 30 s) for
//     clock skew, and compares in constant time.
//   - Backup codes are 8 characters from an unambiguous alphabet,
//     shown to the user ONCE at activation, and stored only as
//     PBKDF2 records (the auth.js password hashing) in a JSON array.
//     Each code verifies exactly once: a successful check returns
//     the array with that record removed, and the caller persists
//     the shorter array.

import {
  newPasswordRecord,
  verifyPassword,
  timingSafeStringEqual,
} from './auth.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const BACKUP_CODE_COUNT = 8;

// ----- Base32 (RFC 4648) -------------------------------------------------------

export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Decode base32 (padding optional, case-insensitive, spaces and
 * dashes ignored). Returns a Uint8Array, or null on bad input.
 */
export function base32Decode(text) {
  const clean = String(text || '')
    .toUpperCase()
    .replace(/[\s=-]+/g, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

// ----- HOTP / TOTP (RFC 4226 / RFC 6238, HMAC-SHA1) ----------------------------

export async function hotp(secretBytes, counter, digits = TOTP_DIGITS) {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(counter));
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const offset = sig[sig.length - 1] & 0x0f;
  const binary =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The TOTP code for a base32 secret at a moment in time (ms epoch). */
export async function totp(secretBase32, { at = Date.now(), digits = TOTP_DIGITS } = {}) {
  const secretBytes = base32Decode(secretBase32);
  if (!secretBytes) throw new Error('Invalid TOTP secret');
  const counter = Math.floor(at / 1000 / TOTP_STEP_SECONDS);
  return hotp(secretBytes, counter, digits);
}

/**
 * Constant-time check of a user-entered code against the secret,
 * accepting the current step and `window` steps either side for
 * clock skew (default ±1 — the RFC's recommended tolerance).
 */
export async function verifyTotpCode(
  secretBase32,
  code,
  { at = Date.now(), window = 1 } = {}
) {
  const secretBytes = base32Decode(secretBase32);
  if (!secretBytes || secretBytes.length === 0) return false;
  const entered = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(entered)) return false;
  const counter = Math.floor(at / 1000 / TOTP_STEP_SECONDS);
  let matched = false;
  for (let step = -window; step <= window; step += 1) {
    // No early exit: every candidate is computed and compared so the
    // timing does not reveal which step matched.
    // eslint-disable-next-line no-await-in-loop
    const candidate = await hotp(secretBytes, counter + step);
    if (timingSafeStringEqual(candidate, entered)) matched = true;
  }
  return matched;
}

/** A fresh 20-byte secret, base32-encoded for authenticator entry. */
export function generateTotpSecret() {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

/** The otpauth:// URI an authenticator app imports (also shown as text). */
export function otpauthUri({ issuer, account, secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ----- Backup codes --------------------------------------------------------------
// 8 characters from an alphabet with no look-alikes (no 0/O, 1/l/I),
// presented grouped as xxxx-xxxx. Entry is forgiving: case, dashes
// and spaces are stripped before the (hashed) comparison.

const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function generateBackupCodes(count = BACKUP_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    let raw = '';
    for (const byte of bytes) raw += BACKUP_ALPHABET[byte % BACKUP_ALPHABET.length];
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

function normalizeBackupCode(code) {
  return String(code || '')
    .toLowerCase()
    .replace(/[\s-]+/g, '');
}

/** Hash a set of plaintext backup codes for storage (JSON string). */
export async function hashBackupCodes(codes) {
  const records = [];
  for (const code of codes) {
    // eslint-disable-next-line no-await-in-loop
    records.push(await newPasswordRecord(normalizeBackupCode(code)));
  }
  return JSON.stringify(records);
}

/**
 * Check a code against the stored JSON record array. On a match the
 * record is REMOVED (one-time use) and the caller must persist
 * `remainingJson`; on a miss nothing changes.
 */
export async function verifyBackupCode(storedJson, code) {
  const entered = normalizeBackupCode(code);
  if (!entered || !storedJson) return { ok: false };
  let records;
  try {
    records = JSON.parse(storedJson);
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(records)) return { ok: false };
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || typeof record.salt !== 'string' || typeof record.hash !== 'string') {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    if (await verifyPassword(entered, record.salt, record.hash)) {
      const remaining = records.filter((_, idx) => idx !== i);
      return { ok: true, remainingJson: JSON.stringify(remaining) };
    }
  }
  return { ok: false };
}

// ----- The second factor, whole --------------------------------------------------

/**
 * Verify a login second factor against a stored TOTP state
 * ({ secret, backupCodes }): a 6-digit entry is tried as a TOTP
 * code, anything else as a backup code. Returns
 *   { ok: true, via: 'totp' }
 *   { ok: true, via: 'backup', backupCodes }  (persist the shorter list)
 *   { ok: false }
 */
export async function verifySecondFactor(state, code) {
  const entered = String(code || '').trim();
  if (!entered || !state || !state.secret) return { ok: false };
  if (/^\d{6}$/.test(entered.replace(/\s+/g, ''))) {
    const ok = await verifyTotpCode(state.secret, entered);
    return ok ? { ok: true, via: 'totp' } : { ok: false };
  }
  const backup = await verifyBackupCode(state.backupCodes, entered);
  if (backup.ok) return { ok: true, via: 'backup', backupCodes: backup.remainingJson };
  return { ok: false };
}
