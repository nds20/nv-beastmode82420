// Sitewide sale banner (2026-12-03) — rendered on the shop's
// storefront pages while the sale in functions/api/_lib/sale.js is
// on. The percent is read off the catalog data itself (every
// product carries salePercent while a sale is active), so the
// banner can never disagree with the prices below it: no products
// or no salePercent means no banner.

export function salePercentOf(products) {
  if (!Array.isArray(products)) return 0;
  for (const p of products) {
    if (p && Number(p.salePercent) > 0) return Number(p.salePercent);
  }
  return 0;
}

export default function SaleBanner({ products }) {
  const percent = salePercentOf(products);
  if (!percent) return null;
  return (
    <div className="sale-banner" role="note">
      <strong>{percent}% OFF EVERYTHING</strong>
      <span>Every price in the shop is already marked down — no code needed.</span>
    </div>
  );
}
