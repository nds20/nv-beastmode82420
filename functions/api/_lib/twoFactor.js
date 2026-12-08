// Shared two-factor settings flow for the admin and customer route
// twins (functions/api/{admin/accounts,customers}/totp/*). The
// routes own authentication and storage; everything about the
// enrollment conversation itself — what a setup returns, what an
// activation demands, what a disable requires — lives here once so
// the two audiences can never drift apart.
//
// Enrollment is STATELESS until activation: setup mints a secret and
// hands it to the client (base32 for manual entry + the otpauth://
// URI), the client holds it, and activation sends it back WITH a
// code from the authenticator. Only a code that verifies against
// the secret stores anything — a half-finished enrollment leaves no
// trace in the database, and an abandoned one can't wedge the
// account. Activation also mints the 8 backup codes: the plaintext
// is returned exactly once (this response), only PBKDF2 records
// are stored.

import {
  base32Decode,
  generateBackupCodes,
  generateTotpSecret,
  hashBackupCodes,
  otpauthUri,
  verifySecondFactor,
  verifyTotpCode,
} from './totp.js';

/** GET status body for a stored state (null state = 2FA never touched). */
export function totpStatusBody(state) {
  return { enabled: Boolean(state && state.enabled) };
}

/**
 * POST setup: refuse while already on (turn it off first — silently
 * replacing a live secret would lock the holder out), otherwise
 * mint a fresh secret for the client to enroll.
 */
export function totpSetupResult(state, { issuer, account }) {
  if (state && state.enabled) {
    return {
      status: 409,
      body: { error: 'Two-factor is already on — turn it off before setting it up again.' },
    };
  }
  const secret = generateTotpSecret();
  return { status: 200, body: { secret, otpauthUri: otpauthUri({ issuer, account, secret }) } };
}

/**
 * POST activate: the code must verify against the presented secret
 * before anything is stored. On success the state is saved enabled
 * with freshly hashed backup codes, and the plaintext codes are
 * returned for their one and only showing.
 */
export async function totpActivateResult(save, { secret, code }) {
  const secretText = String(secret || '').trim().toUpperCase();
  const secretBytes = base32Decode(secretText);
  if (!secretBytes || secretBytes.length < 10) {
    return { status: 400, body: { error: 'That setup key is not valid — start setup again.' } };
  }
  if (!(await verifyTotpCode(secretText, code))) {
    return {
      status: 400,
      body: { error: 'That code did not match — check the time on your device and try again.' },
    };
  }
  const backupCodes = generateBackupCodes();
  await save({
    secret: secretText,
    enabled: true,
    backupCodes: await hashBackupCodes(backupCodes),
  });
  return { status: 200, body: { enabled: true, backupCodes } };
}

/**
 * POST disable: BOTH factors are demanded — the account password
 * (checked by the route's own credential verifier) and a live code
 * (TOTP or an unused backup code) — before the secret is wiped.
 */
export async function totpDisableResult(state, clear, { passwordOk, code }) {
  if (!state || !state.enabled) {
    return { status: 400, body: { error: 'Two-factor is not on for this account.' } };
  }
  if (!passwordOk) {
    return { status: 400, body: { error: 'Current password is not correct.' } };
  }
  const result = await verifySecondFactor(state, code);
  if (!result.ok) {
    return { status: 400, body: { error: 'That code is not correct.' } };
  }
  await clear();
  return { status: 200, body: { enabled: false } };
}
