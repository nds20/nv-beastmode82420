// Sitewide sale tests (2026-12-03) — plain node, no framework:
//
//   node scripts/test-sale.mjs
//
// The sale (owner direction 2026-12-03: "mark everything on beast
// mode as half off") is ONE app_settings value, sale_percent, read
// by _lib/sale.js and applied at read time — stored product prices
// are never rewritten. While the setting has never been written the
// sale defaults ON at 50. This suite proves:
//   (a) the money math: salePriceFor rounding ($8.24 -> $4.12,
//       $10 -> $5, $20 -> $10; a half-cent rounds up)
//   (b) the setting: unset -> 50 (default ON); stored values rule;
//       garbage falls back to the default
//   (c) the storefront shapes: GET /api/products + /api/products/:id
//       carry the sale price as `price`, the stored price as
//       `listPrice`, and `salePercent` — while the RAW db reads
//       still return the stored price untouched
//   (d) checkout end to end: an order's unit prices, subtotal, tax
//       (10.2% on the DISCOUNTED merchandise subtotal only) and
//       total match hand-computed sale math; the Stripe session
//       built from that order carries the same sale amounts; a
//       shipped order adds the flat-fallback shipping untaxed
//   (e) offers validate against the listed (sale) price while the
//       sale is on, and against the full price once it is off
//   (f) the admin switch: GET/PUT /api/admin/sale (auth, validation)
//       — PUT 25 reprices the shop, PUT 0 restores every original
//       price and the exact pre-sale response shape, and the known
//       full-price canary math (8.24 + 10.2% tax = 9.08) is back
//   (g) an admin product edit DURING the sale cannot bake the
//       discount into the stored price (the PUT merge base and the
//       editor's price both come from the raw/list price)
//
// The other suites pin sale_percent to 0 in their stubs to test
// their own subjects at list price; this suite owns the switch.

import {
  listProducts,
  getProduct,
  createProduct,
} from '../functions/api/_lib/db.js';
import { normalizeProduct } from '../functions/api/_lib/validate.js';
import {
  SALE_PERCENT_KEY,
  DEFAULT_SALE_PERCENT,
  parseSalePercent,
  getSalePercent,
  setSalePercent,
  salePriceFor,
  applySaleToProduct,
} from '../functions/api/_lib/sale.js';
import { createCheckoutSession } from '../functions/api/_lib/stripe.js';
import { issueToken } from '../functions/api/_lib/auth.js';
import { onRequestGet as productsList } from '../functions/api/products.js';
import {
  onRequestGet as productGet,
  onRequestPut as productPut,
} from '../functions/api/products/[id].js';
import { onRequestPost as ordersPost } from '../functions/api/orders.js';
import { onRequestPost as offerCreate } from '../functions/api/offers.js';
import {
  onRequestGet as adminSaleGet,
  onRequestPut as adminSalePut,
} from '../functions/api/admin/sale.js';
import appWorker from '../worker/index.js';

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
//
// test-offers.mjs's StubDB, plus a REAL app_settings map — this
// suite drives the actual setting, so the stub starts with NO
// sale_percent row (which is what "default ON" means in production
// too: the row is only written when an admin saves the switch).

const PRODUCT_COLS_BASE = [
  'id', 'name', 'subtitle', 'category', 'type', 'thc', 'strength', 'price',
  'unit', 'effects', 'tile', 'image', 'weight_oz', 'length_in', 'width_in', 'height_in',
  'brand', 'sizes', 'scent',
  'stock_qty', 'low_stock_threshold', 'free_shipping',
];
const OFFERS_PRODUCT_COLS = ['condition', 'accepts_offers'];
const ORDER_COLS = [
  'id', 'items', 'subtotal', 'tax', 'total', 'customer', 'payment', 'status',
  'created_at', 'seen_at', 'payment_status', 'stripe_session_id',
  'stripe_payment_intent_id', 'access_token', 'shipping_cents',
  'shipping_service', 'shipping_label', 'shipping_weight_oz', 'inventory_applied',
];

