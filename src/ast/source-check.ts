/**
 * Whether source text kept from parsing still says what a node contains.
 *
 * The contents of `CborByteString.value`, `CborArray.items` and the like can
 * be changed after parsing. Output that re-emits the original spelling then
 * has to fall back to one generated from the current contents.
 */

import { Comparison, type ByteSpan } from '../cbor/comparison';
import { CborWriter, finishToCompare } from '../cbor/encode';
import type { CborItem } from './CborItem';
import { nodeBehind } from './without-float';

/** The encoding of a node, as part of that of a whole item. */
interface Encoding extends ByteSpan {
  /** Shared by all the nodes of one parsed item. */
  bytes: Uint8Array;
  /** Shared too: `Comparison.marks`. */
  marks: readonly number[];
}

/**
 * The key of the encoding that a node was parsed with, or of what
 * `CborItem._encode()` writes instead to compare. `rememberEncodings()` hides
 * it from e.g. `Object.keys()`.
 *
 * It is a property of the node, not in a `WeakMap`, so that it is also found
 * through a `Proxy`. And it is read with `ownValue()`, as a `Proxy` may wrap
 * what `node[key]` returns, or throw for that if the node was frozen.
 */
const PARSED_ENCODING = Symbol('parsedEncoding');

/** What a node had that couldn't be encoded, not even to compare. */
const NOT_ENCODED = 'not encoded';

type ParsedEncoding = Encoding | typeof NOT_ENCODED;

/** The same, for nodes of extensions that take no new properties. */
const withoutProperty = new WeakMap<CborItem, ParsedEncoding>();

/** The value of a property that an object has itself, whatever a `get` does. */
export function ownValue(object: object, key: PropertyKey): unknown {
  return Reflect.getOwnPropertyDescriptor(object, key)?.value;
}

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
  const { marks } = (writer.comparison = new Comparison(spans));
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (spans.get(nodes[i]!) !== undefined) continue;
    try {
      nodes[i]!._encode(writer);
    } catch {
      // Not even to compare, which is remembered as well
    }
  }
  const bytes = writer.finish();
  for (const node of nodes) {
    const span = spans.get(node);
    remember(node, span ? { bytes, marks, ...span } : NOT_ENCODED);
  }
}

function remember(node: CborItem, encoding: ParsedEncoding): void {
  const isDefined = Reflect.defineProperty(node, PARSED_ENCODING, {
    value: encoding,
    writable: true, // the same node can be parsed again
  });
  if (!isDefined) withoutProperty.set(node, encoding);
}

/**
 * Whether `node` still has the encoding it was parsed with. The width of its
 * own head can be left out of that: some callers write it separately.
 *
 * Also `true` for one that wasn't parsed, such as a `CborAppSeqResult` that an
 * extension made with a source of its own.
 */
export function isAsParsed(node: CborItem, ignoreWidth = false): boolean {
  const then =
    (ownValue(node, PARSED_ENCODING) as ParsedEncoding | undefined) ??
    withoutProperty.get(node);
  if (then === undefined) return true;
  if (then === NOT_ENCODED) return encodingOf(node) === undefined;
  const now = encodingOf(node, then.end - then.start + 9);
  return now !== undefined && isSameEncoding(now, then, ignoreWidth);
}

function encodingOf(node: CborItem, size?: number): Encoding | undefined {
  const writer = new CborWriter(size);
  const { marks } = (writer.comparison = new Comparison());
  try {
    node._encode(writer);
  } catch {
    return undefined;
  }
  const { bytes, length } = finishToCompare(writer);
  return { bytes, marks, start: 0, end: length };
}

function isSameEncoding(
  now: Encoding,
  then: Encoding,
  ignoreWidth: boolean
): boolean {
  let [nowHead, thenHead] = [0, 0];
  if (ignoreWidth) {
    const a = readHead(now.bytes, now.start);
    const b = readHead(then.bytes, then.start);
    if (a.meaning !== b.meaning) return false;
    [nowHead, thenHead] = [a.length, b.length];
  }
  const nowStart = now.start + nowHead;
  const thenStart = then.start + thenHead;
  const length = now.end - nowStart;
  if (length !== then.end - thenStart) return false;
  // Not with `subarray()`, which takes longer than comparing a few bytes
  for (let i = 0; i < length; i++)
    if (now.bytes[nowStart + i] !== then.bytes[thenStart + i]) return false;
  return hasSameMarks(now, nowHead, then, thenHead);
}

