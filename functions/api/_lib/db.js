// Data access for the Cloudflare port — the same stores as the Node
// server (server/src/store.js, ordersStore.js, accounts.js), backed by a
// D1 database bound as `DB` instead of JSON files on disk.
//
// Table/column mapping (see ../../cloudflare/schema.sql):
//   products        one row per product; the JSON-ish fields `effects`
//                   and `tile` are TEXT columns holding JSON strings and
//                   are parsed back into arrays here, so API responses are
//                   byte-for-byte the same shape as the Node server's.
//                   Shipping adds four nullable REAL columns (weight_oz,
//                   length_in, width_in, height_in) — NULL means the
//                   admin has not measured the product and _lib/shipping.js
//                   uses its documented defaults. Inventory (2026-11-09)
//                   adds `stock_qty` / `low_stock_threshold` (INTEGER,
//                   NULL = untracked / default threshold — see
//                   _lib/inventory.js) and `free_shipping` (0/1).
//                   Clothing (2026-11-09) adds `brand` (TEXT, NULL =
//                   no brand), `sizes` (TEXT holding a JSON array
//                   of size strings; NULL = one-size / not applicable)
//                   and `scent` (TEXT, NULL = no scent note — the
//                   fragrance & body-care field; see docs/CLOTHING.md).
//   orders          one row per order; `items`, `customer` and `payment`
//                   are TEXT columns holding JSON (payment is NULL or a
//                   JSON object with only { method, last4 } — full card
//                   data is never stored, same rule as Node). Stripe
//                   payments add flat columns (migration-stripe.sql):
//                   `payment_status` ('unpaid' | 'pending' | 'paid' |
//                   'payment_failed'), `stripe_session_id`,
//                   `stripe_payment_intent_id`, and `access_token` — a
//                   random per-order secret the buyer's browser holds so
//                   it can read that one order's status and start its
//                   checkout without an account. Shipping (2026-11-09)
//                   adds `shipping_cents` (INTEGER cents — the order's
//                   other money columns are dollars, so the name carries
//                   its unit), `shipping_service`, `shipping_label` and
//                   `shipping_weight_oz`. Inventory adds
//                   `inventory_applied` (0/1: stock has been decremented
//                   for this order — see _lib/inventory.js).
//   admin_accounts  username (case-insensitive PK), salt, hash, created_at
//                   — passwords only ever as PBKDF2 hashes (see auth.js).
//                   Multi-admin (2026-11-09) adds `must_change`
//                   (INTEGER NOT NULL DEFAULT 0): 1 on an account the
//                   owner created with a temporary password, cleared
//                   when the holder picks her own (see docs/ADMINS.md).
//   customers       shopper accounts: incrementing id, name, unique
//                   case-insensitive email, PBKDF2 salt/hash, created_at.
//                   Never seeded — the first registration is customer 1.
//   offers          Best Offer (2026-11-10): one row per buyer offer
//                   on a product. `offer_cents` is INTEGER CENTS (the
//                   shipping_cents precedent — the name carries its
//                   unit); `access_token` is the buyer's per-offer
//                   secret, minted exactly like an order's; `status`
//                   walks pending -> accepted/declined/expired, and
//                   accepted -> paid when the order it produced is
//                   paid (see _lib/offers.js and docs/OFFERS.md).
//                   Products gain `condition` (TEXT: 'new' | 'used' |
//                   NULL) and `accepts_offers` (INTEGER 1/0/NULL) —
//                   rowToProduct computes the effective acceptsOffers
//                   boolean from them (see productAcceptsOffers).
//                   Per-size stock (2026-11-10) adds `gender` (TEXT
//                   NULL: 'mens' | 'womens' | 'unisex' | 'kids') and
//                   `size_inventory` (TEXT NULL holding a JSON object
//                   mapping size label -> quantity). A non-NULL
//                   size_inventory switches the product to per-size
//                   stock mode: rowToProduct derives `sizes` from
//                   its keys and `stockQty` from their sum, and
//                   stock_qty is kept written as that sum so the
//                   admin list and low-stock logic keep working
//                   (see docs/CLOTHING.md).
//   app_settings    key/value rows; currently holds the generated
//                   customer-token signing secret (see
//                   getCustomerTokenSecret below).
//
// Ids are INTEGER AUTOINCREMENT, matching the Node stores' incrementing
// integer ids.

import {
  newPasswordRecord,
  verifyPassword,
  hashPassword,
  base64Encode,
  adminCredentials,
} from './auth.js';
import { parseGender, parseSizeInventory } from './validate.js';

function parseJsonColumn(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

// ----- Shipping columns (lazy ensure) -----------------------------------------
//
// The products/orders tables predate shipping (2026-11-09), and this
// tree has no migration runner — the stripe columns landed via a
// hand-run migration-stripe.sql, and donations went further and made
// its table lazily at runtime. Shipping follows the donations pattern:
// every product/order read and write first passes through
// ensureShippingColumns(), which checks PRAGMA table_info and ALTERs
// in any missing column (cached per isolate; cloudflare/schema.sql
// carries the columns for fresh installs and
// cloudflare/migration-shipping.sql documents the same ALTERs for a
// hand-run migration).

const SHIPPING_COLUMNS = {
  products: [
    ['weight_oz', 'REAL'],
    ['length_in', 'REAL'],
    ['width_in', 'REAL'],
    ['height_in', 'REAL'],
  ],
  orders: [
    ['shipping_cents', 'INTEGER NOT NULL DEFAULT 0'],
    ['shipping_service', 'TEXT'],
    ['shipping_label', 'TEXT'],
    ['shipping_weight_oz', 'REAL'],
  ],
};

let shippingColumnsPromise = null;

export function ensureShippingColumns(env) {
  if (!shippingColumnsPromise) {
    shippingColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(SHIPPING_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Do not poison the isolate on a transient failure — the next
      // request retries the check (same rule as donations).
      shippingColumnsPromise = null;
      throw err;
    });
  }
  return shippingColumnsPromise;
}

// ----- Inventory columns (lazy ensure) ----------------------------------------
//
// Same lazy pattern as shipping above (owner direction 2026-11-09):
// products gain stock_qty / low_stock_threshold / free_shipping and
// orders gain inventory_applied. NULL stock_qty means the product is
// UNTRACKED — it sells exactly as products always have, with no count
// and no decrement — so every product that exists today stays
// untracked until the owner sets a count. cloudflare/schema.sql
// carries the columns for fresh installs and
// cloudflare/migration-inventory.sql documents the same ALTERs.

