/**
 * What is remembered of the notation of app-strings, app-sequences and tags, so
 * that they can be written the same way again: where it is, what kinds of
 * literals are in there, and where encoding indicators are or would go.
 */

import { CborArray } from '../../ast/CborArray';
import { CborByteString } from '../../ast/CborByteString';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborFloat } from '../../ast/CborFloat';
import { CborIndefiniteString } from '../../ast/CborIndefiniteString';
import type {
  AppSeqEncodingEdit,
  AppSeqSourceFeatures,
  CborItem,
} from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborTag } from '../../ast/CborTag';
import { CborTextString } from '../../ast/CborTextString';
import { CborUint } from '../../ast/CborUint';
import { ownValue } from '../../ast/source-check';
import { nodeBehind } from '../../ast/without-float';
import { autoSelectFloatPrecision } from '../../cbor/encode';
import type { CborComment } from '../../types';
import { textEncoder } from '../../utils/utf8';
import { innerIndicatorEdits } from '../serializing/appSeqSource';
import { canonicalEncodingWidth } from '../serializing/indicators';
import { Tokenizer, type EdnComment } from '../tokenizer';

/**
 * Where the notation is that a node keeps as its source. That can be a smaller
 * part of the text than the node: `same<<float'3e00', 1.5>>` results in the
 * item with the source `float'3e00'`.
 */
const sourceSpans = new WeakMap<CborItem, SourceSpan>();

interface SourceSpan {
  start: number;
  end: number;
}

export function setSourceSpan(
  node: CborItem,
  start: number,
  end: number
): void {
  sourceSpans.set(nodeBehind(node), { start, end });
}

export function sourceSpanOf(node: CborItem): SourceSpan | undefined {
  return sourceSpans.get(nodeBehind(node));
}

/** Up to that many items are gone through again rather than remembered. */
const FEW_ITEMS = 16;

/** How deep an item is only if it may contain itself. */
const SUSPICIOUS_DEPTH = 100;

/**
 * Finds what kinds of literals are in an item. It remembers that of containers,
 * so that nested ones aren't gone through again for each tag around them, and
 * must not be used any more after one may have been changed.
 */
export class LiteralFeatures {
  private known:
    WeakMap<CborItem, AppSeqSourceFeatures | undefined> | undefined;

  /** The items gone through so far. */
  private count = 0;

  /**
   * `item`'s own literal-preservation features, combined with those of
   * whatever it structurally contains.
   *
   * A node can carry `appSeqSourceFeatures` on itself — set when it is *also*
   * the result of parsing a `prefix<<item>>` / `prefix'...'` source, recording
   * features of *that* inner item (see the `appSeqSourceFeatures` field on
   * `CborItem`) — independently of whatever is found by walking its children.
   * Both must be combined: a nested extension result (e.g. a `dt<<b64'...'>>`
   * that resolved to a plain epoch number, with nothing byte-string-like in it
   * structurally) still carries its own inner byte-string literal's features
   * on itself, and an explicitly disabled sibling `preserve*` option must see
   * that when this node is nested inside an outer `preserveAppPrefix`
   * raw-tag/`<<...>>` source (e.g. `ip`'s array content).
   */
  of(item: CborItem | undefined, depth = 0): AppSeqSourceFeatures | undefined {
    if (item === undefined) return undefined;
    this.count++;
    if (this.known?.has(item)) return this.known.get(item);
    const children = childrenOf(item);
    if (children === undefined)
      return addFeatures(
        addFeatures(undefined, item.appSeqSourceFeatures),
        stringFeatures(item)
      );
    const start = this.count;
    const isSuspicious = depth > SUSPICIOUS_DEPTH;
    if (isSuspicious) this.remember(item, undefined);
    let features = addFeatures(undefined, item.appSeqSourceFeatures);
    for (const child of children)
      features = addFeatures(features, this.of(child, depth + 1));
    if (isSuspicious || this.count - start > FEW_ITEMS)
      this.remember(item, features);
    return features;
  }

  /** Those of any of the `items`, in an object of its own. */
  ofAll(items: readonly CborItem[]): AppSeqSourceFeatures | undefined {
    let features: AppSeqSourceFeatures | undefined;
    for (const item of items) features = addFeatures(features, this.of(item));
    return features;
  }

  private remember(
    item: CborItem,
    features: AppSeqSourceFeatures | undefined
  ): void {
    (this.known ??= new WeakMap()).set(item, features);
  }
}