/** Compares the marks after the first `nowHead` and `thenHead` bytes. */
function hasSameMarks(
  now: Encoding,
  nowHead: number,
  then: Encoding,
  thenHead: number
): boolean {
  const [a, b] = [now.marks, then.marks];
  let i = firstFrom(a, now.start + nowHead);
  let j = firstFrom(b, then.start + thenHead);
  // The offsets are compared from the end, as the heads can differ in length
  for (; i < a.length && a[i]! < now.end; i++, j++)
    if (j >= b.length || now.end - a[i]! !== then.end - b[j]!) return false;
  return j >= b.length || b[j]! >= then.end;
}

/** The index of the first of the ascending `offsets` that is at least `min`. */
function firstFrom(offsets: readonly number[], min: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (offsets[middle]! < min) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** To be called for the `copy` of a node that has all properties of that. */
export function copyHiddenValues(node: CborItem, copy: CborItem): void {
  const encoding = withoutProperty.get(node);
  if (encoding !== undefined) remember(copy, encoding);
  for (const hidden of hiddenValues) {
    const value = hidden.get(node);
    if (value !== undefined) hidden.set(copy, value);
  }
}

const hiddenValues: HiddenValue<unknown>[] = [];

/** Something to remember about nodes, hidden like their encoding. */
export class HiddenValue<T> {
  private readonly key = Symbol('hiddenValue');

  /** For nodes of extensions that take no new properties. */
  private readonly withoutProperty = new WeakMap<CborItem, T>();

  constructor() {
    hiddenValues.push(this as HiddenValue<unknown>);
  }

  set(node: CborItem, value: T): void {
    node = nodeBehind(node);
    const isDefined = Reflect.defineProperty(node, this.key, {
      value,
      writable: true, // an extension can return the same node again
    });
    if (!isDefined) this.withoutProperty.set(node, value);
  }

  get(node: CborItem): T | undefined {
    node = nodeBehind(node);
    return (
      this.withoutProperty.get(node) ??
      (ownValue(node, this.key) as T | undefined)
    );
  }
}

const staleSource = new HiddenValue<string>();

/**
 * Remember that `source`, if there is one, isn't what was read for `node`:
 * because of an encoding indicator that comes after it, as in `same<<1(2)>>_1`
 * for the `1(2)`, or of one in it that was ignored. Or it can't be read again
 * without `strict: false`, due to a `... + 1` in it. It is the `ednSource` of a
 * `CborAppSeqResult`, or would be the `appSeqSource` of another node. That is
 * public, so it must not be set then: an extension may just write it.
 */
export function markStaleSource(
  node: CborItem,
  source: string | undefined
): void {
  if (source !== undefined) staleSource.set(node, source);
}

/** The source that was marked last for `node`. */
export function staleSourceOf(node: CborItem): string | undefined {
  return staleSource.get(node);
}

/** Whether `source` was marked as one that isn't to be written for `node`. */
export function isStaleSource(node: CborItem, source: string): boolean {
  return staleSourceOf(node) === source;
}

/** What a head means whatever its width, and how many bytes it takes. */
function readHead(
  bytes: Uint8Array,
  start: number
): { meaning: string; length: number } {
  const major = bytes[start]! >> 5;
  const info = bytes[start]! & 0x1f;
  // The width of a float is part of its value; 31 is an indefinite length
  if (major === 7 || info > 27) return { meaning: '', length: 0 };
  const length = info < 24 ? 1 : 1 + (1 << (info - 24));
  let argument = info < 24 ? BigInt(info) : 0n;
  for (let i = 1; i < length; i++)
    argument = (argument << 8n) | BigInt(bytes[start + i]!);
  return { meaning: `${major}:${argument}`, length };
}
