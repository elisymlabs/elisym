import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { KIND_STORE_PROFILE, LIMITS } from '../constants';
import { HEX_PUBKEY_RE, nowSecs, tagValue, tagValues } from '../tags';

const PROFILE_FIELDS = ['name', 'about', 'picture', 'website', 'nip05'] as const;
type ProfileField = (typeof PROFILE_FIELDS)[number];

/** Rendered as links or images: `https:` only, never a `javascript:` or `data:` URL. */
const URL_FIELDS: readonly ProfileField[] = ['picture', 'website'];

/** Longest value kept per field. A kind 0 is shared with other clients, so a field past it is dropped, not the profile. */
const PROFILE_FIELD_LIMITS: Record<ProfileField, number> = {
  name: LIMITS.MAX_TAG_VALUE_LENGTH,
  about: LIMITS.MAX_CONTENT_LENGTH,
  picture: LIMITS.MAX_TAG_VALUE_LENGTH,
  website: LIMITS.MAX_TAG_VALUE_LENGTH,
  nip05: LIMITS.MAX_TAG_VALUE_LENGTH,
};

/** What `parseStoreProfile` keeps, and so all that `buildStoreProfileEvent` will write. */
function isReadableField(key: ProfileField, value: string): boolean {
  return (
    value.length <= PROFILE_FIELD_LIMITS[key] &&
    (!URL_FIELDS.includes(key) || value.startsWith('https://'))
  );
}

export interface StoreProfile {
  name?: string;
  about?: string;
  picture?: string;
  website?: string;
  nip05?: string;
  /** The owner pubkey the store points at (tag `owner`). One half of the two-way link. */
  ownerPubkey?: string;
  /**
   * The store's node accepts protocol-fee v1 split payments (tag `['fee', '1']`):
   * the price split between the merchant and an elisym treasury. A buyer adds a
   * fee leg only for a store that declares it - an older node refuses a split.
   */
  feeSupport: boolean;
  /**
   * The store's node accepts BOTH Tempo memo forms for every order (tag
   * `['memo-marker', '1']`): the legacy order hash and the marked form, the
   * commerce magic plus 28 bytes of it. A buyer pays under the marked memo only
   * for a store that declares it - an older node refuses any other memo.
   */
  memoMarker: boolean;
  /**
   * The store sells its owner's catalog (tag `['catalog', '1']`): a buyer
   * resolves a listing `d` across every key the owner authorizes to write the
   * catalog, not only the store's own listings.
   */
  catalog: boolean;
}

export interface StoreProfileInput extends Omit<
  StoreProfile,
  'ownerPubkey' | 'feeSupport' | 'memoMarker' | 'catalog'
> {
  ownerPubkey: string;
  /** Declare protocol-fee v1 support: the `['fee', '1']` tag. */
  fee?: boolean;
  /** Declare that the node accepts marked Tempo memos: the `['memo-marker', '1']` tag. */
  memoMarker?: boolean;
  /** Declare that the store sells the owner catalog: the `['catalog', '1']` tag. */
  catalog?: boolean;
  createdAt?: number;
}

/** The tag a store's node declares protocol-fee v1 support with. */
const FEE_TAG = 'fee';
const FEE_VERSION = '1';
/** The tag a store's node declares that it accepts marked Tempo memos with. */
export const MEMO_MARKER_TAG = 'memo-marker';
export const MEMO_MARKER_VERSION = '1';
/** The tag a store declares that it sells its owner's catalog with. */
export const CATALOG_TAG = 'catalog';
export const CATALOG_VERSION = '1';

/** Build the store's kind 0. The caller signs it with the STORE key. */
export function buildStoreProfileEvent(input: StoreProfileInput): EventTemplate {
  if (!HEX_PUBKEY_RE.test(input.ownerPubkey)) {
    throw new Error('ownerPubkey must be 64 lowercase hex characters');
  }
  const content: Record<string, string> = {};
  for (const key of PROFILE_FIELDS) {
    const value = input[key];
    if (value === undefined) {
      continue;
    }
    if (!isReadableField(key, value)) {
      throw new Error(`Profile ${key} is too long or, for a link, not https`);
    }
    content[key] = value;
  }
  return {
    kind: KIND_STORE_PROFILE,
    created_at: input.createdAt ?? nowSecs(),
    tags: [
      ['owner', input.ownerPubkey],
      ...(input.fee === true ? [[FEE_TAG, FEE_VERSION]] : []),
      ...(input.memoMarker === true ? [[MEMO_MARKER_TAG, MEMO_MARKER_VERSION]] : []),
      ...(input.catalog === true ? [[CATALOG_TAG, CATALOG_VERSION]] : []),
    ],
    content: JSON.stringify(content),
  };
}

/**
 * Read a store's kind 0, or `undefined` when its content is not a JSON object.
 * A field of the wrong type or past its limit is dropped on its own: other
 * clients edit the same kind 0, and one odd field is not a missing profile.
 */
export function parseStoreProfile(
  event: Pick<NostrEvent, 'content' | 'tags'>,
): StoreProfile | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(event.content);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const fields: Record<string, unknown> = { ...raw };
  const owner = tagValue(event.tags, 'owner');
  const profile: StoreProfile = {
    feeSupport: tagValues(event.tags, FEE_TAG).includes(FEE_VERSION),
    memoMarker: tagValues(event.tags, MEMO_MARKER_TAG).includes(MEMO_MARKER_VERSION),
    catalog: tagValues(event.tags, CATALOG_TAG).includes(CATALOG_VERSION),
  };
  for (const key of PROFILE_FIELDS) {
    const value = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (typeof value === 'string' && isReadableField(key, value)) {
      profile[key] = value;
    }
  }
  if (owner !== undefined && HEX_PUBKEY_RE.test(owner)) {
    profile.ownerPubkey = owner;
  }
  return profile;
}
