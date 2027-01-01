/**
 * The rollout inventory's answers on this device (owner catalog D5): the
 * writer keys (public keys only) the owner chose to keep. A per-device
 * convenience: cleared or blocked storage only means the inventory asks again.
 */
const INVENTORY_PREFIX = 'askr:writer-inventory:';

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** The writers this owner chose to keep in the inventory on this device. */
export function keptWriters(owner: string): Set<string> {
  try {
    const text = storage()?.getItem(`${INVENTORY_PREFIX}${owner}`);
    const parsed: unknown = text === null || text === undefined ? [] : JSON.parse(text);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

/** Remember that the owner keeps `key` as a writer. */
export function keepWriter(owner: string, key: string): Set<string> {
  const kept = keptWriters(owner).add(key);
  try {
    storage()?.setItem(`${INVENTORY_PREFIX}${owner}`, JSON.stringify([...kept]));
  } catch {
    // Per-device convenience only: the inventory asks again next time.
  }
  return kept;
}
