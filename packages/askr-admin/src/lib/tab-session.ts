/**
 * Which store this browser tab is signed in as, so a reload of the tab signs in again with the
 * key this device remembers instead of asking for Continue. It lives in sessionStorage: it holds
 * only the Store ID (never a key), and is cleared on Sign out. Browsers keep sessionStorage for a
 * tab they reopen, restore or duplicate, so such a tab signs in again too. A key that is not
 * remembered on the device cannot be used this way.
 */

const TAB_SESSION_KEY = 'askr-admin-tab-session';

function storage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    // Storage blocked (some privacy settings): the tab simply does not sign in again on a reload.
    return undefined;
  }
}

/** Mark this tab as signed in as `store` (hex). */
export function markTabSignedIn(store: string): void {
  try {
    storage()?.setItem(TAB_SESSION_KEY, store);
  } catch {
    // Full or blocked storage: Continue is still there after a reload.
  }
}

/** The store this tab was signed in as before a reload, if any. */
export function tabSignedInStore(): string | undefined {
  try {
    return storage()?.getItem(TAB_SESSION_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Sign out of this tab: a reload asks for Continue again, and no store's import is kept. */
export function clearTabSignedIn(): void {
  try {
    const kept = storage();
    kept?.removeItem(TAB_SESSION_KEY);
    forgetEveryImport(kept);
  } catch {
    // Nothing to clear when storage is blocked.
  }
}

const IMPORT_KEY_PREFIX = 'askr-admin:import:';

function importKey(store: string): string {
  return `${IMPORT_KEY_PREFIX}${store}`;
}

function forgetEveryImport(kept: Storage | undefined): void {
  if (kept === undefined) {
    return;
  }
  const names: string[] = [];
  for (let index = 0; index < kept.length; index += 1) {
    const name = kept.key(index);
    if (name?.startsWith(IMPORT_KEY_PREFIX) === true) {
      names.push(name);
    }
  }
  for (const name of names) {
    kept.removeItem(name);
  }
}

/**
 * The import this tab is running for `store` (5): a reload comes back to its draft. An id only,
 * nothing secret; another store signed in in this tab has its own.
 */
export function keptImportId(store: string): string | undefined {
  try {
    return storage()?.getItem(importKey(store)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Keep the tab's running import of `store`, or forget it with undefined. */
export function keepImportId(store: string, id: string | undefined): void {
  try {
    if (id === undefined) {
      storage()?.removeItem(importKey(store));
    } else {
      storage()?.setItem(importKey(store), id);
    }
  } catch {
    // Blocked storage: a reload starts a new import instead.
  }
}
