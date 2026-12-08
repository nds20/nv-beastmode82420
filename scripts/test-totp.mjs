// Two-factor authentication tests (2026-12-07) — plain node, no framework:
//
//   node scripts/test-totp.mjs
//
// Mirrors the other suites: an in-memory D1 stub and the REAL route
// handlers + _lib modules. Covers:
//   (a) TOTP known answers — RFC 6238's own test secret through the
//       HOTP core (values cross-verified against two independent
//       HMAC-SHA1 implementations), base32 round-trip, ±1 window
//   (b) admin enrollment: activation demands a valid code; a wrong
//       code stores nothing; backup codes are minted at activation
//   (c) admin login challenge flow: no session before the code, a
//       session after; the challenge itself is NOT a session; an
//       expired challenge dies; a backup code works exactly once
//   (d) wrong-code throttle: 5 failures -> even the correct code 429s
//   (e) disable demands password + code; afterwards login is plain
//   (f) non-enabled accounts (stored + env) are byte-identical
//   (g) the customer twin of the challenge flow

import {
  base32Decode,
  base32Encode,
  hotp,
  totp,
  verifyTotpCode,
} from '../functions/api/_lib/totp.js';
import {
  base64urlEncode,
  verifyToken,
  verifyCustomerToken,
} from '../functions/api/_lib/auth.js';
import { createAccount, createCustomer, getCustomerTokenSecret } from '../functions/api/_lib/db.js';
import { onRequestPost as adminLoginPost } from '../functions/api/admin/login.js';
import { onRequestPost as adminVerifyTotpPost } from '../functions/api/admin/login/verify-totp.js';
import { onRequestGet as adminTotpStatusGet } from '../functions/api/admin/accounts/totp/status.js';
import { onRequestPost as adminTotpSetupPost } from '../functions/api/admin/accounts/totp/setup.js';
import { onRequestPost as adminTotpActivatePost } from '../functions/api/admin/accounts/totp/activate.js';
import { onRequestPost as adminTotpDisablePost } from '../functions/api/admin/accounts/totp/disable.js';
import { onRequestPost as customerRegisterPost } from '../functions/api/customers/register.js';
import { onRequestPost as customerLoginPost } from '../functions/api/customers/login.js';
import { onRequestPost as customerVerifyTotpPost } from '../functions/api/customers/login/verify-totp.js';
import { onRequestGet as customerTotpStatusGet } from '../functions/api/customers/totp/status.js';
import { onRequestPost as customerTotpSetupPost } from '../functions/api/customers/totp/setup.js';
import { onRequestPost as customerTotpActivatePost } from '../functions/api/customers/totp/activate.js';
import { onRequestPost as customerTotpDisablePost } from '../functions/api/customers/totp/disable.js';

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

