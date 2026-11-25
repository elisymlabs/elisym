import {
  type CatalogItem,
  type StoreConfig,
  buildCatalogItemEvent,
  parseCatalogItem,
} from '@elisym/askr';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { NOW } from './fixtures';

const SECRET = generateSecretKey();

export const CONFIG_FOR_TESTS: StoreConfig = {
  owner: '1'.repeat(64),
  assistant: '2'.repeat(64),
  origins: ['https://shop.example.com'],
  linkOrigins: [],
  name: 'Cafe',
  language: 'en',
  currency: 'USD',
  source: { kind: 'admin' },
  catalogKey: getPublicKey(SECRET),
  policyKey: getPublicKey(SECRET),
  privateContent: '',
  createdAt: NOW,
};

/** A listing with a title and a description, signed and parsed as the worker reads it. */
export function itemFor(d: string, title: string, description: string): CatalogItem {
  const item = parseCatalogItem(
    finalizeEvent(
      buildCatalogItemEvent({
        d,
        title,
        description,
        price: { amount: '5', currency: 'USD' },
        createdAt: NOW - 10,
      }),
      SECRET,
    ),
    { now: NOW },
  );
  if (item === undefined) {
    throw new Error(`fixture ${d} did not parse`);
  }
  return item;
}
