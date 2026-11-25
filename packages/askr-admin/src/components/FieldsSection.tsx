import {
  FIELD_TYPES,
  type FieldDefinition,
  type FieldSchemaInput,
  FieldSchemaInputSchema,
  type FieldType,
  type StoreConfig,
} from '@elisym/askr';
import { useCallback, useEffect, useState } from 'react';
import { errorMessage } from '../lib/errors';
import type { SchemaView, StorefrontApi } from '../lib/storefront';
import { Notice } from './Notice';
import { Section } from './Section';

interface Props {
  storefront: StorefrontApi;
  config: StoreConfig | undefined;
}

interface ValueDraft {
  id: string;
  label: string;
  /** Comma separated. */
  aliases: string;
}

interface FieldDraft {
  name: string;
  label: string;
  type: FieldType;
  strict: boolean;
  onCard: boolean;
  facet: boolean;
  unit: string;
  values: ValueDraft[];
  retired: string[];
}

const TYPE_LABELS: Readonly<Record<FieldType, string>> = {
  text: 'Text',
  enum: 'One of a list',
  'multi-enum': 'Several of a list',
  number: 'Number',
  bool: 'Yes or no',
  date: 'Date',
};

const isListType = (type: FieldType) => type === 'enum' || type === 'multi-enum';

function draftOf(field: FieldDefinition): FieldDraft {
  return {
    name: field.name,
    label: field.label,
    type: field.type,
    strict: field.strict,
    onCard: field.onCard,
    facet: field.facet,
    unit: field.unit ?? '',
    values: field.values.map((value) => ({
      id: value.id,
      label: value.label,
      aliases: value.aliases.join(', '),
    })),
    retired: field.retired,
  };
}

/** The schema the server takes (4.1), from the drafts; values removed since loading are retired. */
function inputOf(
  drafts: readonly FieldDraft[],
  loaded: readonly FieldDefinition[],
): FieldSchemaInput {
  return {
    fields: drafts.map((draft) => {
      const before = loaded.find((field) => field.name === draft.name);
      const kept = new Set(draft.values.map((value) => value.id));
      const removed = (before?.values ?? []).map((value) => value.id).filter((id) => !kept.has(id));
      const list = isListType(draft.type);
      return {
        name: draft.name.trim(),
        label: draft.label.trim(),
        type: draft.type,
        strict: draft.strict,
        onCard: draft.onCard,
        facet: draft.facet,
        retired: [...new Set([...draft.retired, ...removed])],
        ...(draft.type === 'number' && draft.unit.trim() !== '' ? { unit: draft.unit.trim() } : {}),
        values: list
          ? draft.values.map((value) => ({
              id: value.id.trim(),
              label: value.label.trim(),
              aliases: value.aliases
                .split(',')
                .map((alias) => alias.trim())
                .filter((alias) => alias !== ''),
            }))
          : [],
      };
    }),
  };
}

/**
 * The store's fields (4.1, 4.5): what each product may say (allergens, size, area...), which
 * of them are safety data (strict: never guessed, "not specified" when missing), shown on
 * cards, or filters. Published, signed by the server, for stores whose products are kept here
 * or synced by a connector.
 */
