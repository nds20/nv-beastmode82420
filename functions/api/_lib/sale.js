// Sitewide sale (owner direction 2026-12-03: "mark everything on
// beast mode as half off").
//
// The sale is a single app_settings value, `sale_percent` — an
// integer percent off (0-100) applied to EVERY product's stored
// price at read time. Stored product prices are NEVER rewritten:
// the discount lives only in the shapes the storefront, checkout
// and offer validation read, so ending the sale is flipping the
// setting to 0 (admin dashboard -> Storewide Sale, or
// PUT /api/admin/sale) and every original price is instantly back.
//
// DEFAULT: while the setting has never been written, the sale is
// ON at DEFAULT_SALE_PERCENT (50) — that default is what turned
// the sale on at deploy time, per the owner's direction. Once an
// admin writes any value (including 0), the written value rules.
//
// Money: product prices are dollars (see validate.js round2). The
// sale price is round2(price * (100 - percent) / 100) — standard
// rounding to the nearest cent ($8.24 -> $4.12, $10 -> $5,
// $20 -> $10 at 50%).
//
// Surfaces that read through the *OnSale helpers below:
//   - GET /api/products and GET /api/products/:id (storefront)
//   - POST /api/orders (checkout — normalizeOrder re-quotes from
//     the product this module hands it, so the order record and
//     the Stripe session built from it carry the sale price)
//   - POST /api/offers (an offer must beat the listed — sale —
//     price, exactly as it had to beat the list price before)
// Admin product reads/writes (the editor, stock, photo, offer
// admin views) deliberately keep the RAW stored price: an admin
// edit must never persist a discounted price as the real one.

import { getSetting, setSetting, getProduct, listProducts } from './db.js';
import { fail, round2 } from './http.js';

export const SALE_PERCENT_KEY = 'sale_percent';
export const DEFAULT_SALE_PERCENT = 50;

/** Parse a stored sale_percent value; null when unset or unusable. */
export function parseSalePercent(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.trunc(n)));
}

/**
 * The active sale percent for this request: the stored setting
 * when one exists, DEFAULT_SALE_PERCENT while it has never been
 * set. A broken settings read also falls back to the default —
 * the sale the owner ordered should not silently vanish (or the
 * shop silently break) because one key/value read hiccuped.
 */
export async function getSalePercent(env) {
  let raw = null;
  try {
    raw = await getSetting(env, SALE_PERCENT_KEY);
  } catch {
    raw = null;
  }
  const parsed = parseSalePercent(raw);
  return parsed === null ? DEFAULT_SALE_PERCENT : parsed;
}

/** Admin write path: an integer percent 0-100, nothing else. */
export async function setSalePercent(env, percent) {
  const n = Number(percent);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    fail(400, 'Sale percent must be a whole number between 0 and 100.');
  }
  await setSetting(env, SALE_PERCENT_KEY, String(n));
  return n;
}

/** The selling price for one stored price at `percent` off. */
export function salePriceFor(price, percent) {
  if (price === null || price === undefined || !percent) return price;
  return round2((price * (100 - percent)) / 100);
}

/**
 * Shape a raw product for a selling surface: while a sale is on,
 * `price` becomes the sale price and the stored price rides along
 * as `listPrice` (the storefront strikes it through); `salePercent`
 * names the discount. With the sale off the product passes through
 * UNCHANGED — byte-identical to the pre-sale shape, so sale-off is
 * exactly the shop as it was. Price-TBD products keep price null
 * (there is nothing to discount) and gain only `salePercent`.
 */
export function applySaleToProduct(product, percent) {
  if (!product || !percent) return product;
  if (product.price === null || product.price === undefined) {
    return { ...product, salePercent: percent };
  }
  return {
    ...product,
    price: salePriceFor(product.price, percent),
    listPrice: product.price,
    salePercent: percent,
  };
}

/** getProduct with the active sale applied (storefront/checkout). */
export async function getProductOnSale(env, id) {
  const [product, percent] = await Promise.all([getProduct(env, id), getSalePercent(env)]);
  return applySaleToProduct(product, percent);
}

/** listProducts with the active sale applied (storefront). */
export async function listProductsOnSale(env) {
  const [products, percent] = await Promise.all([listProducts(env), getSalePercent(env)]);
  return products.map((p) => applySaleToProduct(p, percent));
}