// ----- In-memory D1 stub -------------------------------------------------------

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

  customerByEmail(email) {
    const wanted = String(email || '').trim().toLowerCase();
    return this.state.customers.find((r) => r.email.toLowerCase() === wanted) || null;
  }

  customerById(id) {
    return this.state.customers.find((r) => r.id === Number(id)) || null;
  }

  run(stmt, params) {
    if (/^INSERT INTO admin_accounts/i.test(stmt)) {
      const [username, salt, hash, createdAt, mustChange] = params;
      const existing = this.accountByName(username);
      if (/ON CONFLICT/i.test(stmt) && existing) {
        existing.salt = salt;
        existing.hash = hash;
        existing.must_change = 0;
        return { meta: { changes: 1 } };
      }
      this.state.accounts.push({
        username, salt, hash, created_at: createdAt,
        must_change: mustChange ? 1 : 0,
        totp_secret: null, totp_enabled: 0, totp_backup_codes: null,
      });
      return { meta: { last_row_id: this.state.accounts.length, changes: 1 } };
    }
    if (/^UPDATE admin_accounts SET totp_secret/i.test(stmt)) {
      const [secret, enabled, codes, username] = params;
      const row = this.accountByName(username);
      if (row) {
        row.totp_secret = secret;
        row.totp_enabled = enabled;
        row.totp_backup_codes = codes;
      }
      return { meta: { changes: row ? 1 : 0 } };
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
    if (/^UPDATE customers SET totp_secret/i.test(stmt)) {
      const [secret, enabled, codes, id] = params;
      const row = this.customerById(id);
      if (row) {
        row.totp_secret = secret;
        row.totp_enabled = enabled;
        row.totp_backup_codes = codes;
      }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (/^INSERT (OR IGNORE )?INTO app_settings/i.test(stmt)) {
      // getCustomerTokenSecret's INSERT names the key literally and
      // binds only the value; every other write binds (key, value).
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
      return this.customerByEmail(params[0]);
    }
    if (/FROM customers WHERE id = \?/i.test(stmt)) {
      const row = this.customerById(params[0]);
      if (!row) return null;
      if (/totp_secret/i.test(stmt)) return row;
      return { id: row.id, name: row.name, email: row.email, created_at: row.created_at };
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

function ctx(request, env, params = {}) {
  return { request, env, params, waitUntil() {} };
}

function jsonRequest(url, method, body, headers = {}) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function baseEnv(db, extra = {}) {
  return {
    DB: db,
    BEASTMODE_ADMIN_SECRET: 'totp-test-signing-secret',
    BEASTMODE_ADMIN_USER: 'bossman',
    BEASTMODE_ADMIN_PASSWORD: 'the-env-password',
    ...extra,
  };
}

async function call(handler, env, path, body, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await handler(
    ctx(jsonRequest(`${ORIGIN}${path}`, body === undefined ? 'GET' : 'POST', body, headers), env)
  );
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const adminLogin = (env, username, password) =>
  call(adminLoginPost, env, '/api/admin/login', { username, password });
const adminVerify = (env, challenge, code) =>
  call(adminVerifyTotpPost, env, '/api/admin/login/verify-totp', { challenge, code });
const customerLogin = (env, email, password) =>
  call(customerLoginPost, env, '/api/customers/login', { email, password });
const customerVerify = (env, challenge, code) =>
  call(customerVerifyTotpPost, env, '/api/customers/login/verify-totp', { challenge, code });

/** A 6-digit code that is guaranteed NOT to match the secret right now. */
async function wrongCodeFor(secret) {
  const now = Date.now();
  const valid = new Set();
  for (const at of [now - 30000, now, now + 30000]) {
    // eslint-disable-next-line no-await-in-loop
    valid.add(await totp(secret, { at }));
  }
  let candidate = '000000';
  while (valid.has(candidate)) candidate = String(Number(candidate) + 1).padStart(6, '0');
  return candidate;
}

// =====================================================================================
// (a) Known answers: RFC 6238's test secret ("12345678901234567890"
// ASCII, SHA-1) through the HOTP core. The 8-digit values were
// cross-verified against Python hashlib and Node/OpenSSL HMAC-SHA1
// before being written here.
// =====================================================================================
{
  const secretBytes = new TextEncoder().encode('12345678901234567890');
  check(
    '(a) base32 of the RFC secret',
    base32Encode(secretBytes) === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    base32Encode(secretBytes)
  );
  check(
    '(a) base32 round-trips',
    Buffer.from(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toString('ascii') ===
      '12345678901234567890'
  );
  check('(a) base32 rejects garbage', base32Decode('not!base32') === null);

  const vectors = [
    [1, '94287082'],
    [37037036, '07081804'],
    [37037037, '14050471'],
    [41152263, '89005924'],
    [66666666, '69279037'],
    [666666666, '65353130'],
  ];
  for (const [counter, expected] of vectors) {
    // eslint-disable-next-line no-await-in-loop
    const got = await hotp(secretBytes, counter, 8);
    check(`(a) HOTP counter ${counter} -> ${expected}`, got === expected, `got ${got}`);
  }
  check('(a) 6-digit truncation', (await hotp(secretBytes, 1, 6)) === '287082');

  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const t0 = 59 * 1000; // counter 1 -> code 287082
  check('(a) verify at the step', await verifyTotpCode(secret, '287082', { at: t0 }));
  check('(a) verify one step late (window)', await verifyTotpCode(secret, '287082', { at: t0 + 30000 }));
  check('(a) verify one step early (window)', await verifyTotpCode(secret, '287082', { at: t0 - 30000 }));
  check('(a) two steps away is refused', !(await verifyTotpCode(secret, '287082', { at: t0 + 60000 })));
  check('(a) wrong code refused', !(await verifyTotpCode(secret, '287083', { at: t0 })));
  check('(a) non-numeric refused', !(await verifyTotpCode(secret, 'abcdef', { at: t0 })));
}

// =====================================================================================
// (b)+(c)+(f) Admin: enrollment, the challenge flow, plain accounts.
// =====================================================================================
{
  const db = new StubDB();
  const env = baseEnv(db);
  await createAccount(env, 'nicholas', 'admin-password-1');

  // (f) 2FA never touched: login is exactly the old shape.
  const plain = await adminLogin(env, 'nicholas', 'admin-password-1');
  check('(f) non-enabled admin login -> 200 with token', plain.status === 200 && typeof plain.data.token === 'string');
  check('(f) non-enabled admin login has no totpRequired', plain.data.totpRequired === undefined);
  const adminToken = plain.data.token;

  // (f) Env sign-in is likewise untouched.
  const envLogin = await adminLogin(env, 'bossman', 'the-env-password');
  check('(f) env login unaffected', envLogin.status === 200 && envLogin.data.authSource === 'env' && envLogin.data.totpRequired === undefined);

  // (b) Enrollment.
  const status0 = await call(adminTotpStatusGet, env, '/api/admin/accounts/totp/status', undefined, adminToken);
  check('(b) status starts disabled', status0.status === 200 && status0.data.enabled === false);
  const setup = await call(adminTotpSetupPost, env, '/api/admin/accounts/totp/setup', {}, adminToken);
  check('(b) setup returns a 32-char secret', setup.status === 200 && /^[A-Z2-7]{32}$/.test(setup.data.secret || ''), setup.data.secret || '');
  check('(b) setup returns an otpauth URI', (setup.data.otpauthUri || '').startsWith('otpauth://totp/'));
  const secret = setup.data.secret;

  const badActivate = await call(adminTotpActivatePost, env, '/api/admin/accounts/totp/activate', { secret, code: await wrongCodeFor(secret) }, adminToken);
  check('(b) activation with a WRONG code -> 400', badActivate.status === 400, `got ${badActivate.status}`);
  const statusAfterBad = await call(adminTotpStatusGet, env, '/api/admin/accounts/totp/status', undefined, adminToken);
  check('(b) wrong code stored nothing (still disabled)', statusAfterBad.data.enabled === false);

  const activate = await call(adminTotpActivatePost, env, '/api/admin/accounts/totp/activate', { secret, code: await totp(secret) }, adminToken);
  check('(b) activation with the right code -> 200 enabled', activate.status === 200 && activate.data.enabled === true);
  check('(b) activation returns exactly 8 backup codes', Array.isArray(activate.data.backupCodes) && activate.data.backupCodes.length === 8);
  const backupCodes = activate.data.backupCodes;
  const status1 = await call(adminTotpStatusGet, env, '/api/admin/accounts/totp/status', undefined, adminToken);
  check('(b) status now enabled', status1.data.enabled === true);
  const setupAgain = await call(adminTotpSetupPost, env, '/api/admin/accounts/totp/setup', {}, adminToken);
  check('(b) setup while enabled -> 409', setupAgain.status === 409, `got ${setupAgain.status}`);

  // (c) The challenge flow.
  const challenged = await adminLogin(env, 'nicholas', 'admin-password-1');
  check('(c) 2FA login -> totpRequired', challenged.status === 200 && challenged.data.totpRequired === true);
  check('(c) 2FA login issues NO session token', challenged.data.token === undefined);
  const challenge = challenged.data.challenge;
  check('(c) a challenge came back', typeof challenge === 'string' && challenge.length > 10);
  check('(c) the challenge is NOT a session token', (await verifyToken(env, challenge)) === null);

  const wrongVerify = await adminVerify(env, challenge, await wrongCodeFor(secret));
  check('(c) wrong code -> 401 generic', wrongVerify.status === 401 && wrongVerify.data.error === 'Invalid code', `${wrongVerify.status} ${wrongVerify.data.error || ''}`);
  const goodVerify = await adminVerify(env, challenge, await totp(secret));
  check('(c) right code -> session', goodVerify.status === 200 && typeof goodVerify.data.token === 'string');
  check('(c) the session verifies', (await verifyToken(env, goodVerify.data.token))?.sub === 'nicholas');

  // Backup codes: one works, the same one never works twice.
  const ch2 = await adminLogin(env, 'nicholas', 'admin-password-1');
  const backupLogin = await adminVerify(env, ch2.data.challenge, backupCodes[0]);
  check('(c) backup code signs in', backupLogin.status === 200 && typeof backupLogin.data.token === 'string');
  const ch3 = await adminLogin(env, 'nicholas', 'admin-password-1');
  const backupReuse = await adminVerify(env, ch3.data.challenge, backupCodes[0]);
  check('(c) the SAME backup code is refused the second time', backupReuse.status === 401, `got ${backupReuse.status}`);
  const ch4 = await adminLogin(env, 'nicholas', 'admin-password-1');
  const backupNormalized = await adminVerify(env, ch4.data.challenge, backupCodes[1].replace('-', ' ').toUpperCase());
  check('(c) another backup code works (case/dash-insensitive)', backupNormalized.status === 200, `got ${backupNormalized.status}`);

  // Expired challenge: a validly signed challenge whose exp is past.
  const body = base64urlEncode(new TextEncoder().encode(JSON.stringify({
    sub: 'nicholas', kind: 'totp-challenge', exp: Date.now() - 1000,
  })));
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.BEASTMODE_ADMIN_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const expired = `${body}.${base64urlEncode(new Uint8Array(sig))}`;
  const expiredRes = await adminVerify(env, expired, await totp(secret));
  check('(c) expired challenge -> 401', expiredRes.status === 401, `got ${expiredRes.status}`);
  const forgedRes = await adminVerify(env, `${challenge}x`, await totp(secret));
  check('(c) tampered challenge -> 401', forgedRes.status === 401, `got ${forgedRes.status}`);

  // (e) Disable demands password + code.
  const statusBeforeDisable = await call(adminTotpStatusGet, env, '/api/admin/accounts/totp/status', undefined, goodVerify.data.token);
  check('(e) session from the flow reads settings', statusBeforeDisable.status === 200);
  const session = goodVerify.data.token;
  const badPw = await call(adminTotpDisablePost, env, '/api/admin/accounts/totp/disable', { password: 'not-the-password', code: await totp(secret) }, session);
  check('(e) disable with wrong password -> 400', badPw.status === 400, `got ${badPw.status}`);
  const badCode = await call(adminTotpDisablePost, env, '/api/admin/accounts/totp/disable', { password: 'admin-password-1', code: await wrongCodeFor(secret) }, session);
  check('(e) disable with wrong code -> 400', badCode.status === 400, `got ${badCode.status}`);
  const stillOn = await call(adminTotpStatusGet, env, '/api/admin/accounts/totp/status', undefined, session);
  check('(e) failed disables changed nothing', stillOn.data.enabled === true);
  const disabled = await call(adminTotpDisablePost, env, '/api/admin/accounts/totp/disable', { password: 'admin-password-1', code: await totp(secret) }, session);
  check('(e) disable with password + code -> 200', disabled.status === 200 && disabled.data.enabled === false);
  const plainAgain = await adminLogin(env, 'nicholas', 'admin-password-1');
  check('(e) after disable, login is a plain session again', plainAgain.status === 200 && typeof plainAgain.data.token === 'string' && plainAgain.data.totpRequired === undefined);
}

// =====================================================================================
// (d) Throttle: five wrong codes spend the budget; the correct code
// then gets a 429 inside the window.
// =====================================================================================
{
  const db = new StubDB();
  const env = baseEnv(db);
  await createAccount(env, 'victim', 'victim-password-1');
  const login = await adminLogin(env, 'victim', 'victim-password-1');
  const token = login.data.token;
  const setup = await call(adminTotpSetupPost, env, '/api/admin/accounts/totp/setup', {}, token);
  const secret = setup.data.secret;
  await call(adminTotpActivatePost, env, '/api/admin/accounts/totp/activate', { secret, code: await totp(secret) }, token);

  const challenged = await adminLogin(env, 'victim', 'victim-password-1');
  const challenge = challenged.data.challenge;
  const wrong = await wrongCodeFor(secret);
  for (let i = 1; i <= 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await adminVerify(env, challenge, wrong);
    check(`(d) wrong attempt ${i} -> 401`, res.status === 401, `got ${res.status}`);
  }
  const locked = await adminVerify(env, challenge, await totp(secret));
  check('(d) 6th attempt with the CORRECT code -> 429', locked.status === 429, `got ${locked.status}`);
}

// =====================================================================================
// (g) Customers: the same story on the shopper store.
// =====================================================================================
{
  const db = new StubDB();
  const env = baseEnv(db);
  const reg = await call(customerRegisterPost, env, '/api/customers/register', {
    name: 'Pat Shopper', email: 'pat@example.com', password: 'shopper-pass-1',
  });
  check('(g) register -> 201 with token', reg.status === 201 && typeof reg.data.token === 'string', `got ${reg.status}`);
  const custToken = reg.data.token;

  const status0 = await call(customerTotpStatusGet, env, '/api/customers/totp/status', undefined, custToken);
  check('(g) customer status starts disabled', status0.status === 200 && status0.data.enabled === false);
  const noAuth = await call(customerTotpStatusGet, env, '/api/customers/totp/status', undefined, undefined);
  check('(g) customer status without a token -> 401', noAuth.status === 401, `got ${noAuth.status}`);

  const setup = await call(customerTotpSetupPost, env, '/api/customers/totp/setup', {}, custToken);
  const secret = setup.data.secret;
  const badActivate = await call(customerTotpActivatePost, env, '/api/customers/totp/activate', { secret, code: await wrongCodeFor(secret) }, custToken);
  check('(g) customer activation with wrong code -> 400', badActivate.status === 400);
  const activate = await call(customerTotpActivatePost, env, '/api/customers/totp/activate', { secret, code: await totp(secret) }, custToken);
  check('(g) customer activation -> enabled + 8 backup codes', activate.status === 200 && activate.data.enabled === true && activate.data.backupCodes.length === 8);
  const backupCodes = activate.data.backupCodes;

  const challenged = await customerLogin(env, 'pat@example.com', 'shopper-pass-1');
  check('(g) customer 2FA login -> totpRequired, no token', challenged.data.totpRequired === true && challenged.data.token === undefined);
  check(
    '(g) customer challenge is NOT a session',
    (await verifyCustomerToken(challenged.data.challenge, await getCustomerTokenSecret(env))) === null
  );
  const wrongVerify = await customerVerify(env, challenged.data.challenge, await wrongCodeFor(secret));
  check('(g) customer wrong code -> 401 generic', wrongVerify.status === 401 && wrongVerify.data.error === 'Invalid code');
  const goodVerify = await customerVerify(env, challenged.data.challenge, await totp(secret));
  check('(g) customer right code -> session + profile', goodVerify.status === 200 && typeof goodVerify.data.token === 'string' && goodVerify.data.customer.email === 'pat@example.com');

  const ch2 = await customerLogin(env, 'pat@example.com', 'shopper-pass-1');
  const backupLogin = await customerVerify(env, ch2.data.challenge, backupCodes[0]);
  check('(g) customer backup code signs in', backupLogin.status === 200);
  const ch3 = await customerLogin(env, 'pat@example.com', 'shopper-pass-1');
  const backupReuse = await customerVerify(env, ch3.data.challenge, backupCodes[0]);
  check('(g) customer backup code refuses a replay', backupReuse.status === 401);

  // Disable, then plain login again.
  const session = goodVerify.data.token;
  const badDisable = await call(customerTotpDisablePost, env, '/api/customers/totp/disable', { password: 'wrong-password', code: await totp(secret) }, session);
  check('(g) customer disable with wrong password -> 400', badDisable.status === 400);
  const disabled = await call(customerTotpDisablePost, env, '/api/customers/totp/disable', { password: 'shopper-pass-1', code: await totp(secret) }, session);
  check('(g) customer disable -> 200', disabled.status === 200 && disabled.data.enabled === false);
  const plain = await customerLogin(env, 'pat@example.com', 'shopper-pass-1');
  check('(g) after disable, customer login is plain again', plain.status === 200 && typeof plain.data.token === 'string' && plain.data.totpRequired === undefined);

  // A second customer who never enables 2FA is untouched throughout.
  await createCustomer(env, { name: 'Sam', email: 'sam@example.com', password: 'sam-password-1' });
  const sam = await customerLogin(env, 'sam@example.com', 'sam-password-1');
  check('(g) never-enabled customer login unchanged', sam.status === 200 && typeof sam.data.token === 'string' && sam.data.totpRequired === undefined);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
