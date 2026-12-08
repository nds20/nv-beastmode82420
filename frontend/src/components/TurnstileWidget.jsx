import { useEffect, useRef } from 'react';
import { TURNSTILE_SITE_KEY, turnstileConfigured } from '../lib/turnstile';

// Cloudflare Turnstile widget (explicit render via the official
// api.js from challenges.cloudflare.com). Renders NOTHING while no
// site key is configured (lib/turnstile.js) — the forms it sits on
// behave exactly as they did before Turnstile existed. When a key
// is set, the widget appears and reports its token via onToken
// ('' again when the token expires or errors, so a stale token is
// never submitted).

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

export default function TurnstileWidget({ onToken }) {
  const holderRef = useRef(null);
  const callbackRef = useRef(onToken);
  callbackRef.current = onToken;

  useEffect(() => {
    if (!turnstileConfigured()) return undefined;
    let widgetId = null;
    let cancelled = false;
    loadTurnstileApi()
      .then((turnstile) => {
        if (cancelled || !turnstile || !holderRef.current) return;
        widgetId = turnstile.render(holderRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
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
      if (widgetId !== null && window.turnstile) {
        try {
          window.turnstile.remove(widgetId);
        } catch {
          // Already gone — nothing to clean up.
        }
      }
    };
  }, []);

  if (!turnstileConfigured()) return null;
  return <div className="turnstile-wrap" ref={holderRef} />;
}
