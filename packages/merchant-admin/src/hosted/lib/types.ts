/**
 * What PayCore's server answers hosted mode (`packages/paycore-server/src/admin/api.ts`,
 * `/v1/meta`), as JSON: fields the server leaves undefined are absent.
 */
import type { EventTemplate, NostrEvent } from 'nostr-tools';

export type Network = 'mainnet' | 'devnet';

export type StoreStatus = 'pending' | 'active' | 'degraded' | 'halted' | 'suspending' | 'suspended';

export type EvmCredit = 'fast' | 'safe';

/** The owner event kinds the server prepares: 10133 (payout list), 30490 (authorization). */
export type OwnerEventKind = 10133 | 30490;

export interface Payout {
  caip19: string;
  address: string;
  signature?: string;
}

/** `GET /v1/meta`: public, unsigned. */
export interface Meta {
  /** The server's `PAYCORE_PUBLIC_BASE`: what NIP-98 `u` is checked against. */
  publicBase: string;
  operator: string;
  networks: Partial<Record<Network, { coins: string[] }>>;
  /** The inbox relays a store may name. */
  inboxRelays: string[];
  pendingMaxProducts: number;
  /** Moving a store to a new owner key is on (`PAYCORE_STORE_MOVES`); false when the server does not say. */
  storeMoves: boolean;
  /** The stores sell their owner's catalog, every writer's products (`PAYCORE_CATALOG`, D11); false when not said. */
  catalog: boolean;
  /**
   * How a store's products leave the owner catalog when it is removed (D5):
   * only `compromised` (a review, then its own events are dropped). Empty
   * when the server does not say.
   */
  storeRemovalModes: string[];
}

export interface StoreConfig {
  name: string;
  nip05?: string;
  network: Network;
  draftPayouts: Payout[];
  evmCredit: EvmCredit;
  webhookUrl?: string;
  inboxRelays: string[];
  activeInboxRelays: string[];
  revision: number;
  updatedAt: number;
}

/** An O-signed event the server holds, and when it reached the relays. */
export interface CommittedOwnerEvent {
  event: NostrEvent;
  committedAt: number;
  publishedAt: number | null;
}

/** `GET /v1/admin/store`. */
export interface StoreView {
  owner: string;
  storePubkey: string;
  status: StoreStatus;
  /** Open alert kinds (never their texts): the admin says each in a fixed sentence. */
  alerts: string[];
  tier: string | null;
  /** The cap that applies: the tier's, or the pending one. */
  maxProducts: number | null;
  suspendingSince: number | null;
  createdAt: number;
  config: StoreConfig | null;
  activePayouts: { createdAt: number; payouts: Payout[] } | null;
  webhookSecretSet: boolean;
  payouts: { needsSigning: boolean };
  ownerEvents: { payto: CommittedOwnerEvent | null; auth: CommittedOwnerEvent | null };
  /**
   * The store moved to this owner key and the relays do not name it yet: the
   * store still sells on the former owner's terms, so payout edits wait.
   */
  switching?: boolean;
}

export interface CreateStoreInput {
  name: string;
  network: Network;
  nip05?: string;
}

/** The whole config, built from the last read plus the edit, at the revision it was read at. */
export interface ConfigInput {
  name: string;
  nip05?: string;
  payouts: Payout[];
  evmCredit?: EvmCredit;
  webhookUrl?: string | null;
  inboxRelays: string[];
  expectedRevision: number;
}

export interface ProductRecord {
  d: string;
  title: string;
  description: string;
  summary?: string;
  url?: string;
  priceUsd: string;
  onSale: boolean;
  /** The owner catalog's version this draft was saved from (D6), when the admin named one. */
  basedOn?: string;
  updatedAt: number;
}

export interface ProductInput {
  title: string;
  description: string;
  summary?: string;
  url?: string;
  priceUsd: string;
  onSale?: boolean;
  /** The owner catalog's version the edit was made from (D6): its effective event id. */
  basedOn?: string;
}

/** The fields of a version PayCore does not edit: shown read-only, kept by every edit. */
export interface CatalogReadOnly {
  images: string[];
  topics: string[];
  links: string[];
  attrs: { name: string; value: string }[];
  sku?: string;
  sourceId?: string;
  options: number;
  variants: number;
  priceFrom: boolean;
}

/**
 * One `d` of the owner catalog as the server read it (`relays`: from the offer
 * relays; `watcher`: the catalog watcher's cache, fewer fields): its effective
 * version or what removes it, by whichever key of the owner wrote it.
 */
