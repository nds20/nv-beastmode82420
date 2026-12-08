// POST /api/customers/totp/setup — begin two-factor enrollment for
// the signed-in customer: mint a fresh TOTP secret (base32 +
// otpauth:// URI) for their authenticator app. STATELESS — nothing
// is stored until activation proves the app produces the right
// codes (see _lib/twoFactor.js). 409 while 2FA is already on.

import { handle, json } from '../../_lib/http.js';
import { getCustomerById, getCustomerTotp } from '../../_lib/db.js';
import { totpSetupResult } from '../../_lib/twoFactor.js';
import { requireCustomer } from './status.js';

export const onRequestPost = handle(async (context) => {
  const payload = await requireCustomer(context);
  const customer = await getCustomerById(context.env, payload.sub);
  if (!customer) return json({ error: 'Customer authentication required' }, 401);
  const state = await getCustomerTotp(context.env, customer.id);
  const result = totpSetupResult(state, { issuer: 'Shop 824', account: customer.email });
  return json(result.body, result.status);
});