const INVENTORY_COLUMNS = {
  products: [
    ['stock_qty', 'INTEGER'],
    ['low_stock_threshold', 'INTEGER'],
    ['free_shipping', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  orders: [
    ['inventory_applied', 'INTEGER NOT NULL DEFAULT 0'],
  ],
};

let inventoryColumnsPromise = null;

export function ensureInventoryColumns(env) {
  if (!inventoryColumnsPromise) {
    inventoryColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(INVENTORY_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the shipping ensure: never poison the isolate.
      inventoryColumnsPromise = null;
      throw err;
    });
  }
  return inventoryColumnsPromise;
}

// ----- Clothing columns (lazy ensure) -----------------------------------------
//
// Same lazy pattern as shipping/inventory above (owner direction
// 2026-11-09: Shop 824 is a clothing store now). Products gain:
//   brand  TEXT NULL — the clothing brand ("824", a label name, …);
//          NULL = unbranded / not stated.
//   sizes  TEXT NULL — a JSON array of size strings (["S","M","L"]);
//          NULL = one-size / sizes not applicable. rowToProduct
//          exposes it as an array ([] when NULL).
//   scent  TEXT NULL — free-text scent / fragrance notes for the
//          fragrances + body-care categories (owner addition,
//          2026-11-09); NULL = no scent note.
// The legacy thc/strength/effects/unit columns are NOT dropped —
// history stays readable; the clothing model simply stops writing
// meaning into them (see _lib/validate.js). cloudflare/schema.sql
// carries the columns for fresh installs and
// cloudflare/migration-clothing.sql documents the same ALTERs.

const CLOTHING_COLUMNS = {
  products: [
    ['brand', 'TEXT'],
    ['sizes', 'TEXT'],
    ['scent', 'TEXT'],
  ],
};

let clothingColumnsPromise = null;

export function ensureClothingColumns(env) {
  if (!clothingColumnsPromise) {
    clothingColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(CLOTHING_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the other ensures: never poison the isolate.
      clothingColumnsPromise = null;
      throw err;
    });
  }
  return clothingColumnsPromise;
}

// ----- Admin columns (lazy ensure) --------------------------------------------
//
// Same lazy pattern as the product ensures above (multi-admin support,
// owner direction 2026-11-09: a second admin gets her own sign-in).
// admin_accounts gains:
//   must_change  INTEGER NOT NULL DEFAULT 0 — 1 while the account
//                still runs on the owner-issued TEMPORARY password;
//                login reports it (mustChangePassword) and the
//                change-password endpoint clears it when the holder
//                sets her own. Existing rows read 0 — nobody who
//                already has a password is forced to change it.
// cloudflare/schema.sql carries the column for fresh installs and
// cloudflare/migration-admins.sql documents the same ALTER.

const ADMIN_COLUMNS = {
  admin_accounts: [
    ['must_change', 'INTEGER NOT NULL DEFAULT 0'],
  ],
};

let adminColumnsPromise = null;

export function ensureAdminColumns(env) {
  if (!adminColumnsPromise) {
    adminColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(ADMIN_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the other ensures: never poison the isolate.
      adminColumnsPromise = null;
      throw err;
    });
  }
  return adminColumnsPromise;
}

// ----- Two-factor columns (lazy ensure) ---------------------------------------
//
// Same lazy pattern as the admin ensure above (two-factor auth,
// owner direction 2026-12-07 — OPT-IN, never forced). Both account
// stores gain the same three columns:
//   totp_secret       TEXT NULL — the base32 TOTP secret, written at
//                     enrollment activation; NULL while 2FA is off.
//   totp_enabled      INTEGER NOT NULL DEFAULT 0 — the switch the
//                     login routes consult after the password checks
//                     out. Existing rows read 0 — nobody's sign-in
//                     changes until they turn 2FA on themselves.
//   totp_backup_codes TEXT NULL — a JSON array of PBKDF2 records
//                     ({ salt, hash }) for the one-time backup codes
//                     minted at activation; a spent code's record is
//                     removed, so the array only ever shrinks.
// cloudflare/schema.sql carries the columns for fresh installs and
// cloudflare/migration-totp.sql documents the same ALTERs.

const TOTP_COLUMNS = {
  admin_accounts: [
    ['totp_secret', 'TEXT'],
    ['totp_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['totp_backup_codes', 'TEXT'],
  ],
  customers: [
    ['totp_secret', 'TEXT'],
    ['totp_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['totp_backup_codes', 'TEXT'],
  ],
};

let totpColumnsPromise = null;

export function ensureTotpColumns(env) {
  if (!totpColumnsPromise) {
    totpColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(TOTP_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the other ensures: never poison the isolate.
      totpColumnsPromise = null;
      throw err;
    });
  }
  return totpColumnsPromise;
}

// ----- Offers columns + table (lazy ensure) -----------------------------------
//
// Best Offer (owner direction 2026-11-10 — see docs/OFFERS.md). Two
// storage changes, both lazy like everything above:
//   * products gain `condition` (TEXT NULL: 'new' | 'used') and
//     `accepts_offers` (INTEGER NULL: 1/0 explicit, NULL = default),
//     added by ensureOffersColumns() (the PRAGMA pattern).
//   * the `offers` table itself is created by ensureOffersTable()
//     (the donations pattern: CREATE TABLE IF NOT EXISTS) — it is a
//     brand-new table, so there is nothing to ALTER.
// cloudflare/schema.sql carries both for fresh installs and
// cloudflare/migration-offers.sql documents the same changes.

const OFFERS_COLUMNS = {
  products: [
    ['condition', 'TEXT'],
    ['accepts_offers', 'INTEGER'],
  ],
};

let offersColumnsPromise = null;

export function ensureOffersColumns(env) {
  if (!offersColumnsPromise) {
    offersColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(OFFERS_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the other ensures: never poison the isolate.
      offersColumnsPromise = null;
      throw err;
    });
  }
  return offersColumnsPromise;
}

let offersTablePromise = null;

