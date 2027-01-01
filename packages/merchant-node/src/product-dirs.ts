/**
 * Product directories (D7): a `d` in the plain directory alphabet that does not
 * start with `x-` is its own directory name; any other owner-catalog `d` is
 * `x-` + lowercase RFC 4648 base32 (no padding) of its UTF-8. A literal `x-...`
 * directory that existed before this rule (e.g. `x-wing`) stays literal: the
 * ledger records it at the upgrade. A name is read as an encoding only when it
 * is canonical and not a recorded literal. Pure: no `node:*`.
 */
import { PRODUCT_D_RE } from './product-rules';

/** The directory alphabet before owner-catalog ids: a letter or digit, then letters, digits, dots, dashes, underscores. */
export const PLAIN_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The prefix of an encoded directory name. */
export const ENCODED_DIR_PREFIX = 'x-';

/** The longest directory name the rule makes: `x-` + base32 of 128 bytes, under NAME_MAX 255. */
export const MAX_PRODUCT_DIR_NAME = 207;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE32_BITS = 5;
const BYTE_BITS = 8;
/** Valid base32 lengths without padding, modulo 8 (1, 3 and 6 never come out of whole bytes). */
const BASE32_TAIL_LENGTHS: readonly number[] = [0, 2, 4, 5, 7];

/** Whether `d` keeps its own name as a directory. */
export function isPlainD(d: string): boolean {
  return PLAIN_DIR_RE.test(d) && !d.startsWith(ENCODED_DIR_PREFIX);
}

function base32Encode(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << BYTE_BITS) | byte;
    bits += BYTE_BITS;
    while (bits >= BASE32_BITS) {
      bits -= BASE32_BITS;
      out += BASE32_ALPHABET.charAt((buffer >> bits) & 0x1f);
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) {
    out += BASE32_ALPHABET.charAt((buffer << (BASE32_BITS - bits)) & 0x1f);
  }
  return out;
}

/** Strict base32: the alphabet, a length whole bytes give, and zero padding bits; else `undefined`. */
function base32Decode(text: string): Uint8Array | undefined {
  if (text.length === 0 || !BASE32_TAIL_LENGTHS.includes(text.length % BYTE_BITS)) {
    return undefined;
  }
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value === -1) {
      return undefined;
    }
    buffer = (buffer << BASE32_BITS) | value;
    bits += BASE32_BITS;
    if (bits >= BYTE_BITS) {
      bits -= BYTE_BITS;
      bytes.push((buffer >> bits) & 0xff);
    }
    buffer &= (1 << bits) - 1;
  }
  return buffer === 0 ? Uint8Array.from(bytes) : undefined;
}

/** The directory name of product `d` (an owner-catalog `d`). */
export function productDirName(d: string): string {
  if (!PRODUCT_D_RE.test(d)) {
    throw new Error(`not a product id: ${JSON.stringify(d)}`);
  }
  if (isPlainD(d)) {
    return d;
  }
  return `${ENCODED_DIR_PREFIX}${base32Encode(new TextEncoder().encode(d))}`;
}

/** The `d` a canonical encoded name stands for: it decodes, would be encoded, and encodes back to `name`. */
function decodedD(name: string): string | undefined {
  if (!name.startsWith(ENCODED_DIR_PREFIX) || name.length > MAX_PRODUCT_DIR_NAME) {
    return undefined;
  }
  const bytes = base32Decode(name.slice(ENCODED_DIR_PREFIX.length));
  if (bytes === undefined) {
    return undefined;
  }
  let d: string;
  try {
    d = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (!PRODUCT_D_RE.test(d) || isPlainD(d) || productDirName(d) !== name) {
    return undefined;
  }
  return d;
}

/**
 * The `d` of directory `name`, or `undefined` when it names none. `literals`:
 * the `x-` names the ledger recorded as literal at the upgrade; `undefined`
 * (a home this version has not upgraded yet) reads every `x-` name literally,
 * as every node before did.
 */
export function productDOfDir(
  name: string,
  literals: ReadonlySet<string> | undefined,
): string | undefined {
  if (name.startsWith(ENCODED_DIR_PREFIX)) {
    if (literals === undefined || literals.has(name)) {
      return PLAIN_DIR_RE.test(name) ? name : undefined;
    }
    const d = decodedD(name);
    if (d !== undefined) {
      return d;
    }
  }
  return PLAIN_DIR_RE.test(name) ? name : undefined;
}

/**
 * The directory product `d` lives in: a recorded literal `x-...` name is its
 * own id's directory, so an id that a literal spells is never encoded beside it.
 */
export function dirForD(d: string, literals: ReadonlySet<string> | undefined): string {
  if (d.startsWith(ENCODED_DIR_PREFIX) && (literals === undefined || literals.has(d))) {
    return d;
  }
  return productDirName(d);
}

/** The `x-` names among `names`: recorded as literal when a home is first upgraded. */
export function literalDirsAtUpgrade(names: Iterable<string>): string[] {
  return [...names].filter((name) => name.startsWith(ENCODED_DIR_PREFIX)).sort();
}

/**
 * Why a new directory for `d` may not be made (`pull`, directory creation), or
 * `undefined`: its name is a recorded literal (it already stands for another
 * id), or folds onto an existing directory's name under case folding (two
 * names a case-insensitive disk keeps as one).
 */
export function newDirProblem(
  d: string,
  existing: Iterable<string>,
  literals: ReadonlySet<string> | undefined,
): string | undefined {
  const name = dirForD(d, literals);
  if (literals?.has(name) === true && productDOfDir(name, literals) !== d) {
    return `products/${name} is a literal directory of another product: rename it first`;
  }
  const folded = name.toLowerCase();
  for (const other of existing) {
    if (other !== name && other.toLowerCase() === folded) {
      return `products/${name} folds onto products/${other} under case folding: rename one of them first`;
    }
  }
  return undefined;
}

/** One `d` the node knows, and whether it has a directory or a ledger history. */
export interface KnownD {
  d: string;
  hasDir: boolean;
  hasHistory: boolean;
}

/**
 * `d`s that are equal under case folding (D7): per product, never the whole
 * node. In each group the `d`s with neither a directory nor a ledger history
 * are refused; when more than one has history (or a directory), all of those
 * are refused too, with a warning each.
 */
export function caseFoldRefusals(known: Iterable<KnownD>): Map<string, string> {
  const merged = new Map<string, KnownD>();
  for (const entry of known) {
    const seen = merged.get(entry.d);
    merged.set(entry.d, {
      d: entry.d,
      hasDir: entry.hasDir || seen?.hasDir === true,
      hasHistory: entry.hasHistory || seen?.hasHistory === true,
    });
  }
  const groups = new Map<string, KnownD[]>();
  for (const entry of merged.values()) {
    const key = entry.d.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const refused = new Map<string, string>();
  for (const group of groups.values()) {
    const ds = group.map((entry) => entry.d);
    if (ds.length < 2) {
      continue;
    }
    const others = (d: string) => ds.filter((other) => other !== d).join(', ');
    const anchored = group.filter((entry) => entry.hasDir || entry.hasHistory);
    for (const entry of group) {
      const lone = !entry.hasDir && !entry.hasHistory;
      if (lone || anchored.length > 1) {
        refused.set(
          entry.d,
          `products/${entry.d} is the same id as ${others(entry.d)} under case folding: it is not sold until one of them is renamed`,
        );
      }
    }
  }
  return refused;
}
