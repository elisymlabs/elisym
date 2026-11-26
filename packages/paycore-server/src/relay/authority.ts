/**
 * The owner's authorizations (30497 catalog keys, 30490 stores) and their
 * NIP-09 deletions, read from the offer relays before a signing path writes a
 * 30490 or a 30497 (D10: a revoked key is never authorized again) and before
 * a move carries the owner's writer grants. Deletions are read only by
 * chunked `#a` naming the keys the authorizations name (commerce
 * `authorityDeletionFilters`), never by an unfiltered kind 5 read a relay page
 * cap could cut. Each step must pass the EOSE gate (the required relay, or
 * every other offer relay): a read that fails it is refused, never used - what
 * was missed may be the revocation. Only events with a valid signature by the
 * owner count.
 */
import {
  authorityCandidates,
  authorityDeletionFilters,
  authorityFilters,
  passesEoseGate,
} from '@elisym/commerce';
import { type EoseReadPool, readWithEose } from '@merchant-node/catalog-reads';
import { OFFER_RELAYS } from '@merchant-node/constants';
import { listeningPool } from '@merchant-node/relay-pool';
import type { NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';

/** A pool for one read, destroyed after it. */
export type AuthorityReadPool = EoseReadPool & { destroy: () => void };

export type AuthorityRead = { ok: true; events: NostrEvent[] } | { ok: false; problem: string };

export interface AuthorityReadOptions {
  /** Default: merchant-node's `OFFER_RELAYS`. */
  relays?: readonly string[];
  /** Default: a fresh nostr-tools pool. */
  makePool?: () => AuthorityReadPool;
}

/** The refusal a signing path answers when the owner's authorizations could not be read in full. */
export const AUTHORITY_UNREADABLE =
  "the owner's authorizations and their deletions could not be read in full from the offer relays: try again";

/** Whether the id is the event's hash and the signature the author's (on a plain copy: nostr-tools caches a verdict). */
function validSignature(event: NostrEvent): boolean {
  return verifyEvent({
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags,
    content: event.content,
    sig: event.sig,
  });
}

/** The owner's 30497 and 30490 events and their deletions, read through the EOSE gate. */
export async function readOwnerAuthority(
  owner: string,
  options: AuthorityReadOptions = {},
): Promise<AuthorityRead> {
  const relays = options.relays ?? OFFER_RELAYS;
  const pool = (options.makePool ?? listeningPool)();
  try {
    const authority = await readWithEose(pool, relays, authorityFilters(owner));
    if (!passesEoseGate(authority.eose)) {
      return { ok: false, problem: AUTHORITY_UNREADABLE };
    }
    const signed = authority.events.filter(
      (event) => event.pubkey === owner && validSignature(event),
    );
    const candidates = authorityCandidates(signed, owner);
    if (candidates.length === 0) {
      return { ok: true, events: signed };
    }
    const deletions = await readWithEose(pool, relays, authorityDeletionFilters(owner, candidates));
    if (!passesEoseGate(deletions.eose)) {
      return { ok: false, problem: AUTHORITY_UNREADABLE };
    }
    const seen = new Set<string>();
    return {
      ok: true,
      events: [
        ...signed,
        ...deletions.events.filter((event) => event.pubkey === owner && validSignature(event)),
      ].filter((event) => {
        if (seen.has(event.id)) {
          return false;
        }
        seen.add(event.id);
        return true;
      }),
    };
  } finally {
    pool.destroy();
  }
}