export function ensureOffersTable(env) {
  if (!offersTablePromise) {
    offersTablePromise = env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS offers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        size TEXT,
        offer_cents INTEGER NOT NULL,
        buyer_name TEXT NOT NULL,
        buyer_email TEXT NOT NULL,
        buyer_phone TEXT,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        access_token TEXT,
        order_id INTEGER,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        expires_at TEXT NOT NULL
      )`
    )
      .run()
      .then(() => true)
      .catch((err) => {
        // Same retry rule as donations: never poison the isolate.
        offersTablePromise = null;
        throw err;
      });
  }
  return offersTablePromise;
}

// ----- Size-stock columns (lazy ensure) ---------------------------------------
//
// Per-size stock + gender (owner direction 2026-11-10 — see
// docs/CLOTHING.md "Sizes, gender & per-size stock"). Same lazy
// PRAGMA pattern as the ensures above. Products gain:
//   gender         TEXT NULL — 'mens' | 'womens' | 'unisex' |
//                  'kids'; NULL = not stated.
//   size_inventory TEXT NULL — a JSON object mapping size label to
//                  quantity, {"Small":2,"Medium":2,"Large":2}.
//                  NULL = legacy stock mode (the sizes list + the
//                  single stock_qty rule the product). A non-NULL
//                  map is the product's stock: rowToProduct derives
//                  sizes/stockQty from it, and every write path
//                  keeps stock_qty written as the map's sum.
// cloudflare/schema.sql carries both columns for fresh installs and
// cloudflare/migration-size-stock.sql documents the same ALTERs.

const SIZE_STOCK_COLUMNS = {
  products: [
    ['gender', 'TEXT'],
    ['size_inventory', 'TEXT'],
  ],
};

let sizeStockColumnsPromise = null;

export function ensureSizeStockColumns(env) {
  if (!sizeStockColumnsPromise) {
    sizeStockColumnsPromise = (async () => {
      for (const [table, columns] of Object.entries(SIZE_STOCK_COLUMNS)) {
        // eslint-disable-next-line no-await-in-loop
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set((results || []).map((row) => row.name));
        for (const [name, type] of columns) {
          if (!existing.has(name)) {
            // eslint-disable-next-line no-await-in-loop
            await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run();
          }
        }
      }
      return true;
    })().catch((err) => {
      // Same retry rule as the other ensures: never poison the isolate.
      sizeStockColumnsPromise = null;
      throw err;
    });
  }
  return sizeStockColumnsPromise;
}

// ----- Products ---------------------------------------------------------------

/**
 * The Best Offer eligibility rule (owner direction 2026-11-10),
 * computed from the raw product row so every surface agrees:
 *   - condition 'new' -> NEVER accepts offers (new items sell at
 *     list price only), whatever the stored flag says;
 *   - an explicit accepts_offers flag (1/0) wins;
 *   - flag NULL — every product that predates the feature — defaults
 *     ON when the product has a real price (> 0) and OFF while its
 *     price is TBD (there is nothing to offer against).
 */
export function productAcceptsOffers(row) {
  if (!row) return false;
  const condition = row.condition != null ? String(row.condition).toLowerCase() : null;
  if (condition === 'new') return false;
  if (row.accepts_offers === 1 || row.accepts_offers === true) return true;
  if (row.accepts_offers === 0 || row.accepts_offers === false) return false;
  return typeof row.price === 'number' && row.price > 0;
}

export function rowToProduct(row) {
  if (!row) return null;
  // Per-size stock (2026-11-10): a stored size_inventory map is the
  // product's stock. sizes derive from its keys (canonical order —
  // parseSizeInventory owns it) and stockQty from their sum, so
  // every existing surface that reads sizes/stockQty/available
  // keeps working unchanged. Legacy rows (size_inventory NULL)
  // read exactly as before. `sizeInventory` exposes the canonical
  // [{ size, qty }] array, or null in legacy mode.
  const sizeInventory = parseSizeInventory(row.size_inventory);
  const derivedStockQty = sizeInventory
    ? sizeInventory.reduce((sum, entry) => sum + entry.qty, 0)
    : null;
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    category: row.category,
    type: row.type,
    thc: row.thc,
    strength: row.strength,
    price: row.price,
    unit: row.unit,
    effects: parseJsonColumn(row.effects, []),
    tile: parseJsonColumn(row.tile, ['#374151', '#111827']),
    image: row.image,
    // Shipping measurements (nullable; NULL = unmeasured, the
    // shipping defaults in _lib/shipping.js apply).
    weightOz: row.weight_oz != null ? row.weight_oz : null,
    lengthIn: row.length_in != null ? row.length_in : null,
    widthIn: row.width_in != null ? row.width_in : null,
    heightIn: row.height_in != null ? row.height_in : null,
    // Inventory (nullable; NULL stock = untracked, sells as always).
    // `available` is computed here so every client agrees: untracked
    // products are always available; tracked ones are available while
    // at least one unit remains.
    stockQty:
      derivedStockQty !== null
        ? derivedStockQty
        : row.stock_qty != null
          ? Number(row.stock_qty)
          : null,
    lowStockThreshold: row.low_stock_threshold != null ? Number(row.low_stock_threshold) : null,
    available:
      derivedStockQty !== null
        ? derivedStockQty > 0
        : row.stock_qty == null
          ? true
          : Number(row.stock_qty) > 0,
    // Free shipping (0/1 in the table): the product is excluded from
    // the shipping package math entirely (see _lib/shipping.js).
    freeShipping: row.free_shipping ? true : false,
    // Clothing (2026-11-09): brand is a plain nullable string; sizes
    // is a JSON array in TEXT — exposed as an array, [] when the
    // column is NULL/empty (one-size / not applicable).
    brand: row.brand != null && row.brand !== '' ? row.brand : null,
    sizes: sizeInventory
      ? sizeInventory.map((entry) => entry.size)
      : parseJsonColumn(row.sizes, []),
    // Per-size stock + gender (2026-11-10): sizeInventory is the
    // canonical [{ size, qty }] array or null (legacy mode);
    // gender is the stored value re-validated on the way out
    // (a hand-written row can hold anything) — null when unset or
    // unrecognized.
    sizeInventory,
    gender: parseGender(row.gender),
    scent: row.scent != null && row.scent !== '' ? row.scent : null,
    // Best Offer (2026-11-10): condition is the raw stated state —
    // 'new' | 'used' | null (unspecified; the shop's disclosure
    // treats unspecified clothes as used). acceptsOffers is the
    // COMPUTED eligibility (productAcceptsOffers above), never the
    // raw flag: 'new' forces false, an explicit flag wins, and a
    // NULL flag defaults ON for priced items — which is what makes
    // every pre-feature product offer-eligible automatically.
    condition:
      row.condition != null && String(row.condition).toLowerCase() === 'new'
        ? 'new'
        : row.condition != null && String(row.condition).toLowerCase() === 'used'
          ? 'used'
          : null,
    acceptsOffers: productAcceptsOffers(row),
  };
}

const PRODUCT_COLUMNS =
  'id, name, subtitle, category, type, thc, strength, price, unit, effects, tile, image, weight_oz, length_in, width_in, height_in, stock_qty, low_stock_threshold, free_shipping, brand, sizes, scent, condition, accepts_offers, gender, size_inventory';

export async function listProducts(env) {
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  await ensureClothingColumns(env);
  await ensureOffersColumns(env);
  await ensureSizeStockColumns(env);
  const { results } = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY id ASC`
  ).all();
  return results.map(rowToProduct);
}

export async function getProduct(env, id) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  await ensureClothingColumns(env);
  await ensureOffersColumns(env);
  await ensureSizeStockColumns(env);
  const row = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`
  )
    .bind(pid)
    .first();
  return rowToProduct(row);
}

function productParams(data) {
  return [
    data.name,
    data.subtitle,
    data.category,
    data.type,
    data.thc,
    data.strength,
    data.price,
    data.unit,
    JSON.stringify(data.effects),
    JSON.stringify(data.tile),
    data.image,
    data.weightOz != null ? data.weightOz : null,
    data.lengthIn != null ? data.lengthIn : null,
    data.widthIn != null ? data.widthIn : null,
    data.heightIn != null ? data.heightIn : null,
    data.stockQty != null ? data.stockQty : null,
    data.lowStockThreshold != null ? data.lowStockThreshold : null,
    data.freeShipping ? 1 : 0,
    // Clothing: brand is a nullable string; sizes store as a JSON
    // array string, or NULL (one-size) when the list is empty.
    data.brand != null && data.brand !== '' ? data.brand : null,
    Array.isArray(data.sizes) && data.sizes.length > 0 ? JSON.stringify(data.sizes) : null,
    data.scent != null && data.scent !== '' ? data.scent : null,
    // Best Offer: condition is 'new' | 'used' | null; acceptsOffers
    // arrives from normalizeProduct as the raw flag — 1 / 0 / null
    // (null = no explicit choice, the computed default applies).
    data.condition === 'new' || data.condition === 'used' ? data.condition : null,
    data.acceptsOffers === 1 || data.acceptsOffers === 0 ? data.acceptsOffers : null,
    // Per-size stock + gender (2026-11-10): gender stores the
    // validated value or NULL; sizeInventory stores as a JSON
    // object string in canonical order, or NULL (legacy mode).
    // When a map is stored, normalizeProduct has already derived
    // data.stockQty as its sum and data.sizes as its keys, so the
    // stock_qty / sizes columns written above stay consistent with
    // the map by construction.
    parseGender(data.gender),
    Array.isArray(data.sizeInventory) && data.sizeInventory.length > 0
      ? JSON.stringify(
          Object.fromEntries(data.sizeInventory.map((entry) => [entry.size, entry.qty]))
        )
      : null,
  ];
}

export async function createProduct(env, data) {
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  await ensureClothingColumns(env);
  await ensureOffersColumns(env);
  await ensureSizeStockColumns(env);
  const result = await env.DB.prepare(
    `INSERT INTO products (name, subtitle, category, type, thc, strength, price, unit, effects, tile, image, weight_oz, length_in, width_in, height_in, stock_qty, low_stock_threshold, free_shipping, brand, sizes, scent, condition, accepts_offers, gender, size_inventory)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(...productParams(data))
    .run();
  return getProduct(env, result.meta.last_row_id);
}

