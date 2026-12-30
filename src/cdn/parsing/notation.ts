/**
 * What is remembered of the notation of app-strings, app-sequences and tags, so
 * that they can be written the same way again: where it is, what kinds of
 * literals are in there, and where encoding indicators are or would go.
 */

import { CborArray } from '../../ast/CborArray';
import { CborByteString } from '../../ast/CborByteString';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborFloat } from '../../ast/CborFloat';
import { CborIndefiniteByteString } from '../../ast/CborIndefiniteByteString';
import { CborIndefiniteTextString } from '../../ast/CborIndefiniteTextString';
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
import { nodeBehind } from '../../ast/without-float';
import { autoSelectFloatPrecision } from '../../cbor/encode';
import type { CborComment } from '../../types';
import { textEncoder } from '../../utils/utf8';
import { pushAll } from '../../utils/arrays';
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

/**
 * `item`'s own literal-preservation features, combined with those of
 * whatever it structurally contains.
 *
 * A node can carry `appSeqSourceFeatures` on itself — set when it is *also*
 * the result of parsing a `prefix<<item>>` / `prefix'...'` source, recording
 * features of *that* inner item (see the `appSeqSourceFeatures` field on
 * `CborItem`) — independently of whatever `structuralAppSeqSourceFeatures`
 * finds by walking its children. Both must be combined: a nested extension
 * result (e.g. a `dt<<b64'...'>>` that resolved to a plain epoch number, so
 * `structuralAppSeqSourceFeatures` finds nothing byte-string-like in it
 * structurally) still carries its own inner byte-string literal's features
 * on itself, and an explicitly disabled sibling `preserve*` option must see
 * that when this node is nested inside an outer `preserveAppPrefix`
 * raw-tag/`<<...>>` source (e.g. `ip`'s array content).
 */
export function appSeqSourceFeatures(
  item: CborItem | undefined
): AppSeqSourceFeatures | undefined {
  if (item === undefined) return undefined;
  return combineAppSeqSourceFeatures([
    item.appSeqSourceFeatures,
    structuralAppSeqSourceFeatures(item),
  ]);
}

function structuralAppSeqSourceFeatures(
  item: CborItem
): AppSeqSourceFeatures | undefined {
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
  if (item instanceof CborArray) {
    return combineAppSeqSourceFeatures(item.items.map(appSeqSourceFeatures));
  }
  if (item instanceof CborMap) {
    // ip accepts an arbitrary CborArray as tag content, so a nested map's
    // own byte-string/text-string/concatenation literals must also be
    // detected — otherwise an explicitly disabled sibling `preserve*`
    // option silently has no effect on them (see collectContentEncodingEdits,
    // which has the analogous "unsupported nested node" concern for
    // encoding-indicator edits).
    return combineAppSeqSourceFeatures(
      item.entries.flatMap(([k, v]) => [
        appSeqSourceFeatures(k),
        appSeqSourceFeatures(v),
      ])
    );
  }
  if (item instanceof CborTag) return appSeqSourceFeatures(item.content);
  if (
    item instanceof CborIndefiniteByteString ||
    item instanceof CborIndefiniteTextString ||
    item instanceof CborEmbeddedCBOR
  ) {
    const children: CborItem[] =
      item instanceof CborEmbeddedCBOR ? item.items : item.chunks;
    return combineAppSeqSourceFeatures(children.map(appSeqSourceFeatures));
  }
  return undefined;
}

function combineAppSeqSourceFeatures(
  values: (AppSeqSourceFeatures | undefined)[]
): AppSeqSourceFeatures | undefined {
  const features = values.filter((value) => value !== undefined);
  if (features.length === 0) return undefined;
  return {
    byteString: features.some((value) => value.byteString),
    textString: features.some((value) => value.textString),
    rawString: features.some((value) => value.rawString),
    concatenation: features.some((value) => value.concatenation),
  };
}

export function relativeComments(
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
  const edits = collectOwnEncodingEdits(source, sourceStart, node);
  // `ip<<'192.0.2.1'_1>>`: as in `adjustAppSeqIndicator`, the indicator of the
  // item in there can be removed, but is not known to be added
  const span = sourceSpanOf(node);
  if (edits && span && node.appSeqInnerEnd !== undefined) {
    const end = span.start + node.appSeqInnerEnd;
    const indicator = source.slice(end - 2, end);
    if (/^_[0-3i]$/.test(indicator))
      edits.push({
        start: end - 2 - sourceStart,
        end: end - sourceStart,
        always: indicator,
        never: '',
      });
  }
  return edits;
}

/** `collectContentEncodingEdits` without what is within an app-sequence. */
function collectOwnEncodingEdits(
  source: string,
  sourceStart: number,
  node: CborItem
): AppSeqEncodingEdit[] | undefined {
  if (node instanceof CborUint) {
    const width = node.encodingWidth ?? canonicalEncodingWidth(node.value);
    const edit = sourceSuffixEdit(source, sourceStart, node, `_${width}`);
    return edit ? [edit] : [];
  }
  if (node instanceof CborNint) {
    const width = node.encodingWidth ?? canonicalEncodingWidth(node.argument);
    const edit = sourceSuffixEdit(source, sourceStart, node, `_${width}`);
    return edit ? [edit] : [];
  }
  if (node instanceof CborFloat) {
    const precision = node.precision ?? autoSelectFloatPrecision(node.value);
    const suffix =
      precision === 'half' ? '_1' : precision === 'single' ? '_2' : '_3';
    const edit = sourceSuffixEdit(source, sourceStart, node, suffix);
    return edit ? [edit] : [];
  }
  if (node instanceof CborByteString) {
    const width =
      node.encodingWidth ?? canonicalEncodingWidth(BigInt(node.value.length));
    const edit = sourceSuffixEdit(source, sourceStart, node, `_${width}`);
    return edit ? [edit] : [];
  }
  if (node instanceof CborTextString) {
    const width =
      node.encodingWidth ??
      canonicalEncodingWidth(BigInt(textEncoder.encode(node.value).length));
    const edit = sourceSuffixEdit(source, sourceStart, node, `_${width}`);
    return edit ? [edit] : [];
  }
  if (node instanceof CborArray) {
    const edits: AppSeqEncodingEdit[] = [];
    if (node.indefiniteLength) return undefined;
    if (node.start !== undefined) {
      // The position is of no interest here
      const position = { line: 1, column: 1 };
      const tokenizer = new Tokenizer(source, { offset: node.start, position });
      const open = tokenizer.consume();
      if (open.type !== 'LBRACKET') {
        // `ip<<'192.0.2.0/24'>>` results in an array, too. What is in there
        // has no encoding of its own, unlike with an extension that returns
        // an array that was written as `[...]`.
        if (node.appSeqSource === undefined) return undefined;
        const width =
          node.encodingWidth ??
          canonicalEncodingWidth(BigInt(node.items.length));
        const edit = sourceSuffixEdit(source, sourceStart, node, `_${width}`);
        return edit ? [edit] : undefined;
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
    for (const item of node.items) {
      const itemEdits = collectContentEncodingEdits(source, sourceStart, item);
      if (itemEdits === undefined) return undefined;
      pushAll(edits, itemEdits);
    }
    return edits;
  }
  return undefined;
}
