import {
  HEX_PUBKEY_RE,
  KIND_DELETION,
  KIND_STORE_AUTH,
  isGenuineEvent,
  newestSigned,
  parseStoreProfile,
  resolveStoreAuth,
  tagValue,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import type { RelayReader } from './relay';

/** Where a merchant sets up a PayCore store (hosted mode of the PayCore admin). */
export const PAYCORE_ONBOARDING_URL = 'https://admin.elisym.network/hosted/';

/** The pinned checkout v4 loader a PayCore store's pages add for Buy (`checkout/src/embed/v4.sri`). */
export const CHECKOUT_V4_SRC = 'https://pay.elisym.network/v4/embed.js';
export const CHECKOUT_V4_INTEGRITY =
  'sha384-x6dXYbL43ZTUT6tSX44pwUJazMDSiOULx6bsJD2JVk+eooivU9FcyYcvLD43LwWV';
/** The checkout's own origin: its loader and its frame. */
export const CHECKOUT_ORIGIN = 'https://pay.elisym.network';

/** The snippet a PayCore store adds beside the chat, so payable cards get a Buy button. */
export const CHECKOUT_V4_SNIPPET = [
  '<script',
  `  src="${CHECKOUT_V4_SRC}"`,
  `  integrity="${CHECKOUT_V4_INTEGRITY}"`,
  '  crossorigin="anonymous"',
  '></script>',
].join('\n');

const KIND_PROFILE = 0;

export type StoreAuthModeName = 'hosted' | 'self-host';

/**
 * A PayCore store key S the owner signed a 30490 for. `active`: the owner's
 * current word authorizes it (not revoked, expired or deleted); otherwise its
 * authorization is inactive. `mode`/`operator` come from the newest of its
 * 30490s that grants (so an inactive one still says how it was run); none when
 * every one on the relay revokes.
 */
export interface PayCoreStoreAuth {
  key: string;
  active: boolean;
  mode?: StoreAuthModeName;
  operator?: string;
  /** The newest 30490 for the key, unix seconds. */
  newestAt: number;
}

function grantOf(event: NostrEvent): { mode: StoreAuthModeName; operator?: string } | undefined {
  const modes = event.tags.filter((tag) => tag[0] === 'mode');
  const [tag] = modes;
  if (modes.length !== 1 || tag === undefined) {
    return undefined;
  }
  const [, mode, operator] = tag;
  if (mode !== 'hosted' && mode !== 'self-host') {
    return undefined;
  }
  return mode === 'hosted' && operator !== undefined ? { mode, operator } : { mode };
}

/**
 * Every store key the owner signed a 30490 for, among `events` (any mix of
 * kinds and authors: only the owner's genuine 30490s and kind 5s count),
 * newest first. A key with no 30490 left on the relay (a deletion the relay
 * honored) is not listed.
 */
export function payCoreStoresOf(
  events: readonly NostrEvent[],
  owner: string,
  now: number,
): PayCoreStoreAuth[] {
  const byKey = new Map<string, NostrEvent[]>();
  for (const event of events) {
    const key = tagValue(event.tags, 'd');
    if (
      event.kind !== KIND_STORE_AUTH ||
      event.pubkey !== owner ||
      key === undefined ||
      !HEX_PUBKEY_RE.test(key) ||
      !isGenuineEvent(event)
    ) {
      continue;
    }
    byKey.set(key, [...(byKey.get(key) ?? []), event]);
  }
  const stores: PayCoreStoreAuth[] = [];
  for (const [key, own] of byKey) {
    const resolved = resolveStoreAuth(events, owner, key, now);
    const newestAt = Math.max(...own.map((event) => event.created_at));
    const granting = [...own]
      .sort((left, right) => right.created_at - left.created_at || left.id.localeCompare(right.id))
      .map((event) => grantOf(event))
      .find((grant) => grant !== undefined);
    const store: PayCoreStoreAuth = { key, active: resolved.status === 'active', newestAt };
    const grant = resolved.status === 'active' ? resolved : granting;
    if (grant !== undefined) {
      store.mode = grant.mode;
      if (grant.mode === 'hosted' && grant.operator !== undefined) {
        store.operator = grant.operator;
      }
    }
    stores.push(store);
  }
  return stores.sort(
    (left, right) => right.newestAt - left.newestAt || left.key.localeCompare(right.key),
  );
}

/** The store discovery offers: the newest with an active authorization. */
export function discoveredStore<Store extends PayCoreStoreAuth>(
  stores: readonly Store[],
): Store | undefined {
  return stores.find((store) => store.active);
}

interface SourceKeys {
  source: { kind: string };
  catalogKey: string;
  policyKey: string;
}

/**
 * Whether a config has a PayCore store's layout: a catalog source whose
 * products come from a key other than the server's, its policies from the
 * server's key.
 */
export function hasPayCoreLayout(config: SourceKeys, serverKey: string): boolean {
  return (
    config.source.kind === 'catalog' &&
    config.catalogKey !== serverKey &&
    config.policyKey === serverKey
  );
}

/**
 * What a read config is, given the owner's 30490s: a PayCore store when it
 * has a PayCore store's layout and the owner signed a 30490 for its product
 * key (active or not). Without any 30490 for it, it is a merchant catalog: a
 * self-host store key's 30497 reads the same as a merchant key's.
 */
export function detectPayCore(
  config: SourceKeys,
  serverKey: string,
  stores: readonly PayCoreStoreAuth[],
): PayCoreStoreAuth | undefined {
  return hasPayCoreLayout(config, serverKey)
    ? stores.find((store) => store.key === config.catalogKey)
    : undefined;
}

/** A discovered store with its name, from the store key's own kind 0. */
export interface PayCoreStoreView extends PayCoreStoreAuth {
  name?: string;
  /**
   * Its profile declares the catalog capability and names the owner: it sells the
   * whole owner catalog (owner catalog D1), not only its own products.
   */
  catalog?: boolean;
}

/** The owner's PayCore stores as read, with the events the selling store is worked out from. */
export interface PayCoreStoresRead {
  stores: PayCoreStoreView[];
  /** The owner's 30490s and deletions, and the stores' profiles. */
  events: NostrEvent[];
}

/** The store names, from each key's newest signed kind 0 on the relay. */
export async function readStoreNames(
  reader: RelayReader,
  keys: readonly string[],
  now: number,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (keys.length === 0) {
    return names;
  }
  const events = await reader.query({ kinds: [KIND_PROFILE], authors: [...keys] });
  for (const key of keys) {
    const newest = newestSigned(events, KIND_PROFILE, key, now);
    const name = newest === undefined ? undefined : parseStoreProfile(newest)?.name?.trim();
    if (name !== undefined && name !== '') {
      names.set(key, name);
    }
  }
  return names;
}

/** The owner's PayCore stores with their names, newest first. Names are best effort. */
export async function readPayCoreStores(
  reader: RelayReader,
  owner: string,
  now: number,
): Promise<PayCoreStoreView[]> {
  return (await readPayCoreStoresWithEvents(reader, owner, now)).stores;
}

/**
 * {@link readPayCoreStores} with the events read: the stores' profiles say
 * which one declares the catalog capability, and so which sells the owner
 * catalog (`sellingStore`). Profiles are best effort: without them no store
 * reads as capable.
 */
export async function readPayCoreStoresWithEvents(
  reader: RelayReader,
  owner: string,
  now: number,
): Promise<PayCoreStoresRead> {
  const events = await reader.query({ kinds: [KIND_STORE_AUTH, KIND_DELETION], authors: [owner] });
  const stores = payCoreStoresOf(events, owner, now);
  let profiles: NostrEvent[] = [];
  try {
    profiles =
      stores.length === 0
        ? []
        : await reader.query({ kinds: [KIND_PROFILE], authors: stores.map((store) => store.key) });
  } catch {
    // A name and the capability are labels: the store is still offered by its npub.
  }
  const views = stores.map((store) => {
    const newest = newestSigned(profiles, KIND_PROFILE, store.key, now);
    const profile = newest === undefined ? undefined : parseStoreProfile(newest);
    const name = profile?.name?.trim();
    const view: PayCoreStoreView = {
      ...store,
      catalog: profile?.catalog === true && profile.ownerPubkey === owner,
    };
    if (name !== undefined && name !== '') {
      view.name = name;
    }
    return view;
  });
  return { stores: views, events: [...events, ...profiles] };
}
