import { useEffect, useRef } from 'react';
import { TURNSTILE_SITE_KEY, turnstileConfigured } from '../lib/turnstile';

// Cloudflare Turnstile widget (explicit render via the official
// api.js from challenges.cloudflare.com). Renders NOTHING while no
// site key is configured (lib/turnstile.js) — the forms it sits on
// behave exactly as they did before Turnstile existed. When a key
// is set, the widget appears and reports its token via onToken
// ('' again when the token expires or errors, so a stale token is
// never submitted).
//
// `action` is the surface's declared action ('register',
// 'recovery_reset'); the server requires the siteverify result to
// carry the same action, so a token minted for another surface
// cannot be replayed here.
//
// Tokens are SINGLE-USE: once a token has been submitted it can
// never verify again. The owning form bumps `attempt` after every
// submission attempt that leaves the page mounted, and this widget
// then resets itself — discarding the spent token (onToken(''))
// and issuing a fresh challenge whose callback delivers a new one.

const API_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let apiPromise = null;
function loadTurnstileApi() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = API_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve(window.turnstile);
      script.onerror = () => reject(new Error('Turnstile failed to load'));
      document.head.appendChild(script);
    });
  }
  return apiPromise;
}

export default function TurnstileWidget({ onToken, action, attempt = 0 }) {
  const holderRef = useRef(null);
  const widgetIdRef = useRef(null);
  const callbackRef = useRef(onToken);
  callbackRef.current = onToken;

  useEffect(() => {
    if (!turnstileConfigured()) return undefined;
    let cancelled = false;
    loadTurnstileApi()
      .then((turnstile) => {
        if (cancelled || !turnstile || !holderRef.current) return;
        widgetIdRef.current = turnstile.render(holderRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          ...(action ? { action } : {}),
          callback: (token) => callbackRef.current(token),
          'expired-callback': () => callbackRef.current(''),
          'error-callback': () => callbackRef.current(''),
        });
      })
      .catch(() => {
        // The widget could not load (offline, blocked) — the form
        // still submits; the server's answer decides, exactly as
        // it does for any other failure.
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current !== null && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          // Already gone — nothing to clean up.
        }
        widgetIdRef.current = null;
      }
    };
  }, [action]);

  // A submission attempt finished while the form stayed mounted:
  // the token it carried is spent. Clear it and reset the widget
  // so the next attempt carries a fresh token.
  const prevAttemptRef = useRef(attempt);
  useEffect(() => {
    if (attempt === prevAttemptRef.current) return;
    prevAttemptRef.current = attempt;
    callbackRef.current('');
    if (widgetIdRef.current !== null && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        // Widget already gone — the cleared token is what matters.
      }
    }
  }, [attempt]);

  if (!turnstileConfigured()) return null;
  return <div className="turnstile-wrap" ref={holderRef} />;
}
