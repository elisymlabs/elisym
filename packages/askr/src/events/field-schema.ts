import { nowSecs, tagValue } from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import * as z from 'zod';
import {
  FIELD_SCHEMA_D_TAG,
  FIELD_TYPES,
  FIELD_VALUE_ALL_LISTED,
  FIELD_VALUE_NONE,
  type FieldType,
  KIND_FIELD_SCHEMA,
  LIMITS,
  RESERVED_ATTRS,
  RESERVED_FIELD_VALUE_IDS,
} from '../constants';
import type { CatalogAttr, CatalogItem } from './catalog-item';

/** Schema content version a reader understands. */
export const FIELD_SCHEMA_VERSION = 1;

export const FIELD_VALUE_ID_RE = /^[a-z0-9-]{1,32}$/;
/** An attr name: no leading space, no line break; its length is checked apart, in UTF-16 units. */
const ATTR_NAME_RE = /^\S[^\n\r\u2028\u2029]*$/u;
/** A number field value: a plain decimal, an optional sign, no exponent. */
export const FIELD_NUMBER_RE = /^-?(0|[1-9]\d{0,17})(\.\d{1,18})?$/;
/** A date field value or bound: `YYYY-MM-DD`. */
export const FIELD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BOOL_VALUES: readonly string[] = ['yes', 'no'];

/**
 * Whether `name` is a usable attr name: counted in UTF-16 units like every other attr length
 * (`LIMITS.ATTR_NAME_CHARS`, the listing parser), so an astral character counts as two.
 */
function isAttrName(name: string): boolean {
  return name.length <= LIMITS.ATTR_NAME_CHARS && ATTR_NAME_RE.test(name);
}

/**
 * A name as a reader compares it with a schema name, so a case, width or edge-space variant
 * cannot shadow a field. Sticky strict names compare the same way: "Allergens" and "allergens"
 * are one field.
 */
export function foldName(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

export interface FieldValueDefinition {
  id: string;
  label: string;
  /** Other words for the value in the catalog language (the agent matches them too). */
  aliases: string[];
}

export interface FieldDefinition {
  /** The `attr` name its values are stored under. */
  name: string;
  label: string;
  type: FieldType;
  /** Enum types only. */
  values: FieldValueDefinition[];
  /** Ids once used and removed: never valid again. */
  retired: string[];
  /** Number fields only. */
  unit?: string;
  facet: boolean;
  onCard: boolean;
  /** A wrong answer is costly: unknown is never read as "no" (4.3). */
  strict: boolean;
  /**
   * Set by readers only: a strict field whose definition could not be read as published (an
   * unknown type, an enum with no usable value, a name defined twice in different ways). Every
   * value of it reads as unknown (4.1), as for a sticky strict name with no definition.
   */
  degraded?: true;
}

export interface FieldSchema {
  fields: FieldDefinition[];
}

const fieldValueInput = /* @__PURE__ */ z.object({
  id: z
    .string()
    .regex(FIELD_VALUE_ID_RE)
    .refine((id) => !RESERVED_FIELD_VALUE_IDS.includes(id), 'a reserved value id'),
  label: z.string().min(1).max(LIMITS.FIELD_LABEL_CHARS),
  aliases: z
    .array(z.string().min(1).max(LIMITS.FIELD_LABEL_CHARS))
    .max(LIMITS.MAX_FIELD_ALIASES)
    .default([]),
});

const fieldInput = /* @__PURE__ */ z
  .object({
    name: z
      .string()
      .refine(isAttrName, 'an attribute name: up to 32 characters, no leading space')
      .refine((name) => !RESERVED_ATTRS.includes(name), 'a reserved attribute name'),
    label: z.string().min(1).max(LIMITS.FIELD_LABEL_CHARS),
    type: z.enum(FIELD_TYPES),
    values: z.array(fieldValueInput).max(LIMITS.MAX_FIELD_VALUES).default([]),
    retired: z
      .array(z.string().regex(FIELD_VALUE_ID_RE))
      .max(LIMITS.MAX_RETIRED_VALUES)
      .default([]),
    unit: z.string().min(1).max(LIMITS.FIELD_UNIT_CHARS).optional(),
    facet: z.boolean().default(false),
    onCard: z.boolean().default(false),
    strict: z.boolean().default(false),
  })
  .superRefine((field, context) => {
    const isEnum = field.type === 'enum' || field.type === 'multi-enum';
    if (isEnum && field.values.length === 0) {
      context.addIssue({ code: 'custom', path: ['values'], message: 'an enum field needs values' });
    }
    if (!isEnum && field.values.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['values'],
        message: 'only enum fields have values',
      });
    }
    if (field.unit !== undefined && field.type !== 'number') {
      context.addIssue({
        code: 'custom',
        path: ['unit'],
        message: 'only number fields have a unit',
      });
    }
    const ids = field.values.map((value) => value.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: 'custom', path: ['values'], message: 'value ids must be unique' });
    }
    if (ids.some((id) => field.retired.includes(id))) {
      context.addIssue({
        code: 'custom',
        path: ['values'],
        message: 'a retired value id is never used again',
      });
    }
  });

