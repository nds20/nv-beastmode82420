// Turnstile + CSP tests (2026-12-07) — plain node, no framework:
//
//   node scripts/test-turnstile.mjs
//
// Mirrors the other suites: an in-memory D1 stub, the REAL route
// handlers, and a stubbed global fetch standing in for Cloudflare's
// siteverify endpoint. Covers:
//   (a) DORMANT (no TURNSTILE_SECRET_KEY): registration and the
//       forgot-password recovery reset behave exactly as before,
//       and siteverify is never called
//   (b) ARMED + bad/missing token: both routes answer one generic
//       403; the recovery route spends none of its code budget
//   (c) ARMED + good token: both routes pass, and siteverify was
//       called with the configured secret and the form's token
//   (d) the hub CSP carries the Turnstile allowance (script-src,
//       frame-src, connect-src) with the rest of the policy intact,
//       verified on a real response through the Shield entry

import { getRecoveryFailures } from '../functions/api/_lib/db.js';
import { onRequestPost as registerPost } from '../functions/api/customers/register.js';
import { onRequestPost as resetPost } from '../functions/api/admin/recovery/reset.js';
import shieldEntry, { HUB_CONTENT_SECURITY_POLICY } from '../worker/shield-entry.js';

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`ok   ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// ----- In-memory D1 stub (customers + admin_accounts + app_settings) -----------

const ADMIN_COLS = [
  'username', 'salt', 'hash', 'created_at', 'must_change',
  'totp_secret', 'totp_enabled', 'totp_backup_codes',
];
const CUSTOMER_COLS = [
  'id', 'name', 'email', 'salt', 'hash', 'created_at',
  'totp_secret', 'totp_enabled', 'totp_backup_codes',
];

class StubDB {
  constructor() {
    this.state = { accounts: [], customers: [], settings: new Map(), nextCustomerId: 1 };
  }

  prepare(sql) {
    const db = this;
    const stmt = sql.trim().replace(/\s+/g, ' ');
    let params = [];
    const api = {
      bind(...args) { params = args; return api; },
      async run() { return db.run(stmt, params); },
      async first() { return db.first(stmt, params); },
      async all() { return db.all(stmt, params); },
    };
    return api;
  }

  accountByName(username) {
    const wanted = String(username || '').trim().toLowerCase();
    return this.state.accounts.find((r) => r.username.toLowerCase() === wanted) || null;
  }

  run(stmt, params) {
    if (/^INSERT INTO admin_accounts/i.test(stmt)) {
      const [username, salt, hash, createdAt] = params;
      const existing = this.accountByName(username);
      if (/ON CONFLICT/i.test(stmt) && existing) {
        existing.salt = salt;
        existing.hash = hash;
        return { meta: { changes: 1 } };
      }
      this.state.accounts.push({
        username, salt, hash, created_at: createdAt, must_change: 0,
        totp_secret: null, totp_enabled: 0, totp_backup_codes: null,
      });
      return { meta: { last_row_id: this.state.accounts.length, changes: 1 } };
    }
    if (/^INSERT INTO customers/i.test(stmt)) {
      const [name, email, salt, hash, createdAt] = params;
      const row = {
        id: this.state.nextCustomerId, name, email, salt, hash, created_at: createdAt,
        totp_secret: null, totp_enabled: 0, totp_backup_codes: null,
      };
      this.state.nextCustomerId += 1;
      this.state.customers.push(row);
      return { meta: { last_row_id: row.id, changes: 1 } };
    }
    if (/^INSERT (OR IGNORE )?INTO app_settings/i.test(stmt)) {
      const literal = stmt.match(/VALUES \('([a-z_]+)', \?\)/i);
      const key = literal ? literal[1] : params[0];
      const value = literal ? params[0] : params[1];
      if (/OR IGNORE/i.test(stmt)) {
        if (!this.state.settings.has(key)) this.state.settings.set(key, String(value));
      } else {
        this.state.settings.set(key, String(value));
      }
      return { meta: { changes: 1 } };
    }
    if (/^ALTER TABLE/i.test(stmt)) return { meta: { changes: 0 } };
    throw new Error(`StubDB: unhandled statement: ${stmt}`);
  }

  first(stmt, params) {
    if (/^SELECT COUNT\(\*\) AS n FROM admin_accounts/i.test(stmt)) {
      return { n: this.state.accounts.length };
    }
    if (/FROM admin_accounts WHERE username = \?/i.test(stmt)) {
      return this.accountByName(params[0]);
    }
    if (/FROM customers WHERE email = \?/i.test(stmt)) {
      const wanted = String(params[0] || '').trim().toLowerCase();
      return this.state.customers.find((r) => r.email.toLowerCase() === wanted) || null;
    }
    if (/FROM customers WHERE id = \?/i.test(stmt)) {
      const row = this.state.customers.find((r) => r.id === Number(params[0]));
      return row ? { id: row.id, name: row.name, email: row.email, created_at: row.created_at } : null;
    }
    if (/^SELECT value FROM app_settings WHERE key = \?/i.test(stmt)) {
      const value = this.state.settings.get(params[0]);
      return value === undefined ? null : { value };
    }
    const literalKey = stmt.match(/^SELECT value FROM app_settings WHERE key = '([a-z_]+)'/i);
    if (literalKey) {
      const value = this.state.settings.get(literalKey[1]);
      return value === undefined ? null : { value };
    }
    throw new Error(`StubDB: unhandled first(): ${stmt}`);
  }

  all(stmt) {
    const pragma = stmt.match(/^PRAGMA table_info\((\w+)\)/i);
    if (pragma) {
      const cols = pragma[1] === 'customers' ? CUSTOMER_COLS : ADMIN_COLS;
      return { results: cols.map((name) => ({ name })) };
    }
    throw new Error(`StubDB: unhandled all(): ${stmt}`);
  }
}

// ----- Helpers -----------------------------------------------------------------

const ORIGIN = 'https://beastmode82420.com';
const CODE = 'test-recovery-code-0123456789abcdef';
const SECRET = 'turnstile-test-secret';

function ctx(request, env, params = {}) {
  return { request, env, params, waitUntil() {} };
}

function jsonRequest(url, body) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function baseEnv(db, extra = {}) {
  return {
    DB: db,
    BEASTMODE_ADMIN_SECRET: 'turnstile-test-signing-secret',
    ADMIN_RECOVERY_CODE: CODE,
    ...extra,
  };
}

const registerBody = { name: 'Pat Shopper', email: 'pat@example.com', password: 'shopper-pass-1' };
const resetBody = { username: 'nicholas', recoveryCode: CODE, newPassword: 'long-enough-pass' };

async function callRegister(env, body) {
  const res = await registerPost(ctx(jsonRequest(`${ORIGIN}/api/customers/register`, body), env));
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function callReset(env, body) {
  const res = await resetPost(ctx(jsonRequest(`${ORIGIN}/api/admin/recovery/reset`, body), env));
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Siteverify stub: records calls, answers with the scripted success.
const realFetch = globalThis.fetch;
let siteverifyCalls = [];
let siteverifySuccess = true;
function installFetchStub() {
  siteverifyCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
      const form = new URLSearchParams(options.body);
      siteverifyCalls.push({
        secret: form.get('secret'),
        response: form.get('response'),
      });
      return new Response(JSON.stringify({ success: siteverifySuccess }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`fetch stub: unexpected URL ${target}`);
  };
}
function restoreFetch() {
  globalThis.fetch = realFetch;
}

// =====================================================================================
// (a) Dormant: no TURNSTILE_SECRET_KEY -> old behavior, no siteverify.
// =====================================================================================
{
  installFetchStub();
  const db = new StubDB();
  const env = baseEnv(db);
  const reg = await callRegister(env, registerBody);
  check('(a) dormant register -> 201', reg.status === 201, `got ${reg.status}`);
  const reset = await callReset(env, resetBody);
  check('(a) dormant recovery reset -> 201', reset.status === 201, `got ${reset.status}`);
  check('(a) siteverify was never called', siteverifyCalls.length === 0, `${siteverifyCalls.length} calls`);
  restoreFetch();
}

// =====================================================================================
// (b) Armed + bad or missing token -> one generic 403 on both routes.
// =====================================================================================
{
  installFetchStub();
  siteverifySuccess = false;
  const db = new StubDB();
  const env = baseEnv(db, { TURNSTILE_SECRET_KEY: SECRET });

  const regBad = await callRegister(env, { ...registerBody, turnstileToken: 'bad-token' });
  check('(b) armed register, bad token -> 403', regBad.status === 403, `got ${regBad.status}`);
  check('(b) register 403 is generic', regBad.data.error === 'Verification failed — please try again.', regBad.data.error || '');
  check('(b) no account was created', db.state.customers.length === 0);

  const regMissing = await callRegister(env, registerBody);
  check('(b) armed register, missing token -> 403', regMissing.status === 403, `got ${regMissing.status}`);

  const resetBad = await callReset(env, { ...resetBody, turnstileToken: 'bad-token' });
  check('(b) armed reset, bad token -> 403 generic', resetBad.status === 403 && resetBad.data.error === 'Verification failed — please try again.', `got ${resetBad.status}`);
  check('(b) reset 403 spent no recovery budget', (await getRecoveryFailures(env)).length === 0);
  check('(b) reset created no account', db.state.accounts.length === 0);
  restoreFetch();
}

// =====================================================================================
// (c) Armed + good token -> both routes pass; siteverify saw the
// configured secret and the submitted token.
// =====================================================================================
{
  installFetchStub();
  siteverifySuccess = true;
  const db = new StubDB();
  const env = baseEnv(db, { TURNSTILE_SECRET_KEY: SECRET });

  const reg = await callRegister(env, { ...registerBody, turnstileToken: 'good-token' });
  check('(c) armed register, good token -> 201', reg.status === 201, `got ${reg.status}`);
  const reset = await callReset(env, { ...resetBody, turnstileToken: 'good-token-2' });
  check('(c) armed reset, good token -> 201', reset.status === 201, `got ${reset.status}`);
  check('(c) siteverify called twice', siteverifyCalls.length === 2, `${siteverifyCalls.length} calls`);
  check(
    '(c) siteverify saw the secret + tokens',
    siteverifyCalls.every((c) => c.secret === SECRET) &&
      siteverifyCalls[0].response === 'good-token' &&
      siteverifyCalls[1].response === 'good-token-2',
    JSON.stringify(siteverifyCalls)
  );
  restoreFetch();
}

// =====================================================================================
// (d) CSP: the hub policy names challenges.cloudflare.com in
// script-src, frame-src and connect-src — and the rest of the
// Shield policy is unchanged. Checked on the exported policy AND
// on a real response served through the Shield entry.
// =====================================================================================
{
  const csp = HUB_CONTENT_SECURITY_POLICY;
  check('(d) script-src allows Turnstile', csp.includes("script-src 'self' https://challenges.cloudflare.com"));
  check('(d) frame-src allows Turnstile', csp.includes('frame-src https://challenges.cloudflare.com'));
  check('(d) connect-src allows Turnstile', csp.includes("connect-src 'self' https://challenges.cloudflare.com"));
  check('(d) default-src unchanged', csp.includes("default-src 'self'"));
  check('(d) frame-ancestors unchanged', csp.includes("frame-ancestors 'none'"));
  check('(d) form-action unchanged', csp.includes("form-action 'self'"));

  const env = {
    ASSETS: {
      fetch: async () =>
        new Response('<!doctype html><title>hub</title>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    },
  };
  const res = await shieldEntry.fetch(
    new Request(`${ORIGIN}/`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    }),
    env,
    { waitUntil() {} }
  );
  const served = res.headers.get('content-security-policy') || '';
  check('(d) served response is 200', res.status === 200, `got ${res.status}`);
  check(
    '(d) served CSP carries the Turnstile allowance',
    served.includes('https://challenges.cloudflare.com'),
    served.slice(0, 120)
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
