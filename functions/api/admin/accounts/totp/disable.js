// POST /api/admin/accounts/totp/disable — turn two-factor OFF for
// the signed-in admin's stored account. Both factors are demanded:
// the account password AND a live code (TOTP or an unused backup
// code), so a borrowed session alone can't strip the protection.
// Like change-password, a wrong password is a 400, not a 401 — the
// session is valid; the body is what failed.

import { handle, json } from '../../../_lib/http.js';
import { requireAdmin } from '../../../_lib/auth.js';
import {
  clearAdminTotp,
  findAccount,
  getAdminTotp,
  verifyAccount,
} from '../../../_lib/db.js';
import { totpDisableResult } from '../../../_lib/twoFactor.js';

export const onRequestPost = handle(async (context) => {
  const payload = await requireAdmin(context);
  const env = context.env;
  const account = await findAccount(env, payload.sub);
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
  const { password, code } = body || {};
  const state = await getAdminTotp(env, account.username);
  const passwordOk = await verifyAccount(env, account.username, password);
  const result = await totpDisableResult(
    state,
    () => clearAdminTotp(env, account.username),
    { passwordOk, code }
  );
  return json(result.body, result.status);
});
