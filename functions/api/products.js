// /api/products — public catalog list (GET) and admin create (POST).
// Port of the matching routes in ../../server/index.js.

import { handle, json } from './_lib/http.js';
import { requireAdmin } from './_lib/auth.js';
import { createProduct } from './_lib/db.js';
import { listProductsOnSale } from './_lib/sale.js';
import { normalizeProduct } from './_lib/validate.js';
import { readProductInput, assertPhotoStorage, attachPhoto } from './_lib/photos.js';

// The public list is a SELLING surface: while the sitewide sale is
// on (see _lib/sale.js), prices arrive already discounted with the
// stored price as listPrice. Admin writes below still return the
// raw stored product from createProduct — an admin must never see
// a discounted price as the product's real one.
export const onRequestGet = handle(async ({ env }) => json(await listProductsOnSale(env)));

export const onRequestPost = handle(async (context) => {
  await requireAdmin(context);
  const { fields, photo } = await readProductInput(context.request);
  assertPhotoStorage(context.env, photo);
  const data = normalizeProduct(fields, null);
  const created = await createProduct(context.env, data);
  return json(await attachPhoto(context.env, created, photo), 201);
});
