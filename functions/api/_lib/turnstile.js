// Cloudflare Turnstile verification for the abuse-prone public
// POSTs (customer registration, the forgot-password recovery reset).
//
// DORMANT BY DEFAULT: verification only happens when the Worker's
// TURNSTILE_SECRET_KEY runtime secret is set. Until Nicholas creates
// the Turnstile widget in Cloudflare and stores the secret, every
// call below answers "verified" and the protected routes behave
// exactly as they always have — the feature ships dark and lights
// up with configuration, never with a code change. Once the secret
// IS set, a missing or failed token fails closed (403 at the route).

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** True when Turnstile verification is configured on this deployment. */
export function turnstileEnabled(env) {
  return Boolean(env && env.TURNSTILE_SECRET_KEY);
}

/**
 * Verify a Turnstile token with Cloudflare's siteverify endpoint.
 * Dormant (no secret configured) -> true. Configured -> the token
 * must exist and Cloudflare must say success; any transport or
 * parse failure is a failure (fail closed once armed).
 */
export async function verifyTurnstileToken(env, token, remoteIp) {
  if (!turnstileEnabled(env)) return true;
  if (!token || typeof token !== 'string') return false;
  try {
    const form = new URLSearchParams({
      secret: env.TURNSTILE_SECRET_KEY,
      response: token,
    });
    if (remoteIp) form.set('remoteip', remoteIp);
    const res = await fetch(SITEVERIFY_URL, { method: 'POST', body: form });
    const data = await res.json().catch(() => null);
    return Boolean(data && data.success === true);
  } catch {
    return false;
  }
}