export async function updateProduct(env, id, data) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  await ensureClothingColumns(env);
  await ensureOffersColumns(env);
  await ensureSizeStockColumns(env);
  await env.DB.prepare(
    `UPDATE products
     SET name = ?, subtitle = ?, category = ?, type = ?, thc = ?, strength = ?,
         price = ?, unit = ?, effects = ?, tile = ?, image = ?,
         weight_oz = ?, length_in = ?, width_in = ?, height_in = ?,
         stock_qty = ?, low_stock_threshold = ?, free_shipping = ?,
         brand = ?, sizes = ?, scent = ?,
         condition = ?, accepts_offers = ?, gender = ?, size_inventory = ?
     WHERE id = ?`
  )
    .bind(...productParams(data), pid)
    .run();
  return getProduct(env, pid);
}

/**
 * Set a product's tracked stock count to an absolute value (the admin
 * stock endpoint's SET mode and its restock path). The caller
 * validates; this writes and returns the fresh product.
 */
export async function setProductStock(env, id, stockQty) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  await ensureInventoryColumns(env);
  await env.DB.prepare('UPDATE products SET stock_qty = ? WHERE id = ?')
    .bind(Math.max(0, Math.trunc(Number(stockQty)) || 0), pid)
    .run();
  return getProduct(env, pid);
}

/**
 * Decrement a tracked product's stock by `qty`, floored at 0 — one
 * atomic UPDATE, so concurrent payments can oversell by a hair (the
 * placement check in validate.js is the real gate) but can never
 * drive the count negative. Untracked rows (stock_qty NULL) are
 * untouched by the IS NOT NULL guard. See _lib/inventory.js.
 */
export async function decrementProductStock(env, id, qty) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return;
  await ensureInventoryColumns(env);
  await env.DB.prepare(
    'UPDATE products SET stock_qty = MAX(0, stock_qty - ?) WHERE id = ? AND stock_qty IS NOT NULL'
  )
    .bind(Math.max(0, Math.trunc(Number(qty)) || 0), pid)
    .run();
}

// ----- Per-size stock writes (2026-11-10) -------------------------------------
//
// A size_inventory product keeps TWO written forms of its stock:
// the map itself and stock_qty as the map's sum (the invariant
// every other surface — admin list, low-stock, availability —
// reads). These helpers are the only writers that change one size,
// and both rewrite the pair together so the invariant can never
// drift: the map is re-read fresh, the one size adjusted (floored
// at 0), and stock_qty recomputed as the new sum, in a single
// UPDATE. The read-modify-write is not one atomic statement like
// decrementProductStock's MAX() update — the same accepted-hair
// caveat applies (the placement gate in validate.js is the real
// control; two payments racing the last unit of a size can oversell
// by that hair, and the stored counts can never go negative).

/** The stored size map for a product row, or null in legacy mode. */
function storedSizeMap(row) {
  const entries = parseSizeInventory(row && row.size_inventory);
  if (!entries) return null;
  return Object.fromEntries(entries.map((entry) => [entry.size, entry.qty]));
}

async function writeSizeMap(env, pid, map) {
  const sum = Object.values(map).reduce((total, qty) => total + qty, 0);
  await env.DB.prepare(
    'UPDATE products SET size_inventory = ?, stock_qty = ? WHERE id = ?'
  )
    .bind(JSON.stringify(map), sum, pid)
    .run();
}

/**
 * Decrement ONE size of a per-size product by `qty` (floored at 0)
 * and re-derive stock_qty as the map's new sum. Called only from
 * _lib/inventory.js's applyOrderInventory at the payment commit
 * points. A size the map does not carry changes nothing (placement
 * validation makes that unreachable; the sum invariant still
 * holds). A product that has since left per-size mode falls back
 * to the plain total decrement.
 */
export async function decrementProductSizeStock(env, id, size, qty) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return;
  await ensureInventoryColumns(env);
  await ensureSizeStockColumns(env);
  const row = await env.DB.prepare(
    'SELECT size_inventory FROM products WHERE id = ?'
  )
    .bind(pid)
    .first();
  const map = storedSizeMap(row);
  if (!map) {
    await decrementProductStock(env, pid, qty);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(map, size)) {
    map[size] = Math.max(0, map[size] - (Math.max(0, Math.trunc(Number(qty)) || 0)));
  }
  await writeSizeMap(env, pid, map);
}

/**
 * Set ONE size's absolute count on a per-size product (the admin
 * stock endpoint's per-size mode) and re-derive stock_qty as the
 * sum. The caller validates that the product is in per-size mode
 * and the size exists; an unknown size is a no-op write here. Returns
 * the fresh product.
 */
export async function setProductSizeStock(env, id, size, qty) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  await ensureInventoryColumns(env);
  await ensureSizeStockColumns(env);
  const row = await env.DB.prepare(
    'SELECT size_inventory FROM products WHERE id = ?'
  )
    .bind(pid)
    .first();
  const map = storedSizeMap(row);
  if (map && Object.prototype.hasOwnProperty.call(map, size)) {
    map[size] = Math.max(0, Math.trunc(Number(qty)) || 0);
    await writeSizeMap(env, pid, map);
  }
  return getProduct(env, pid);
}

/** Point a product at a new image URL (used after an R2 photo upload). */
export async function updateProductImage(env, id, image) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  await env.DB.prepare('UPDATE products SET image = ? WHERE id = ?')
    .bind(image, pid)
    .run();
  return getProduct(env, pid);
}

export async function removeProduct(env, id) {
  const pid = Number(id);
  if (!Number.isFinite(pid)) return false;
  const result = await env.DB.prepare('DELETE FROM products WHERE id = ?')
    .bind(pid)
    .run();
  return result.meta.changes > 0;
}

// ----- Orders -----------------------------------------------------------------

