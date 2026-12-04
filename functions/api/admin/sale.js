// GET / PUT /api/admin/sale — the sitewide sale switch (2026-12-03,
// see _lib/sale.js).
//
// GET returns the EFFECTIVE percent: { salePercent, isDefault } —
// isDefault true while no value has ever been stored, in which case
// the effective percent is the code default (50, the sale the owner
// ordered on 2026-12-03). PUT { salePercent } stores an explicit
// value; 0 ends the sale and restores every stored price exactly,
// because the discount is applied at read time and product rows
// are never rewritten.

import { handle, json } from '../_lib/http.js';
import { requireAdmin } from '../_lib/auth.js';
import { getSetting } from '../_lib/db.js';
import {
  SALE_PERCENT_KEY,
  getSalePercent,
  parseSalePercent,
  setSalePercent,
} from '../_lib/sale.js';

export const onRequestGet = handle(async (context) => {
  await requireAdmin(context);
  const { env } = context;
  const stored = parseSalePercent(await getSetting(env, SALE_PERCENT_KEY));
  return json({
    salePercent: await getSalePercent(env),
    isDefault: stored === null,
  });
});

export const onRequestPut = handle(async (context) => {
  await requireAdmin(context);
  const body = await context.request.json().catch(() => ({}));
  const salePercent = await setSalePercent(context.env, body ? body.salePercent : undefined);
  return json({ salePercent, isDefault: false });
});
