/**
 * `askr fields` (4.5): show the store's field schema, or publish one from a JSON file, signed by
 * server K (sources `admin` and `connector`). A `catalog` store's schema is signed by the
 * merchant's own catalog key: the agent holding it publishes it (`askr_set_fields`).
 */
import { AskrExit, EXIT, type CommandOutcome } from './errors';
import { invalidFlag, readFlagFile } from './files';
import type { Session } from './session';
import { inactiveExit, readView, refusalExit, useOwnerKey } from './store';

/** The server's limits on an unstrict list (`UnstrictRequestSchema`). */
const MAX_UNSTRICT = 200;
const MAX_FIELD_NAME_CHARS = 32;

export interface FieldsOptions {
  /** A JSON file: `{ "fields": [...] }` or the fields array. Without it the schema is shown. */
  file?: string;
  /** Names to stop holding strict. */
  unstrict?: string[];
}

interface SchemaAnswer {
  schema: { fields: unknown[] };
  hash: string;
  stickyStrictNames: string[];
  undefinedStrict: string[];
}

function fieldsOfJson(parsed: unknown): unknown {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  return typeof parsed === 'object' && parsed !== null && 'fields' in parsed
    ? parsed.fields
    : undefined;
}

async function readSchema(session: Session): Promise<SchemaAnswer> {
  const result = await session.call<SchemaAnswer>('GET', '/v1/admin/schema');
  if (!result.ok) {
    if (result.code === 'not_ready') {
      throw session.notDone('not_ready', {
        hint: 'the server is loading the store: run the resume command in about a minute',
      });
    }
    throw refusalExit(session, result);
  }
  return result.body;
}

export async function runFields(session: Session, options: FieldsOptions): Promise<CommandOutcome> {
  const unstrict = options.unstrict ?? [];
  if (options.file === undefined && unstrict.length > 0) {
    throw invalidFlag('--unstrict', 'goes with --file: the schema it is published with');
  }
  if (
    unstrict.length > MAX_UNSTRICT ||
    unstrict.some((name) => name.length === 0 || name.length > MAX_FIELD_NAME_CHARS)
  ) {
    throw invalidFlag(
      '--unstrict',
      `at most ${MAX_UNSTRICT} names, each 1 to ${MAX_FIELD_NAME_CHARS} characters`,
    );
  }
  let fields: unknown;
  if (options.file !== undefined) {
    const text = await readFlagFile(options.file, '--file', session.deps.home);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalidFlag('--file', 'a JSON file: { "fields": [...] }');
    }
    fields = fieldsOfJson(parsed);
    const checked = session.askr.FieldSchemaInputSchema.safeParse({ fields });
    if (!checked.success) {
      throw new AskrExit(EXIT.BAD_INPUT, 'invalid_file', {
        hint: 'fix these fields and run again',
        fields: {
          issues: checked.error.issues
            .slice(0, 20)
            .map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      });
    }
  }
  const key = await useOwnerKey(session);
  const view = await readView(session);
  if (view.status !== 'active') {
    throw inactiveExit(view, session.adminUrl);
  }
  if (options.file === undefined) {
    const current = await readSchema(session);
    return {
      exitCode: EXIT.OK,
      output: {
        ok: true,
        storeId: key.storeId,
        schema: current.schema,
        hash: current.hash,
        stickyStrictNames: current.stickyStrictNames,
        undefinedStrict: current.undefinedStrict,
      },
    };
  }
  const result = await session.call<{ id: string }>('PUT', '/v1/admin/schema', {
    schema: { fields },
    ...(unstrict.length === 0 ? {} : { unstrict }),
  });
  if (!result.ok) {
    switch (result.code) {
      case 'schema_by_merchant_key':
        throw new AskrExit(EXIT.REFUSED, 'wrong_source', {
          hint: "this store's fields are signed by your own catalog key: publish them with askr_set_fields from the agent that holds it",
        });
      case 'bad_schema':
        throw new AskrExit(EXIT.BAD_INPUT, 'invalid_file', {
          fields: { issues: Array.isArray(result.detail.issues) ? result.detail.issues : [] },
        });
      case 'publish_refused':
        throw session.notDone('publish_refused', {
          hint: 'the relay did not take the schema: run the resume command in about a minute',
          ...(typeof result.detail.message === 'string' ? { message: result.detail.message } : {}),
        });
      case 'schema_busy':
        // With an id the schema was published; only the write that unstricts names was busy.
        throw typeof result.detail.id === 'string'
          ? session.notDone('schema_busy', {
              hint: 'published; the strict-name update was busy: run the resume command again to unstrict',
              fields: { id: result.detail.id },
            })
          : session.notDone('schema_busy', {
              hint: 'another request is saving the fields of this store: run the resume command in a moment',
            });
      case 'inactive':
        throw inactiveExit(view, session.adminUrl);
      default:
        throw refusalExit(session, result);
    }
  }
  // Folded, as readers match names: a sticky "Allergens" is the published "allergens".
  const fold = session.askr.foldFieldName;
  const published = new Set(
    (Array.isArray(fields) ? fields : []).flatMap((field: unknown) =>
      typeof field === 'object' &&
      field !== null &&
      'name' in field &&
      typeof field.name === 'string'
        ? [fold(field.name)]
        : [],
    ),
  );
  const after = await session.call<SchemaAnswer>('GET', '/v1/admin/schema');
  const undefinedStrict = after.ok
    ? after.body.stickyStrictNames.filter((name) => !published.has(fold(name)))
    : [];
  const unchecked = after.ok
    ? {}
    : {
        warning:
          'published, but the store could not be read back to check for strict fields left without a definition: run askr fields in a minute',
      };
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true,
      storeId: key.storeId,
      id: result.body.id,
      ...unchecked,
      ...(undefinedStrict.length === 0
        ? {}
        : {
            strictWithoutDefinition: undefinedStrict,
            hint: 'every value of these reads as "not specified": define them again, or pass --unstrict <name>',
          }),
    },
  };
}