export function rowToOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    items: parseJsonColumn(row.items, []),
    subtotal: row.subtotal,
    tax: row.tax,
    total: row.total,
    customer: parseJsonColumn(row.customer, {}),
    payment: parseJsonColumn(row.payment, null),
    status: row.status,
    createdAt: row.created_at,
    seenAt: row.seen_at,
    // Stripe payment lifecycle (columns added by migration-stripe.sql;
    // orders from before it read as 'unpaid' with no session).
    paymentStatus: row.payment_status || 'unpaid',
    stripeSessionId: row.stripe_session_id || null,
    stripePaymentIntentId: row.stripe_payment_intent_id || null,
    accessToken: row.access_token || null,
    // Shipping (migration-shipping.sql + lazy ensure above).
    // shipping_cents is INTEGER CENTS in the database — unlike the
    // dollar REALs above — and the API keeps that unit: shippingCents.
    // It is converted to dollars only where it joins the dollar total
    // (validate.js) and back to cents for Stripe (stripe.js reads the
    // field directly). Orders from before shipping read as 0/null.
    shippingCents: row.shipping_cents != null ? Number(row.shipping_cents) : 0,
    shippingService: row.shipping_service || null,
    shippingLabel: row.shipping_label || null,
    shippingWeightOz: row.shipping_weight_oz != null ? Number(row.shipping_weight_oz) : null,
    // Inventory (migration-inventory.sql + lazy ensure): 1 once the
    // order's stock decrement has been applied at its payment commit
    // point — the idempotency flag for _lib/inventory.js. Orders from
    // before inventory read as 0.
    inventoryApplied: row.inventory_applied ? 1 : 0,
  };
}

const ORDER_COLUMNS =
  'id, items, subtotal, tax, total, customer, payment, status, created_at, seen_at, payment_status, stripe_session_id, stripe_payment_intent_id, access_token, shipping_cents, shipping_service, shipping_label, shipping_weight_oz, inventory_applied';

/** All orders, newest first — same as the Node orders store. */
export async function listOrders(env) {
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const { results } = await env.DB.prepare(
    `SELECT ${ORDER_COLUMNS} FROM orders ORDER BY id DESC`
  ).all();
  return results.map(rowToOrder);
}

export async function getOrder(env, id) {
  const oid = Number(id);
  if (!Number.isFinite(oid)) return null;
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const row = await env.DB.prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = ?`)
    .bind(oid)
    .first();
  return rowToOrder(row);
}

/** A random per-order access token (hex) — see the orders mapping note. */
export function newOrderAccessToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createOrder(env, data) {
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const result = await env.DB.prepare(
    `INSERT INTO orders (items, subtotal, tax, total, customer, payment, status, created_at, seen_at, payment_status, stripe_session_id, stripe_payment_intent_id, access_token, shipping_cents, shipping_service, shipping_label, shipping_weight_oz, inventory_applied)
     VALUES (?, ?, ?, ?, ?, ?, 'new', ?, NULL, 'unpaid', NULL, NULL, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      JSON.stringify(data.items),
      data.subtotal,
      data.tax,
      data.total,
      JSON.stringify(data.customer),
      data.payment ? JSON.stringify(data.payment) : null,
      new Date().toISOString(),
      newOrderAccessToken(),
      // Shipping money is integer cents end-to-end (see rowToOrder).
      data.shippingCents != null ? Math.round(Number(data.shippingCents)) || 0 : 0,
      data.shippingService || null,
      data.shippingLabel || null,
      data.shippingWeightOz != null ? Number(data.shippingWeightOz) : null,
      // Stock is decremented at the payment commit point, never at
      // insert — every order starts un-applied (see _lib/inventory.js).
      0
    )
    .run();
  return getOrder(env, result.meta.last_row_id);
}

/** Stamp an order's inventory decrement as applied (idempotency flag). */
export async function setOrderInventoryApplied(env, id) {
  const oid = Number(id);
  if (!Number.isFinite(oid)) return;
  await ensureInventoryColumns(env);
  await env.DB.prepare('UPDATE orders SET inventory_applied = 1 WHERE id = ?')
    .bind(oid)
    .run();
}

/**
 * Patch an order's Stripe payment fields. Only the keys present in
 * `patch` are written (camelCase in, snake_case columns out):
 * { paymentStatus, stripeSessionId, stripePaymentIntentId }.
 * Returns the updated order, or null when it does not exist.
 */
export async function updateOrderPayment(env, id, patch) {
  const existing = await getOrder(env, id);
  if (!existing) return null;
  const sets = [];
  const values = [];
  if (patch.paymentStatus !== undefined) {
    sets.push('payment_status = ?');
    values.push(patch.paymentStatus);
  }
  if (patch.stripeSessionId !== undefined) {
    sets.push('stripe_session_id = ?');
    values.push(patch.stripeSessionId);
  }
  if (patch.stripePaymentIntentId !== undefined) {
    sets.push('stripe_payment_intent_id = ?');
    values.push(patch.stripePaymentIntentId);
  }
  if (sets.length === 0) return existing;
  await env.DB.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, existing.id)
    .run();
  return getOrder(env, existing.id);
}

