// GET /api/customers/totp/status — is two-factor on for the
// signed-in customer? Drives the Two-Factor section of the account
// page (the signed-in view of /shop/login). Customer tokens only —
// admin tokens are a different audience and are refused here.

import { handle, json, fail } from '../../_lib/http.js';
import { verifyCustomerToken } from '../../_lib/auth.js';
import { getCustomerById, getCustomerTokenSecret, getCustomerTotp } from '../../_lib/db.js';
import { totpStatusBody } from '../../_lib/twoFactor.js';

export async function requireCustomer(context) {
  const header = context.request.headers.get('authorization') || '';
  const [scheme, token] = header.split(' ');
  const payload =
    scheme === 'Bearer'
      ? await verifyCustomerToken(token, await getCustomerTokenSecret(context.env))
      : null;
  if (!payload) fail(401, 'Customer authentication required');
  return payload;
}

export const onRequestGet = handle(async (context) => {
  const payload = await requireCustomer(context);
  const customer = await getCustomerById(context.env, payload.sub);
  if (!customer) return json({ error: 'Customer authentication required' }, 401);
  const state = await getCustomerTotp(context.env, customer.id);
  return json(totpStatusBody(state));
});
