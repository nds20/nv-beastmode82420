// POST /api/orders — place an order (public; this is the storefront
// checkout). Validation (including the Price-TBD block) and totals happen
// here, never on the client's say-so — same as the Node server.
//
// Extension for the beastmode82420 rebuild: when the request carries a
// valid CUSTOMER bearer token, the order's stored customer JSON gains
// an `accountId`, which is what GET /api/customers/orders reads back.
// Guest checkout is unchanged in every other way.

import { handle, json } from './_lib/http.js';
import { createOrder, getCustomerTokenSecret } from './_lib/db.js';
import { getProductOnSale } from './_lib/sale.js';
import { normalizeOrder } from './_lib/validate.js';
import { quoteShipping } from './_lib/shipping.js';
import { applyOrderInventory } from './_lib/inventory.js';
import { verifyCustomerToken } from './_lib/auth.js';
import { sendOrderPlacedEmails, sendOrderPaidEmail } from './_lib/mail.js';

export const onRequestPost = handle(async ({ request, env }) => {
  const body = await request.json().catch(() => ({}));
  // Shipping (2026-11-09): normalizeOrder re-quotes the buyer's chosen
  // service server-side via _lib/shipping.js — dormant (shipping 0)
  // until the USPS_* env vars are set.
  // Checkout re-quotes from the SALE product (see _lib/sale.js):
  // while the sitewide sale is on, the unit prices normalizeOrder
  // stamps onto the order — and therefore the order record and the
  // Stripe session built from it — are the discounted ones. Tax
  // stays 10.2% on that discounted merchandise subtotal.
  const data = await normalizeOrder(
    body || {},
    (id) => getProductOnSale(env, id),
    (entries, destZip) => quoteShipping(env, entries, destZip)
  );

  const header = request.headers.get('authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme === 'Bearer' && token) {
    const payload = await verifyCustomerToken(token, await getCustomerTokenSecret(env));
    if (payload) data.customer = { ...data.customer, accountId: Number(payload.sub) };
  }

  let order = await createOrder(env, data);
  // Inventory commit point for the DEMO-card path (2026-11-09): when
  // the order carries demo payment (normalizeOrder reduced a card
  // number to { method, last4 }), placement is the commit — this flow
  // has no webhook and never marks the order paid, so this is the one
  // moment stock can move. Stripe-path orders are created with NO
  // payment and are decremented later by the webhook instead; orders
  // with no payment at all (e.g. a failed submit retried later) are
  // not decremented here. See _lib/inventory.js.
  if (order.payment) {
    order = await applyOrderInventory(env, order);
  }
  // Email notifications (2026-11-10, docs/EMAIL.md): the placed pair
  // (customer confirmation when the order carries an email + the
  // admin's new-order alert) fires now that the order is saved, and
  // a demo-card placement — whose payment commit is placement, the
  // exact condition above — also fires the admin's PAID alert. The
  // mail helpers are best-effort and never throw (dormant until the
  // GOOGLE_OAUTH_* secrets are set), so they cannot change this
  // response; they are awaited because the Worker route adapter
  // threads no waitUntil context to handlers.
  await sendOrderPlacedEmails(env, order);
  if (order.payment) {
    await sendOrderPaidEmail(env, order);
  }
  return json(order, 201);
});