export const FieldSchemaInputSchema = /* @__PURE__ */ z
  .object({
    fields: z.array(fieldInput).max(LIMITS.MAX_SCHEMA_FIELDS),
    createdAt: z.number().int().positive().optional(),
  })
  .superRefine((schema, context) => {
    const names = schema.fields.map((field) => foldName(field.name));
    if (new Set(names).size !== names.length) {
      context.addIssue({
        code: 'custom',
        path: ['fields'],
        message: 'field names must be unique, ignoring case',
      });
    }
  });

export type FieldSchemaInput = z.input<typeof FieldSchemaInputSchema>;

/** The schema's content JSON, in one canonical form (key order fixed). */
function schemaContent(fields: FieldDefinition[]): string {
  return JSON.stringify({
    v: FIELD_SCHEMA_VERSION,
    fields: fields.map((field) => ({
      name: field.name,
      label: field.label,
      type: field.type,
      ...(field.values.length > 0
        ? {
            values: field.values.map((value) => ({
              id: value.id,
              label: value.label,
              ...(value.aliases.length > 0 ? { aliases: value.aliases } : {}),
            })),
          }
        : {}),
      ...(field.retired.length > 0 ? { retired: field.retired } : {}),
      ...(field.unit === undefined ? {} : { unit: field.unit }),
      facet: field.facet,
      onCard: field.onCard,
      strict: field.strict,
      ...(field.degraded === true ? { degraded: true } : {}),
    })),
  });
}

/**
 * Build the store's field schema (30499). The caller signs it with the catalog key K the
 * store's config names; readers take it from no other key.
 */
