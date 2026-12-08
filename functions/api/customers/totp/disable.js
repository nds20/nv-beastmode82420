// POST /api/customers/totp/disable — turn two-factor OFF for the
// signed-in customer. Both factors are demanded: the account
// password AND a live code (TOTP or an unused backup code), so a
// borrowed session alone can't strip the protection. A wrong
// password is a 400, not a 401 — the session is valid; the body is
// what failed (a 401 would read as "session expired" and clear the
// token, the admin change-password route's reasoning).

import { handle, json } from '../../_lib/http.js';
import {
  clearCustomerTotp,
  getCustomerById,
  getCustomerTotp,
  verifyCustomerCredentials,
} from '../../_lib/db.js';
import { totpDisableResult } from '../../_lib/twoFactor.js';
import { requireCustomer } from './status.js';

export const onRequestPost = handle(async (context) => {
  const payload = await requireCustomer(context);
  const env = context.env;
  const customer = await getCustomerById(env, payload.sub);
  if (!customer) return json({ error: 'Customer authentication required' }, 401);
  const body = await context.request.json().catch(() => ({}));
  const { password, code } = body || {};
  const state = await getCustomerTotp(env, customer.id);
  const passwordOk = Boolean(await verifyCustomerCredentials(env, customer.email, password));
  const result = await totpDisableResult(
    state,
    () => clearCustomerTotp(env, customer.id),
    { passwordOk, code }
  );
  return json(result.body, result.status);
});
