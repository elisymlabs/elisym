import { STRINGS } from '@elisym/askr-widget';
import type { Product } from './api';
import { Description } from './Description';
import { FieldLines } from './FieldLines';
import { priceText } from './price';

interface Props {
  product: Product;
  strictNote: string | null;
  onBack: () => void;
  /** "Add to my list" (6); absent when the store hands off to product pages. */
  onAdd?: (product: Product) => void;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One product (2.2): photos, price, description, fields, variants and the store's action. */
export function ProductView({ product, strictNote, onBack, onAdd }: Props) {
  return (
    <article className="flex flex-col gap-16">
      <div>
        <button type="button" className="sf-btn" onClick={onBack}>
          Back
        </button>
      </div>
      <h1 className="text-24 font-semibold">{product.title}</h1>
      {product.images.length === 0 ? null : (
        <div className="flex gap-8 overflow-x-auto">
          {product.images.map((image) => (
            <img
              key={image}
              src={image}
              alt=""
              referrerPolicy="no-referrer"
              className="rounded-8 h-240 object-cover"
            />
          ))}
        </div>
      )}
      <p className="text-18 font-semibold">{priceText(product.price)}</p>
      {product.visibility === 'sold-out' ? <p className="text-text-2">{STRINGS.soldOut}</p> : null}
      {product.visibility === 'pre-order' ? (
        <p className="text-text-2">{STRINGS.preOrder}</p>
      ) : null}
      <FieldLines
        fields={product.fields}
        strictNote={strictNote}
        defaultNote={STRINGS.strictNote}
      />
      {product.summary === undefined ? null : <p className="text-15">{product.summary}</p>}
      <Description text={product.description} />
      {product.variants.length === 0 ? null : (
        <ul className="text-14 flex flex-col gap-4">
          {product.variants.map((variant) => (
            <li key={variant.id}>
              {variant.values.join(', ')}: {variant.price} {product.price.currency}
              {variant.available ? '' : ` (${STRINGS.soldOut})`}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-8">
        {onAdd === undefined || product.visibility === 'sold-out' ? null : (
          <button type="button" className="sf-btn sf-btn-primary" onClick={() => onAdd(product)}>
            {STRINGS.addToList}
          </button>
        )}
        {product.page === undefined ? null : (
          <a className="sf-btn" href={product.page} target="_blank" rel="noopener noreferrer">
            {STRINGS.viewProduct} ({hostOf(product.page)})
          </a>
        )}
      </div>
    </article>
  );
}
