import {
  type CatalogItemInput,
  CatalogItemInputSchema,
  RESERVED_ATTRS,
  VISIBILITIES,
  type FieldDefinition,
} from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../lib/errors';
import { HELP } from '../lib/help';
import {
  type VariantInput,
  listingPriceOf,
  renamedValue,
  variantProblems,
  withMissingCombinations,
} from '../lib/variants';
import { type AttrRow, AttrsEditor } from './AttrsEditor';
import { ImageUpload } from './ImageUpload';
import { Notice } from './Notice';
import { type OptionRow, OptionsEditor } from './OptionsEditor';
import { SelectField } from './SelectField';
import {
  NOT_SPECIFIED,
  type StrictChoice,
  StrictFieldsEditor,
  choiceOf,
  strictListFields,
  valuesOfChoice,
} from './StrictFieldsEditor';
import { TextAreaField } from './TextAreaField';
import { TextField } from './TextField';
import { VariantsTable } from './VariantsTable';

interface Props {
  /** The product being edited, or undefined for a new one. */
  initial: CatalogItemInput | undefined;
  /** A new product's fields as last sent, when its editor opens again after a tab switch. */
  draft?: CatalogItemInput;
  currency: string;
  /** `d`s already in the catalog: a new product needs its own. */
  takenIds: readonly string[];
  /** Publishes the product; the editor stays locked until what it returns settles. */
  onSave: (item: CatalogItemInput) => void | Promise<void>;
  onCancel: () => void;
  /** The save on its way: fields stay locked, Cancel only while nothing is in flight. */
  status?: { text: string; cancellable: boolean };
  /** Why the last save did not go through: every field is kept, Save retries. */
  failure?: { message: string; issues: readonly string[] };
  /** A plain line under the fields, such as a save taken back before it was sent. */
  note?: string;
  /** The store's fields (4.1): strict list fields get their own controls. */
  schemaFields?: readonly FieldDefinition[];
  /** Upload a photo to the store's media (5.6); absent: image URLs only. */
  uploadImage?: (bytes: Uint8Array) => Promise<string>;
}

const VISIBILITY_OPTIONS = VISIBILITIES.map((visibility) => ({
  value: visibility,
  label: visibility.replace('-', ' '),
}));

const FREQUENCY_OPTIONS = [
  { value: '', label: 'One-time price' },
  { value: 'hour', label: 'Per hour' },
  { value: 'day', label: 'Per day' },
  { value: 'week', label: 'Per week' },
  { value: 'month', label: 'Per month' },
  { value: 'year', label: 'Per year' },
];

/** `kitchen, gifts` as topics: trimmed, empty ones dropped. */
function topicsOfText(text: string): string[] {
  return text
    .split(',')
    .map((topic) => topic.trim())
    .filter((topic) => topic !== '');
}

function optionRowsOf(item: CatalogItemInput | undefined): OptionRow[] {
  return (item?.options ?? []).map((option, index) => ({
    key: `row-${index}`,
    name: option.name,
    text: option.values.join(', '),
    values: option.values,
  }));
}

/** The options as typed, one per row, in row order (the order of every variant's values). */
function optionsOf(rows: readonly OptionRow[]) {
  return rows.map((row) => ({ name: row.name.trim(), values: row.values }));
}

/** The values of `name`, in order. */
function valuesNamed(attrs: readonly { name: string; value: string }[], name: string): string[] {
  return attrs.filter((attr) => attr.name === name).map((attr) => attr.value);
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => right[index] === value);
}

/** The same values however ordered, each as many times. */
function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return sameList([...left].sort(), [...right].sort());
}

/**
 * One product's fields, attributes, options and variants. Its connector source
 * id and anything else the form does not show are kept as they are.
 */