/** What is directly in `item`, if it is a container or has chunks. */
function childrenOf(item: CborItem): readonly CborItem[] | undefined {
  if (item instanceof CborArray || item instanceof CborEmbeddedCBOR)
    return item.items;
  // ip accepts an arbitrary CborArray as tag content, so a nested map's
  // own byte-string/text-string/concatenation literals must also be
  // detected — otherwise an explicitly disabled sibling `preserve*`
  // option silently has no effect on them (see collectContentEncodingEdits,
  // which has the analogous "unsupported nested node" concern for
  // encoding-indicator edits).
  if (item instanceof CborMap) return item.entries.flat();
  if (item instanceof CborTag) return [item.content];
  if (item instanceof CborIndefiniteString) return item.chunks;
  return undefined;
}

/** Those of the literals of a string. */
function stringFeatures(item: CborItem): AppSeqSourceFeatures | undefined {
  if (item instanceof CborByteString) {
    return {
      byteString: true,
      concatenation: item.ednParts !== undefined && item.ednParts.length > 1,
    };
  }
  if (item instanceof CborTextString) {
    const hasParts = item.ednParts !== undefined;
    const rawPartCount =
      item.ednPartSources?.filter((source) => source !== undefined).length ?? 0;
    // A part with no preserved raw source is ambiguous by itself — it could
    // be an unpreservable double-quoted literal (textString) or a
    // byte-string literal decoded to text per draft-25 §5.1 (byteString); only
    // ednPartIsByteString distinguishes them.
    const byteStringPartCount = hasParts
      ? item.ednParts!.reduce((count, _text, i) => {
          const hasSource = item.ednPartSources?.[i] !== undefined;
          const isByteString = item.ednPartIsByteString?.[i] ?? false;
          return hasSource || !isByteString ? count : count + 1;
        }, 0)
      : 0;
    const unpreservedTextPartCount =
      (hasParts ? item.ednParts!.length : 0) -
      rawPartCount -
      byteStringPartCount;
    return {
      byteString: byteStringPartCount > 0,
      textString:
        item.quotedEdnSource !== undefined || unpreservedTextPartCount > 0,
      rawString: item.ednSource !== undefined || rawPartCount > 0,
      concatenation: hasParts && item.ednParts!.length > 1,
    };
  }
  return undefined;
}

/** `features`, which may be changed, with those of `more`. */
function addFeatures(
  features: AppSeqSourceFeatures | undefined,
  more: AppSeqSourceFeatures | undefined
): AppSeqSourceFeatures | undefined {
  if (more === undefined) return features;
  features ??= {
    byteString: false,
    textString: false,
    rawString: false,
    concatenation: false,
  };
  if (more.byteString) features.byteString = true;
  if (more.textString) features.textString = true;
  if (more.rawString) features.rawString = true;
  if (more.concatenation) features.concatenation = true;
  return features;
}

/** Up to that many comments are always copied. */
const FEW_COMMENTS = 16;

/** Comments that are to be copied later, by one or more nodes. */
interface CommentRange {
  readonly from: number;
  readonly to: number;
  /**
   * Where they are: the comments of the text, or those from `offset` on. Or
   * the range of a tag around it, which has these comments as well.
   */
  source: CommentRange | CommentList;
}

interface CommentList {
  readonly comments: readonly EdnComment[];
  readonly offset: number;
}

/** The comments in the text of an item, for what is in there. */
export class SourceComments {
  /** Those that aren't in another one, in the order of the text. */
  private readonly ranges: CommentRange[] = [];

  constructor(private readonly comments: readonly EdnComment[]) {}

  /**
   * Set `node.appSeqComments` to those from `start` to `end`, of which the
   * first one has `from` or a higher index.
   *
   * Every tag around a comment has a copy of its own. So that it doesn't take
   * that much time and memory if there are many of both, these are only made
   * when somebody asks for them.
   */
  setOn(node: CborItem, from: number, start: number, end: number): void {
    const { comments, ranges } = this;
    // The parser has looked at what follows
    let to = comments.length;
    while (to > from && comments[to - 1]!.start >= end) to--;
    if (to - from > FEW_COMMENTS) {
      const source = { comments, offset: 0 };
      const range: CommentRange = { from, to, source };
      if (setCommentsLazily(node, () => copyComments(range, start, end))) {
        // Whatever is in there was complete before
        while (ranges.length > 0 && ranges[ranges.length - 1]!.from >= from)
          ranges.pop()!.source = range;
        ranges.push(range);
        return;
      }
    }
    node.appSeqComments = relativeComments(comments, from, start, end);
  }

