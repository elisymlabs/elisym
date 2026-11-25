import { ApiError } from './api';

/** Why the server refused an authorization (`packages/askr-server/src/admin/nip98.ts`, plus replay). */
const UNAUTHORIZED_REASONS: Readonly<Record<string, string>> = {
  missing: 'The request was not signed. Sign in again and retry.',
  malformed: 'The request signature could not be read. Sign in again and retry.',
  signature: 'The request signature is not valid. Sign in again and retry.',
  stale:
    "Your computer's clock is off by more than a minute, so the server did not accept the request. Set the clock to the correct time and retry.",
  url: 'The request was signed for another address than this server. Open the admin from its own address and retry.',
  method: 'The request was signed for another action. Retry.',
  payload: 'The request content does not match its signature. Retry.',
  replay: 'This exact request was already sent once. Retry.',
};

/** Why the server refused an O-signed event (`refusal()` and `addEvents` in the server). */
const BAD_EVENT_REASONS: Readonly<Record<string, string>> = {
  too_large: 'One of the signed events is too large to store.',
  signature:
    "One of the changes is not signed by this store's secret key. Sign in again and retry.",
  future:
    "One of the signed events is dated in the future. Check your computer's clock and sign again.",
  config_assistant:
    "The store settings name another assistant than the server's. Press Refresh at the top, then save again.",
  auth_key: 'A catalog key authorization does not name a valid key.',
  deletion_target: 'A deletion may only remove this store owner settings or key authorizations.',
  kind: 'The server does not store this kind of event.',
  stale_config:
    'Newer store settings are already saved. Press Refresh at the top to see them, then make your change again.',
};

