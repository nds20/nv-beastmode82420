// Cloudflare Turnstile — the ONE place the public site key lives.
//
// ============================================================
//   TURNSTILE SITE KEY — set this when the widget exists.
//   Nicholas creates the Turnstile widget in the Cloudflare
//   dashboard and pastes its SITE key here. Until then the
//   constant stays EMPTY and:
//     - the widget never renders on any form, and
//     - the server skips verification entirely (it only arms
//       when the TURNSTILE_SECRET_KEY runtime secret is set
//       on the Worker — see functions/api/_lib/turnstile.js).
//   The site key is public by design (it ships in the page);
//   the SECRET key never goes in source — it belongs in the
//   Worker's runtime Variables and secrets.
// ============================================================

export const TURNSTILE_SITE_KEY = '0x4AAAAAAGlQS9iurWPOIi41';

/** True when a site key has been configured and widgets should render. */
export function turnstileConfigured() {
  return typeof TURNSTILE_SITE_KEY === 'string' && TURNSTILE_SITE_KEY.length > 0;
}
