// POST /api/admin/accounts/totp/activate — finish enrollment:
// { secret, code } from the setup step. The code must verify
// against the secret before anything is stored; on success the
// account's 2FA is ON and the response carries the 8 backup codes —
// their one and only showing (only PBKDF2 records are stored).

import { handle, json } from '../../../_lib/http.js';
import { requireAdmin } from '../../../_lib/auth.js';
import { findAccount, saveAdminTotp } from '../../../_lib/db.js';
import { totpActivateResult } from '../../../_lib/twoFactor.js';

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
  const body = await context.request.json().catch(() => ({}));
  const result = await totpActivateResult(
    (state) => saveAdminTotp(context.env, account.username, state),
    body || {}
  );
  return json(result.body, result.status);
});
