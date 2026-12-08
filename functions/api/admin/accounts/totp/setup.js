// POST /api/admin/accounts/totp/setup — begin two-factor enrollment
// for the signed-in admin's stored account: mint a fresh TOTP
// secret and return it (base32 + otpauth:// URI) for the holder to
// load into an authenticator app. STATELESS — nothing is stored
// until activation proves the app produces the right codes (see
// _lib/twoFactor.js). 409 while 2FA is already on.

import { handle, json } from '../../../_lib/http.js';
import { requireAdmin } from '../../../_lib/auth.js';
import { findAccount, getAdminTotp } from '../../../_lib/db.js';
import { totpSetupResult } from '../../../_lib/twoFactor.js';

export const onRequestPost = handle(async (context) => {
  const payload = await requireAdmin(context);
  const account = await findAccount(context.env, payload.sub);
  if (!account) {
    return json(
      {
        error:
          "Two-factor is available on stored admin accounts — this sign-in uses the site's Cloudflare credentials.",
      },
      400
    );
  }
  const state = await getAdminTotp(context.env, account.username);
  const result = totpSetupResult(state, {
    issuer: 'Shop 824 Admin',
    account: account.username,
  });
  return json(result.body, result.status);
});
