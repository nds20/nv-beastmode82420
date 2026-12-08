# Two-Factor Authentication + Turnstile (2026-12-07)

Two owner-directed additions: opt-in TOTP two-factor on both
account stores, and Cloudflare Turnstile on the abuse-prone public
POSTs. Both ship DARK-safe: 2FA changes nothing until a user turns
it on, and Turnstile verifies nothing until it is configured.

## Two-factor (TOTP)

- **Opt-in, never forced.** Every account's sign-in is byte-identical
  to before until the holder enables 2FA themselves:
  - Admins: Dashboard → "Your Password" → set-password page →
    "Two-Factor Authentication" (stored accounts only; the env
    sign-in has no stored row to protect and is told so).
  - Customers: the signed-in account view at /shop/login →
    "Two-Factor Authentication".
- **Standard TOTP** (RFC 6238, HMAC-SHA1, 6 digits, 30 s step,
  ±1 step tolerance) via WebCrypto — zero new dependencies
  (`functions/api/_lib/totp.js`). Enrollment shows the base32
  secret for manual entry plus an `otpauth://` link; activation
  requires a live code before anything is stored.
- **Backup codes:** 8 per activation, shown ONCE, stored only as
  PBKDF2 records. Each signs in exactly once.
- **Login flow:** correct password on a 2FA-on account returns
  `{ totpRequired, challenge }` — a 5-minute HMAC challenge, NOT a
  session (challenges carry `kind: 'totp-challenge'` and are
  refused as session tokens). `POST /api/{admin,customers}/login/verify-totp`
  trades challenge + code for the session. Wrong codes are
  throttled per account (5 failures / rolling hour → 429, the
  recovery counter's shape).
- **Turning it off** demands the password AND a live code.
- **Lost authenticator?** The password recovery flows are the
  documented fallback and are deliberately NOT gated on TOTP
  (admin recovery reset; customer password reset where present).
- **Storage:** `totp_secret` / `totp_enabled` / `totp_backup_codes`
  columns on `admin_accounts` and `customers`, added lazily by
  `ensureTotpColumns()` (cloudflare/migration-totp.sql documents
  the same ALTERs). The secret is stored in D1 as-is — this
  codebase has no AES-GCM helper; D1 access sits behind the same
  account gate as the password salt/hash columns beside it.

## Turnstile

- Protected: `POST /api/customers/register` and
  `POST /api/admin/recovery/reset` (the app's forgot-password
  request). Login is NOT protected (Shield throttling covers it);
  admin-created accounts are not either (they are created by an
  authenticated owner).
- **Dormant until configured:** the server verifies tokens only
  when the Worker's `TURNSTILE_SECRET_KEY` runtime secret is set
  (`functions/api/_lib/turnstile.js`). The frontend widget renders
  only when `TURNSTILE_SITE_KEY` is set in
  `frontend/src/lib/turnstile.js` — the ONE marked constant.
- To arm it: create the widget in the Cloudflare dashboard for
  beastmode82420.com, put the SITE key in that constant, add the
  SECRET key to the Worker's runtime Variables and secrets, deploy.
  A failed/missing token then answers one generic 403.
- CSP: the hub policy (worker/shield-entry.js) adds
  `https://challenges.cloudflare.com` to script-src, connect-src
  and frame-src; every other directive is unchanged.