function splitTopLevel(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  let inStr = false;
  for (const ch of s) {
    if (inStr) {
      cur += ch;
      if (ch === "'") inStr = false;
      continue;
    }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out.map((t) => t.trim());
}

class StubDB {
  constructor() {
    this.state = { products: [], orders: [], offers: [] };
    this.settings = {};
    this.alters = [];
    this.lastId = { products: 0, orders: 0, offers: 0 };
  }

  pragma(table) {
    let cols;
    if (table === 'products') {
      cols = [...PRODUCT_COLS_BASE, ...OFFERS_PRODUCT_COLS];
    } else if (table === 'orders') {
      cols = [...ORDER_COLS];
    } else {
      cols = [];
    }
    return { results: cols.map((name) => ({ name })) };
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

  insertRow(table, stmt, params) {
    const m = stmt.match(/INSERT INTO \w+ \(([^)]+)\) VALUES \(([\s\S]+)\)/i);
    const cols = m[1].split(',').map((s) => s.trim());
    const tokens = splitTopLevel(m[2]);
    const row = {};
    let p = 0;
    cols.forEach((col, i) => {
      const tok = tokens[i];
      if (tok === '?') row[col] = params[p++];
      else if (/^NULL$/i.test(tok)) row[col] = null;
      else if (/^'[\s\S]*'$/.test(tok)) row[col] = tok.slice(1, -1).replace(/''/g, "'");
      else if (/^-?\d+(\.\d+)?$/.test(tok)) row[col] = Number(tok);
      else row[col] = tok;
    });
    row.id = ++this.lastId[table];
    this.state[table].push(row);
    return { meta: { last_row_id: row.id, changes: 1 } };
  }

  updateRows(table, stmt, params) {
    if (/SET stock_qty = MAX\(0, stock_qty - \?\)/.test(stmt)) {
      const [qty, id] = params;
      const row = this.state.products.find((r) => r.id === Number(id));
      if (row && row.stock_qty != null) {
        row.stock_qty = Math.max(0, row.stock_qty - Number(qty));
      }
      return { meta: { changes: row ? 1 : 0 } };
    }
    const m = stmt.match(/UPDATE \w+ SET ([\s\S]+?) WHERE id = \?/);
    if (!m) throw new Error(`StubDB: unhandled UPDATE: ${stmt}`);
    const assignments = splitTopLevel(m[1]);
    let p = 0;
    const set = {};
    for (const a of assignments) {
      const am = a.match(/^(\w+) = ([\s\S]+)$/);
      const rhs = am[2].trim();
      if (rhs === '?') set[am[1]] = params[p++];
      else if (/^-?\d+$/.test(rhs)) set[am[1]] = Number(rhs);
      else set[am[1]] = rhs;
    }
    const id = Number(params[p]);
    const row = this.state[table].find((r) => r.id === id);
    if (row) Object.assign(row, set);
    return { meta: { changes: row ? 1 : 0 } };
  }

  run(stmt, params) {
    let m = stmt.match(/ALTER TABLE (\w+) ADD COLUMN (\w+)/);
    if (m) {
      this.alters.push(`${m[1]}.${m[2]}`);
      return { meta: { changes: 0 } };
    }
    if (/^CREATE TABLE IF NOT EXISTS offers/i.test(stmt)) return { meta: { changes: 0 } };
    if (/^INSERT INTO app_settings/i.test(stmt)) {
      this.settings[params[0]] = params[1];
      return { meta: { changes: 1 } };
    }
    if (/^INSERT INTO products/i.test(stmt)) return this.insertRow('products', stmt, params);
    if (/^INSERT INTO orders/i.test(stmt)) return this.insertRow('orders', stmt, params);
    if (/^INSERT INTO offers/i.test(stmt)) return this.insertRow('offers', stmt, params);
    if (/^UPDATE products/i.test(stmt)) return this.updateRows('products', stmt, params);
    if (/^UPDATE orders/i.test(stmt)) return this.updateRows('orders', stmt, params);
    if (/^UPDATE offers/i.test(stmt)) return this.updateRows('offers', stmt, params);
    throw new Error(`StubDB: unhandled statement: ${stmt}`);
  }

  selectRows(stmt, params) {
    const table = /FROM products/i.test(stmt)
      ? 'products'
      : /FROM offers/i.test(stmt)
        ? 'offers'
        : 'orders';
    let rows = [...this.state[table]];
    if (/WHERE id = \?/.test(stmt)) {
      rows = rows.filter((r) => r.id === Number(params[0]));
    }
    if (/ORDER BY id DESC/i.test(stmt)) rows.sort((a, b) => b.id - a.id);
    return rows;
  }

  first(stmt, params) {
    if (/FROM app_settings/i.test(stmt)) {
      const v = this.settings[params[0]];
      return v === undefined ? null : { value: v };
    }
    return this.selectRows(stmt, params)[0] || null;
  }

  all(stmt, params) {
    if (/^PRAGMA table_info\((\w+)\)/.test(stmt)) {
      return this.pragma(stmt.match(/PRAGMA table_info\((\w+)\)/)[1]);
    }
    return { results: this.selectRows(stmt, params) };
  }
}

// ----- Helpers -----------------------------------------------------------------

const ORIGIN = 'https://beastmode82420.com';
const CUSTOMER = {
  fullName: 'Test Buyer',
  phone: '5855550100',
  address: '1 Main St',
  city: 'Rochester',
  zip: '14617',
};
const DEMO_CARD = { cardNumber: '4242424242424242' };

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
  return { DB: db, BEASTMODE_ADMIN_SECRET: 'sale-test-admin-secret', ...extra };
}