export function buildFieldSchemaEvent(input: FieldSchemaInput): EventTemplate {
  const schema = FieldSchemaInputSchema.parse(input);
  const fields: FieldDefinition[] = schema.fields.map((field) => {
    const definition: FieldDefinition = {
      name: field.name,
      label: field.label,
      type: field.type,
      values: field.values,
      retired: field.retired,
      facet: field.facet,
      onCard: field.onCard,
      strict: field.strict,
    };
    if (field.unit !== undefined) {
      definition.unit = field.unit;
    }
    return definition;
  });
  const content = schemaContent(fields);
  if (new TextEncoder().encode(content).length > LIMITS.SCHEMA_BYTES) {
    throw new Error('The field schema is too large');
  }
  return {
    kind: KIND_FIELD_SCHEMA,
    created_at: schema.createdAt ?? nowSecs(),
    tags: [['d', FIELD_SCHEMA_D_TAG]],
    content,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFieldType(value: unknown): value is FieldType {
  return FIELD_TYPES.some((type) => type === value);
}

function stringOf(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function readValue(raw: unknown): FieldValueDefinition | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const record = raw;
  const id = typeof record.id === 'string' ? record.id : '';
  const label = stringOf(record.label, LIMITS.FIELD_LABEL_CHARS);
  if (!FIELD_VALUE_ID_RE.test(id) || RESERVED_FIELD_VALUE_IDS.includes(id) || !label) {
    return undefined;
  }
  const aliases = Array.isArray(record.aliases)
    ? record.aliases
        .map((alias) => stringOf(alias, LIMITS.FIELD_LABEL_CHARS))
        .filter((alias): alias is string => alias !== undefined)
        .slice(0, LIMITS.MAX_FIELD_ALIASES)
    : [];
  return { id, label, aliases };
}

/**
 * One field as a reader takes it, or `undefined` when it is unusable (dropped alone).
 * An unknown `type` reads as `text`, keeping `strict` (4.1), and is `degraded` whatever its
 * `strict`: a sticky strict name may make it strict again.
 */
function readField(raw: unknown): FieldDefinition | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const record = raw;
  const name = typeof record.name === 'string' ? record.name : '';
  const label = stringOf(record.label, LIMITS.FIELD_LABEL_CHARS);
  if (!isAttrName(name) || RESERVED_ATTRS.includes(name) || !label) {
    return undefined;
  }
  const strict = record.strict === true;
  const knownType = isFieldType(record.type);
  const type: FieldType = isFieldType(record.type) ? record.type : 'text';
  const retired = Array.isArray(record.retired)
    ? record.retired
        .filter((id): id is string => typeof id === 'string' && FIELD_VALUE_ID_RE.test(id))
        .slice(0, LIMITS.MAX_RETIRED_VALUES)
    : [];
  const field: FieldDefinition = {
    name,
    label,
    type,
    values: [],
    retired,
    facet: record.facet === true,
    onCard: record.onCard === true,
    strict,
  };
  if (!knownType || record.degraded === true) {
    field.degraded = true;
  }
  if (type === 'enum' || type === 'multi-enum') {
    const seen = new Set<string>();
    const values = Array.isArray(record.values)
      ? record.values.slice(0, LIMITS.MAX_FIELD_VALUES)
      : [];
    for (const rawValue of values) {
      const value = readValue(rawValue);
      if (value && !seen.has(value.id) && !retired.includes(value.id)) {
        seen.add(value.id);
        field.values.push(value);
      }
    }
    if (field.values.length === 0) {
      // An enum with no usable value cannot hold data; a strict one must stay strict.
      if (!strict) {
        return undefined;
      }
      field.type = 'text';
      field.degraded = true;
    }
  }
  if (type === 'number') {
    const unit = stringOf(record.unit, LIMITS.FIELD_UNIT_CHARS);
    if (unit !== undefined) {
      field.unit = unit;
    }
  }
  return field;
}

/**
 * Read a 30499 field schema, or `undefined` when the event as a whole is unusable (wrong
 * kind or `d`, not JSON, an unknown version, over the size cap). A single bad field is
 * dropped alone. The caller checked the signature and that the author is the store's
 * `catalogKey`; an unusable newest schema means "keep the last valid one", never "no schema".
 */
export function parseFieldSchema(
  event: Pick<NostrEvent, 'kind' | 'tags' | 'content'>,
): FieldSchema | undefined {
  if (event.kind !== KIND_FIELD_SCHEMA || tagValue(event.tags, 'd') !== FIELD_SCHEMA_D_TAG) {
    return undefined;
  }
  if (new TextEncoder().encode(event.content).length > LIMITS.SCHEMA_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.content);
  } catch {
    return undefined;
  }
  return readFieldSchemaJson(parsed);
}

/**
 * A field schema from its parsed JSON (`{ v, fields }`), field by field as `parseFieldSchema`
 * reads an event's content, without the event's byte cap: for a schema the Askr server
 * answers, whose effective form may outgrow the event it came from.
 */