export interface CatalogEntry {
  d: string;
  /** The effective event; absent in the watcher's cache once no writer has a word on it. */
  id?: string;
  author?: string;
  createdAt?: number;
  /** The store's own version. */
  own: boolean;
  status?: 'listed' | 'removed';
  removal?: string;
  title?: string;
  summary?: string;
  description?: string;
  price?: { amount: string; currency: string };
  visibility?: string;
  payable?: boolean;
  /** The watcher's cache: its USD price when last payable, and whether the store offers it now. */
  priceUsd?: string;
  onSale?: boolean;
  readOnly?: CatalogReadOnly;
}

/** Another writer's version dated beyond the skew window: it replaces the store's edit once its date comes. */
export interface PendingVersion {
  d: string;
  author: string;
  createdAt: number;
}

export interface CatalogView {
  /** The stores sell the owner catalog (D11). */
  enabled: boolean;
  source: 'relays' | 'watcher';
  entries: CatalogEntry[];
  pending?: PendingVersion[];
}

/** `GET /v1/admin/products`: the store's drafts and the owner catalog they sit in. */
export interface ProductsAnswer {
  products: ProductRecord[];
  /** Absent from a server older than the owner catalog. */
  catalog?: CatalogView;
}

/** `GET /v1/admin/products/<d>`: the draft (if any) and the product's effective version. */
export interface ProductAnswer {
  product: ProductRecord | null;
  catalog?: {
    enabled: boolean;
    source: 'relays' | 'watcher';
    effective: CatalogEntry | null;
    pending?: PendingVersion[];
  };
}

export type RequestState = 'pending' | 'applied' | 'failed';

/** A queued change the store's holder applies. `result` is a whitelisted shape, never a raw text. */
export interface RequestView {
  id: string;
  kind: string;
  state: RequestState;
  result: unknown;
  createdAt: number;
  appliedAt: number | null;
}

/** An answer that follows a queued request: applied (200), failed (422), or still pending (202). */
export interface RequestAnswer {
  request: { id: string; state: 'pending' } | RequestView;
}

export interface CommitAnswer {
  id: string;
  alreadyCommitted?: true;
  request?: RequestAnswer['request'];
}

export interface OrderView {
  key: string;
  buyerPubkey: string;
  orderId: string;
  product: string;
  /** The product's current title by `d`; null when it was deleted. */
  productTitle?: string | null;
  createdAt: number;
  email?: string;
  customerRef?: string;
  reportedTxs: string[];
  paid?: {
    signature: string;
    amount: string;
    fee: string;
    caip19: string;
    medium: string;
    blockTime: number;
  };
  webhook?: { state: string; attempts: number; lastStatus?: number };
  deliveredAt?: number;
}

/**
 * A payment to the owner that matched no terms (D11: a buyer whose client read
 * a retired price): refund it, then answer the order by hand as refunded, or
 * dismiss it once refunded some other way.
 */
export interface RefundableView {
  key: string;
  buyerPubkey: string;
  orderId: string;
  product: string;
  reference: string;
  createdAt: number;
  payments: { tx: string; caip19: string; at: number }[];
}

export interface OrdersView {
  orders: OrderView[];
  answeredByHand: Record<string, { kind: string; tx?: string; amount?: string; caip19?: string }>;
  unresolvedPayments: { key: string; tx: string; at: number }[];
  /** Absent from a server older than the owner catalog. */
  refundable?: RefundableView[];
}

export type HandInput =
  | { kind: 'complete' }
  | { kind: 'refunded'; tx: string; amount: string; asset?: string }
  /** D11: stop listing the order's unmatched payments as refundable (refunded some other way). */
  | { kind: 'dismiss' };

/** `POST /v1/admin/store/move/prepare`: what the move asks for. */
export interface MovePrepareInput {
  /** The new owner key O', hex. */
  to: string;
  /** Every active payout, proven for O' by its wallet. */
  payouts: Payout[];
}

/**
 * What the server prepared: O' signs the payout list and the authorization,
 * O signs the revocation of its own authorization (none when O never had one).
 */
export interface MoveTemplates {
  to?: string;
  payto: EventTemplate;
  auth: EventTemplate;
  revocation?: EventTemplate | null;
  /**
   * O''s catalog-key authorizations (30497), one per writer key O authorizes:
   * signed by O', in this order, so the keys that write the owner catalog keep
   * writing it after the move. Absent from a server older than the owner catalog.
   */
  grants?: EventTemplate[];
  expiresAt: number;
}

/** `POST /v1/admin/store/move`: the prepared events, signed. */
export interface MoveInput {
  to: string;
  payto: NostrEvent;
  auth: NostrEvent;
  revocation?: NostrEvent;
  /** O''s signed writer grants, in the order prepare gave their templates. */
  grants?: NostrEvent[];
}

/**
 * The move's answer: the store's setup request, read by O' (null for a
 * pending store: nothing to set up before its activation). The same move
 * again answers `alreadyMoved` with that request's id.
 */
export interface MoveAnswer {
  request?: RequestAnswer['request'] | null;
  alreadyMoved?: true;
  requestId?: string | null;
}