export function ProductEditor({
  initial,
  draft,
  currency,
  takenIds,
  onSave,
  onCancel,
  status,
  failure,
  note,
  schemaFields,
  uploadImage,
}: Props) {
  const filled = initial ?? draft;
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // The editor opens above the list: bring it into view from a row far down, and move focus to
  // it, so a keyboard user is not left on the row below.
  useEffect(() => {
    const still =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.current?.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
    heading.current?.focus({ preventScroll: true });
  }, []);
  const [d, setD] = useState(filled?.d ?? '');
  const [title, setTitle] = useState(filled?.title ?? '');
  const [price, setPrice] = useState(filled?.price.amount ?? '');
  const [priceCurrency, setPriceCurrency] = useState(filled?.price.currency ?? currency);
  const [frequency, setFrequency] = useState<string>(filled?.price.frequency ?? '');
  const [summary, setSummary] = useState(filled?.summary ?? '');
  const [description, setDescription] = useState(filled?.description ?? '');
  const [url, setUrl] = useState(filled?.url ?? '');
  const [images, setImages] = useState((filled?.images ?? []).join('\n'));
  const [topicsText, setTopicsText] = useState((filled?.topics ?? []).join(', '));
  // Read from the text only once it is edited, so a topic with a comma stays whole.
  const [topics, setTopics] = useState<string[]>(filled?.topics ?? []);
  const [sku, setSku] = useState(filled?.sku ?? '');
  const [visibility, setVisibility] = useState<string>(filled?.visibility ?? 'on-sale');
  const strictFields = strictListFields(schemaFields ?? []);
  const strictNames = new Set(strictFields.map((field) => field.name));
  const [attrs, setAttrs] = useState<AttrRow[]>(
    (filled?.attrs ?? [])
      .filter((attr) => !strictNames.has(attr.name))
      .map((attr) => ({ name: attr.name, value: attr.value })),
  );
  const [strictChoices, setStrictChoices] = useState<Record<string, StrictChoice>>(() =>
    Object.fromEntries(
      strictFields.map((field) => [
        field.name,
        choiceOf(
          field,
          valuesNamed([...(filled?.attrs ?? []), ...(filled?.preservedAttrs ?? [])], field.name),
        ),
      ]),
    ),
  );
  /** Strict fields the merchant changed here: the rest are written back exactly as they were. */
  const [touchedStrict, setTouchedStrict] = useState<ReadonlySet<string>>(() => new Set());
  const [optionRows, setOptionRows] = useState<OptionRow[]>(optionRowsOf(filled));
  const [rowsMade, setRowsMade] = useState(filled?.options?.length ?? 0);
  // Every variant's values follow the option rows, in row order.
  const [variants, setVariants] = useState<VariantInput[]>(filled?.variants ?? []);
  // Ids the product's variants have had in this edit: a new variant never gets one, so an id
  // never moves to another choice while the product is edited.
  const [usedIds, setUsedIds] = useState<ReadonlySet<string>>(
    () => new Set((filled?.variants ?? []).map((variant) => variant.id)),
  );
  const [variantNotice, setVariantNotice] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const locked = saving || status !== undefined;

  const listingPrice = listingPriceOf(variants);
  // The last listing price the variants made, for when a price being typed is not a number.
  const [lastListingPrice, setLastListingPrice] = useState(listingPrice);

  const changeVariants = (next: VariantInput[]) => {
    const shown = listingPrice ?? lastListingPrice;
    if (next.length === 0 && shown !== undefined) {
      // The product goes back to one price: start from the last one it showed.
      setPrice(shown);
    }
    const nextListing = listingPriceOf(next);
    if (nextListing !== undefined) {
      setLastListingPrice(nextListing);
    }
    setVariants(next);
    setVariantNotice('');
  };

  /** Ids for new variants: numbers no variant of this edit has had. */
  const idMaker = () => {
    const taken = new Set([...usedIds, ...variants.map((variant) => variant.id)]);
    let next = 1;
    const made: string[] = [];
    const freshId = () => {
      while (taken.has(String(next))) {
        next += 1;
      }
      taken.add(String(next));
      made.push(String(next));
      return String(next);
    };
    const keep = () => setUsedIds(new Set([...usedIds, ...made]));
    return { freshId, keep };
  };

  // Editing the options never makes or drops a variant: a removed row takes its value out of
  // every variant and a new row asks each variant to pick one.
  const changeOptions = (rows: OptionRow[]) => {
    let made = rowsMade;
    const keyed = rows.map((row) => {
      if (row.key !== '') {
        return row;
      }
      made += 1;
      return { ...row, key: `row-${made}` };
    });
    setRowsMade(made);
    setVariants(
      variants.map((variant) => ({
        ...variant,
        values: keyed.map((row) => {
          const earlier = optionRows.findIndex((candidate) => candidate.key === row.key);
          return earlier === -1 ? '' : (variant.values[earlier] ?? '');
        }),
      })),
    );
    setOptionRows(keyed);
  };

  // A values field left with one value replaced by another (the same values otherwise, in
  // place): that value is renamed in the variants too. Judged against the field as it was
  // entered, so typing a new value in the middle of the list renames nothing.
  const valuesDone = (key: string, before: readonly string[], after: readonly string[]) => {
    const rename = renamedValue(before, after);
    const index = optionRows.findIndex((row) => row.key === key);
    if (rename === undefined || index === -1) {
      return;
    }
    setVariants(
      variants.map((variant) => ({
        ...variant,
        values: variant.values.map((value, valueIndex) =>
          valueIndex === index && value === rename.from ? rename.to : value,
        ),
      })),
    );
  };

  const addVariant = () => {
    const ids = idMaker();
    changeVariants([
      ...variants,
      {
        id: ids.freshId(),
        price: listingPrice ?? price.trim(),
        available: true,
        values: optionRows.map(() => ''),
      },
    ]);
    ids.keep();
  };

  const addMissing = () => {
    const ids = idMaker();
    const next = withMissingCombinations(
      optionsOf(optionRows),
      variants,
      listingPrice ?? price.trim(),
      ids.freshId,
    );
    if (!next.ok) {
      setVariantNotice(next.reason);
      return;
    }
    changeVariants(next.variants);
    ids.keep();
  };

  /** The listing price with variants; an untouched equal amount keeps its spelling (`20.0`). */
  const variantListingAmount = () => {
    const initialAmount = initial?.price.amount;
    if (
      listingPrice !== undefined &&
      initialAmount !== undefined &&
      /^\d+(\.\d+)?$/u.test(initialAmount) &&
      new Decimal(initialAmount).equals(listingPrice)
    ) {
      return initialAmount;
    }
    return listingPrice ?? '';
  };

  const save = async () => {
    const id = d.trim();
    if (initial === undefined && takenIds.includes(id)) {
      setErrors([`ID: another product already uses "${id}".`]);
      return;
    }
    const typed = optionsOf(optionRows);
    const optionProblems = typed.flatMap((option, index) => {
      if (option.name === '' || option.values.length === 0) {
        return [`Option ${index + 1} needs a name and at least one value, or remove it.`];
      }
      const earlier = typed.findIndex((other) => other.name === option.name);
      return earlier < index
        ? [`Option ${index + 1}: option ${earlier + 1} is already called ${option.name}.`]
        : [];
    });
    const attrProblems = attrs.flatMap((attr, index) => {
      const attrName = attr.name.trim();
      if (attrName === '' && attr.value.trim() !== '') {
        return [`Attribute ${index + 1} needs a name.`];
      }
      if (attrName !== '' && attr.value.trim() === '') {
        return [`Attribute ${index + 1} (${attrName}) needs a value.`];
      }
      if (attrName === 'sku') {
        return [`Attribute ${index + 1}: use the SKU field for the SKU.`];
      }
      if (strictNames.has(attrName)) {
        return [`Attribute ${index + 1}: set ${attrName} with its safety data boxes above.`];
      }
      return RESERVED_ATTRS.includes(attrName)
        ? [`Attribute ${index + 1}: ${attrName} is kept for connectors, pick another name.`]
        : [];
    });
    const problems = [
      ...optionProblems,
      ...attrProblems,
      ...variantProblems(typed, variants, initial?.variants),
    ];
    if (problems.length > 0) {
      setErrors(problems);
      return;
    }
    // Each name is judged on its own (R2): one whose values the editor leaves as they were is
    // written back exactly, its tags past the 30th included; one the merchant changed is written
    // as edited, and its tags past the 30th go with the old values.
    const shownAttrs = filled?.attrs ?? [];
    const preservedBefore = initial?.preservedAttrs ?? [];
    const freeRows = attrs
      .map((attr) => ({ name: attr.name.trim(), value: attr.value.trim() }))
      .filter((attr) => attr.name !== '' || attr.value !== '');
    const freeNames = new Set(
      [...freeRows, ...shownAttrs]
        .map((attr) => attr.name)
        .filter((name) => !strictNames.has(name)),
    );
    const changedNames = new Set(
      [...freeNames].filter(
        (name) => !sameList(valuesNamed(freeRows, name), valuesNamed(shownAttrs, name)),
      ),
    );
    const strictWrites = strictFields.flatMap((field) => {
      const before = valuesNamed([...shownAttrs, ...preservedBefore], field.name);
      const after = valuesOfChoice(strictChoices[field.name] ?? NOT_SPECIFIED);
      if (!touchedStrict.has(field.name) || sameValues(after, before)) {
        return valuesNamed(shownAttrs, field.name).map((value) => ({ name: field.name, value }));
      }
      changedNames.add(field.name);
      return after.map((value) => ({ name: field.name, value }));
    });
    const editedAttrs =
      changedNames.size === 0
        ? shownAttrs.map((attr) => ({ name: attr.name, value: attr.value }))
        : [...freeRows, ...strictWrites];
    const candidate: Record<string, unknown> = {
      ...initial,
      d: id,
      title: title.trim(),
      price: {
        ...initial?.price,
        // With variants the listing carries the lowest in-stock variant price (2.1).
        amount: variants.length > 0 ? variantListingAmount() : price.trim(),
        currency: priceCurrency.trim().toUpperCase(),
        frequency: frequency === '' ? undefined : frequency,
      },
      description,
      images: images
        .split(/\s+/u)
        .map((image) => image.trim())
        .filter((image) => image !== ''),
      topics,
      attrs: editedAttrs,
      ...(schemaFields === undefined || schemaFields.length === 0
        ? {}
        : { fieldNames: schemaFields.map((field) => field.name) }),
      options: typed,
      variants,
      visibility,
    };
    const preserved = preservedBefore.filter((attr) => !changedNames.has(attr.name));
    candidate.preservedAttrs = preserved.length > 0 ? preserved : undefined;
    candidate.preservedSource = preserved.length > 0 ? initial?.preservedSource : undefined;
    // A connector's "from" price stood for variants it could not list; edited variants say it themselves.
    if (JSON.stringify(variants) !== JSON.stringify(initial?.variants ?? [])) {
      candidate.priceFrom = undefined;
    }
    candidate.summary = summary.trim() === '' ? undefined : summary.trim();
    candidate.url = url.trim() === '' ? undefined : url.trim();
    candidate.sku = sku.trim() === '' ? undefined : sku.trim();
    const checked = CatalogItemInputSchema.safeParse(candidate);
    if (!checked.success) {
      setErrors(
        checked.error.issues.map(
          (issue) => `${issue.path.join('.') || 'product'}: ${issue.message}`,
        ),
      );
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      await onSave(checked.data);
    } catch (thrown) {
      setErrors([errorMessage(thrown)]);
    } finally {
      setSaving(false);
    }
  };

  const shownErrors =
    failure === undefined ? errors : [...errors, failure.message, ...failure.issues];

  return (
    <div ref={root} className="card flex scroll-mt-24 flex-col gap-16 p-24">
      <h2 ref={heading} tabIndex={-1} className="text-16 font-semibold outline-none">
        {initial === undefined ? 'New product' : `Edit ${initial.title}`}
      </h2>
      <fieldset disabled={locked} className="contents">
        <TextField
          id="product-d"
          info={HELP.productId}
          label="ID"
          value={d}
          readOnly={initial !== undefined}
          hint={
            initial === undefined
              ? 'Your SKU or another short ID: letters, digits, . _ : -'
              : 'The ID cannot change.'
          }
          onChange={(value) => {
            if (initial === undefined) {
              setD(value);
            }
          }}
        />
        <TextField
          id="product-title"
          info={HELP.productTitle}
          label="Title"
          value={title}
          onChange={setTitle}
        />
        <div className="grid gap-12 sm:grid-cols-3">
          {variants.length > 0 ? (
            <TextField
              id="product-price"
              info={HELP.productPrice}
              label="Price"
              value={listingPrice ?? ''}
              readOnly
              hint="The lowest in-stock variant price, from the variants below."
              onChange={() => undefined}
            />
          ) : (
            <TextField
              id="product-price"
              info={HELP.productPrice}
              label="Price"
              value={price}
              placeholder="19.90"
              onChange={setPrice}
            />
          )}
          <TextField
            id="product-currency"
            info={HELP.productCurrency}
            label="Currency"
            value={priceCurrency}
            onChange={setPriceCurrency}
          />
          <SelectField
            id="product-frequency"
            info={HELP.productBilling}
            label="Billing"
            value={frequency}
            options={FREQUENCY_OPTIONS}
            hint="Per month and the like for a subscription."
            onChange={setFrequency}
          />
        </div>
        <TextField
          id="product-summary"
          info={HELP.productSummary}
          label="Summary (optional)"
          value={summary}
          onChange={setSummary}
        />
        <TextAreaField
          id="product-description"
          info={HELP.productDescription}
          label="Description"
          value={description}
          rows={4}
          onChange={setDescription}
        />
        <TextField
          id="product-url"
          info={HELP.productPage}
          label="Product page (optional)"
          value={url}
          placeholder="https://..."
          onChange={setUrl}
        />
        <TextAreaField
          id="product-images"
          info={HELP.productImages}
          label="Image URLs (one per line)"
          value={images}
          onChange={setImages}
        />
        {uploadImage === undefined ? null : (
          <ImageUpload
            upload={uploadImage}
            onUploaded={(url) =>
              setImages((current) => (current.trim() === '' ? url : `${current.trim()}\n${url}`))
            }
          />
        )}
        <div className="grid gap-12 sm:grid-cols-2">
          <TextField
            id="product-topics"
            info={HELP.productTopics}
            label="Topics (optional)"
            value={topicsText}
            placeholder="tents, camping"
            hint="Words shoppers search by, separated by commas."
            onChange={(text) => {
              setTopicsText(text);
              setTopics(topicsOfText(text));
            }}
          />
          <TextField
            id="product-sku"
            info={HELP.productSku}
            label="SKU (optional)"
            value={sku}
            onChange={setSku}
          />
        </div>
        <StrictFieldsEditor
          fields={strictFields}
          choices={strictChoices}
          onChange={(name, choice) => {
            setStrictChoices((current) => ({ ...current, [name]: choice }));
            setTouchedStrict((current) => new Set([...current, name]));
          }}
        />
        <AttrsEditor rows={attrs} onChange={setAttrs} />
        <OptionsEditor rows={optionRows} onChange={changeOptions} onValuesDone={valuesDone} />
        {optionRows.length === 0 && variants.length === 0 ? null : (
          <VariantsTable
            options={optionsOf(optionRows)}
            variants={variants}
            onChange={changeVariants}
            onAdd={addVariant}
            onAddMissing={addMissing}
          />
        )}
        {variantNotice === '' ? null : <Notice tone="error">{variantNotice}</Notice>}
        <SelectField
          id="product-visibility"
          info={HELP.productAvailability}
          label="Availability"
          value={visibility}
          options={VISIBILITY_OPTIONS}
          onChange={setVisibility}
        />
      </fieldset>
      {shownErrors.length === 0 ? null : (
        <Notice tone="error">
          <ul>
            {shownErrors.map((message, index) => (
              <li key={`${index}-${message}`}>{message}</li>
            ))}
          </ul>
        </Notice>
      )}
      {status === undefined && note === undefined ? null : (
        <p className="text-14 text-text-2" role="status">
          {status?.text ?? note}
        </p>
      )}
      <div className="border-line -mx-24 -mb-24 flex justify-end gap-8 border-t px-24 py-14">
        <button
          type="button"
          className="btn"
          disabled={status !== undefined && !status.cancellable}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={locked}
          onClick={() => void save()}
        >
          {locked ? 'Saving...' : 'Save'}
        </button>
      </div>
    </div>
  );
}
