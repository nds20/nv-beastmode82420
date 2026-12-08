// POST /api/customers/totp/activate — finish enrollment:
// { secret, code } from the setup step. The code must verify
// against the secret before anything is stored; on success the
// customer's 2FA is ON and the response carries the 8 backup
// codes — their one and only showing (only PBKDF2 records are
// stored).

import { handle, json } from '../../_lib/http.js';
import { getCustomerById, saveCustomerTotp } from '../../_lib/db.js';
import { totpActivateResult } from '../../_lib/twoFactor.js';
import { requireCustomer } from './status.js';

export const onRequestPost = handle(async (context) => {
  const payload = await requireCustomer(context);
  const customer = await getCustomerById(context.env, payload.sub);
  if (!customer) return json({ error: 'Customer authentication required' }, 401);
  const body = await context.request.json().catch(() => ({}));
  const result = await totpActivateResult(
    (state) => saveCustomerTotp(context.env, customer.id, state),
    body || {}
  );
  return json(result.body, result.status);
});
