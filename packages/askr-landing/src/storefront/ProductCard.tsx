import { STRINGS } from '@elisym/askr-widget';
import { type Card, productPath } from './api';
import { FieldLines } from './FieldLines';
import { priceText } from './price';

interface Props {
  card: Card;
  slug: string;
  strictNote: string | null;
  /** "Add to my list" (6); absent when the store hands off to its product pages. */
  onAdd?: (card: Card) => void;
  onOpen: (path: string) => void;
}

/** A product on the storefront's list (2.2). All merchant text goes into text nodes only. */
export function ProductCard({ card, slug, strictNote, onAdd, onOpen }: Props) {
  const path = productPath(slug, card.d);
  return (
    <li className="sf-card flex flex-col gap-8">
      {card.image === undefined ? null : (
        <img
          src={card.image}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="rounded-8 aspect-[4/3] w-full object-cover"
        />
      )}
      <a
        href={path}
        className="text-15 font-semibold"
        onClick={(event) => {
          event.preventDefault();
          onOpen(path);
        }}
      >
        {card.title}
      </a>
      {card.summary === '' ? null : <p className="text-13 text-text-2">{card.summary}</p>}
      <FieldLines fields={card.fields} strictNote={strictNote} defaultNote={STRINGS.strictNote} />
      <div className="mt-auto flex items-center justify-between gap-8">
        <span className="text-14 font-semibold">{priceText(card.price)}</span>
        {card.visibility === 'sold-out' ? (
          <span className="text-13 text-text-2">{STRINGS.soldOut}</span>
        ) : null}
        {card.visibility === 'sold-out' || onAdd === undefined ? null : (
          <button type="button" className="sf-btn" onClick={() => onAdd(card)}>
            {STRINGS.addToList}
          </button>
        )}
      </div>
      {card.visibility === 'pre-order' ? (
        <span className="text-12 text-text-2">{STRINGS.preOrder}</span>
      ) : null}
    </li>
  );
}
