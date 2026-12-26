/**
 * Whether source text kept from parsing still says what a node contains.
 *
 * The contents of `CborByteString.value`, `CborArray.items` and the like can
 * be changed after parsing. Output that re-emits the original spelling then
 * has to fall back to one generated from the current contents.
 */

import { CborWriter, type ByteSpan } from '../cbor/encode';
import type { CborItem } from './CborItem';

/** What a node contained when it was parsed. */
interface ParsedEncoding extends ByteSpan {
  /** Shared by all the nodes of one parsed item. */
  bytes: Uint8Array;
}

/**
 * Not a property of the nodes: `bytes` has the contents of other nodes too,
 * which e.g. `JSON.stringify()` would then show for each of them.
 */
const parsedEncodings = new WeakMap<CborItem, ParsedEncoding>();

/** A copy of the contents of a byte string. */
export type BytesCopy = string | Uint8Array;

/** From here on, the overhead of a `Uint8Array` hardly matters. */
const LARGE = 1024;

/**
 * Copy `bytes`. A few bytes take much less memory as a string, with one
 * character for each, than as another `Uint8Array`.
 */
export function copyBytes(bytes: Uint8Array): BytesCopy {
  return bytes.length < LARGE
    ? String.fromCharCode.apply(null, bytes as unknown as number[])
    : new Uint8Array(bytes); // not slice(): a Buffer's shares its memory
}

/** Whether `bytes` are the ones in `copy` from `offset` on. */
export function matchesAt(
  bytes: Uint8Array,
  copy: BytesCopy,
  offset: number
): boolean {
  if (offset + bytes.length > copy.length) return false;
  if (typeof copy === 'string') {
    for (let i = 0; i < bytes.length; i++)
      if (bytes[i] !== copy.charCodeAt(offset + i)) return false;
  } else {
    for (let i = 0; i < bytes.length; i++)
      if (bytes[i] !== copy[offset + i]) return false;
  }
  return true;
}

/**
 * Remember the encoding of `nodes`, which are in the order in which parsing
 * finished: a node comes after those it contains. So going backwards, each
 * part of the tree is encoded only once, however deep the nodes are nested.
 */
export function rememberEncodings(nodes: readonly CborItem[]): void {
  if (nodes.length === 0) return;
  const writer = new CborWriter();
  const spans = new Map<object, ByteSpan | undefined>();
  for (const node of nodes) spans.set(node, undefined);
  writer.spans = spans;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (spans.get(nodes[i]!) !== undefined) continue;
    try {
      nodes[i]!._encode(writer);
    } catch {
      // Can't be encoded, so there is nothing to compare with later
    }
  }
  const bytes = writer.finish();
  for (const node of nodes) {
    const span = spans.get(node);
    if (span) parsedEncodings.set(node, { bytes, ...span });
  }
}

/**
 * Whether `node` still has the encoding it was parsed with. The width of its
 * own head can be left out of that: some callers write it separately.
 */
export function isAsParsed(node: CborItem, ignoreWidth = false): boolean {
  const parsed = parsedEncodings.get(node);
  if (parsed === undefined) return true;
  const then = parsed.bytes.subarray(parsed.start, parsed.end);
  let now: Uint8Array;
  try {
    const writer = new CborWriter(then.length + 9);
    writer.spans = new Map();
    node._encode(writer);
    now = writer.finish();
  } catch {
    return false;
  }
  if (now.length === then.length && matchesAt(now, then, 0)) return true;
  if (!ignoreWidth) return false;
  const a = readHead(now);
  const b = readHead(then);
  return (
    a.meaning === b.meaning &&
    now.length - a.length === then.length - b.length &&
    matchesAt(now.subarray(a.length), then, b.length)
  );
}

/** What a head means whatever its width, and how many bytes it takes. */
function readHead(bytes: Uint8Array): { meaning: string; length: number } {
  const major = bytes[0]! >> 5;
  const info = bytes[0]! & 0x1f;
  // The width of a float is part of its value; 31 is an indefinite length
  if (major === 7 || info > 27) return { meaning: '', length: 0 };
  const length = info < 24 ? 1 : 1 + (1 << (info - 24));
  let argument = info < 24 ? BigInt(info) : 0n;
  for (let i = 1; i < length; i++)
    argument = (argument << 8n) | BigInt(bytes[i]!);
  return { meaning: `${major}:${argument}`, length };
}
