/**
 * `elisym-merchant pull <d>` (D6): write products/<d>/PRODUCT.md from the
 * owner catalog's effective version of `d`, and record that version as the one
 * the product is based on. A removed `d` (a tombstone, a `hidden` version) is
 * written from the newest version any writer has of it, with `onSale: false`:
 * an edit based on it republishes, reviving the product.
 */
import { KIND_PRODUCT, isCatalogD, ownerListing, parseProduct, tagValue } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { type LedgerState, catalogLedger } from './ledger';
import { dirForD, newDirProblem } from './product-dirs';
import { type PulledFields, productText } from './products';
import { effectiveFields } from './setup-ledger';
import { productInputHash } from './store-events';

export type PullPlan =
  | { ok: true; d: string; dir: string; text: string; fields: PulledFields; basedOn: string }
  | { ok: false; problem: string };

/** The newest readable USD version of `d` by any of `writers`, as PayCore fields with `onSale: false`. */
function newestStopped(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  d: string,
): PulledFields | undefined {
  let best: { event: NostrEvent; fields: PulledFields } | undefined;
  for (const event of events) {
    if (
      event.kind !== KIND_PRODUCT ||
      !writers.has(event.pubkey) ||
      tagValue(event.tags, 'd') !== d
    ) {
      continue;
    }
    const parsed = parseProduct(event);
    if (parsed === undefined || parsed.price.currency !== 'USD' || parsed.price.frequency) {
      continue;
    }
    if (
      best === undefined ||
      event.created_at > best.event.created_at ||
      (event.created_at === best.event.created_at && event.id < best.event.id)
    ) {
      const [url] = parsed.links;
      best = {
        event,
        fields: {
          title: parsed.title.trim(),
          description: parsed.description.trim(),
          ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
          ...(url === undefined ? {} : { url }),
          priceUsd: parsed.price.amount,
          onSale: false,
        },
      };
    }
  }
  return best?.fields;
}

/** What `pull` writes for `d`, or why it cannot. */
export function planPull(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  d: string,
  now: number,
  existingDirs: readonly string[],
  literals: ReadonlySet<string> | undefined,
): PullPlan {
  if (!isCatalogD(d)) {
    return { ok: false, problem: `${JSON.stringify(d)} is not a product id` };
  }
  const effective = ownerListing(events, writers, d, now);
  if (effective === undefined) {
    return { ok: false, problem: `no writer of the owner catalog has a version of ${d}` };
  }
  const fields = effectiveFields(effective) ?? newestStopped(events, writers, d);
  if (fields === undefined) {
    return {
      ok: false,
      problem: `the current version of ${d} has no USD price PayCore can sell: edit it where it was written`,
    };
  }
  const dir = dirForD(d, literals);
  if (!existingDirs.includes(dir)) {
    const problem = newDirProblem(d, existingDirs, literals);
    if (problem !== undefined) {
      return { ok: false, problem };
    }
  }
  return { ok: true, d, dir, text: productText(fields), fields, basedOn: effective.event.id };
}

/** Record a written pull: the product's input is now the pulled version's, based on it. */
export function recordPull(state: LedgerState, plan: Extract<PullPlan, { ok: true }>): void {
  catalogLedger(state).drafts[plan.d] = {
    inputHash: productInputHash({ d: plan.d, ...plan.fields }),
    basedOn: plan.basedOn,
  };
}