  /**
   * To be called when the item is complete. The tokenizer drops the comments
   * then, and only those that are still needed may stay in memory.
   */
  keep(): void {
    for (const range of this.ranges) {
      const { from, to } = range;
      range.source = { comments: this.comments.slice(from, to), offset: from };
    }
  }
}

function copyComments(
  { from, source }: CommentRange,
  start: number,
  end: number
): CborComment[] {
  while ('source' in source) source = source.source;
  return relativeComments(source.comments, from - source.offset, start, end);
}

/**
 * Where a node has what a lazy `appSeqComments` was replaced with after the node
 * was sealed: `{ value }`. As this is a property of the node, too, that is an
 * error if it is frozen, and a copy of the node is independent.
 */
const REPLACED_COMMENTS = Symbol('replacedComments');

/** The setter for each getter that was made here. */
const lazyAccessors = new WeakMap<() => unknown, unknown>();

/**
 * Give `node` an `appSeqComments` that calls `make` when it is first read.
 * Returns `false` if it has to be assigned instead: there is a setter for it,
 * or the node takes no new properties.
 */
function setCommentsLazily(node: CborItem, make: () => CborComment[]): boolean {
  const key = 'appSeqComments';
  const current = Reflect.getOwnPropertyDescriptor(node, key);
  // Lazy already, if an extension returns the same node again
  const isLazy =
    current?.get !== undefined &&
    current.set !== undefined &&
    lazyAccessors.get(current.get) === current.set;
  if (!current?.configurable || !(current.writable || isLazy)) return false;
  const isDefined = Reflect.defineProperty(node, REPLACED_COMMENTS, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: undefined,
  });
  if (!isDefined) return false;

  // Only the getter has these, so that they are gone together with it
  let pending: typeof make | undefined = make;
  let made: CborComment[] | undefined;
  const get = function (this: object): CborComment[] | undefined {
    const replaced = ownValue(this, REPLACED_COMMENTS);
    if (replaced) return (replaced as { value: typeof made }).value;
    if (pending) made = pending();
    pending = undefined; // and with it the comments of the text
    return made;
  };
  const set = function (this: object, value: typeof made): void {
    const own = Reflect.getOwnPropertyDescriptor(this, key);
    if (own?.configurable === false)
      Object.defineProperty(this, REPLACED_COMMENTS, { value: { value } });
    else
      Object.defineProperty(this, key, {
        configurable: true,
        enumerable: own?.enumerable ?? true,
        writable: true,
        value,
      });
  };
  lazyAccessors.set(get, set);
  const { enumerable } = current;
  return Reflect.defineProperty(node, key, {
    configurable: true,
    enumerable,
    get,
    set,
  });
}

function relativeComments(
  comments: readonly EdnComment[],
  fromIndex: number,
  start: number,
  end: number
): CborComment[] {
  const result: CborComment[] = [];
  for (let i = fromIndex; i < comments.length; i++) {
    const comment = comments[i]!;
    if (comment.start >= end) break;
    if (comment.start >= start && comment.end <= end)
      result.push({
        ...comment,
        start: comment.start - start,
        end: comment.end - start,
      });
  }
  return result;
}

function sourceSuffixEdit(
  source: string,
  sourceStart: number,
  node: CborItem,
  always: string
): AppSeqEncodingEdit | undefined {
  if (node.end === undefined) return undefined;
  const hasIndicator = /_[0-7i]$/.test(
    source.slice(Math.max(0, node.end - 2), node.end)
  );
  const start = (hasIndicator ? node.end - 2 : node.end) - sourceStart;
  return {
    start,
    end: node.end - sourceStart,
    always,
    never: '',
  };
}

/**
 * Collect source-span edits for every encoding indicator nested inside a
 * raw-tag's content, for `adjustRawAppSeqSource`.
 *
 * Returns `undefined` — instead of a partial edit list — when `node` (or
 * anything nested inside it) is a type this function doesn't know how to
 * produce an edit for (e.g. `CborMap`, `CborTag`, `CborSimple`, an
 * indefinite-length string). A partial list would silently leave that
 * node's own indicator un-edited under `encodingIndicators: 'always'` /
 * `'never'`; the caller must fall back to structural re-serialization
 * instead so every nested indicator is actually applied. `ip` accepts an
 * arbitrary `CborArray` as tag content, so this bails out for an array in the
 * notation of an unknown kind of extension, and for any element type
 * beyond the ones explicitly handled below, rather than assuming coverage is
 * complete.
 */
