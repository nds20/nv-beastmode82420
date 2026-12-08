// POST /api/customers/login/verify-totp — the second step of a
// customer sign-in with two-factor on. The login route answered a
// correct password with { totpRequired, challenge } instead of a
// session; this route trades { challenge, code } for the session.
//
// Same honesty rules as the admin twin: a dead challenge is one
// generic 401, a wrong code is one generic 401 ('Invalid code'),
// failed attempts are counted per customer (rolling hour) with a
// 429 once the budget is spent, a success clears the counter, and a
// backup code works exactly once — spending it persists the
// shorter stored list before the session is issued.

import { handle, json } from '../../_lib/http.js';
import { issueCustomerToken, verifyCustomerTotpChallenge } from '../../_lib/auth.js';
import {
  clearTotpFailures,
  getCustomerById,
  getCustomerTokenSecret,
  getCustomerTotp,
  getTotpFailures,
  recordTotpFailure,
  saveCustomerTotp,
  TOTP_MAX_FAILURES,
} from '../../_lib/db.js';
import { verifySecondFactor } from '../../_lib/totp.js';

export const onRequestPost = handle(async ({ request, env }) => {
  const body = await request.json().catch(() => ({}));
  const { challenge, code } = body || {};

  const secret = await getCustomerTokenSecret(env);
  const payload = await verifyCustomerTotpChallenge(challenge, secret);
  if (!payload) {
    return json({ error: 'That sign-in has expired — sign in again.' }, 401);
  }
  const customerId = payload.sub;
  const scope = `customer:${customerId}`;

  const failures = await getTotpFailures(env, scope);
  if (failures.length >= TOTP_MAX_FAILURES) {
    return json({ error: 'Too many tries — wait an hour and try again.' }, 429);
  }

  const customer = await getCustomerById(env, customerId);
  const state = await getCustomerTotp(env, customerId);
  if (!customer || !state || !state.enabled) {
    return json({ error: 'Invalid code' }, 401);
  }

  const result = await verifySecondFactor(state, code);
  if (!result.ok) {
    await recordTotpFailure(env, scope);
    return json({ error: 'Invalid code' }, 401);
  }
  if (result.via === 'backup') {
    await saveCustomerTotp(env, customer.id, { ...state, backupCodes: result.backupCodes });
  }
  await clearTotpFailures(env, scope);

  const token = await issueCustomerToken(customer.id, secret);
  return json({ ...token, customer });
});
