import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useCart } from '../hooks/useCart';
import { isSoldOut, isLowStock } from '../context/CartContext';
import { genderLabel } from '../lib/departments';

export const money = (n) => `$${Number(n).toFixed(2)}`;
export const priceLabel = (p) => (p.price == null ? 'Price TBD' : money(p.price));

// One product card — used by the shop home and the products grid.
// Presentational: all styling is in index.css (.card and friends); the
// only inline style is the product's own tile gradient, which is data.
// Inventory (2026-11-09): tracked products show a SOLD OUT badge /
// disabled Add at 0, and an "Only X left" note at low stock;
// untracked products render exactly as before.
// Clothing (2026-11-09): the card shows brand, a size hint and a
// scent line when the product carries them; a product WITH sizes
// can't be quick-added here (the size matters) — its button links
// to the detail page's size picker instead.
export default function ProductCard({ product }) {
  const { addToCart } = useCart();
  const [added, setAdded] = useState(false);
  const tile = Array.isArray(product.tile) ? product.tile : ['#374151', '#111827'];
  const tbd = product.price == null;
  // Sitewide sale (2026-12-03): the API hands over the sale price
  // as `price` and the stored price as `listPrice` while a sale is
  // on — the card shows the sale price with the original struck
  // through, plus the percent tag.
  const onSale =
    Number(product.salePercent) > 0 && product.listPrice != null && !tbd;
  const soldOut = isSoldOut(product);
  const lowStock = isLowStock(product);
  const sizes = Array.isArray(product.sizes) ? product.sizes : [];

  const onAdd = () => {
    if (soldOut) return;
    addToCart(product, 1);
    setAdded(true);
    window.setTimeout(() => setAdded(false), 1200);
  };

  return (
    <article className="card">
      <div
        className="thumb"
        style={{ background: `linear-gradient(135deg, ${tile[0]}, ${tile[1]})` }}
      >
        <img src={product.image} alt={product.name} loading="lazy" />
        {soldOut && <span className="stock-badge">Sold Out</span>}
        <Link className="view-btn" to={`/shop/product/${product.id}`}>
          View Details
        </Link>
      </div>
      <div className="card-info">
        {product.type ? <p className="card-type">{product.type}</p> : null}
        {product.brand ? <p className="card-brand">{product.brand}</p> : null}
        {genderLabel(product.gender) ? (
          <p className="card-brand">{genderLabel(product.gender)}</p>
        ) : null}
        <h3 className="card-name">{product.name}</h3>
        <p className="card-sub">{product.subtitle}</p>
        {sizes.length > 0 && (
          <p className="card-sizes">Sizes: {sizes.join(', ')}</p>
        )}
        {product.scent ? <p className="card-scent">Scent: {product.scent}</p> : null}
        {lowStock && <p className="stock-note">Only {product.stockQty} left</p>}
        <div className="card-footer">
          <span className={`card-price${tbd ? ' tbd' : ''}`}>
            {priceLabel(product)}
            {onSale && (
              <>
                {' '}
                <s className="price-was">{money(product.listPrice)}</s>{' '}
                <span className="sale-tag">{product.salePercent}% OFF</span>
              </>
            )}
          </span>
          {sizes.length > 0 && !soldOut ? (
            <Link className="add-btn" to={`/shop/product/${product.id}`}>
              Pick a Size
            </Link>
          ) : (
            <button
              className={`add-btn${added ? ' added' : ''}`}
              onClick={onAdd}
              type="button"
              disabled={soldOut}
            >
              {soldOut ? 'Sold Out' : added ? 'Added ✓' : 'Add'}
            </button>
          )}
        </div>
        {/* Best Offer (2026-11-10): the offer tag rides under the
            price on every priced, available card whose product
            takes offers — the shop disclosure spells the policy out. */}
        {product.acceptsOffers && !soldOut && !tbd && (
          <p className="card-offer">or Best Offer</p>
        )}
      </div>
    </article>
  );
}