/** Find the order a Stripe Checkout Session belongs to (webhook lookup). */
export async function findOrderByStripeSessionId(env, sessionId) {
  if (!sessionId) return null;
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const row = await env.DB.prepare(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE stripe_session_id = ?`
  )
    .bind(String(sessionId))
    .first();
  return rowToOrder(row);
}

/**
 * Acknowledge an order: status 'new' -> 'seen', stamping seenAt the first
 * time. Idempotent, like the Node store. Returns null when missing.
 */
export async function markOrderSeen(env, id) {
  const existing = await getOrder(env, id);
  if (!existing) return null;
  if (existing.status !== 'seen') {
    await env.DB.prepare(
      "UPDATE orders SET status = 'seen', seen_at = ? WHERE id = ?"
    )
      .bind(new Date().toISOString(), existing.id)
      .run();
    return getOrder(env, existing.id);
  }
  return existing;
}

/**
 * Orders placed by one signed-in customer, newest first. The link is
 * the `accountId` stamped into the order's customer JSON at placement
 * time when a valid customer token was presented (see ../orders.js) —
 * the live database's orders table has no customer_id column, and this
 * keeps guest orders byte-for-byte what they have always been.
 * (Extension added for the beastmode82420 rebuild; the original shop's
 * API had no customer order list.)
 */
export async function listOrdersForCustomer(env, customerId) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid)) return [];
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const { results } = await env.DB.prepare(
    `SELECT ${ORDER_COLUMNS} FROM orders
     WHERE json_extract(customer, '$.accountId') = ?
     ORDER BY id DESC`
  )
    .bind(cid)
    .all();
  return results.map(rowToOrder);
}

export async function countNewOrders(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE status = 'new'"
  ).first();
  return row ? row.n : 0;
}

/**
 * The newest PAID order, for the public sale signal
 * (GET /api/orders/signal — see docs/ORDER_ALERTS.md): the highest
 * order id whose payment_status is 'paid' (the state the Stripe
 * webhook stamps on checkout.session.completed), plus that order's
 * created_at as the "paid-at" reading. Paid-only is deliberate:
 * unpaid and 'pending' orders are abandoned or in-flight checkouts,
 * and a watch that fired on them would false-alarm constantly.
 *
 * Returns { latestPaidOrderId, latestPaidAt } — both null when no
 * order has ever been paid. The timestamp is created_at, NOT a
 * separate paid-at stamp: orders carry no paid_at column, and for a
 * sale watch the order's own creation time is the moment that
 * matters (checkout completes seconds after placement). Only the id
 * and that timestamp leave this function — no customer data, no
 * totals, no items — because the signal endpoint is unauthenticated
 * (see the privacy note in docs/ORDER_ALERTS.md).
 */
export async function getLatestPaidOrder(env) {
  await ensureShippingColumns(env);
  await ensureInventoryColumns(env);
  const row = await env.DB.prepare(
    "SELECT id, created_at FROM orders WHERE payment_status = 'paid' ORDER BY id DESC LIMIT 1"
  ).first();
  if (!row) return { latestPaidOrderId: null, latestPaidAt: null };
  return {
    latestPaidOrderId: Number(row.id),
    latestPaidAt: row.created_at || null,
  };
}

// ----- Offers (Best Offer, 2026-11-10) -----------------------------------------
//
// One row per buyer offer. Money is offer_cents — INTEGER CENTS, the
// shipping_cents precedent — because an offer is a money promise the
// buyer typed, and cents keep it exact; rowToOffer also exposes
// offerAmount (dollars) for display. The lifecycle:
//   pending   created by POST /api/offers; the seller has 72 hours
//             (expires_at) before reads lazily flip it to 'expired'.
//   accepted  an admin accepted; the buyer completes the purchase
//             via POST /api/offers/:id/pay, which mints a REAL order
//             through the normal order path and links it (order_id).
//   declined  an admin declined.
//   expired   the 72-hour window closed while still pending.
//   paid      the linked order's payment landed (demo-card pay, or
//             the Stripe webhook — see markOfferPaidByOrderId).
// Accepting never touches stock; the decrement happens at the
// order's own payment commit points, exactly like any other order.

export function rowToOffer(row) {
  if (!row) return null;
  return {
    id: row.id,
    productId: row.product_id,
    size: row.size || null,
    offerCents: row.offer_cents != null ? Number(row.offer_cents) : null,
    offerAmount: row.offer_cents != null ? Number(row.offer_cents) / 100 : null,
    buyerName: row.buyer_name,
    buyerEmail: row.buyer_email,
    buyerPhone: row.buyer_phone || null,
    note: row.note || null,
    status: row.status,
    accessToken: row.access_token || null,
    orderId: row.order_id != null ? Number(row.order_id) : null,
    createdAt: row.created_at,
    decidedAt: row.decided_at || null,
    expiresAt: row.expires_at,
  };
}

const OFFER_COLUMNS =
  'id, product_id, size, offer_cents, buyer_name, buyer_email, buyer_phone, note, status, access_token, order_id, created_at, decided_at, expires_at';

export async function createOffer(env, data) {
  await ensureOffersTable(env);
  const result = await env.DB.prepare(
    `INSERT INTO offers (product_id, size, offer_cents, buyer_name, buyer_email, buyer_phone, note, status, access_token, order_id, created_at, decided_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL, ?)`
  )
    .bind(
      data.productId,
      data.size || null,
      Math.round(Number(data.offerCents)),
      data.buyerName,
      data.buyerEmail,
      data.buyerPhone || null,
      data.note || null,
      // The buyer's key to this offer — minted exactly like an
      // order's access token (see newOrderAccessToken).
      newOrderAccessToken(),
      new Date().toISOString(),
      data.expiresAt
    )
    .run();
  return getOffer(env, result.meta.last_row_id);
}

export async function getOffer(env, id) {
  const oid = Number(id);
  if (!Number.isFinite(oid)) return null;
  await ensureOffersTable(env);
  const row = await env.DB.prepare(`SELECT ${OFFER_COLUMNS} FROM offers WHERE id = ?`)
    .bind(oid)
    .first();
  return rowToOffer(row);
}

/** All offers, pending first then newest first — the admin inbox order. */
export async function listOffers(env) {
  await ensureOffersTable(env);
  const { results } = await env.DB.prepare(
    `SELECT ${OFFER_COLUMNS} FROM offers
     ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC`
  ).all();
  return (results || []).map(rowToOffer);
}

/**
 * Patch an offer. Only the keys present in `patch` are written:
 * { status, decidedAt, orderId }. Returns the fresh offer or null.
 */
export async function updateOffer(env, id, patch) {
  const existing = await getOffer(env, id);
  if (!existing) return null;
  const sets = [];
  const values = [];
  if (patch.status !== undefined) {
    sets.push('status = ?');
    values.push(patch.status);
  }
  if (patch.decidedAt !== undefined) {
    sets.push('decided_at = ?');
    values.push(patch.decidedAt);
  }
  if (patch.orderId !== undefined) {
    sets.push('order_id = ?');
    values.push(patch.orderId);
  }
  if (sets.length === 0) return existing;
  await env.DB.prepare(`UPDATE offers SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, existing.id)
    .run();
  return getOffer(env, existing.id);
}

/** The offer (if any) that produced a given order — the webhook lookup. */
export async function findOfferByOrderId(env, orderId) {
  const oid = Number(orderId);
  if (!Number.isFinite(oid)) return null;
  await ensureOffersTable(env);
  const row = await env.DB.prepare(`SELECT ${OFFER_COLUMNS} FROM offers WHERE order_id = ?`)
    .bind(oid)
    .first();
  return rowToOffer(row);
}

/**
 * Flip the offer behind a paid order to 'paid' (Stripe webhook commit
 * point; the demo-card path flips it directly in the pay route).
 * Guarded to 'accepted' so a stray call can never resurrect a
 * declined/expired offer, and a no-op for ordinary orders (no offer
 * references them). Returns true when a row flipped.
 */
export async function markOfferPaidByOrderId(env, orderId) {
  const oid = Number(orderId);
  if (!Number.isFinite(oid)) return false;
  await ensureOffersTable(env);
  const result = await env.DB.prepare(
    "UPDATE offers SET status = 'paid' WHERE order_id = ? AND status = 'accepted'"
  )
    .bind(oid)
    .run();
  return Boolean(result && result.meta && result.meta.changes > 0);
}

// ----- Admin accounts -----------------------------------------------------------

export async function hasAccounts(env) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_accounts').first();
  return row ? row.n > 0 : false;
}

export async function findAccount(env, username) {
  const wanted = String(username || '').trim();
  if (!wanted) return null;
  await ensureAdminColumns(env);
  await ensureTotpColumns(env);
  // The username column is COLLATE NOCASE, so this match is case-insensitive
  // exactly like the Node accounts store's find().
  return env.DB.prepare(
    'SELECT username, salt, hash, created_at, must_change, totp_secret, totp_enabled, totp_backup_codes FROM admin_accounts WHERE username = ?'
  )
    .bind(wanted)
    .first();
}

/**
 * Create a stored admin account. `mustChange` (default 0) stamps the
 * forced-first-change flag: the owner creating a co-admin passes 1
 * (she still runs on his temporary password); first-run setup and
 * recovery pass 0 — those holders chose the password themselves.
 */
