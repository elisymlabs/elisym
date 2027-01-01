import {
  KIND_STORE_AUTH,
  activeAuthorizedKeys,
  assertNotRevoked,
  buildStoreAuthEvent,
  buildStoreRevocationEvent,
  nowSecs,
  resolveStoreAuth,
} from '@elisym/commerce';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { KIND_CATALOG_AUTH } from '../constants';
import type { StoreConfig } from './config';

export interface CatalogAuthInput {
  key: string;
  /** `hosted` for the server K, `self-host` for a merchant K. */
  mode: 'hosted' | 'self-host';
  /** The hosting operator, only with `hosted` (a PayCore store key mirrors its 30490). */
  operator?: string;
  /** Unix seconds (NIP-40). */
  expiresAt?: number;
  createdAt?: number;
}

/**
 * The owner's authorization of an Askr catalog key (kind 30497). The same
 * tag set as commerce's store authorization, but its own kind, so a catalog
 * key is never taken for a store key. The caller signs it with the OWNER key.
 */
export function buildCatalogAuth(input: CatalogAuthInput): EventTemplate {
  const base = { storePubkey: input.key, mode: input.mode, kind: KIND_CATALOG_AUTH };
  return buildStoreAuthEvent({
    ...base,
    ...(input.operator === undefined ? {} : { operator: input.operator }),
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
  });
}

/** Revoke a catalog key. Newest wins; the caller signs with the OWNER key. */
export function buildCatalogRevocation(key: string, createdAt?: number): EventTemplate {
  return buildStoreRevocationEvent(key, createdAt, KIND_CATALOG_AUTH);
}

/**
 * Throw when the owner revoked `key` as a catalog key (a 30497 `revoked`, or a
 * NIP-09 deletion of its address): a revoked key is never authorized again
 * (D10), it is rotated to a new key. Every path that signs a 30497 calls this
 * first, with the owner's authorizations and their deletions (read by chunked `#a`).
 */
export function assertCatalogKeyNotRevoked(
  events: readonly NostrEvent[],
  owner: string,
  key: string,
): void {
  assertNotRevoked(events, owner, key, KIND_CATALOG_AUTH);
}

/** Whether the owner's 30497 authorizes `key` as a catalog key now, with full revocation, deletion and expiry semantics. */
export function isCatalogKey(
  events: readonly NostrEvent[],
  owner: string,
  key: string,
  now: number = nowSecs(),
): boolean {
  return resolveStoreAuth(events, owner, key, now, KIND_CATALOG_AUTH).status === 'active';
}

/**
 * Every catalog key the owner currently authorizes (spec 1.2): the `d` of
 * each of the owner's 30497 events is a candidate, checked with full
 * revocation, deletion and expiry semantics. The relay admission allowlist is
 * built from these keys.
 */
export function readCatalogAuthority(
  events: readonly NostrEvent[],
  owner: string,
  now: number = nowSecs(),
): Set<string> {
  return activeAuthorizedKeys(events, owner, now, KIND_CATALOG_AUTH);
}

/**
 * Every key the owner currently authorizes as a PayCore store (an active
 * 30490, any mode): a listing by one of them can be bought (C2). Revoked,
 * expired and deleted authorizations do not count.
 */
export function readPayableKeys(
  events: readonly NostrEvent[],
  owner: string,
  now: number = nowSecs(),
): Set<string> {
  return activeAuthorizedKeys(events, owner, now, KIND_STORE_AUTH);
}

export interface StoreKeys {
  /** The key whose 30402 are the store's products, or none while it is not authorized. */
  productKey?: string;
  /** The key whose 30495 are the store's policies, or none. */
  policyKey?: string;
}

/**
 * Which keys a reader takes products and policies from (1.4): the config's
 * catalog key and its policy key, each only while it is an authorized
 * catalog key.
 */
export function resolveStoreKeys(
  config: Pick<StoreConfig, 'owner' | 'catalogKey' | 'policyKey'>,
  events: readonly NostrEvent[],
  now: number = nowSecs(),
): StoreKeys {
  const keys: StoreKeys = {};
  if (isCatalogKey(events, config.owner, config.catalogKey, now)) {
    keys.productKey = config.catalogKey;
  }
  if (isCatalogKey(events, config.owner, config.policyKey, now)) {
    keys.policyKey = config.policyKey;
  }
  return keys;
}
