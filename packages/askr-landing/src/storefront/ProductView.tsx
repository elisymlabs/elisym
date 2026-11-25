import type { CatalogVariant } from '@elisym/askr';
import { STRINGS, pickState } from '@elisym/askr-widget';
import { useState } from 'react';
import type { Product } from './api';
import { Description } from './Description';
import { FieldLines } from './FieldLines';
import { OptionSelect } from './OptionSelect';
import { amountText, priceText } from './price';
import type { StorefrontStrings } from './strings';

interface Props {
  product: Product;
  strictNote: string | null;
  strings: StorefrontStrings;
  onBack: () => void;
  /** "Add to my list" (6), with the picked variant; absent when the store hands off to pages. */
  onAdd?: (product: Product, variant: CatalogVariant | undefined) => void;
}

interface ShownLink {
  url: string;
  host: string;
}

/** An https link with the host it leads to, shown next to it (2.6); anything else is dropped. */
function shownLink(url: string): ShownLink | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? { url: parsed.href, host: parsed.host } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One product (2.2): photos, price, description, fields, options to pick a variant by, the
 * variants, the store's action and its other links, each with its host.
 */
export function ProductView({ product, strictNote, strings, onBack, onAdd }: Props) {
  const [pick, setPick] = useState<Readonly<Record<string, string>>>({});
  const state = pickState(product, pick);
  const { currency, frequency } = product.price;
  const price =
    state.variant === undefined
      ? product.price
      : {
          amount: state.variant.price,
          currency,
          ...(frequency === undefined ? {} : { frequency }),
        };
  const page = product.page === undefined ? undefined : shownLink(product.page);
  // Compared as the browser will open them: `https://Shop.example/a` is the page's own link.
  const links: ShownLink[] = [];
  for (const raw of product.links) {
    const link = shownLink(raw);
    if (
      link !== undefined &&
      link.url !== page?.url &&
      !links.some((shown) => shown.url === link.url)
    ) {
      links.push(link);
    }
  }
  const choose = (name: string, value: string) =>
    setPick((current) => {
      const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== name));
      return value === '' ? rest : { ...rest, [name]: value };
    });
  return (
    <article className="flex flex-col gap-16">
      <div>
        <button type="button" className="sf-btn" onClick={onBack}>
          {strings.back}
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
      <p className="text-18 font-semibold">{priceText(price)}</p>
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
      {state.selectors.length === 0 ? null : (
        <div className="flex flex-wrap gap-12">
          {state.selectors.map((selector) => (
            <OptionSelect
              key={selector.name}
              name={selector.name}
              values={selector.values}
              value={pick[selector.name] ?? ''}
              onChange={(value) => choose(selector.name, value)}
            />
          ))}
        </div>
      )}
      {product.variants.length === 0 ? null : (
        <ul className="text-14 flex flex-col gap-4">
          {product.variants.map((variant) => (
            <li key={variant.id}>
              {variant.values.join(', ')}: {amountText(variant.price, currency)}
              {variant.available ? '' : ` (${STRINGS.soldOut})`}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-8">
        {onAdd === undefined || state.soldOut ? null : (
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={!state.complete}
            onClick={() => onAdd(product, state.variant)}
          >
            {STRINGS.addToList}
          </button>
        )}
        {page === undefined ? null : (
          <a className="sf-btn" href={page.url} target="_blank" rel="noopener noreferrer">
            {`${strings.viewOn} ${page.host}`}
          </a>
        )}
      </div>
      {links.length === 0 ? null : (
        <ul className="text-14 flex flex-col gap-4">
          {links.map((link) => (
            <li key={link.url}>
              <a href={link.url} target="_blank" rel="noopener noreferrer" className="underline">
                {`${strings.viewOn} ${link.host}`}
              </a>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