export async function createAccount(env, username, password, { mustChange = 0 } = {}) {
  const name = String(username || '').trim();
  const { salt, hash } = await newPasswordRecord(password);
  const createdAt = new Date().toISOString();
  await ensureAdminColumns(env);
  await env.DB.prepare(
    'INSERT INTO admin_accounts (username, salt, hash, created_at, must_change) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(name, salt, hash, createdAt, mustChange ? 1 : 0)
    .run();
  return { username: name, createdAt };
}

/**
 * Create OR replace a stored admin account — the write path behind
 * password recovery (admin/recovery/reset.js). Same row shape as
 * createAccount; when the username already exists (the primary key is
 * COLLATE NOCASE, so the match is case-insensitive) only its salt/hash
 * are replaced and the original created_at is kept. Returns
 * { username, createdAt, created } — `created` says which happened.
 */
export async function upsertAdminAccount(env, username, password) {
  const name = String(username || '').trim();
  const existing = await findAccount(env, name);
  const { salt, hash } = await newPasswordRecord(password);
  const createdAt = new Date().toISOString();
  await ensureAdminColumns(env);
  // must_change is written 0 on BOTH branches: whoever lands here —
  // the owner recovering his own sign-in, or an admin completing the
  // change-password flow — has just chosen this password themselves,
  // so no forced change follows. (A temporary password only ever
  // enters through createAccount with mustChange: 1.)
  await env.DB.prepare(
    `INSERT INTO admin_accounts (username, salt, hash, created_at, must_change) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(username) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, must_change = 0`
  )
    .bind(name, salt, hash, createdAt)
    .run();
  const saved = await findAccount(env, name);
  return {
    username: saved ? saved.username : name,
    createdAt: saved ? saved.created_at : createdAt,
    created: !existing,
  };
}

/** Constant-time credential check against the stored (hashed) accounts. */
export async function verifyAccount(env, username, password) {
  const account = await findAccount(env, username);
  if (!account) {
    // Burn a comparable amount of work so unknown usernames are not
    // trivially distinguishable by timing (same trick as the Node store).
    await hashPassword(password || '', new TextEncoder().encode('unknown-user-salt'));
    return false;
  }
  return verifyPassword(password || '', account.salt, account.hash);
}

// ----- Two-factor state (admin accounts) ----------------------------------------
// The stored 2FA state of one admin account, normalized:
// { secret, enabled, backupCodes } — secret/backupCodes null and
// enabled false while 2FA is off. Null when the account doesn't exist.

function rowToTotpState(row) {
  if (!row) return null;
  return {
    secret: row.totp_secret || null,
    enabled: Number(row.totp_enabled) === 1,
    backupCodes: row.totp_backup_codes || null,
  };
}

export async function getAdminTotp(env, username) {
  const account = await findAccount(env, username);
  return rowToTotpState(account);
}

/** Write an admin account's full 2FA state (activation, backup spend). */
export async function saveAdminTotp(env, username, state) {
  const name = String(username || '').trim();
  if (!name) return;
  await ensureTotpColumns(env);
  await env.DB.prepare(
    'UPDATE admin_accounts SET totp_secret = ?, totp_enabled = ?, totp_backup_codes = ? WHERE username = ?'
  )
    .bind(state.secret || null, state.enabled ? 1 : 0, state.backupCodes || null, name)
    .run();
}

/** Turn an admin account's 2FA fully off and wipe its secret + codes. */
export async function clearAdminTotp(env, username) {
  await saveAdminTotp(env, username, { secret: null, enabled: false, backupCodes: null });
}

// ----- Admin management (multi-admin, 2026-11-09) ------------------------------
//
// THE OWNER RULE. Admin-management endpoints (list / add / remove
// admins) are gated to owner-level identities, and owner-level means
// exactly one of:
//   (a) the username matches the env credentials
//       (BEASTMODE_ADMIN_USER, case-insensitive) — the owner's
//       primary sign-in, which lives in Cloudflare, not in this
//       table; or
//   (b) the username is the EARLIEST-created stored account
//       (MIN(created_at)) — the owner's own stored account, created
//       via first-run setup or password recovery. Without (b) he
//       would lock himself out of managing admins the moment he
//       signs in with the stored account instead of the env one.
// Every other admin (accounts the owner added later) is a regular
// admin: full product/order powers, no admin management. The rule is
// documented for the owner in docs/ADMINS.md.

/**
 * All stored admin accounts, oldest first: [{ username, createdAt }].
 * The ORDER is load-bearing — index 0 is the earliest account, which
 * the owner rule above treats as owner-level. created_at values are
 * ISO strings, so they sort lexicographically; username breaks ties
 * deterministically (the PK is COLLATE NOCASE, so ORDER BY username
 * is case-insensitive too). Salt/hash are never selected here.
 */
export async function listAdminAccounts(env) {
  await ensureAdminColumns(env);
  const { results } = await env.DB.prepare(
    'SELECT username, created_at FROM admin_accounts ORDER BY created_at ASC, username ASC'
  ).all();
  return (results || []).map((row) => ({ username: row.username, createdAt: row.created_at }));
}

/**
 * True when `username` is an owner-level identity per the rule above:
 * the env BEASTMODE_ADMIN_USER, or the earliest stored account.
 * Case-insensitive throughout (the table PK is COLLATE NOCASE and a
 * sign-in may be typed in any case).
 */
export async function isOwnerIdentity(env, username) {
  const name = String(username || '').trim();
  if (!name) return false;
  const { user } = adminCredentials(env);
  if (user && name.toLowerCase() === String(user).trim().toLowerCase()) return true;
  const accounts = await listAdminAccounts(env);
  return (
    accounts.length > 0 && accounts[0].username.toLowerCase() === name.toLowerCase()
  );
}

/** Remove a stored admin account. Returns true when a row was deleted. */
export async function deleteAdminAccount(env, username) {
  const name = String(username || '').trim();
  if (!name) return false;
  await ensureAdminColumns(env);
  const result = await env.DB.prepare('DELETE FROM admin_accounts WHERE username = ?')
    .bind(name)
    .run();
  return result.meta.changes > 0;
}

// ----- Customers ------------------------------------------------------------------
// The shopper-facing counterpart of the admin accounts above, mirroring
// server/src/customers.js: emails are stored trimmed + lowercased and are
// unique case-insensitively, passwords are PBKDF2 hashes, and NOTHING is
// seeded — the first registration is customer 1.

export function rowToCustomer(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    createdAt: row.created_at,
  };
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Raw row (includes salt/hash) for credential checks; null when absent. */
export async function findCustomerRowByEmail(env, email) {
  const wanted = normalizeEmail(email);
  if (!wanted) return null;
  await ensureTotpColumns(env);
  return env.DB.prepare(
    'SELECT id, name, email, salt, hash, created_at, totp_secret, totp_enabled, totp_backup_codes FROM customers WHERE email = ?'
  )
    .bind(wanted)
    .first();
}

/** Existence check used by registration (duplicate email -> 409). */
export async function findCustomerByEmail(env, email) {
  const row = await findCustomerRowByEmail(env, email);
  return rowToCustomer(row);
}

export async function getCustomerById(env, id) {
  const cid = Number(id);
  if (!Number.isFinite(cid)) return null;
  const row = await env.DB.prepare(
    'SELECT id, name, email, created_at FROM customers WHERE id = ?'
  )
    .bind(cid)
    .first();
  return rowToCustomer(row);
}

/**
 * All customers, newest first — the admin customer list. Only the
 * public columns are selected: salt/hash are never read here, so they
 * can never leak into the response.
 */
export async function listCustomers(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, name, email, created_at FROM customers ORDER BY id DESC'
  ).all();
  return results.map(rowToCustomer);
}

