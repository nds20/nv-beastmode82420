// POST /api/admin/login/verify-totp — the second step of an admin
// sign-in with two-factor on. The login route answered a correct
// password with { totpRequired, challenge } instead of a session;
// this route trades { challenge, code } for the session.
//
// Honesty rules, mirroring the recovery reset:
//   - A dead/expired/forged challenge is one generic 401 — the
//     response never hints which part failed.
//   - A wrong code is one generic 401 ('Invalid code'), and failed
//     attempts are counted per account (rolling hour, the recovery
//     counter's shape): at the budget, EVERY further code — even a
//     correct one — waits out the window with a 429. A success
//     clears the counter.
//   - A backup code works exactly once: spending it persists the
//     shorter stored list before the session is issued.

import { handle, json } from '../../_lib/http.js';
import { issueToken, verifyAdminTotpChallenge } from '../../_lib/auth.js';
import {
  clearTotpFailures,
  findAccount,
  getAdminTotp,
  getTotpFailures,
  recordTotpFailure,
  saveAdminTotp,
  TOTP_MAX_FAILURES,
} from '../../_lib/db.js';
import { verifySecondFactor } from '../../_lib/totp.js';

export const onRequestPost = handle(async ({ request, env }) => {
  const body = await request.json().catch(() => ({}));
  const { challenge, code } = body || {};

  const payload = await verifyAdminTotpChallenge(env, challenge);
  if (!payload) {
    return json({ error: 'That sign-in has expired — sign in again.' }, 401);
  }
  const username = payload.sub;
  const scope = `admin:${username.toLowerCase()}`;

  const failures = await getTotpFailures(env, scope);
  if (failures.length >= TOTP_MAX_FAILURES) {
    return json({ error: 'Too many tries — wait an hour and try again.' }, 429);
  }

  const account = await findAccount(env, username);
  const state = await getAdminTotp(env, username);
  if (!account || !state || !state.enabled) {
    // A challenge only exists for an enabled account; anything else
    // is a forgery that passed signature (impossible without the
    // key) or an account whose 2FA was turned off mid-sign-in.
    return json({ error: 'Invalid code' }, 401);
  }

  const result = await verifySecondFactor(state, code);
  if (!result.ok) {
    await recordTotpFailure(env, scope);
    return json({ error: 'Invalid code' }, 401);
  }
  if (result.via === 'backup') {
    await saveAdminTotp(env, account.username, { ...state, backupCodes: result.backupCodes });
  }
  await clearTotpFailures(env, scope);

  const token = await issueToken(env, account.username);
  const mustChange = Number(account.must_change) === 1;
  return json({
    ...token,
    authSource: 'account',
    ...(mustChange ? { mustChangePassword: true } : {}),
  });
});