export function readFieldSchemaJson(parsed: unknown): FieldSchema | undefined {
  if (!isRecord(parsed)) {
    return undefined;
  }
  const record = parsed;
  if (record.v !== FIELD_SCHEMA_VERSION || !Array.isArray(record.fields)) {
    return undefined;
  }
  const fields: FieldDefinition[] = [];
  const byFolded = new Map<string, FieldDefinition>();
  for (const rawField of record.fields.slice(0, LIMITS.MAX_SCHEMA_FIELDS)) {
    const field = readField(rawField);
    if (field === undefined) {
      continue;
    }
    const first = byFolded.get(foldName(field.name));
    if (first === undefined) {
      byFolded.set(foldName(field.name), field);
      fields.push(field);
      continue;
    }
    // A repeated name (in any case) is ambiguous: the first one stands. If any of them is strict
    // the field is strict, and unless every one is the same definition, it is degraded: every
    // value reads as unknown once the field is strict (now or by a sticky name).
    if (schemaContent([first]) !== schemaContent([field])) {
      first.degraded = true;
    }
    if (field.strict) {
      first.strict = true;
    }
  }
  return { fields };
}

/** The effective schema in its canonical JSON (what `schemaHash` hashes). */
export function canonicalFieldSchema(schema: FieldSchema): string {
  return schemaContent(schema.fields);
}

/**
 * The schema readers apply: `schema` plus every name ever declared strict for the store
 * (`stickyStrictNames`, 4.1). A sticky name the schema marks non-strict is strict again; a
 * sticky name the schema lacks becomes a strict `text` field labelled with its name, whose
 * values all read as unknown (`undefinedStrict`).
 */
export function effectiveFieldSchema(
  schema: FieldSchema | undefined,
  stickyStrictNames: readonly string[] = [],
): EffectiveFieldSchema {
  // Compared folded, as readers match names: a sticky "Allergens" makes "allergens" strict.
  const sticky = new Set(stickyStrictNames.map(foldName));
  const fields = (schema?.fields ?? []).map((field) =>
    sticky.has(foldName(field.name)) ? { ...field, strict: true } : field,
  );
  const known = new Set(fields.map((field) => foldName(field.name)));
  const undefinedStrict: string[] = [];
  for (const name of stickyStrictNames) {
    // One undefined field per folded name: case variants of a sticky name are the same field.
    if (!known.has(foldName(name))) {
      known.add(foldName(name));
      undefinedStrict.push(name);
    }
  }
  for (const name of undefinedStrict) {
    fields.push({
      name,
      label: name,
      type: 'text',
      values: [],
      retired: [],
      facet: false,
      onCard: false,
      strict: true,
    });
  }
  return { fields, undefinedStrict };
}

export interface EffectiveFieldSchema extends FieldSchema {
  /** Sticky strict names with no definition: shown, every value unknown (4.1, R9). */
  undefinedStrict: string[];
}

/** Where a field's data stands on one product (4.3). */
export type FieldState = 'values' | 'none' | 'unknown';

export interface FieldReading {
  name: string;
  label: string;
  type: FieldType;
  strict: boolean;
  state: FieldState;
  /** Value ids (enum types) or raw values (other types); empty unless `state` is `values`. */
  values: string[];
  /** Display labels of `values`, in order (ids mapped through the schema). */
  labels: string[];
  /**
   * The listed values are the whole truth: always for single-valued types and explicit none,
   * and for a multi-enum only when the merchant marked it `all-listed` (R1).
   */
  complete: boolean;
  unit?: string;
}

export interface SchemaView {
  /** Every schema field, in schema order. */
  fields: FieldReading[];
  /** Attrs outside the schema: the first `LIMITS.MAX_ATTRS`, as readers always had them. */
  freeAttrs: CatalogAttr[];
}

function isValidDate(value: string): boolean {
  const match = FIELD_DATE_RE.exec(value);
  if (!match) {
    return false;
  }
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.toISOString().slice(0, 10) === value;
}

function unknownReading(field: FieldDefinition): FieldReading {
  return {
    name: field.name,
    label: field.label,
    type: field.type,
    strict: field.strict,
    state: 'unknown',
    values: [],
    labels: [],
    complete: false,
    ...(field.unit === undefined ? {} : { unit: field.unit }),
  };
}

