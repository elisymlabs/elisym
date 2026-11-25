import type { FieldDefinition } from '@elisym/askr';
import { useState } from 'react';
import type { Card } from './api';
import { type Facets, byTopic, facetFields, matches } from './filters';
import { ProductCard } from './ProductCard';

interface Props {
  slug: string;
  cards: readonly Card[];
  fields: readonly FieldDefinition[];
  /** More pages are still loading: search covers what is loaded (2.5). */
  partial: boolean;
  strictNote: string | null;
  onAdd?: (card: Card) => void;
  onOpen: (path: string) => void;
}

/** The catalog (2.2): search, facet filters, then products grouped by their topic. */
export function CatalogView({ slug, cards, fields, partial, strictNote, onAdd, onOpen }: Props) {
  const [search, setSearch] = useState('');
  const [facets, setFacets] = useState<Facets>({});
  const filters = facetFields(fields);
  const shown = cards.filter((card) => matches(card, search, facets));
  const toggle = (name: string, value: string) =>
    setFacets((current) => {
      const chosen = current[name] ?? [];
      return {
        ...current,
        [name]: chosen.includes(value)
          ? chosen.filter((entry) => entry !== value)
          : [...chosen, value],
      };
    });
  return (
    <div className="flex flex-col gap-16">
      <input
        className="sf-input"
        type="search"
        aria-label="Search"
        placeholder={partial ? 'Search (the loaded products)' : 'Search'}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      {filters.map((field) => (
        <div
          key={field.name}
          className="flex flex-wrap items-center gap-6"
          role="group"
          aria-label={field.label}
        >
          <span className="text-13 text-text-2">{field.label}</span>
          {(field.type === 'bool' ? [{ id: 'yes', label: 'Yes' }] : field.values).map((value) => (
            <button
              key={value.id}
              type="button"
              className="sf-chip"
              aria-pressed={(facets[field.name] ?? []).includes(value.id)}
              onClick={() => toggle(field.name, value.id)}
            >
              {value.label}
            </button>
          ))}
        </div>
      ))}
      {shown.length === 0 ? <p className="text-text-2">Nothing matches.</p> : null}
      {byTopic(shown).map((group) => (
        <section key={group.topic} className="flex flex-col gap-8">
          {group.topic === '' ? null : <h2 className="text-18 font-semibold">{group.topic}</h2>}
          <ul className="grid gap-12 sm:grid-cols-2 lg:grid-cols-3">
            {group.cards.map((card) => (
              <ProductCard
                key={card.d}
                card={card}
                slug={slug}
                strictNote={strictNote}
                {...(onAdd === undefined ? {} : { onAdd })}
                onOpen={onOpen}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
