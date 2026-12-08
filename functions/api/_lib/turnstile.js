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
//
// ARMED checks follow Cloudflare's canonical siteverify contract:
// the token must be a string of 1..2048 chars, siteverify is called
// with a 10s timeout, and the result must carry success=true, the
// action the surface declared at render time, and a hostname from
// our own allowlist (a token minted for some other site or action
// must not pass here).

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const EXPECTED_HOSTNAMES = new Set([
  'beastmode82420.com',
  'nv-beastmode82420.dp8t78cvgc.workers.dev',
]);
const MAX_TOKEN_LENGTH = 2048;
const SITEVERIFY_TIMEOUT_MS = 10_000;

/** True when Turnstile verification is configured on this deployment. */
export function turnstileEnabled(env) {
  return Boolean(env && env.TURNSTILE_SECRET_KEY);
}

/**
 * Verify a Turnstile token with Cloudflare's siteverify endpoint.
 * Dormant (no secret configured) -> true, and none of the armed
 * checks run. Configured -> the token must exist, be within the
 * length bound, and Cloudflare must answer success with the
 * expected action (options.action, when given) and an allowlisted
 * hostname; any transport, timeout or parse failure is a failure
 * (fail closed once armed). options.timeoutMs exists for tests;
 * production callers leave it unset and get the 10s default.
 */
export async function verifyTurnstileToken(env, token, remoteIp, options = {}) {
  if (!turnstileEnabled(env)) return true;
  if (!token || typeof token !== 'string') return false;
  if (token.length < 1 || token.length > MAX_TOKEN_LENGTH) return false;
  try {
    const form = new URLSearchParams({
      secret: env.TURNSTILE_SECRET_KEY,
      response: token,
    });
    if (remoteIp) form.set('remoteip', remoteIp);
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(options.timeoutMs ?? SITEVERIFY_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => null);
    if (!data || data.success !== true) return false;
    if (options.action !== undefined && data.action !== options.action) return false;
    if (!EXPECTED_HOSTNAMES.has(data.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}