const CODES: Readonly<Record<string, string>> = {
  network: 'The server could not be reached. Check your connection and retry.',
  unexpected: 'The server gave an unexpected answer. Retry in a moment.',
  no_store: 'There is no store with this Store ID.',
  key_in_use:
    'This new key already belongs to a store, or once did. Go back and use another: clear "I already made and saved a new secret key" to get a fresh one.',
  moved:
    'This secret key was replaced, so it opens no store. Sign in with the new key; if you did not replace it, take your store back with "Lost your secret key?" on the sign-in page.',
  read_failed: "Your store's settings could not be read just now. Retry in a moment.",
  not_ready: "Your store's catalog is still loading on the server. Retry in a minute.",
  schema_by_merchant_key:
    'Your products are signed with your own catalog key: publish your fields with the SDK, the MCP tool or the CLI.',
  bad_schema: 'Some fields are not valid. Check the names, labels and values, then publish again.',
  partial_replace:
    'This draft is partial: replacing the catalog would hide products it did not read. Apply it without replacing the catalog.',
  import_admin_only:
    'Imports write your products here, so they need the products to be kept here: switch the product source to this admin first.',
  busy: 'Imports are busy right now. Retry in a few minutes.',
  media_busy: 'Too many photos are being processed. Try again in a minute.',
  schema_busy:
    'Your fields are being published by another request right now. Wait a moment, read them again, then retry.',
  import_rows: 'Some rows cannot be applied. Fix or skip the rows shown and apply again.',
  bad_uploads: 'Some files are missing or already used by another import. Upload them again.',
  too_large: 'These files are too large for one import. Use at most 10 files and 40 MB in all.',
  no_such_product:
    'The product this row is matched to is no longer in your catalog. Match it again.',
  same_product_twice: 'Two rows update the same product. Skip one, or match it to another product.',
  value_not_in_draft:
    'Confirm only values the import found. Edit the product afterwards to add others.',
  no_price: 'A new product needs a price. Add it, or skip the row.',
  d_taken:
    'A new product would take the ID of a product you already have. Have the row update that product, or skip it.',
  strict_lost:
    'A product this import updates lost part of a safety field. Set that field in the product, then apply again, or skip the row.',
  language_not_shown:
    'Your storefront does not show that language. Add it in Settings, Storefront, first.',
  media_in_use:
    'This image is still used by a product or as your logo. Remove it there first, then delete it.',
  not_an_image: 'That file is not an image we can read. Use a JPEG, PNG or WebP photo.',
  media_full:
    'Your plan has no room for more images. Delete ones you no longer use, or choose a bigger plan.',
  unsupported_file:
    'That file type is not supported. Use a photo (JPEG, PNG, WebP), a PDF, a spreadsheet (XLSX, CSV) or text.',
  uploads_full:
    'Too many files are waiting to be imported. Finish or discard the import in progress, then retry.',
  too_many_qr_codes:
    'Your plan has no room for another QR code. Archive one you no longer use, or choose a bigger plan.',
  slug_refused:
    'This page address cannot be used. Pick another: 3 to 40 lowercase letters, digits and hyphens.',
  proof_running:
    "Your store's site is being checked for another request right now. Retry in a minute.",
  moved_meanwhile: 'Your store was moved by another request while your site was checked. Retry.',
  shopify_onboarding:
    'This store is still being set up in the Askr app in Shopify. Finish the setup there first.',
  shopify_billing:
    'This store is linked to a Shopify shop, so its plan is chosen in the Askr app in Shopify.',
  uninstalled: 'The Askr app is not installed on this shop. Install it again, then retry.',
  not_onboarded: 'Askr is not set up for this shop yet. Reload the app to set it up.',
  owner_managed:
    'You manage this store with your own owner key, so the app does not change its settings.',
  shopify_refused: 'Shopify did not answer the app just now. Reload the app and retry.',
  shopify_reauth: 'Shopify needs the app to be opened again. Reload the app and retry.',
  bad_settings:
    'Some settings are not valid: each domain must be a full https address like https://shop.example. Check the fields and save again.',
  onboarding_expired: 'This setup took too long and expired. Start again.',
  onboarding_replaced: 'Someone else started the setup meanwhile. Start again.',
  not_onboarding: 'This setup is no longer waiting to be finished. Start again.',
  onboarded: 'Askr is already set up for this shop.',
  owner_taken: 'This key already belongs to an Askr store. Start again: a new key will be made.',
  bad_events: 'The setup could not be signed correctly. Start again.',
  managed_by_delegate:
    'This store is managed by the Askr app in Shopify. Change it there, from your Shopify admin.',
  too_many_origins:
    'Too many storefront domains: your shop keeps its own two, and you can add 18 more at most.',
  shopify_managed:
    'This product source is managed by the Askr app in Shopify and follows your shop there.',
  shopify_linked:
    'This store is linked to a Shopify shop, so its key cannot be replaced from here. Manage it from the Askr app in Shopify.',
  not_found: 'The server does not know this action.',
  bad_request: 'The server could not read the request. Check the fields and retry.',
  bad_email: 'That email address was not accepted. Enter one like you@yourshop.com.',
  rate_limited: 'Too many tries from this address. Try again in an hour.',
  too_many_events:
    'Too many changes are waiting to be published. Wait until your store is active and the waiting changes are published, then retry.',
  invalid_items: 'Some products are not valid. Fix the rows shown and retry.',
  invalid_values:
    "Some field values are not in the store's fields. Fix the products shown, or the fields, and retry.",
  sync_running:
    'A product sync or connector preview is already running for this store. Wait for it to finish, then retry.',
  inactive:
    'Your store is not active yet: products, policies and the connector work once it is. If it has no plan yet, choose one in Billing; otherwise message us with your Store ID.',
  no_settings: 'Save your settings first, then choose a plan.',
  free_unavailable: 'Free is not available right now. Message us with your Store ID.',
  capacity_reached: 'Free is not available right now. Message us with your Store ID.',
  not_pending: 'Your store is suspended. Message us with your Store ID.',
  operator_managed: "We manage your store's plan. Message us with your Store ID.",
  billing_unavailable: 'Paying here is not available right now. Message us with your Store ID.',
  plan_unavailable: 'Paying here is not available right now. Message us with your Store ID.',
  subscription_exists: 'Your store already has a paid plan: change it under Manage billing.',
  suspended: 'Your store is suspended. Message us with your Store ID.',
  billing_failed: 'Stripe did not answer. Retry in a moment.',
  no_customer: 'There is no billing to manage yet.',
  no_subscription:
    'Your store has no paid plan to change right now. Press Refresh at the top to see its plan.',
  past_due:
    'A payment for your plan failed, so it cannot be changed until it is paid. Update your payment method under Manage billing.',
  cancel_pending:
    'Your plan is canceled at the end of its period, so it cannot be changed. Undo the cancel under Manage billing first.',
  change_scheduled:
    'A change to your plan is already scheduled, so it cannot be changed again. Undo that change under Manage billing if it offers that, otherwise message us with your Store ID.',
  same_plan: 'Your store is already on this plan and billing period.',
  subscription_unexpected:
    'Your subscription cannot be changed from here. Message us with your Store ID.',
  no_connector:
    'No connector is set up for this store. Choose your shop as the product source in Settings and save first.',
  policy_imported:
    'Your Shopify connector is set to import this policy, and each sync puts the shop version back. Change it in Shopify, or turn off policy import in Settings to change it here.',
};