export async function createCustomer(env, { name, email, password }) {
  const { salt, hash } = await newPasswordRecord(password);
  const createdAt = new Date().toISOString();
  const result = await env.DB.prepare(
    'INSERT INTO customers (name, email, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(String(name || '').trim(), normalizeEmail(email), salt, hash, createdAt)
    .run();
  return getCustomerById(env, result.meta.last_row_id);
}

/**
 * Credential check for customer sign-in. Returns the public customer on
 * success, null on any failure — unknown email and wrong password are
 * indistinguishable (no account enumeration).
 */
export async function verifyCustomerCredentials(env, email, password) {
  const row = await findCustomerRowByEmail(env, email);
  if (!row) {
    // Burn a comparable amount of work, same trick as verifyAccount.
    await hashPassword(password || '', new TextEncoder().encode('unknown-customer-salt'));
    return null;
  }
  const ok = await verifyPassword(password || '', row.salt, row.hash);
  return ok ? rowToCustomer(row) : null;
}

// ----- Two-factor state (customers) ---------------------------------------------
// The customer twin of the admin state above, keyed by customer id.

export async function getCustomerTotp(env, customerId) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid)) return null;
  await ensureTotpColumns(env);
  const row = await env.DB.prepare(
    'SELECT totp_secret, totp_enabled, totp_backup_codes FROM customers WHERE id = ?'
  )
    .bind(cid)
    .first();
  return rowToTotpState(row);
}

/** Write a customer's full 2FA state (activation, backup spend). */
export async function saveCustomerTotp(env, customerId, state) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid)) return;
  await ensureTotpColumns(env);
  await env.DB.prepare(
    'UPDATE customers SET totp_secret = ?, totp_enabled = ?, totp_backup_codes = ? WHERE id = ?'
  )
    .bind(state.secret || null, state.enabled ? 1 : 0, state.backupCodes || null, cid)
    .run();
}

/** Turn a customer's 2FA fully off and wipe its secret + codes. */
export async function clearCustomerTotp(env, customerId) {
  await saveCustomerTotp(env, customerId, { secret: null, enabled: false, backupCodes: null });
}

// ----- App settings (key/value) ---------------------------------------------------

/** Read one app_settings value; null when the key has never been set. */
export async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(key)
    .first();
  return row ? row.value : null;
}

/** Write one app_settings value (insert, or overwrite the existing row). */
export async function setSetting(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
    .bind(key, String(value))
    .run();
}

// ----- Admin password recovery attempts -----------------------------------------
//
// The failed-attempt counter behind POST /api/admin/recovery/reset: a
// JSON array of epoch-ms timestamps under one app_settings key, pruned
// to a rolling 60-minute window on every read. Deliberately global
// rather than per-username — the recovery code is a single master
// secret, so the guesses worth throttling are guesses at the code.

export const RECOVERY_ATTEMPT_KEY = 'admin_recovery_failed_attempts';
export const RECOVERY_WINDOW_MS = 60 * 60 * 1000;
export const RECOVERY_MAX_FAILURES = 5;

/** Failed recovery-code attempts still inside the rolling window. */
export async function getRecoveryFailures(env, now = Date.now()) {
  const raw = await getSetting(env, RECOVERY_ATTEMPT_KEY);
  let parsed = [];
  try {
    parsed = raw ? JSON.parse(raw) : [];
  } catch {
    parsed = [];
  }
  if (!Array.isArray(parsed)) parsed = [];
  return parsed.filter((t) => typeof t === 'number' && now - t < RECOVERY_WINDOW_MS);
}

/** Record one failed attempt (window-pruned); returns the new count. */
export async function recordRecoveryFailure(env, now = Date.now()) {
  const recent = await getRecoveryFailures(env, now);
  recent.push(now);
  await setSetting(env, RECOVERY_ATTEMPT_KEY, JSON.stringify(recent));
  return recent.length;
}

/** A successful reset wipes the counter — the lockout is for guessers. */
export async function clearRecoveryFailures(env) {
  await setSetting(env, RECOVERY_ATTEMPT_KEY, '[]');
}

// ----- Two-factor verify attempts -----------------------------------------------
// The recovery counter's shape, per identity: failed TOTP/backup
// code attempts live as a JSON timestamp array in app_settings under
// a scope key ('admin:<username>' / 'customer:<id>'), pruned to a
// rolling hour on every read. Five failures inside the hour and the
// verify endpoints refuse EVERY further code — even a correct one —
// until the window passes. A successful verify clears the counter.

export const TOTP_ATTEMPT_KEY_PREFIX = 'totp_failed_attempts:';
export const TOTP_WINDOW_MS = 60 * 60 * 1000;
export const TOTP_MAX_FAILURES = 5;

/** Failed two-factor attempts for one identity still inside the window. */
export async function getTotpFailures(env, scope, now = Date.now()) {
  const raw = await getSetting(env, `${TOTP_ATTEMPT_KEY_PREFIX}${scope}`);
  let parsed = [];
  try {
    parsed = raw ? JSON.parse(raw) : [];
  } catch {
    parsed = [];
  }
  if (!Array.isArray(parsed)) parsed = [];
  return parsed.filter((t) => typeof t === 'number' && now - t < TOTP_WINDOW_MS);
}

/** Record one failed two-factor attempt (window-pruned); returns the count. */
export async function recordTotpFailure(env, scope, now = Date.now()) {
  const recent = await getTotpFailures(env, scope, now);
  recent.push(now);
  await setSetting(env, `${TOTP_ATTEMPT_KEY_PREFIX}${scope}`, JSON.stringify(recent));
  return recent.length;
}

/** A successful verify wipes the identity's counter. */
export async function clearTotpFailures(env, scope) {
  await setSetting(env, `${TOTP_ATTEMPT_KEY_PREFIX}${scope}`, '[]');
}

/**
 * The random secret that signs customer session tokens. It is generated
 * on first use and persisted in the `app_settings` table, so customer
 * tokens work with zero configuration yet cannot be forged from the
 * public source code. Deliberately independent of the admin signing key:
 * the two token audiences never share key material.
 */
export async function getCustomerTokenSecret(env) {
  const read = () =>
    env.DB.prepare("SELECT value FROM app_settings WHERE key = 'customer_token_secret'").first();
  const existing = await read();
  if (existing && existing.value) return existing.value;
  const secret = base64Encode(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('customer_token_secret', ?)"
  )
    .bind(secret)
    .run();
  const saved = await read();
  return saved.value;
}