function readingOf(
  field: FieldDefinition,
  values: string[],
  labels: string[],
  complete: boolean,
): FieldReading {
  return {
    ...unknownReading(field),
    state: 'values',
    values,
    labels,
    complete,
  };
}

function noneReading(field: FieldDefinition): FieldReading {
  return { ...unknownReading(field), state: 'none', complete: true };
}

/** One field read from a product's raw values; strict fields fail to unknown on any doubt. */
function readFieldOn(
  field: FieldDefinition,
  rawValues: string[],
  dropped: boolean,
  undefinedStrict: boolean,
): FieldReading {
  const degraded = field.strict && field.degraded === true;
  if (undefinedStrict || degraded || rawValues.length === 0 || (dropped && field.strict)) {
    return unknownReading(field);
  }
  const unique = [...new Set(rawValues)];
  switch (field.type) {
    case 'multi-enum': {
      const hasNone = unique.includes(FIELD_VALUE_NONE);
      const allListed = unique.includes(FIELD_VALUE_ALL_LISTED);
      const ids = unique.filter((id) => !RESERVED_FIELD_VALUE_IDS.includes(id));
      const known = ids.filter((id) => field.values.some((value) => value.id === id));
      if (field.strict && known.length !== ids.length) {
        return unknownReading(field);
      }
      if (hasNone) {
        return ids.length === 0 && !allListed ? noneReading(field) : unknownReading(field);
      }
      if (known.length === 0) {
        return unknownReading(field);
      }
      return readingOf(field, known, labelsOf(field, known), allListed);
    }
    case 'enum': {
      if (unique.length === 1 && unique[0] === FIELD_VALUE_NONE) {
        return noneReading(field);
      }
      const known = unique.filter((id) => field.values.some((value) => value.id === id));
      if (field.strict && (unique.length !== 1 || known.length !== 1)) {
        return unknownReading(field);
      }
      const [first] = known;
      return first === undefined
        ? unknownReading(field)
        : readingOf(field, [first], labelsOf(field, [first]), true);
    }
    case 'bool':
    case 'number':
    case 'date': {
      const valid = unique.filter((value) => isValidScalar(field.type, value));
      if (field.strict && (unique.length !== 1 || valid.length !== 1)) {
        return unknownReading(field);
      }
      const [first] = valid;
      return first === undefined ? unknownReading(field) : readingOf(field, [first], [first], true);
    }
    case 'text':
      // A reserved id in strict text is no text anyone typed: `none` or `all-listed` meant for
      // an enum the field no longer is.
      if (field.strict && unique.some((value) => RESERVED_FIELD_VALUE_IDS.includes(value))) {
        return unknownReading(field);
      }
      return readingOf(field, unique, unique, true);
  }
}

function isValidScalar(type: FieldType, value: string): boolean {
  if (type === 'bool') {
    return BOOL_VALUES.includes(value);
  }
  if (type === 'number') {
    return FIELD_NUMBER_RE.test(value);
  }
  return isValidDate(value);
}

function labelsOf(field: FieldDefinition, ids: string[]): string[] {
  return ids.map((id) => field.values.find((value) => value.id === id)?.label ?? id);
}

/**
 * A product's attrs read through the store's effective schema (4.2). Reads `rawAttrs`, so a
 * strict value past the 30th attr is never lost; any doubt about a strict field (a dropped
 * tag, an invalid value, `none` with values, a sticky name with no definition) reads as
 * unknown. With no schema it returns today's view: no fields, the first 30 attrs.
 */