const SITE_FAILURES: Readonly<Record<string, string>> = {
  not_found: 'the tag or file was not found',
  fetch_failed: 'could not be reached',
  blocked: 'refused our check (often a bot filter in front of the site)',
};

/** What went wrong on each site, one sentence, from the server's `failures`. */
function siteFailures(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  const parts = value.flatMap((failure: unknown) => {
    if (typeof failure !== 'object' || failure === null) {
      return [];
    }
    const origin: unknown = Reflect.get(failure, 'origin');
    const reason: unknown = Reflect.get(failure, 'reason');
    return typeof origin === 'string' && typeof reason === 'string'
      ? [`${origin}: ${SITE_FAILURES[reason] ?? 'not proven'}`]
      : [];
  });
  return parts.length === 0 ? '' : `${parts.join('; ')}. `;
}

/** A plain sentence for any error the admin shows. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return error instanceof Error && error.message !== ''
      ? error.message
      : 'Something went wrong. Retry in a moment.';
  }
  if (error.code === 'unauthorized') {
    return (
      UNAUTHORIZED_REASONS[error.reason ?? ''] ??
      'The server did not accept your signature. Sign in again and retry.'
    );
  }
  if (error.code === 'bad_event') {
    return BAD_EVENT_REASONS[error.reason ?? ''] ?? 'The server refused one of the signed events.';
  }
  if (error.code === 'too_many_products') {
    const max = error.detail.max;
    return typeof max === 'number'
      ? `Your plan allows at most ${max} products. Remove some and retry.`
      : 'Your plan does not allow this many products. Remove some and retry.';
  }
  if (error.code === 'too_many_policies') {
    const max = error.detail.max;
    return typeof max === 'number'
      ? `A store has at most ${max} policies. Delete one, or add this text to an existing policy.`
      : 'This store has as many policies as it can have. Delete one, or add this text to an existing policy.';
  }
  if (error.code === 'no_site_yet') {
    const readyAt = error.detail.readyAt;
    return typeof readyAt === 'number'
      ? `Your store has not listed its site long enough to prove it is yours. Try again after ${new Date(readyAt * 1000).toLocaleString()}.`
      : "None of your store's sites can prove it: none is listed, they are on shared hosting (like vercel.app), or they were dropped from the settings, or the store has not been served, for over 30 days. Contact us.";
  }
  if (error.code === 'site_not_proven') {
    const unlisted = error.detail.unlisted;
    const older =
      typeof unlisted === 'number' && unlisted > 0
        ? `${unlisted} site${unlisted === 1 ? '' : 's'} your store listed earlier did not either. `
        : '';
    return `None of your store's sites shows the new Store ID yet. ${siteFailures(error.detail.failures)}${older}Check the tag or file, wait a minute if your site caches pages, and retry.`;
  }
  if (error.code === 'sync_refused') {
    return `The product sync could not start: ${detailMessage(error)}`;
  }
  if (error.code === 'publish_refused') {
    return `The change could not be published: ${detailMessage(error)}`;
  }
  if (error.code === 'unexpected' && error.status === 413) {
    return 'The request is too large for the server. Send fewer products at once.';
  }
  return CODES[error.code] ?? CODES.unexpected ?? '';
}

function detailMessage(error: ApiError): string {
  const message = error.detail.message;
  return typeof message === 'string' && message !== '' ? message : 'no reason given';
}

/** Row-level messages of an `invalid_items` refusal, as "item N: field: message". */
export function invalidItemIssues(error: unknown): string[] {
  if (!(error instanceof ApiError) || error.code !== 'invalid_items') {
    return [];
  }
  const issues = error.detail.issues;
  if (!Array.isArray(issues)) {
    return [];
  }
  return issues.flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null) {
      return [];
    }
    const path: unknown = Reflect.get(issue, 'path');
    const message: unknown = Reflect.get(issue, 'message');
    if (!Array.isArray(path) || typeof message !== 'string') {
      return [];
    }
    const [index, ...field] = path;
    const where = typeof index === 'number' ? `item ${index + 1}` : 'items';
    return [`${where}${field.length > 0 ? `: ${field.join('.')}` : ''}: ${message}`];
  });
}
