// POST /api/customers/login — customer sign-in.
//
// One generic 401 for unknown email and wrong password alike, exactly
// like the Node server: the response never reveals whether an account
// exists for the email.

import { handle, json } from '../_lib/http.js';
import { issueCustomerToken, issueCustomerTotpChallenge } from '../_lib/auth.js';
import {
  verifyCustomerCredentials,
  getCustomerTokenSecret,
  getCustomerTotp,
} from '../_lib/db.js';

export const onRequestPost = handle(async ({ request, env }) => {
  const body = await request.json().catch(() => ({}));
  const { email, password } = body || {};
  const customer = await verifyCustomerCredentials(env, email, password);
  if (!customer) return json({ error: 'Invalid credentials' }, 401);

  // Two-factor (2026-12-07, opt-in): with 2FA on, a correct password
  // earns a 5-minute challenge to trade in at
  // /api/customers/login/verify-totp — not a session. Accounts that
  // never turned 2FA on take the exact path they always have.
  const state = await getCustomerTotp(env, customer.id);
  if (state && state.enabled) {
    const challenge = await issueCustomerTotpChallenge(
      customer.id,
      await getCustomerTokenSecret(env)
    );
    return json({ totpRequired: true, ...challenge });
  }

  const token = await issueCustomerToken(customer.id, await getCustomerTokenSecret(env));
  return json({ ...token, customer });
});