export function applySchema(
  item: Pick<CatalogItem, 'rawAttrs' | 'droppedAttrNames'>,
  schema: EffectiveFieldSchema | undefined,
): SchemaView {
  const fields = schema?.fields ?? [];
  const fieldNames = new Set(fields.map((field) => foldName(field.name)));
  const undefinedStrict = new Set(schema?.undefinedStrict ?? []);
  const dropped = new Set(item.droppedAttrNames);
  const readings = fields.map((field) =>
    readFieldOn(
      field,
      item.rawAttrs.filter((attr) => attr.name === field.name).map((attr) => attr.value),
      dropped.has(field.name),
      undefinedStrict.has(field.name),
    ),
  );
  // A free attr whose name is a field's in another case would sit beside the field and contradict
  // it ("Allergens: none" next to "allergens: ?"): it is left out.
  const freeAttrs = item.rawAttrs
    .filter((attr) => !fieldNames.has(foldName(attr.name)))
    .slice(0, LIMITS.MAX_ATTRS);
  return { fields: readings, freeAttrs };
}

export interface FieldFilter {
  /** Has at least one of these ids (enum types). */
  any?: string[];
  /** Has none of these ids (enum types). */
  none?: string[];
  /** Number bounds, decimal strings. */
  min?: string;
  max?: string;
  /** Date bounds, `YYYY-MM-DD`. */
  from?: string;
  to?: string;
  is?: 'yes' | 'no';
}

/**
 * Whether one product's field passes a filter (4.4): `match`, `unconfirmed` (a strict
 * field whose data cannot confirm it: unknown, or a partial list for a `none` filter), or
 * `fail`. A non-strict field with no data simply fails.
 */
export function matchFieldFilter(
  reading: FieldReading,
  filter: FieldFilter,
): 'match' | 'unconfirmed' | 'fail' {
  const unsure = reading.strict ? 'unconfirmed' : 'fail';
  if (reading.state === 'unknown') {
    return unsure;
  }
  const has = (ids: string[]) => ids.some((id) => reading.values.includes(id));
  if (filter.any !== undefined && filter.any.length > 0) {
    if (reading.state === 'none') {
      return 'fail';
    }
    if (!has(filter.any)) {
      // A partial strict list may still hold the value.
      return reading.complete ? 'fail' : unsure;
    }
  }
  if (filter.none !== undefined && filter.none.length > 0 && reading.state === 'values') {
    if (has(filter.none)) {
      return 'fail';
    }
    if (!reading.complete) {
      return unsure;
    }
  }
  const [value] = reading.values;
  if (filter.is !== undefined && (reading.state !== 'values' || value !== filter.is)) {
    return 'fail';
  }
  if (filter.min !== undefined || filter.max !== undefined) {
    if (reading.state !== 'values' || value === undefined || !FIELD_NUMBER_RE.test(value)) {
      return 'fail';
    }
    if (!withinDecimal(value, filter.min, filter.max)) {
      return 'fail';
    }
  }
  if (filter.from !== undefined || filter.to !== undefined) {
    if (reading.state !== 'values' || value === undefined) {
      return 'fail';
    }
    if (
      (filter.from !== undefined && value < filter.from) ||
      (filter.to !== undefined && value > filter.to)
    ) {
      return 'fail';
    }
  }
  return 'match';
}

function withinDecimal(value: string, min: string | undefined, max: string | undefined): boolean {
  const amount = new Decimal(value);
  if (min !== undefined && FIELD_NUMBER_RE.test(min) && amount.lessThan(new Decimal(min))) {
    return false;
  }
  if (max !== undefined && FIELD_NUMBER_RE.test(max) && amount.greaterThan(new Decimal(max))) {
    return false;
  }
  return true;
}

/**
 * Why a writer's attrs would not read back as stated under `schema` (4.2): a value outside an
 * enum, two values for a one-value field, `none` beside values, an invalid number, date or
 * yes/no, or any value for a strict name with no definition. Empty when every field reads as
 * given. A writer refuses to publish on any problem, so a strict field never turns unknown by a
 * typo; names outside the schema are free attrs and are not checked here.
 */
