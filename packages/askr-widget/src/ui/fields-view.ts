import {
  type CatalogItem,
  type EffectiveFieldSchema,
  type FieldReading,
  applySchema,
} from '@elisym/askr';
import { element } from './dom';
import { STRINGS } from './strings';

/** A field's value as a card says it: unknown and none written out, a partial list said so (4.3). */
export function fieldText(reading: FieldReading): string {
  if (reading.state === 'unknown') {
    return STRINGS.notSpecified;
  }
  if (reading.state === 'none') {
    return STRINGS.none;
  }
  const unit = reading.unit === undefined ? '' : ` ${reading.unit}`;
  const listed = `${reading.labels.join(', ')}${unit}`;
  return reading.complete ? listed : `${listed}; ${STRINGS.othersNotSpecified}`;
}

/**
 * A card's fields (4.3): every strict one, unknown included, and the `onCard` ones with data, each
 * as "Label: value"; under strict ones the store's note ("Please confirm with staff"). Nothing
 * without a schema.
 */
export function renderFields(
  document: Document,
  item: CatalogItem,
  schema: EffectiveFieldSchema | undefined,
  strictNote: string | undefined,
): HTMLElement | undefined {
  if (schema === undefined || schema.fields.length === 0) {
    return undefined;
  }
  const onCard = new Set(schema.fields.filter((field) => field.onCard).map((field) => field.name));
  const shown = applySchema(item, schema).fields.filter(
    (reading) => reading.strict || (onCard.has(reading.name) && reading.state !== 'unknown'),
  );
  if (shown.length === 0) {
    return undefined;
  }
  const list = element(document, 'dl', 'card-fields');
  for (const reading of shown) {
    const row = element(document, 'div', reading.strict ? 'field strict' : 'field');
    row.append(
      element(document, 'dt', undefined, reading.label),
      element(document, 'dd', undefined, fieldText(reading)),
    );
    list.append(row);
  }
  if (shown.some((reading) => reading.strict)) {
    list.append(element(document, 'p', 'strict-note', strictNote ?? STRINGS.strictNote));
  }
  return list;
}
