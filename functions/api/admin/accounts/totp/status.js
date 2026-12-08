// GET /api/admin/accounts/totp/status — is two-factor on for the
// signed-in admin's stored account? Drives the Two-Factor section
// of the account settings (dashboard "Your Password" -> set-password
// page). Stored accounts only: the env/demo sign-ins have no row to
// hang a secret on and get the same 400 the change-password route
// gives them.

import { handle, json } from '../../../_lib/http.js';
import { requireAdmin } from '../../../_lib/auth.js';
import { findAccount, getAdminTotp } from '../../../_lib/db.js';
import { totpStatusBody } from '../../../_lib/twoFactor.js';

export const onRequestGet = handle(async (context) => {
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
  return json(totpStatusBody(state));
});