export function attrProblems(
  schema: EffectiveFieldSchema | FieldSchema,
  attrs: readonly CatalogAttr[],
): string[] {
  const undefinedStrict = new Set('undefinedStrict' in schema ? schema.undefinedStrict : []);
  const problems: string[] = [];
  const byFolded = new Map<string, FieldDefinition>();
  for (const field of schema.fields) {
    if (!byFolded.has(foldName(field.name))) {
      byFolded.set(foldName(field.name), field);
    }
  }
  const shadows = new Set<string>();
  for (const attr of attrs) {
    const field = byFolded.get(foldName(attr.name));
    if (field !== undefined && field.name !== attr.name && !shadows.has(attr.name)) {
      shadows.add(attr.name);
      problems.push(
        `"${attr.name}" is the field ${field.label} (${field.name}) in another case: use "${field.name}"`,
      );
    }
  }
  for (const field of schema.fields) {
    const values = [
      ...new Set(attrs.filter((attr) => attr.name === field.name).map((attr) => attr.value)),
    ];
    if (values.length === 0) {
      continue;
    }
    const where = `${field.label} (${field.name})`;
    if (undefinedStrict.has(field.name)) {
      problems.push(
        `${where} is strict but has no definition: define it in the field schema or unstrict it`,
      );
      continue;
    }
    if (field.strict && field.degraded === true) {
      problems.push(
        `${where} is strict but its definition cannot be read: publish the field schema again`,
      );
      continue;
    }
    const known = (id: string) => field.values.some((value) => value.id === id);
    const allowed = field.values.map((value) => value.id).join(', ');
    switch (field.type) {
      case 'multi-enum': {
        const ids = values.filter((value) => !RESERVED_FIELD_VALUE_IDS.includes(value));
        for (const id of ids.filter((value) => !known(value))) {
          problems.push(`${where}: "${id}" is not one of ${allowed}`);
        }
        if (values.includes(FIELD_VALUE_NONE) && values.length > 1) {
          problems.push(`${where}: "${FIELD_VALUE_NONE}" stands alone`);
        }
        if (values.includes(FIELD_VALUE_ALL_LISTED) && ids.length === 0) {
          problems.push(`${where}: "${FIELD_VALUE_ALL_LISTED}" needs at least one value`);
        }
        break;
      }
      case 'enum': {
        if (values.length > 1) {
          problems.push(`${where} takes one value, not ${values.join(', ')}`);
        } else if (values[0] !== FIELD_VALUE_NONE && !known(values[0] ?? '')) {
          problems.push(`${where}: "${values[0] ?? ''}" is not one of ${allowed}`);
        }
        break;
      }
      case 'bool':
      case 'number':
      case 'date': {
        const expected = { bool: 'yes or no', number: 'a plain number', date: 'YYYY-MM-DD' }[
          field.type
        ];
        if (values.length > 1) {
          problems.push(`${where} takes one value, not ${values.join(', ')}`);
        } else if (!isValidScalar(field.type, values[0] ?? '')) {
          problems.push(`${where}: "${values[0] ?? ''}" is not ${expected}`);
        }
        break;
      }
      case 'text':
        break;
    }
  }
  return problems;
}

/**
 * Strict fields of `schema` that lost tags on the listing (`droppedAttrNames`: past the 90th tag,
 * empty or over length) and that a read-modify-write writer would republish without rewriting
 * (R2). Copying `rawAttrs` back would drop the lost tags for good and turn the field from unknown
 * into a list that reads as stated, maybe complete: the writer refuses instead, and the merchant
 * sets the field again.
 */
export function lostStrictFields(
  item: Pick<CatalogItem, 'droppedAttrNames'>,
  schema: FieldSchema,
  rewritten: ReadonlySet<string>,
): string[] {
  const strict = new Set(schema.fields.filter((field) => field.strict).map((field) => field.name));
  return item.droppedAttrNames.filter((name) => strict.has(name) && !rewritten.has(name));
}

/** A writer would republish a strict field part of whose tags the listing lost (R2). */
export class LostStrictFieldError extends Error {
  constructor(readonly names: string[]) {
    super(
      `The listing lost part of the strict field${names.length === 1 ? '' : 's'} ${names.join(', ')}: the merchant must set ${names.length === 1 ? 'it' : 'them'} again`,
    );
    this.name = 'LostStrictFieldError';
  }
}
