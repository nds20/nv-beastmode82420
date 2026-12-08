// Client for the Shop 824 customer accounts API.
// (Ported from the live shop.)
//
// The customer token lives in localStorage, alongside the persisted user
// profile in AuthContext, so a signed-in shopper stays signed in across
// visits. (The ADMIN token is sessionStorage-only on purpose — shoppers
// and admins get different treatment.)
//
// If the API is unreachable — e.g. a purely static deploy with no server
// behind it — these calls fail with a clear "accounts unavailable"
// message. Accounts are NEVER faked client-side: a signup that didn't
// reach the server did not create an account, and the UI says so.

const TOKEN_KEY = 'smokeshop_customer_token';

const UNAVAILABLE_MESSAGE =
  'Customer accounts are unavailable right now — the shop server could not be reached.';

export const getCustomerToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
};

export const setCustomerToken = (token) => {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage unavailable (private mode, quota) — the session simply
    // won't persist; sign-in itself still worked.
  }
};

export const clearCustomerToken = () => {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Nothing to clear.
  }
};

async function customerFetch(path, options = {}) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error(UNAVAILABLE_MESSAGE);
  }
  const data = await response.json().catch(() => null);
  if (data === null) {
    // Something answered, but not the API — e.g. static hosting
    // returning the app's index.html for an unknown path.
    throw new Error(UNAVAILABLE_MESSAGE);
  }
  if (!response.ok) {
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function postJson(path, body) {
  return customerFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Register a new customer account. Resolves to { token, expiresAt, customer }. */
export async function registerCustomer(name, email, password, turnstileToken) {
  const data = await postJson('/api/customers/register', {
    name,
    email,
    password,
    ...(turnstileToken ? { turnstileToken } : {}),
  });
  if (data.token) setCustomerToken(data.token);
  return data;
}

/** Sign in. Resolves to { token, expiresAt, customer }. */
export async function loginCustomer(email, password) {
  const data = await postJson('/api/customers/login', { email, password });
  if (data.token) setCustomerToken(data.token);
  return data;
}

// ----- Two-factor authentication (2026-12-07, opt-in) -------------------------
//
//   POST /api/customers/login/verify-totp   { challenge, code } ->
//          the session (the login route answered a correct password
//          with { totpRequired, challenge } instead of one)
//   GET  /api/customers/totp/status         -> { enabled }
//   POST /api/customers/totp/setup          -> { secret, otpauthUri }
//   POST /api/customers/totp/activate       { secret, code } ->
//          { enabled, backupCodes } — the codes' one showing
//   POST /api/customers/totp/disable        { password, code }

/** Trade a login challenge + code for the session; stores the token. */
export async function verifyCustomerTotp(challenge, code) {
  const data = await postJson('/api/customers/login/verify-totp', { challenge, code });
  if (data.token) setCustomerToken(data.token);
  return data;
}

function authedPostJson(path, body) {
  return customerFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authedHeaders() },
    body: JSON.stringify(body),
  });
}

/** Is two-factor on for the signed-in customer? */
export async function fetchCustomerTotpStatus() {
  return customerFetch('/api/customers/totp/status', { headers: authedHeaders() });
}

/** Begin enrollment: { secret, otpauthUri } for the authenticator app. */
export async function setupCustomerTotp() {
  return authedPostJson('/api/customers/totp/setup', {});
}

/** Finish enrollment; resolves to { enabled, backupCodes } — shown once. */
export async function activateCustomerTotp(secret, code) {
  return authedPostJson('/api/customers/totp/activate', { secret, code });
}

/** Turn two-factor off (demands the password AND a live code). */
export async function disableCustomerTotp(password, code) {
  return authedPostJson('/api/customers/totp/disable', { password, code });
}

function authedHeaders() {
  const token = getCustomerToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The signed-in customer's profile: { customer: { id, name, email, createdAt } }. */
export async function fetchCustomerMe() {
  return customerFetch('/api/customers/me', { headers: authedHeaders() });
}

/** The signed-in customer's orders: { orders: [...] }, newest first. */
export async function fetchCustomerOrders() {
  return customerFetch('/api/customers/orders', { headers: authedHeaders() });
}