export function collectContentEncodingEdits(
  source: string,
  sourceStart: number,
  node: CborItem
): AppSeqEncodingEdit[] | undefined {
  const edits: AppSeqEncodingEdit[] = [];
  const context = { source, sourceStart, edits, arrays: new Set<CborItem>() };
  return addEncodingEdits(context, node) ? edits : undefined;
}

interface EditContext {
  readonly source: string;
  readonly sourceStart: number;
  readonly edits: AppSeqEncodingEdit[];
  /** Those done, as an extension may return one that is in several places. */
  readonly arrays: Set<CborItem>;
}

/** Returns `false` if there is something that no edit is known for. */
function addEncodingEdits(context: EditContext, node: CborItem): boolean {
  if (!addOwnEncodingEdits(context, node)) return false;
  // `ip<<'192.0.2.1'_1>>`: as in `adjustAppSeqIndicator`, the indicators of the
  // items in there can be removed, but are not known to be added
  const span = sourceSpanOf(node);
  if (span) {
    const { source, sourceStart, edits } = context;
    const shift = span.start - sourceStart;
    for (const edit of innerIndicatorEdits(
      source.slice(span.start, span.end),
      node.appSeqInnerEnd
    ))
      edits.push({
        ...edit,
        start: edit.start + shift,
        end: edit.end + shift,
      });
  }
  return true;
}

/** `addEncodingEdits()` without what is within an app-sequence. */
function addOwnEncodingEdits(context: EditContext, node: CborItem): boolean {
  const { source, sourceStart, edits } = context;
  const addSuffix = (always: string): boolean => {
    const edit = sourceSuffixEdit(source, sourceStart, node, always);
    if (edit) edits.push(edit);
    return edit !== undefined;
  };
  if (node instanceof CborUint) {
    const width = node.encodingWidth ?? canonicalEncodingWidth(node.value);
    addSuffix(`_${width}`);
    return true;
  }
  if (node instanceof CborNint) {
    const width = node.encodingWidth ?? canonicalEncodingWidth(node.argument);
    addSuffix(`_${width}`);
    return true;
  }
  if (node instanceof CborFloat) {
    const precision = node.precision ?? autoSelectFloatPrecision(node.value);
    const suffix =
      precision === 'half' ? '_1' : precision === 'single' ? '_2' : '_3';
    addSuffix(suffix);
    return true;
  }
  if (node instanceof CborByteString) {
    const width =
      node.encodingWidth ?? canonicalEncodingWidth(BigInt(node.value.length));
    addSuffix(`_${width}`);
    return true;
  }
  if (node instanceof CborTextString) {
    const width =
      node.encodingWidth ??
      canonicalEncodingWidth(BigInt(textEncoder.encode(node.value).length));
    addSuffix(`_${width}`);
    return true;
  }
  if (node instanceof CborArray) {
    if (node.indefiniteLength) return false;
    if (context.arrays.has(node)) return true;
    context.arrays.add(node);
    if (node.start !== undefined) {
      // The position is of no interest here
      const position = { line: 1, column: 1 };
      const tokenizer = new Tokenizer(source, { offset: node.start, position });
      const open = tokenizer.consume();
      if (open.type !== 'LBRACKET') {
        // `ip<<'192.0.2.0/24'>>` results in an array, too. What is in there
        // has no encoding of its own, unlike with an extension that returns
        // an array that was written as `[...]`.
        if (node.appSeqSource === undefined) return false;
        const width =
          node.encodingWidth ??
          canonicalEncodingWidth(BigInt(node.items.length));
        return addSuffix(`_${width}`);
      }
      const next = tokenizer.peek();
      const hasIndicator = next.type === 'ENCODING_INDICATOR';
      const width =
        node.encodingWidth ?? canonicalEncodingWidth(BigInt(node.items.length));
      const suffix = `_${width}`;
      const nextSourceChar = source[open.endOffset] ?? '';
      const separator =
        !hasIndicator && !/[\s/#\]]/.test(nextSourceChar) ? ' ' : '';
      edits.push({
        start: (hasIndicator ? next.offset : open.endOffset) - sourceStart,
        end: (hasIndicator ? next.endOffset : open.endOffset) - sourceStart,
        // An indicator has to be separated from an item (`[_i 24]`)
        always: suffix + separator,
        never: '',
      });
    }
    for (const item of node.items)
      if (!addEncodingEdits(context, item)) return false;
    return true;
  }
  return false;
}
