import * as askr from '@elisym/askr';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OWNER_CATALOG_VECTORS,
  VECTOR_NOW,
  expectedCard,
} from '../../askr/tests/shared/owner-catalog-vectors';
import { readListings } from '../src/commands/askr/read';
import { Session } from '../src/commands/askr/session';
import { cleanupHomes, drive, harness } from './askr-fake';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await cleanupHomes();
});

describe('askr status counts the owner catalog: the shared fixture vectors', () => {
  it.each(OWNER_CATALOG_VECTORS.map((vector) => [vector.name, vector] as const))(
    '%s',
    async (_name, vector) => {
      const setup = await harness();
      setup.fake.relay.push(...vector.events);
      setup.deps.now = () => VECTOR_NOW * 1000;
      const secret = generateSecretKey();
      setup.fake.owner = getPublicKey(secret);
      const session = new Session({ askr, deps: setup.deps, profile: 'default', args: [] });
      session.signAs(secret);
      const listings = await drive(
        readListings(session, vector.owner, getPublicKey(generateSecretKey())),
      );
      // Over every event, not only what the reads fetched: the reads must lose nothing.
      const whole = askr.ownerCatalogItems(vector.events, vector.owner, VECTOR_NOW);
      if (!whole.ok) {
        expect(Array.isArray(vector.expect.writers)).toBe(false);
        expect(listings.ownerListed).toBe(0);
        expect(listings.ownerVisible).toBe(0);
        return;
      }
      const words = [...whole.listings.values()];
      expect(listings.ownerListed).toBe(words.filter((word) => word.status === 'listed').length);
      expect(listings.ownerVisible).toBe(whole.items.length);
      const card = expectedCard(vector);
      if (card !== undefined) {
        expect(whole.items.some((item) => item.d === vector.d)).toBe(card.shown);
      }
    },
  );
});