async function makeProduct(env, over = {}) {
  const data = normalizeProduct({
    name: 'Sale Widget',
    category: 'shirts',
    type: 'Test',
    price: 10,
    ...over,
  });
  return createProduct(env, data);
}

async function placeOrder(env, items, extra = {}) {
  const res = await ordersPost(ctx(
    jsonRequest(`${ORIGIN}/api/orders`, 'POST', {
      items,
      customer: CUSTOMER,
      payment: DEMO_CARD,
      ...extra,
    }),
    env
  ));
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// =====================================================================================
// (a) Money math.
// =====================================================================================
{
  check('(a) $8.24 at 50% off is $4.12', salePriceFor(8.24, 50) === 4.12);
  check('(a) $10.00 at 50% off is $5.00', salePriceFor(10, 50) === 5);
  check('(a) $20.00 at 50% off is $10.00', salePriceFor(20, 50) === 10);
  check('(a) a half-cent rounds up ($8.25 -> $4.13)', salePriceFor(8.25, 50) === 4.13);
  check('(a) 25% off $8.24 is $6.18', salePriceFor(8.24, 25) === 6.18);
  check('(a) 0% off leaves the price alone', salePriceFor(8.24, 0) === 8.24);
  check('(a) a TBD (null) price stays null at any percent', salePriceFor(null, 50) === null);
  check('(a) applySaleToProduct with the sale off returns the product unchanged',
    applySaleToProduct({ id: 1, price: 8.24 }, 0).salePercent === undefined);
  const shaped = applySaleToProduct({ id: 1, price: 8.24 }, 50);
  check('(a) applySaleToProduct swaps price and keeps the original as listPrice',
    shaped.price === 4.12 && shaped.listPrice === 8.24 && shaped.salePercent === 50);
}

// =====================================================================================
// (b) The setting itself.
// =====================================================================================
{
  check('(b) parseSalePercent: unset/garbage -> null',
    parseSalePercent(null) === null && parseSalePercent('') === null && parseSalePercent('abc') === null);
  check('(b) parseSalePercent clamps and truncates',
    parseSalePercent('150') === 100 && parseSalePercent('-5') === 0 && parseSalePercent('33.9') === 33);

  const db = new StubDB();
  const env = baseEnv(db);
  check('(b) an unset setting means the default (sale ON at 50)',
    (await getSalePercent(env)) === DEFAULT_SALE_PERCENT && DEFAULT_SALE_PERCENT === 50);
  await setSalePercent(env, 0);
  check('(b) a stored 0 rules — the sale is off', (await getSalePercent(env)) === 0);
  check('(b) the value really landed under the sale_percent key',
    db.settings[SALE_PERCENT_KEY] === '0');
  await setSalePercent(env, 25);
  check('(b) a stored 25 rules', (await getSalePercent(env)) === 25);
  let threw = false;
  try { await setSalePercent(env, 101); } catch { threw = true; }
  check('(b) setSalePercent rejects 101', threw);
  threw = false;
  try { await setSalePercent(env, 'abc'); } catch { threw = true; }
  check('(b) setSalePercent rejects a non-number', threw);
}

// =====================================================================================
// (c)+(d) Storefront shapes and checkout math with the sale ON (the default).
// =====================================================================================
const db = new StubDB();
const env = baseEnv(db);
const testItem = await makeProduct(env, { name: 'Test Item', price: 8.24 });
const tee = await makeProduct(env, { name: '824 Tee', price: 10 });
const jeans = await makeProduct(env, { name: '824 Jeans', price: 20 });
{
  const res = await productsList(ctx(new Request(`${ORIGIN}/api/products`), env));
  const list = await res.json();
  const byId = Object.fromEntries(list.map((p) => [p.id, p]));
  check('(c) list: Test Item sells at $4.12 with listPrice $8.24 at 50%',
    byId[testItem.id].price === 4.12 && byId[testItem.id].listPrice === 8.24
      && byId[testItem.id].salePercent === 50,
    JSON.stringify(byId[testItem.id]));
  check('(c) list: $10 tee sells at $5, $20 jeans at $10',
    byId[tee.id].price === 5 && byId[tee.id].listPrice === 10
      && byId[jeans.id].price === 10 && byId[jeans.id].listPrice === 20);

  const oneRes = await productGet(ctx(new Request(`${ORIGIN}/api/products/${testItem.id}`), env, { id: String(testItem.id) }));
  const one = await oneRes.json();
  check('(c) single-product GET carries the same sale shape',
    one.price === 4.12 && one.listPrice === 8.24 && one.salePercent === 50);

  const raw = await getProduct(env, testItem.id);
  const rawList = await listProducts(env);
  check('(c) RAW db reads still return the stored price — nothing was rewritten',
    raw.price === 8.24 && raw.salePercent === undefined
      && rawList.find((p) => p.id === testItem.id).price === 8.24);
}
{
  // Hand-computed: Test Item $4.12 + Tee $5.00 = $9.12 subtotal;
  // tax 10.2% on merchandise only = round2(9.12 * .102) = $0.93;
  // no USPS env -> shipping $0; total $10.05.
  const order = await placeOrder(env, [
    { productId: testItem.id, qty: 1 },
    { productId: tee.id, qty: 1 },
  ]);
  check('(d) sale order places (201)', order.status === 201, JSON.stringify(order.data));
  const items = Object.fromEntries((order.data.items || []).map((i) => [i.productId, i]));
  check('(d) order unit prices are the SALE prices (4.12 / 5.00)',
    items[testItem.id] && items[testItem.id].unitPrice === 4.12
      && items[tee.id] && items[tee.id].unitPrice === 5,
    JSON.stringify(order.data.items));
  check('(d) subtotal 9.12, tax 0.93 (10.2% of the discounted subtotal), total 10.05',
    order.data.subtotal === 9.12 && order.data.tax === 0.93 && order.data.total === 10.05,
    JSON.stringify({ subtotal: order.data.subtotal, tax: order.data.tax, total: order.data.total }));

  // The Stripe session built from that order must carry the same
  // sale amounts — capture the form createCheckoutSession posts.
  let form = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    form = new URLSearchParams(init.body);
    return new Response(JSON.stringify({ id: 'cs_sale_test', url: 'https://checkout.stripe.test/pay' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const session = await createCheckoutSession(
      { STRIPE_SECRET_KEY: 'sk_test_sale' },
      order.data,
      ORIGIN
    );
    check('(d) Stripe session created from the sale order', session.id === 'cs_sale_test');
  } finally {
    globalThis.fetch = realFetch;
  }
  const amounts = [];
  for (let i = 0; form && form.has(`line_items[${i}][price_data][unit_amount]`); i += 1) {
    amounts.push(Number(form.get(`line_items[${i}][price_data][unit_amount]`)));
  }
  check('(d) Stripe line items are the sale amounts (412, 500) + the 93-cent tax line',
    JSON.stringify(amounts) === JSON.stringify([412, 500, 93]),
    JSON.stringify(amounts));
}
{
  // Shipped order: USPS configured but DOWN -> the flat $8.99
  // fallback; tax stays on the discounted merchandise only.
  // Hand-computed: subtotal 9.12, tax 0.93, shipping 8.99 -> 19.04.
  const USPS_BASE = 'https://usps-sale.test';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('usps down', { status: 500 });
  const uspsEnv = baseEnv(db, {
    USPS_CLIENT_ID: 'cid-sale',
    USPS_CLIENT_SECRET: 'secret-sale',
    USPS_API_BASE: USPS_BASE,
    USPS_ORIGIN_ZIP: '14617',
  });
  let order;
  try {
    order = await placeOrder(uspsEnv, [
      { productId: testItem.id, qty: 1 },
      { productId: tee.id, qty: 1 },
    ], { shippingService: 'standard' });
  } finally {
    globalThis.fetch = realFetch;
  }
  check('(d) shipped sale order: subtotal 9.12 + tax 0.93 + flat shipping 8.99 = 19.04',
    order.status === 201 && order.data.subtotal === 9.12 && order.data.tax === 0.93
      && order.data.shippingCents === 899 && order.data.total === 19.04,
    JSON.stringify(order.data));
}

// =====================================================================================
// (e) Offers validate against the listed (sale) price while the sale is on.
// =====================================================================================
{
  const used = await makeProduct(env, { name: 'Used Hoodie', price: 10, condition: 'used' });
  const offerBody = (amount) => ({
    productId: used.id, offerAmount: amount, name: 'Sale Buyer', email: 'buyer@example.com',
  });
  const tooHigh = await offerCreate(ctx(jsonRequest(`${ORIGIN}/api/offers`, 'POST', offerBody(6)), env));
  check('(e) with the sale on, a $6 offer on a $10 item (sale $5) is refused — it beats nothing',
    tooHigh.status === 400, `got ${tooHigh.status}`);
  const okOffer = await offerCreate(ctx(jsonRequest(`${ORIGIN}/api/offers`, 'POST', offerBody(4)), env));
  check('(e) a $4 offer under the $5 sale price is accepted (201)',
    okOffer.status === 201, `got ${okOffer.status}`);
}

// =====================================================================================
// (f) The admin switch: reprice, then end the sale and restore everything.
// =====================================================================================
{
  const token = (await issueToken(env, 'boss')).token;
  const auth = { Authorization: `Bearer ${token}` };

  const noAuth = await adminSaleGet(ctx(new Request(`${ORIGIN}/api/admin/sale`), env));
  check('(f) GET /api/admin/sale without a token is refused', noAuth.status === 401, `got ${noAuth.status}`);

  const before = await (await adminSaleGet(ctx(new Request(`${ORIGIN}/api/admin/sale`, { headers: auth }), env))).json();
  check('(f) GET reports the default: 50% and isDefault true (nothing stored yet)',
    before.salePercent === 50 && before.isDefault === true, JSON.stringify(before));

  const put25 = await adminSalePut(ctx(
    jsonRequest(`${ORIGIN}/api/admin/sale`, 'PUT', { salePercent: 25 }, auth), env));
  const put25Data = await put25.json();
  check('(f) PUT 25 stores an explicit value', put25.status === 200 && put25Data.salePercent === 25 && put25Data.isDefault === false);

  const listRes = await productsList(ctx(new Request(`${ORIGIN}/api/products`), env));
  const list = await listRes.json();
  const ti = list.find((p) => p.id === testItem.id);
  check('(f) at 25% the Test Item sells at $6.18 (listPrice still $8.24)',
    ti.price === 6.18 && ti.listPrice === 8.24 && ti.salePercent === 25, JSON.stringify(ti));

  const bad = await adminSalePut(ctx(
    jsonRequest(`${ORIGIN}/api/admin/sale`, 'PUT', { salePercent: 101 }, auth), env));
  check('(f) PUT 101 is a 400', bad.status === 400, `got ${bad.status}`);
  const bad2 = await adminSalePut(ctx(
    jsonRequest(`${ORIGIN}/api/admin/sale`, 'PUT', { salePercent: 'abc' }, auth), env));
  check('(f) PUT "abc" is a 400', bad2.status === 400, `got ${bad2.status}`);

  const put0 = await adminSalePut(ctx(
    jsonRequest(`${ORIGIN}/api/admin/sale`, 'PUT', { salePercent: 0 }, auth), env));
  check('(f) PUT 0 ends the sale', put0.status === 200 && (await put0.json()).salePercent === 0);

  const offRes = await productsList(ctx(new Request(`${ORIGIN}/api/products`), env));
  const offList = await offRes.json();
  const offTi = offList.find((p) => p.id === testItem.id);
  check('(f) sale off: prices are the originals and the shape is the pre-sale shape (no sale fields)',
    offTi.price === 8.24 && offTi.salePercent === undefined && offTi.listPrice === undefined,
    JSON.stringify(offTi));

  const order = await placeOrder(env, [{ productId: testItem.id, qty: 1 }]);
  check('(f) sale off: the canary math is back — 8.24 + 10.2% tax = 9.08 total',
    order.status === 201 && order.data.subtotal === 8.24 && order.data.tax === 0.84 && order.data.total === 9.08,
    JSON.stringify(order.data));

  const okOffer = await offerCreate(ctx(jsonRequest(`${ORIGIN}/api/offers`, 'POST', {
    productId: tee.id, offerAmount: 6, name: 'Full Price Buyer', email: 'fp@example.com',
  }), env));
  check('(f) sale off: offers validate against the full price again (the $6 offer refused in (e) now lands)',
    okOffer.status === 201, `got ${okOffer.status}`);
}

// =====================================================================================
// (g) An admin edit during the sale cannot bake in the discount.
// =====================================================================================
{
  await setSalePercent(env, 50);
  const token = (await issueToken(env, 'boss')).token;
  const auth = { Authorization: `Bearer ${token}` };
  // Exactly what the fixed editor sends: the price field carries
  // the LIST price (listPrice from the catalog payload).
  const putRes = await productPut(ctx(
    jsonRequest(`${ORIGIN}/api/products/${testItem.id}`, 'PUT', { price: 8.24, subtitle: 'Canary' }, auth),
    env,
    { id: String(testItem.id) }
  ));
  check('(g) editor-style PUT during the sale succeeds', putRes.status === 200, `got ${putRes.status}`);
  const rawAfter = await getProduct(env, testItem.id);
  check('(g) the stored price is still $8.24 — the discount was never baked in',
    rawAfter.price === 8.24, JSON.stringify(rawAfter.price));
  // And a PUT that omits price entirely merges from the RAW
  // existing product, so it cannot persist the sale price either.
  const putRes2 = await productPut(ctx(
    jsonRequest(`${ORIGIN}/api/products/${testItem.id}`, 'PUT', { subtitle: 'Canary II' }, auth),
    env,
    { id: String(testItem.id) }
  ));
  const rawAfter2 = await getProduct(env, testItem.id);
  check('(g) a price-less PUT during the sale also keeps the stored price at $8.24',
    putRes2.status === 200 && rawAfter2.price === 8.24,
    `status ${putRes2.status}, price ${rawAfter2.price}`);
  await setSalePercent(env, 0);
}

// =====================================================================================
// (h) The real Worker router: the sale routes are wired, not just
// exported. (The route handlers above are also reachable through
// Pages-style routing by file path; production serves the Worker.)
// =====================================================================================
{
  await setSalePercent(env, 50);
  const token = (await issueToken(env, 'boss')).token;
  const auth = { Authorization: `Bearer ${token}` };

  const listRes = await appWorker.fetch(new Request(`${ORIGIN}/api/products`), env);
  const list = await listRes.json();
  const ti = list.find((p) => p.id === testItem.id);
  check('(h) router: GET /api/products serves the sale price',
    listRes.status === 200 && ti.price === 4.12 && ti.listPrice === 8.24,
    `status ${listRes.status}`);

  const saleRes = await appWorker.fetch(new Request(`${ORIGIN}/api/admin/sale`, { headers: auth }), env);
  const saleData = await saleRes.json();
  check('(h) router: GET /api/admin/sale answers through the route table',
    saleRes.status === 200 && saleData.salePercent === 50, `status ${saleRes.status}`);

  const putRes = await appWorker.fetch(
    jsonRequest(`${ORIGIN}/api/admin/sale`, 'PUT', { salePercent: 0 }, auth), env);
  check('(h) router: PUT /api/admin/sale 0 lands through the route table',
    putRes.status === 200 && (await getSalePercent(env)) === 0, `status ${putRes.status}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
