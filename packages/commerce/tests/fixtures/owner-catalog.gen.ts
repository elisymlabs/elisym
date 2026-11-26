/**
 * Writes `owner-catalog.json`, the owner-catalog vectors every catalog reader
 * runs (commerce, askr, the widget, the node watcher, paycore-server). Run with
 * `bun tests/fixtures/owner-catalog.gen.ts` from `packages/commerce` after a
 * rule change; the expectations here are written by hand from the plan's
 * rules, never computed by the implementation under test.
 */
import { writeFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import { KIND_CATALOG_AUTH, MAX_FUTURE_SKEW_SECS } from '../../src/constants';
import { buildPaytoEvent } from '../../src/events/payto';
import { buildProductEvent } from '../../src/events/product';
import { buildStoreAuthEvent, buildStoreRevocationEvent } from '../../src/events/store-auth';
import { buildStoreProfileEvent } from '../../src/events/store-profile';

const NOW = 1_760_000_000;
const T = NOW - 10_000;
const FAR = NOW + 10 * 24 * 60 * 60;
const HORIZON = NOW + MAX_FUTURE_SKEW_SECS;
const D = 'mug';

const USDC_DEVNET =
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const USDC_MAINNET =
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** A valid devnet USDC owner address (any 32-byte base58 key). */
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

interface Key {
  secretKey: Uint8Array;
  pubkey: string;
}

function key(label: string): Key {
  const secretKey = sha256(new TextEncoder().encode(`elisym-owner-catalog-fixture:${label}`));
  return { secretKey, pubkey: getPublicKey(secretKey) };
}

function sign(template: EventTemplate, signer: Key): NostrEvent {
  const {
    id,
    pubkey,
    created_at: createdAt,
    kind,
    tags,
    content,
    sig,
  } = finalizeEvent(template, signer.secretKey);
  return { id, pubkey, created_at: createdAt, kind, tags, content, sig };
}

const OWNER = key('owner');
const OTHER_OWNER = key('other-owner');
const K = key('k');
const S1 = key('s1');
const S2 = key('s2');

const catalogAuth = (target: Key, extra: { expiresAt?: number; createdAt?: number } = {}) =>
  sign(
    buildStoreAuthEvent({
      storePubkey: target.pubkey,
      mode: 'hosted',
      operator: 'askr.elisym.network',
      kind: KIND_CATALOG_AUTH,
      createdAt: extra.createdAt ?? T - 1000,
      ...(extra.expiresAt === undefined ? {} : { expiresAt: extra.expiresAt }),
    }),
    OWNER,
  );
const storeAuth = (target: Key, owner: Key = OWNER) =>
  sign(
    buildStoreAuthEvent({ storePubkey: target.pubkey, mode: 'self-host', createdAt: T - 1000 }),
    owner,
  );
const profile = (store: Key, options: { catalog?: boolean; owner?: Key } = {}) =>
  sign(
    buildStoreProfileEvent({
      name: 'Shop',
      ownerPubkey: (options.owner ?? OWNER).pubkey,
      catalog: options.catalog ?? true,
      createdAt: T - 1000,
    }),
    store,
  );
const payto = (
  accept: { caip19: string; address: string }[] = [{ caip19: USDC_DEVNET, address: WALLET }],
) => sign(buildPaytoEvent({ accept, createdAt: T - 1000 }), OWNER);

interface VersionOptions {
  createdAt: number;
  d?: string;
  price?: string;
  currency?: string;
  frequency?: 'month';
  visibility?: string;
  accept?: string[];
  title?: string;
  variants?: boolean;
  priceFrom?: boolean;
  extraTags?: string[][];
}

function version(writer: Key, options: VersionOptions): NostrEvent {
  const template = buildProductEvent({
    d: options.d ?? D,
    title: options.title ?? `Mug by ${writer === K ? 'K' : 'S'}`,
    description: 'A mug.',
    price: {
      amount: options.price ?? '12.5',
      currency: options.currency ?? 'USD',
      ...(options.frequency === undefined ? {} : { frequency: options.frequency }),
    },
    visibility: options.visibility ?? 'on-sale',
    accept: options.accept ?? [],
    ...(options.variants === true
      ? {
          options: [{ name: 'Size', values: ['S', 'L'] }],
          variants: [
            { id: 'v-s', price: options.price ?? '12.5', available: true, values: ['S'] },
            { id: 'v-l', price: options.price ?? '12.5', available: true, values: ['L'] },
          ],
        }
      : {}),
    ...(options.priceFrom === true ? { priceFrom: true } : {}),
    createdAt: options.createdAt,
  });
  template.tags.push(...(options.extraTags ?? []));
  return sign(template, writer);
}

/** A 30402 written by hand (for `d`s or shapes the builder refuses). */
function rawVersion(writer: Key, createdAt: number, tags: string[][]): NostrEvent {
  return sign({ kind: 30402, created_at: createdAt, tags, content: '' }, writer);
}

function tombstone(writer: Key, createdAt: number, address?: string): NostrEvent {
  return sign(
    {
      kind: 5,
      created_at: createdAt,
      tags: [['a', address ?? `30402:${writer.pubkey}:${D}`]],
      content: '',
    },
    writer,
  );
}

const BASE = [catalogAuth(K), storeAuth(S1), profile(S1), payto()];
const BASE_WRITERS = [K.pubkey, S1.pubkey].sort();

type ListingExpect =
  | { status: 'listed'; id: string; author: string }
  | { status: 'removed'; reason: string; id: string }
  | null;

interface Case {
  name: string;
  owner?: string;
  d?: string;
  events: NostrEvent[];
  expect: {
    writers: string[] | { refusal: 'too_many_writers' };
    listing?: ListingExpect;
    /** `true`, or the refusal reason of `listingPayability`. */
    payable?: true | string;
    sellingStore?: string | null;
    preferredStore?: string;
    paytoAssets?: { caip19: string; network: string }[];
    /** Every `d` `ownerCatalog` has a word on. */
    catalogDs?: string[];
  };
}

const listed = (event: NostrEvent): ListingExpect => ({
  status: 'listed',
  id: event.id,
  author: event.pubkey,
});
const removed = (reason: string, event: NostrEvent): ListingExpect => ({
  status: 'removed',
  reason,
  id: event.id,
});

const cases: Case[] = [];
function add(entry: Case): void {
  cases.push(entry);
}

{
  const k = version(K, { createdAt: T });
  add({
    name: 'a K version alone is listed, payable in the 10133 coins, sold by the capable S',
    events: [...BASE, k],
    expect: {
      writers: BASE_WRITERS,
      listing: listed(k),
      payable: true,
      sellingStore: S1.pubkey,
      paytoAssets: [{ caip19: USDC_DEVNET, network: 'devnet' }],
      catalogDs: [D],
    },
  });
}
{
  const k = version(K, { createdAt: T });
  const s = version(S1, { createdAt: T + 10, accept: [USDC_DEVNET] });
  add({
    name: 'the newest version across writers wins',
    events: [...BASE, k, s],
    expect: { writers: BASE_WRITERS, listing: listed(s), payable: true },
  });
}
{
  const k = version(K, { createdAt: T });
  const s = version(S1, { createdAt: T });
  const winner = k.id < s.id ? k : s;
  add({
    name: 'a created_at tie across authors goes to the lowest event id',
    events: [...BASE, s, k],
    expect: { writers: BASE_WRITERS, listing: listed(winner) },
  });
}
{
  const k = version(K, { createdAt: T });
  const future = version(S1, { createdAt: HORIZON + 1 });
  add({
    name: 'a version dated beyond now + skew is ignored',
    events: [...BASE, k, future],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const k = version(K, { createdAt: T });
  const edge = version(S1, { createdAt: HORIZON });
  add({
    name: 'a version dated exactly at now + skew counts',
    events: [...BASE, k, edge],
    expect: { writers: BASE_WRITERS, listing: listed(edge) },
  });
}
{
  const k = version(K, { createdAt: T });
  const s = version(S1, { createdAt: T + 5 });
  const tomb = tombstone(S1, T + 10);
  add({
    name: "a writer's tombstone within the window removes d over an older foreign version",
    events: [...BASE, k, s, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb), catalogDs: [D] },
  });
}
{
  const tomb = tombstone(S1, T + 10);
  const k = version(K, { createdAt: T + 20 });
  add({
    name: 'a foreign version newer than a tombstone wins',
    events: [...BASE, tomb, k],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const s = version(S1, { createdAt: T });
  const k = version(K, { createdAt: T + 20 });
  const tomb = tombstone(S1, T + 10);
  add({
    name: 'a tombstone removes only its own versions dated at or before it',
    events: [...BASE, s, tomb, k],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const s = version(S1, { createdAt: T + 30 });
  const tomb = tombstone(S1, T + 10);
  add({
    name: 'an own version newer than its tombstone stands',
    events: [...BASE, s, tomb],
    expect: { writers: BASE_WRITERS, listing: listed(s) },
  });
}
{
  const k = version(K, { createdAt: T });
  const tomb = tombstone(S1, T + 10);
  add({
    name: 'a tombstone within the window with no own version still counts at its date',
    events: [...BASE, k, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb) },
  });
}
{
  const k = version(K, { createdAt: T });
  const tomb = tombstone(S1, FAR);
  add({
    name: 'a far-future tombstone with no own version does not count against foreign versions',
    events: [...BASE, k, tomb],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const s = version(S1, { createdAt: T });
  const tomb = tombstone(S1, FAR);
  add({
    name: 'a far-future tombstone removes its own versions with no future limit',
    events: [...BASE, s, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb) },
  });
}
{
  const k = version(K, { createdAt: T });
  const s = version(S1, { createdAt: T + 10 });
  const tomb = tombstone(S1, FAR);
  add({
    name: 'a far-future own tombstone does not bring back an older foreign version',
    events: [...BASE, k, s, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb) },
  });
}
{
  const s = version(S1, { createdAt: T + 10 });
  const tomb = tombstone(S1, FAR);
  const k = version(K, { createdAt: T + 20 });
  add({
    name: 'a far-future own tombstone does not freeze d: a newer foreign version wins',
    events: [...BASE, s, tomb, k],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const s = version(S1, { createdAt: T + 10 });
  const tomb = tombstone(S1, FAR);
  const k = version(K, { createdAt: T + 10 });
  add({
    name: "a far-future tombstone counted at its own version's date wins the tie there",
    events: [...BASE, k, s, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb) },
  });
}
{
  const k = version(K, { createdAt: T });
  const sFuture = version(S1, { createdAt: FAR - 1 });
  const tomb = tombstone(S1, FAR);
  add({
    name: 'a far-future tombstone whose own version is far-future too does not count',
    events: [...BASE, k, sFuture, tomb],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  // Dated so the version's id sorts first: only the own-removal rule (not the id tie) removes it.
  let offset = 10;
  let s = version(S1, { createdAt: T + offset });
  let tomb = tombstone(S1, T + offset);
  while (s.id > tomb.id) {
    offset += 1;
    s = version(S1, { createdAt: T + offset });
    tomb = tombstone(S1, T + offset);
  }
  const k = version(K, { createdAt: T });
  add({
    name: 'a tombstone dated exactly at its own version removes it',
    events: [...BASE, k, s, tomb],
    expect: { writers: BASE_WRITERS, listing: removed('deleted', tomb) },
  });
}
{
  const tomb = tombstone(S1, FAR);
  add({
    name: 'a far-future tombstone alone is no word on d',
    events: [...BASE, tomb],
    expect: { writers: BASE_WRITERS, listing: null, catalogDs: [] },
  });
}
{
  const k = version(K, { createdAt: T });
  const hidden = version(S1, { createdAt: T + 10, visibility: 'hidden' });
  add({
    name: 'a hidden newest version removes d, no fallback',
    events: [...BASE, k, hidden],
    expect: { writers: BASE_WRITERS, listing: removed('hidden', hidden) },
  });
}
{
  const k = version(K, { createdAt: T });
  const expired = version(S1, {
    createdAt: T + 10,
    extraTags: [['expiration', String(T + 20)]],
  });
  add({
    name: 'an expired newest version removes d, no fallback',
    events: [...BASE, k, expired],
    expect: { writers: BASE_WRITERS, listing: removed('expired', expired) },
  });
}
{
  const k = version(K, { createdAt: T });
  const broken = rawVersion(S1, T + 10, [
    ['d', D],
    ['title', 'No price'],
  ]);
  add({
    name: 'an unparseable newest version removes d, no fallback',
    events: [...BASE, k, broken],
    expect: { writers: BASE_WRITERS, listing: removed('unparseable', broken) },
  });
}
{
  const s = version(S1, { createdAt: T, accept: [USDC_DEVNET] });
  const forged = { ...version(K, { createdAt: T + 10 }), sig: s.sig };
  add({
    name: 'a version with a bad signature is skipped',
    events: [...BASE, s, forged],
    expect: { writers: BASE_WRITERS, listing: listed(s) },
  });
}
{
  const s = version(S1, { createdAt: T, accept: [USDC_DEVNET] });
  const eur = version(K, { createdAt: T + 10, currency: 'EUR' });
  add({
    name: 'a non-USD newest version is listed but not payable, no fallback to an older payable one',
    events: [...BASE, s, eur],
    expect: { writers: BASE_WRITERS, listing: listed(eur), payable: 'not_usd' },
  });
}
{
  const variants = version(K, { createdAt: T, variants: true });
  add({
    name: 'a version with options and variants is not payable',
    events: [...BASE, variants],
    expect: { writers: BASE_WRITERS, listing: listed(variants), payable: 'variants' },
  });
}
{
  const from = version(K, { createdAt: T, priceFrom: true });
  add({
    name: 'a version with price-from is not payable',
    events: [...BASE, from],
    expect: { writers: BASE_WRITERS, listing: listed(from), payable: 'variants' },
  });
}
{
  const monthly = version(K, { createdAt: T, frequency: 'month' });
  add({
    name: 'a subscription price is not payable',
    events: [...BASE, monthly],
    expect: { writers: BASE_WRITERS, listing: listed(monthly), payable: 'subscription' },
  });
}
{
  const zero = version(K, { createdAt: T, price: '0' });
  add({
    name: 'a zero price is not payable',
    events: [...BASE, zero],
    expect: { writers: BASE_WRITERS, listing: listed(zero), payable: 'bad_price' },
  });
}
{
  const fine = version(K, { createdAt: T, price: '1.0000001' });
  add({
    name: "a price past PayCore's 6 decimals is not payable",
    events: [...BASE, fine],
    expect: { writers: BASE_WRITERS, listing: listed(fine), payable: 'bad_price' },
  });
}
{
  const soldOut = version(K, { createdAt: T, visibility: 'sold-out' });
  add({
    name: 'a sold-out version is listed, not payable',
    events: [...BASE, soldOut],
    expect: { writers: BASE_WRITERS, listing: listed(soldOut), payable: 'not_on_sale' },
  });
}
{
  const preOrder = version(K, { createdAt: T, visibility: 'pre-order' });
  add({
    name: 'a pre-order version is payable',
    events: [...BASE, preOrder],
    expect: { writers: BASE_WRITERS, listing: listed(preOrder), payable: true },
  });
}
{
  const mixedPayto = payto([
    { caip19: USDC_DEVNET, address: WALLET },
    { caip19: USDC_MAINNET, address: WALLET },
  ]);
  const k = version(K, { createdAt: T });
  const events = [catalogAuth(K), storeAuth(S1), profile(S1), mixedPayto, k];
  add({
    name: 'a version without accept over a 10133 on two networks is not payable',
    events,
    expect: {
      writers: BASE_WRITERS,
      listing: listed(k),
      payable: 'mixed_networks',
      paytoAssets: [
        { caip19: USDC_DEVNET, network: 'devnet' },
        { caip19: USDC_MAINNET, network: 'mainnet' },
      ],
    },
  });
}
{
  const mixedPayto = payto([
    { caip19: USDC_DEVNET, address: WALLET },
    { caip19: USDC_MAINNET, address: WALLET },
  ]);
  const s = version(S1, { createdAt: T, accept: [USDC_DEVNET] });
  add({
    name: 'accept cuts the 10133 coins to one network',
    events: [catalogAuth(K), storeAuth(S1), profile(S1), mixedPayto, s],
    expect: { writers: BASE_WRITERS, listing: listed(s), payable: true },
  });
}
{
  const s = version(S1, { createdAt: T, accept: [USDC_MAINNET] });
  add({
    name: 'an accept naming no 10133 coin is not payable',
    events: [...BASE, s],
    expect: { writers: BASE_WRITERS, listing: listed(s), payable: 'no_coins' },
  });
}
{
  const dropped = sign(
    {
      kind: 10133,
      created_at: T - 1000,
      tags: [
        ['accept', USDC_DEVNET, 'not-a-solana-address'],
        ['accept', 'solana:unknownchain/token:abc', WALLET],
        ['accept', 'eip155:1/token:0x0000000000000000000000000000000000000001', WALLET],
      ],
      content: '',
    },
    OWNER,
  );
  const k = version(K, { createdAt: T });
  add({
    name: 'paytoAssets keeps a target parsePayto drops (bad address), and drops unknown chains and wrong namespaces',
    events: [catalogAuth(K), storeAuth(S1), profile(S1), dropped, k],
    expect: {
      writers: BASE_WRITERS,
      listing: listed(k),
      payable: true,
      paytoAssets: [{ caip19: USDC_DEVNET, network: 'devnet' }],
    },
  });
}
{
  const k = version(K, { createdAt: T + 10 });
  const s = version(S1, { createdAt: T });
  const revocation = sign(buildStoreRevocationEvent(K.pubkey, T, KIND_CATALOG_AUTH), OWNER);
  add({
    name: "a revoked writer's versions do not count",
    events: [...BASE, k, s, revocation],
    expect: { writers: [S1.pubkey], listing: listed(s) },
  });
}
{
  const k = version(K, { createdAt: T + 10 });
  const s = version(S1, { createdAt: T });
  const deletion = sign(
    {
      kind: 5,
      created_at: T,
      tags: [['a', `${KIND_CATALOG_AUTH}:${OWNER.pubkey}:${K.pubkey}`]],
      content: '',
    },
    OWNER,
  );
  add({
    name: "a NIP-09 deletion of a writer's 30497 takes it out",
    events: [...BASE, k, s, deletion],
    expect: { writers: [S1.pubkey], listing: listed(s) },
  });
}
{
  const k = version(K, { createdAt: T + 10 });
  const s = version(S1, { createdAt: T });
  const events = [
    catalogAuth(K, { expiresAt: NOW - 1 }),
    storeAuth(S1),
    profile(S1),
    payto(),
    k,
    s,
  ];
  add({
    name: 'an expired 30497 is no writer',
    events,
    expect: { writers: [S1.pubkey], listing: listed(s) },
  });
}
{
  const k = version(K, { createdAt: T });
  const foreign = sign(
    {
      kind: 5,
      created_at: T + 10,
      tags: [['a', `30402:${K.pubkey}:${D}`]],
      content: '',
    },
    S1,
  );
  add({
    name: "a writer's deletion of another writer's address does nothing",
    events: [...BASE, k, foreign],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const k = version(K, { createdAt: T });
  const stranger = key('stranger');
  const outsider = version(stranger, { createdAt: T + 10 });
  add({
    name: 'a version by a key the owner does not authorize is ignored',
    events: [...BASE, k, outsider],
    expect: { writers: BASE_WRITERS, listing: listed(k) },
  });
}
{
  const dot = rawVersion(K, T, [
    ['d', '.'],
    ['title', 'Dot'],
    ['price', '1', 'USD'],
  ]);
  const dotDot = rawVersion(K, T, [
    ['d', '..'],
    ['title', 'Dot dot'],
    ['price', '1', 'USD'],
  ]);
  const k = version(K, { createdAt: T });
  add({
    name: 'a d of . or .. is never in the owner catalog',
    d: '.',
    events: [...BASE, dot, dotDot, k],
    expect: { writers: BASE_WRITERS, listing: null, catalogDs: [D] },
  });
}
{
  const k = version(K, { createdAt: T, d: 'a:b.c_d-1' });
  add({
    name: 'a d with : . _ - is in the owner catalog',
    d: 'a:b.c_d-1',
    events: [...BASE, k],
    expect: { writers: BASE_WRITERS, listing: listed(k), catalogDs: ['a:b.c_d-1'] },
  });
}
{
  add({
    name: 'no writer has a word on d',
    events: [...BASE],
    expect: { writers: BASE_WRITERS, listing: null, catalogDs: [] },
  });
}
{
  const s2Profile = profile(S2);
  const k = version(K, { createdAt: T });
  const lower = [S1.pubkey, S2.pubkey].sort()[0] ?? '';
  const events = [...BASE, storeAuth(S2), s2Profile, k];
  const writers = [K.pubkey, S1.pubkey, S2.pubkey].sort();
  add({
    name: 'two capable S stores: the lowest pubkey sells',
    events,
    expect: { writers, listing: listed(k), sellingStore: lower },
  });
  const higher = [S1.pubkey, S2.pubkey].sort()[1] ?? '';
  add({
    name: "two capable S stores: the config's catalogKey sells when it is one",
    events,
    expect: { writers, listing: listed(k), sellingStore: higher, preferredStore: higher },
  });
  add({
    name: 'a preferred key that is not a capable store is passed over',
    events,
    expect: { writers, listing: listed(k), sellingStore: lower, preferredStore: K.pubkey },
  });
}
{
  const notCapable = profile(S2, { catalog: false });
  const k = version(K, { createdAt: T });
  const events = [
    catalogAuth(K),
    storeAuth(S1),
    profile(S1, { catalog: false }),
    storeAuth(S2),
    notCapable,
    payto(),
    k,
  ];
  add({
    name: 'no store declares the capability: no selling store',
    events,
    expect: {
      writers: [K.pubkey, S1.pubkey, S2.pubkey].sort(),
      listing: listed(k),
      sellingStore: null,
    },
  });
}
{
  const elsewhere = profile(S2, { owner: OTHER_OWNER });
  const k = version(K, { createdAt: T });
  const events = [catalogAuth(K), storeAuth(S2), elsewhere, payto(), k];
  add({
    name: 'a capable store naming another owner never sells this catalog',
    events,
    expect: { writers: [K.pubkey, S2.pubkey].sort(), listing: listed(k), sellingStore: null },
  });
}
{
  const many = Array.from({ length: 33 }, (_unused, index) => catalogAuth(key(`writer-${index}`)));
  add({
    name: 'more than 32 writers fails closed',
    events: [...many, payto()],
    expect: { writers: { refusal: 'too_many_writers' } },
  });
}
{
  const many = Array.from({ length: 32 }, (_unused, index) => catalogAuth(key(`writer-${index}`)));
  add({
    name: 'exactly 32 writers is read',
    events: [...many, payto()],
    expect: {
      writers: Array.from({ length: 32 }, (_unused, index) => key(`writer-${index}`).pubkey).sort(),
      listing: null,
    },
  });
}

const fixture = {
  description:
    'Owner-catalog vectors (docs/plans/owner-catalog.md). For each case: catalogWriters(events, owner, now); then ownerListing(events, writers, d, now); payable = listingPayability(listing, paytoAssets(newest owner 10133), now); sellingStore(events, owner, now, preferredStore); ownerCatalog ds.',
  now: NOW,
  owner: OWNER.pubkey,
  d: D,
  keys: { owner: OWNER.pubkey, k: K.pubkey, s1: S1.pubkey, s2: S2.pubkey },
  cases,
};

writeFileSync(
  new URL('./owner-catalog.json', import.meta.url),
  `${JSON.stringify(fixture, null, 2)}\n`,
);