export function FieldsSection({ storefront, config }: Props) {
  const [loaded, setLoaded] = useState<SchemaView>();
  const [drafts, setDrafts] = useState<FieldDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: 'error' | 'success'; text: string }>();

  const load = useCallback(async () => {
    try {
      const view = await storefront.schema();
      setLoaded(view);
      setDrafts(
        view.schema.fields
          .filter((field) => !view.undefinedStrict.includes(field.name))
          .map(draftOf),
      );
    } catch (failure) {
      setStatus({ tone: 'error', text: errorMessage(failure) });
    }
  }, [storefront]);
  useEffect(() => {
    void load();
  }, [load]);

  if (config?.source.kind === 'catalog') {
    return (
      <Section title="Fields">
        <Notice tone="info">
          Your products are signed with your own catalog key, so your fields are too: publish them
          with the MCP tool askr_set_fields from the agent that holds the key, or the SDK's
          setFieldSchema.
        </Notice>
      </Section>
    );
  }

  const change = (index: number, patch: Partial<FieldDraft>) =>
    setDrafts((current) =>
      current.map((draft, position) => (position === index ? { ...draft, ...patch } : draft)),
    );
  const move = (index: number, by: -1 | 1) =>
    setDrafts((current) => {
      const next = [...current];
      const [moved] = next.splice(index, 1);
      if (moved !== undefined) {
        next.splice(index + by, 0, moved);
      }
      return next;
    });

  const save = async () => {
    const fields = loaded?.schema.fields ?? [];
    const input = inputOf(drafts, fields);
    const checked = FieldSchemaInputSchema.safeParse(input);
    if (!checked.success) {
      const [issue] = checked.error.issues;
      setStatus({ tone: 'error', text: `Fields: ${issue?.message ?? 'not valid'}` });
      return;
    }
    // A strict field removed, or made plain, on purpose stops being strict (4.5).
    const strictNow = new Set(drafts.filter((draft) => draft.strict).map((draft) => draft.name));
    const unstrict = fields
      .filter((field) => field.strict && !loaded?.undefinedStrict.includes(field.name))
      .map((field) => field.name)
      .filter((name) => !strictNow.has(name));
    setBusy(true);
    setStatus(undefined);
    try {
      await storefront.publishSchema(input, unstrict);
      setStatus({ tone: 'success', text: 'Fields published. Products update in a minute.' });
      await load();
    } catch (failure) {
      setStatus({ tone: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(false);
    }
  };

  const unstrictOrphan = async (name: string) => {
    setBusy(true);
    try {
      await storefront.unstrict([name]);
      await load();
    } catch (failure) {
      setStatus({ tone: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Fields"
      description="What your products can say, like allergens, size or area. Strict fields are safety data: the assistant never guesses them, and shows “not specified” when a product does not say."
    >
      {loaded === undefined || loaded.undefinedStrict.length === 0 ? null : (
        <Notice tone="warn">
          {loaded.undefinedStrict.length} strict field
          {loaded.undefinedStrict.length === 1 ? ' has' : 's have'} no definition, so every value
          reads as not specified:{' '}
          {loaded.undefinedStrict.map((name) => (
            <button
              key={name}
              type="button"
              className="btn ml-4"
              disabled={busy}
              onClick={() => void unstrictOrphan(name)}
            >
              Stop treating {name} as strict
            </button>
          ))}
        </Notice>
      )}
      {drafts.map((draft, index) => (
        <fieldset key={index} className="card flex flex-col gap-8">
          <div className="flex flex-wrap gap-8">
            <input
              className="input"
              aria-label="Name (the attribute)"
              placeholder="allergens"
              value={draft.name}
              readOnly={loaded?.schema.fields.some((field) => field.name === draft.name) === true}
              onChange={(event) => change(index, { name: event.target.value })}
            />
            <input
              className="input"
              aria-label="Label"
              placeholder="Allergens"
              value={draft.label}
              onChange={(event) => change(index, { label: event.target.value })}
            />
            <select
              className="input w-auto"
              aria-label="Type"
              value={draft.type}
              onChange={(event) => {
                const type = FIELD_TYPES.find((entry) => entry === event.target.value);
                if (type !== undefined) {
                  change(index, { type });
                }
              }}
            >
              {FIELD_TYPES.map((type) => (
                <option key={type} value={type}>
                  {TYPE_LABELS[type]}
                </option>
              ))}
            </select>
            {draft.type === 'number' ? (
              <input
                className="input w-auto"
                aria-label="Unit"
                placeholder="g"
                value={draft.unit}
                onChange={(event) => change(index, { unit: event.target.value })}
              />
            ) : null}
          </div>
          <div className="text-13 flex flex-wrap gap-16">
            <label className="flex items-center gap-6">
              <input
                type="checkbox"
                checked={draft.strict}
                onChange={(event) => change(index, { strict: event.target.checked })}
              />
              Strict (safety data)
            </label>
            <label className="flex items-center gap-6">
              <input
                type="checkbox"
                checked={draft.onCard}
                onChange={(event) => change(index, { onCard: event.target.checked })}
              />
              On product cards
            </label>
            <label className="flex items-center gap-6">
              <input
                type="checkbox"
                checked={draft.facet}
                onChange={(event) => change(index, { facet: event.target.checked })}
              />
              Filter on the storefront
            </label>
          </div>
          {isListType(draft.type) ? (
            <div className="flex flex-col gap-6">
              {draft.values.map((value, valueIndex) => (
                <div key={valueIndex} className="flex flex-wrap gap-6">
                  <input
                    className="input w-auto"
                    aria-label="Value id"
                    placeholder="nuts"
                    value={value.id}
                    onChange={(event) =>
                      change(index, {
                        values: draft.values.map((entry, position) =>
                          position === valueIndex ? { ...entry, id: event.target.value } : entry,
                        ),
                      })
                    }
                  />
                  <input
                    className="input"
                    aria-label="Value label"
                    placeholder="Nuts"
                    value={value.label}
                    onChange={(event) =>
                      change(index, {
                        values: draft.values.map((entry, position) =>
                          position === valueIndex ? { ...entry, label: event.target.value } : entry,
                        ),
                      })
                    }
                  />
                  <input
                    className="input"
                    aria-label="Other words for it"
                    placeholder="peanuts, walnuts"
                    value={value.aliases}
                    onChange={(event) =>
                      change(index, {
                        values: draft.values.map((entry, position) =>
                          position === valueIndex
                            ? { ...entry, aliases: event.target.value }
                            : entry,
                        ),
                      })
                    }
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      change(index, {
                        values: draft.values.filter((_entry, position) => position !== valueIndex),
                      })
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
              <div>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    change(index, { values: [...draft.values, { id: '', label: '', aliases: '' }] })
                  }
                >
                  Add a value
                </button>
              </div>
            </div>
          ) : null}
          <div className="flex gap-6">
            <button
              type="button"
              className="btn"
              disabled={index === 0}
              onClick={() => move(index, -1)}
            >
              Up
            </button>
            <button
              type="button"
              className="btn"
              disabled={index === drafts.length - 1}
              onClick={() => move(index, 1)}
            >
              Down
            </button>
            <button
              type="button"
              className="btn"
              onClick={() =>
                setDrafts((current) => current.filter((_draft, position) => position !== index))
              }
            >
              Delete field
            </button>
          </div>
        </fieldset>
      ))}
      {status === undefined ? null : <Notice tone={status.tone}>{status.text}</Notice>}
      <div className="flex flex-wrap gap-8">
        <button
          type="button"
          className="btn"
          onClick={() =>
            setDrafts((current) => [
              ...current,
              {
                name: '',
                label: '',
                type: 'text',
                strict: false,
                onCard: false,
                facet: false,
                unit: '',
                values: [],
                retired: [],
              },
            ])
          }
        >
          Add a field
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? 'Publishing...' : 'Publish fields'}
        </button>
      </div>
    </Section>
  );
}
