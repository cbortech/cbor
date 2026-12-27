/**
 * §5.2 of draft-ietf-cbor-edn-literals-27 — Ellipsis (Elision) tag.
 *
 * Two forms:
 *   888(null)          — subtree elision:    a whole data item replaced by ...
 *   888([frag, 888(null), frag, ...])
 *                      — string/bytes elision: fragments alternating with ellipses
 *
 * Note: CPA888 is a provisional tag number.
 */

import type { CborComment, ToCDNOptions } from '../types';
import { CborTag } from './CborTag';
import { CborArray } from './CborArray';
import { CborByteString, type CborByteStringPart } from './CborByteString';
import { CborTextString } from './CborTextString';
import { CborSimple } from './CborSimple';
import type { CborItem } from './CborItem';
import { copyBytes, matchesAt, type BytesCopy } from './source-check';
import { bytesToHex } from '../utils/hex';
import {
  escapeString,
  resolveIndent,
  serializeBytes,
  hasPreservedComments,
  stripByteLiteralComments,
  convertCommentText,
  danglingCommentsByGap,
  joinConcatParts,
  joinAppSeqParts,
  pushAll,
  shouldEmitComments,
  showsComments,
  keepingCommentedParts,
  resolveCommentStyle,
  type ByteCommentSyntax,
  type RenderedCdn,
} from '../cdn/serialize-utils';

export const CPA888_TAG = 888n;

/**
 * Comments between two top-level `items` entries (a real `+` the parser
 * never fused away — see `CborByteString.ednParts`/`CborTextString
 * .ednPartSpans` for the case where two literals *did* fuse into one node
 * with no per-part AST node of their own) land on one of them as ordinary
 * `leading`/`trailing`, exactly like any other array entry: `attachComments`
 * runs generically over the whole tree, and both entries are real
 * `CborItem`s once the parser stamps their `start`/`end`.
 */
function boundaryComments(
  prev: CborItem,
  next: CborItem,
  preserveComments: boolean,
  style: 'c-style' | 'cdn-style' | undefined
): string[] {
  if (!preserveComments) return [];
  return [
    ...(prev.comments?.trailing ?? []).map((c) => convertCommentText(c, style)),
    ...(next.comments?.leading ?? []).map((c) => convertCommentText(c, style)),
  ];
}

/**
 * Join elision fragments with `+`. Elision is compact/single-line by
 * default — an abbreviated, inherently short summary of the underlying
 * value, not something meant to be reflowed across lines — but reflows
 * across multiple lines, one fragment per line like a real `+`
 * concatenation, when `indent` is enabled *and* there's a *mid-chain*
 * comment to preserve: a single line has nowhere to put a `#`/`//` line
 * comment sitting between two fragments (it has no way to terminate before
 * the rest of the chain), and a block comment kept inline there would be
 * indistinguishable from one actually written that way. With nothing to
 * preserve, or with `indent` disabled (nothing can safely hold a newline),
 * the whole chain still collapses onto one line and any such comment is
 * dropped — matching every other comment kind in single-line output.
 *
 * A comment trailing the *whole* chain needs none of this: it's promoted
 * onto this `CborEllipsis`'s own `comments.trailing` by the parser (see
 * `promoteEllipsisTailComments`), so the ordinary `entryTrailing`/root-
 * `toCDN()` machinery appends it after the rendered body — on the same
 * line if the body stayed single-line, which is always safe since nothing
 * else follows it there.
 */
function joinElisionParts(
  rendered: readonly string[],
  gapComments: readonly (readonly string[])[],
  indentStr: string | null,
  depth: number
): string {
  if (indentStr === null || !gapComments.some((g) => g.length > 0)) {
    return rendered.join(' + ');
  }
  return joinConcatParts(rendered, indentStr, depth, gapComments);
}

/**
 * Resolve a preserved source spelling: strip any embedded comment unless
 * comments are requested (`preserveComments`/`comments`) — a preserved
 * spelling should still drop comments by default, the same as an
 * unpreserved literal re-derived from
 * its decoded value would — then, only when the (possibly stripped) result
 * is safe to re-emit verbatim, return it. It's safe when `indent` enables
 * multi-line output, or it doesn't actually contain a newline itself
 * (interior whitespace, or a surviving `#`/`//` line comment) — otherwise it
 * would break `ToCDNOptions.indent`'s single-line guarantee. Mirrors
 * `CborByteString`/`CborTextString`'s own preserved-source fallback check.
 * Returns `undefined` when `source` is `undefined`, or isn't usable.
 */
function preservedSource(
  source: string | undefined,
  options: ToCDNOptions | undefined,
  indentStr: string | null,
  commentSyntax: ByteCommentSyntax | undefined
): string | undefined {
  if (source === undefined) return undefined;
  const stripped =
    shouldEmitComments(options) || commentSyntax === undefined
      ? source
      : stripByteLiteralComments(source, commentSyntax);
  return isSafeForCurrentMode(stripped, indentStr) ? stripped : undefined;
}

/**
 * Like `preservedSource`, but for a text source (`CborTextString`'s
 * `ednPartSources`) — text literals have no embedded-comment notation to
 * strip (a `#`/`//` there is just literal text content), so this only
 * applies the single-line safety check.
 */
function usableTextSource(
  source: string | undefined,
  indentStr: string | null
): source is string {
  return source !== undefined && isSafeForCurrentMode(source, indentStr);
}

function isSafeForCurrentMode(
  source: string,
  indentStr: string | null
): boolean {
  return indentStr !== null || !/[\r\n]/.test(source);
}

/** `888(null)`, written as `...`. */
function isPlaceholder(item: CborItem): item is CborEllipsis {
  return item instanceof CborEllipsis && item.content instanceof CborSimple;
}

const isBytes = (item: CborItem) => item instanceof CborByteString;
const isText = (item: CborItem) => item instanceof CborTextString;
const isEmptyString = (item: CborItem) =>
  (item instanceof CborByteString || item instanceof CborTextString) &&
  item.value.length === 0;

/** Whether two strings follow each other, which any notation would join. */
function hasAdjacentStrings(items: readonly CborItem[]): boolean {
  const isString = (item: CborItem) => isBytes(item) || isText(item);
  return items.some(
    (item, i) => i > 0 && isString(item) && isString(items[i - 1]!)
  );
}

/**
 * Whether placeholders and strings that aren't empty strictly alternate.
 * Notations other than `+` have no way to show an empty string, and make one
 * out of adjacent `...`.
 */
function isAlternating(
  items: readonly { isPlaceholder: boolean; isEmpty: boolean }[]
): boolean {
  return (
    items.some((item) => item.isPlaceholder) &&
    items.every(
      (item, i) =>
        !item.isEmpty && item.isPlaceholder !== items[i - 1]?.isPlaceholder
    )
  );
}

/**
 * Whether these are all placeholders and strings of one kind, in an order
 * that `h'xx...yy'`, `b1<<...>>` or `t1<<...>>` can show. None of them keeps
 * the encoding of the strings.
 */
function fitsLiteral(
  items: readonly CborItem[],
  isKind: (item: CborItem) => boolean,
  options: ToCDNOptions | undefined
): boolean {
  return (
    items.every((item) => isPlaceholder(item) || isKind(item)) &&
    !hasStringWithWidth(items, options) &&
    isAlternating(
      items.map((item) => ({
        isPlaceholder: isPlaceholder(item),
        isEmpty: isEmptyString(item),
      }))
    )
  );
}

/**
 * Whether the encoding of a string has to be shown to keep it. With `'always'`,
 * a literal can still leave out what is the usual encoding: it has no place for
 * that, but it has one for the comments in it.
 */
function hasStringWithWidth(
  items: readonly CborItem[],
  options: ToCDNOptions | undefined
): boolean {
  return (
    options?.encodingIndicators !== 'never' &&
    items.some(
      (item) =>
        (item instanceof CborByteString || item instanceof CborTextString) &&
        item.encodingWidth !== undefined
    )
  );
}

/**
 * Whether this has an encoding to show for which only `888(...)` has a place:
 * that of the tag number, of the array or of a placeholder in the array. The
 * other notations stand for the shortest form, with a definite length. That is
 * also what `'always'` leaves unsaid where it is true.
 */
function needsTagNotation(
  node: CborEllipsis,
  options: ToCDNOptions | undefined
): boolean {
  if (options?.encodingIndicators === 'never') return false;
  if (node.encodingWidth !== undefined) return true;
  const { content } = node;
  return (
    content instanceof CborArray &&
    (content.indefiniteLength ||
      content.encodingWidth !== undefined ||
      content.items.some(
        (item) => isPlaceholder(item) && needsTagNotation(item, options)
      ))
  );
}

/** Whether `a + ... + b` stands for exactly these items. */
function fitsConcatenation(
  items: readonly CborItem[],
  options: ToCDNOptions | undefined
): boolean {
  const [first, ...rest] = items;
  if (first === undefined) return false;
  if (isPlaceholder(first)) {
    // Any value can follow a leading `... +`, but a string or an elision
    // takes the rest of the chain with it, into a nested elision.
    return !rest
      .slice(0, -1)
      .some((i) => isBytes(i) || isText(i) || i instanceof CborEllipsis);
  }
  const isSameKind = isBytes(first) ? isBytes : isText;
  return (
    rest.some(isPlaceholder) &&
    items.every((item) => isPlaceholder(item) || isSameKind(item)) &&
    !hasAdjacentStrings(items) &&
    // An empty text string is left out, an empty byte string is not
    (isBytes(first) || !items.some(isEmptyString)) &&
    // The parts of a chain can't have encoding indicators
    options?.encodingIndicators !== 'always' &&
    !hasStringWithWidth(items, options)
  );
}

/**
 * A byte string as part of a chain that starts with one. Such a chain only
 * takes `h'...'`, `b64'...'` and `'...'`, not e.g. `b32'...'` or `ip'...'`.
 */
function chainableBytes(
  rendered: string,
  bytes: Uint8Array,
  options: ToCDNOptions | undefined
): string {
  return /^(?:h|b64)?['`]/.test(rendered)
    ? rendered
    : serializeBytes(bytes, 'hex', options?.sqstr);
}

export class CborEllipsis extends CborTag {
  /**
   * For the array (string/bytes elision) form: `realBoundary[i]` is `true`
   * when a genuine `+` from the source precedes `items[i]` — as opposed to
   * `items[i]` sitting *inside* a single `h'xx...yy'` literal's own `...`
   * notation (index 0's value is never consulted — there is nothing before
   * the first item). `preserveConcatenation` uses this to show only the
   * real boundaries and fuse everything else, exactly as each source
   * literal was spelled.
   *
   * `undefined` means no boundary information is available at all (e.g.
   * reconstructed from raw CBOR bytes, which carry no notion of "was there
   * a `+` here" to begin with) — `preserveConcatenation` then has no effect,
   * the same as for a value that didn't originate from CDN source.
   */
  readonly realBoundary: readonly boolean[] | undefined;

  /**
   * For a subtree-elision placeholder (`888(null)`, i.e. `content
   * instanceof CborSimple`) that sits *inside* another `CborEllipsis`'s
   * items: `true` when it came from a `h'xx...yy'`-family literal's own
   * `...` notation — even a fully-elided `h'...'` with no hex digits at all
   * — as opposed to a bare standalone `...` token. Only consulted when this
   * placeholder ends up isolated as its own preserved fragment (nothing to
   * fuse it with on either side), to pick the right spelling: `h'...'` vs
   * plain `...`.
   */
  readonly fromByteLiteral: boolean;

  /**
   * When `fromByteLiteral` is `true`: that `h'xx...yy'`-family literal's own
   * raw source text (e.g. `h'AB...CD'` verbatim — case, interior whitespace,
   * and any `/ ... /`/`# ...` comments included), for `preserveByteString`
   * to round-trip instead of re-emitting a freshly lower-cased, comment-free
   * `h'...'` literal. `undefined` when `fromByteLiteral` is `false`.
   */
  readonly literalSource: string | undefined;

  /**
   * @internal
   * The items as they were originally and copies of their bytes, if any of
   * them has a `literalSource`. That is the spelling of a whole literal, so
   * it only applies as long as all of its items are the same. Not enumerable.
   */
  declare readonly _original?: {
    items: readonly CborItem[];
    bytes: readonly (BytesCopy | undefined)[];
  };

  /** Subtree elision: 888(null) */
  constructor(fromByteLiteral?: boolean, literalSource?: string);
  /**
   * String/bytes elision: 888([items...]). An existing array is kept as it
   * is, with its encoding.
   */
  constructor(items: CborItem[] | CborArray, realBoundary?: readonly boolean[]);
  constructor(
    itemsOrFromByteLiteral?: CborItem[] | CborArray | boolean,
    realBoundaryOrLiteralSource?: readonly boolean[] | string
  ) {
    if (
      Array.isArray(itemsOrFromByteLiteral) ||
      itemsOrFromByteLiteral instanceof CborArray
    ) {
      const array = Array.isArray(itemsOrFromByteLiteral)
        ? new CborArray(itemsOrFromByteLiteral)
        : itemsOrFromByteLiteral;
      const { items } = array;
      super(CPA888_TAG, array);
      this.fromByteLiteral = false;
      this.literalSource = undefined;
      this.realBoundary = realBoundaryOrLiteralSource as
        readonly boolean[] | undefined;
      if (
        this.realBoundary !== undefined &&
        items.some(
          (i) => i instanceof CborEllipsis && i.literalSource !== undefined
        )
      )
        Object.defineProperty(this, '_original', {
          value: {
            items: [...items],
            bytes: items.map((i) =>
              i instanceof CborByteString ? copyBytes(i.value) : undefined
            ),
          },
        });
    } else {
      super(CPA888_TAG, CborSimple.NULL);
      this.fromByteLiteral = itemsOrFromByteLiteral ?? false;
      this.literalSource = realBoundaryOrLiteralSource as string | undefined;
      this.realBoundary = undefined;
    }
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return this._render(options, depth, path).text;
  }

  override _render(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): RenderedCdn {
    const unwritten: CborComment[] = [];
    return { text: this._write(options, depth, unwritten, path), unwritten };
  }

  /** `unwritten` gets the comments that the caller has to write. */
  private _write(
    options: ToCDNOptions | undefined,
    depth: number,
    unwritten: CborComment[],
    path: readonly unknown[] | undefined
  ): string {
    if (options?.appPrefix === false || needsTagNotation(this, options))
      return super._toCDN(options, depth, path);
    if (this.content instanceof CborSimple) {
      // Subtree elision → "...", unless there are comments in `888(null)`
      return this.comments?.dangling?.length && showsComments(options)
        ? super._toCDN(options, depth, path)
        : '...';
    }
    if (this.content instanceof CborArray) {
      let hasCommentsBetween = false;
      if (showsComments(options)) {
        const placement = this._commentPlacement(options);
        if (placement === 'inside') return super._toCDN(options, depth, path);
        hasCommentsBetween = placement === 'between';
        options = keepingCommentedParts(options, hasCommentsBetween);
      }
      const preserveConcat = !!options?.preserveConcatenation;
      if (
        preserveConcat ||
        (options?.preserveByteString && !this._hasRealConcatenation())
      ) {
        // Show only the real `+` boundaries, fusing everything else exactly
        // as each source literal (e.g. a `h'xx...yy'`, however its own
        // `...` is positioned) was spelled — see `realBoundary`. With no
        // real boundary at all, this is just the one literal's own spelling.
        const preserved = this._renderPreservedBytesElision(options, depth);
        if (preserved !== undefined) return preserved;
      }
      const { items } = this.content;
      // The items may have been changed since they were parsed, or come from
      // CBOR, and not every combination of them can be shown as parts.
      const fits =
        items.length > 1 &&
        (options?.modernConcat
          ? fitsLiteral(items, isBytes, options) ||
            fitsLiteral(items, isText, options)
          : fitsConcatenation(items, options));
      if (!preserveConcat || this.realBoundary === undefined || !fits) {
        // Bytes elision where every fragment is a plain byte string: re-emit
        // the compact `h'xx...yy'` literal — the actual CDN grammar for this
        // (§5.2) — instead of expanding it into `h'xx' + ... + h'yy'`. Always
        // hex, regardless of `bstrEncoding`/`sqstr`: `h'...'` is the only
        // elidable literal form: there is no elided base64 or sqstr spelling.
        // Also the fallback when `preserveConcatenation` is set but there is
        // no boundary information to preserve in the first place.
        const compactHex = this._compactHexElided(options);
        if (compactHex !== undefined)
          return hasCommentsBetween
            ? super._toCDN(options, depth, path)
            : compactHex;
      }
      // The tag notation can show anything.
      if (!fits) return super._toCDN(options, depth, path);
      // Otherwise (text elision, or bytes elision mixed with something
      // else): frag + ... + frag, single-line unless a comment needs the
      // extra room — see `joinElisionParts`. Under `modernConcat`, the same
      // fragments become one flat `t1<<frag, ..., frag>>` / `b1<<...>>`
      // argument list instead (`...` renders as the literal ellipsis
      // argument concat.ts's own grammar accepts) — unlike the plain
      // (non-elision) concatenation case, this isn't gated on
      // `preserveConcatenation`: an elision chain has no "collapsed single
      // literal" state to fall back to in the first place (the `...` denotes
      // genuinely unknown content, so it always renders as multiple parts —
      // see `preserveConcat` only ever affecting *how much* of a fragment's
      // own internal boundary is shown, e.g. `_renderFragment` vs a fused
      // fragment's own plain `_toCDN()`, never *whether* the top-level chain
      // itself is shown as multiple parts).
      const preserveComments = shouldEmitComments(options);
      const style = resolveCommentStyle(options);
      const gapComments = items
        .slice(1)
        .map((item, i) =>
          boundaryComments(items[i]!, item, preserveComments, style)
        );
      const parts = items.map((item, i) => {
        const { text: part, unwritten: left } = preserveConcat
          ? this._renderFragment(item, options, depth)
          : item._render(options, depth);
        // `_commentPlacement` has ruled out all that can be known in advance
        if (i === items.length - 1) pushAll(unwritten, left);
        else if (preserveComments)
          gapComments[i] = [
            ...left.map((c) => convertCommentText(c, style)),
            ...gapComments[i]!,
          ];
        return !options?.modernConcat &&
          items[0] instanceof CborByteString &&
          item instanceof CborByteString
          ? chainableBytes(part, item.value, options)
          : part;
      });
      if (options?.modernConcat) {
        // A group already collapsed to the compact `h'xx...yy'` form (via
        // `_compactHexElided`) never reaches here — only a byte fragment
        // that survives *uncollapsed* (mixed with a text fragment, or with
        // an ellipsis this function doesn't know is byte-typed) counts
        // toward "every real fragment is byte-typed" for prefix selection.
        const isByteOnly = items.every(
          (item) =>
            item instanceof CborByteString ||
            (item instanceof CborEllipsis && item.content instanceof CborSimple)
        );
        return joinAppSeqParts(
          isByteOnly ? 'b1' : 't1',
          parts,
          '',
          resolveIndent(options),
          depth,
          gapComments
        );
      }
      return joinElisionParts(
        parts,
        gapComments,
        resolveIndent(options),
        depth
      );
    }
    return super._toCDN(options, depth, path);
  }

  /** What the last part leaves is left to the caller. */
  override _mayLeaveComments(options: ToCDNOptions | undefined): boolean {
    if (!(this.content instanceof CborArray) || needsTagNotation(this, options))
      return false;
    const { items } = this.content;
    return (
      !!items[items.length - 1]?._mayLeaveComments(options) &&
      !items.some(hasPreservedComments)
    );
  }

  /**
   * Where the comments are: `between` the parts, where there is a `+` for
   * them, or elsewhere `inside` of `888([...])`, so that only that has a place
   * for them.
   */
  private _commentPlacement(
    options: ToCDNOptions | undefined
  ): 'between' | 'inside' | undefined {
    const { items } = this.content as CborArray;
    // Then the bytes are shown by this, not by the items
    const showsBytes =
      items.every((i) => isPlaceholder(i) || isBytes(i)) ||
      (isBytes(items[0]!) && !options?.modernConcat);
    if (
      // Those after the last part of a `+` chain are on the chain instead
      items[items.length - 1]?.comments?.trailing?.length ||
      items.some(
        (i) =>
          (showsBytes && i instanceof CborByteString
            ? i._commentsNotInGaps
            : i._unwrittenComments(options)
          ).length > 0
      ) ||
      this.comments?.dangling?.length ||
      hasPreservedComments(this.content) ||
      items[0]?.comments?.leading?.length ||
      items.some((i) => isPlaceholder(i) && i.comments?.dangling?.length)
    )
      return 'inside';
    if (!items.some(hasPreservedComments)) return undefined;
    // Without boundaries, byte strings are shown as one literal
    return this.realBoundary === undefined && items.some(isBytes)
      ? 'inside'
      : 'between';
  }

  /**
   * `true` when this bytes elision has at least one real `+` boundary
   * somewhere — as opposed to being a single `h'xx...yy'` literal's own
   * `...` notation, which is not "produced by + concatenation" (see
   * `preserveByteString`'s own docs) and so has its spelling preserved by
   * `preserveByteString` alone, the same as a non-elided `h'...'` literal.
   *
   * A real boundary can hide two ways: as `realBoundary[i]` (`i > 0`) on the
   * items array itself, or *inside* a merged `CborByteString` whose
   * `ednParts.length > 1` — two `+`-joined literals that sat next to each
   * other with no ellipsis between them (e.g. `h'AB' + h'CD...EF'`) merge
   * into one item during parsing, so their boundary doesn't show up in
   * `realBoundary` at that item's own index.
   */
  private _hasRealConcatenation(): boolean {
    if (this.realBoundary?.some((real, i) => i > 0 && real)) return true;
    const items = (this.content as CborArray).items;
    return items.some(
      (item) =>
        item instanceof CborByteString && item._currentParts !== undefined
    );
  }

  /**
   * Render one elision fragment as it should appear under
   * `preserveConcatenation`: a merged multi-part `CborTextString` (see the
   * parser's `currentParts` consolidation) is expanded back into its
   * original `+`-joined literals, single-line, honoring `preserveRawString`
   * per part. Anything else (a single-part fragment, or a nested
   * `CborEllipsis`) renders normally.
   *
   * Only reached for text elision (or anything not shaped like a pure bytes
   * elision, or a bytes elision with no `realBoundary` information) —
   * `_renderPreservedBytesElision` handles the bytes case that has that
   * information, since it needs to see all the fragments together to know
   * which `...`s are real `+`-joined ellipses and which are internal to one
   * `h'...'` literal.
   */
  private _renderFragment(
    item: CborItem,
    options: ToCDNOptions | undefined,
    depth: number
  ): RenderedCdn {
    // The encoding of the joined string, after its last part: `"a" + "b"_1`.
    // Only the last fragment after a leading `...` can have one here.
    const suffix = hasStringWithWidth([item], options)
      ? `_${(item as CborByteString | CborTextString).encodingWidth}`
      : '';
    const indentStr = resolveIndent(options);
    const preserveComments = shouldEmitComments(options);
    const style = resolveCommentStyle(options);
    // `options?.appPrefix === false` already returned via `super._toCDN`
    // before any caller reaches `_renderFragment` — see this class's own
    // `_toCDN` — so `modernConcat` alone is sufficient here.
    const useT1B1 = !!options?.modernConcat;
    const byteParts =
      item instanceof CborByteString ? item._currentParts : undefined;
    if (item instanceof CborByteString && byteParts !== undefined) {
      const encoding =
        options?.appPrefix === false
          ? 'hex'
          : (options?.bstrEncoding ?? item.ednEncoding);
      const literals = byteParts.map((part) => {
        const source = options?.preserveByteString
          ? preservedSource(part.source, options, indentStr, part.commentSyntax)
          : undefined;
        return source !== undefined
          ? source
          : serializeBytes(part.bytes, encoding, options?.sqstr);
      });
      // These parts merged into one `CborByteString` with no per-part AST
      // node of their own — see `_renderPreservedBytesElision`'s equivalent
      // comment — so a comment between two of them landed as `dangling` on
      // `item` as a whole instead.
      const internalGaps = preserveComments
        ? (danglingCommentsByGap(item.comments?.dangling, byteParts, style) ??
          [])
        : [];
      // Rendered directly here (rather than delegating to `item._toCDN()`,
      // which already knows how to expand its own `ednParts` under
      // `modernConcat` — see `CborByteString.ts`) because that expansion is
      // gated behind multi-line `indent` there, while an elision fragment's
      // own part boundaries must show regardless of indent, same as the
      // legacy `+` case just below.
      const text = useT1B1
        ? joinAppSeqParts('b1', literals, '', indentStr, depth, internalGaps)
        : joinElisionParts(literals, internalGaps, indentStr, depth) + suffix;
      return { text, unwritten: item._commentsNotInGaps };
    }
    if (
      item instanceof CborTextString &&
      item.ednParts !== undefined &&
      item.ednParts.length > 1
    ) {
      const partSources = options?.preserveRawString
        ? item.ednPartSources
        : undefined;
      const literals = item.ednParts.map((text, i) => {
        const source = partSources?.[i];
        return usableTextSource(source, indentStr)
          ? source
          : escapeString(text);
      });
      const internalGaps = preserveComments
        ? (danglingCommentsByGap(
            item.comments?.dangling,
            item.ednPartSpans,
            style
          ) ?? [])
        : [];
      const text = useT1B1
        ? joinAppSeqParts('t1', literals, '', indentStr, depth, internalGaps)
        : joinElisionParts(literals, internalGaps, indentStr, depth) + suffix;
      return { text, unwritten: item._unwrittenComments(options) };
    }
    return item._render(options, depth);
  }

  /**
   * Re-emit a `888([...])` bytes elision as a single `h'xx...yy'` literal
   * when every item is either a plain `CborByteString` fragment or a
   * subtree-elision placeholder (`888(null)`) — i.e. exactly what
   * `h'xx...yy'` parses into. A lone placeholder is `h'...'`, as `...` by
   * itself stands for `888(null)`. Returns `undefined` when the items don't
   * match that shape (e.g. text-string elision, or a fragment that isn't a
   * plain byte string, is empty or has an encoding indicator), so the caller
   * falls back to the `frag + ... + frag` form.
   */
  private _compactHexElided(
    options: ToCDNOptions | undefined
  ): string | undefined {
    const items = (this.content as CborArray).items;
    if (!fitsLiteral(items, isBytes, options)) return undefined;
    const hex = items
      .map((i) => (i instanceof CborByteString ? bytesToHex(i.value) : '...'))
      .join('');
    return `h'${hex}'`;
  }

  /**
   * `preserveConcatenation` rendering for a bytes elision. Groups the
   * fragments at every *real* boundary (`realBoundary[i]`) and renders each
   * group as one unit — fusing together whatever sits between real
   * boundaries, including any `h'xx...yy'` literal's own internal `...`
   * (wherever it's positioned — leading, trailing, or in the middle) and
   * the fragments on either side of it, exactly as that literal was
   * written. Within a group, a `CborByteString` that itself merged several
   * `+`-joined literals (`ednParts.length > 1`, always a real boundary
   * internally — see the parser) is further split at each of those parts.
   *
   * Returns `undefined` when there's no `realBoundary` to work from, or an
   * item isn't a plain `CborByteString` or subtree-elision placeholder
   * (e.g. text elision), so the caller falls back to the compact literal or
   * the simpler per-fragment `frag + ... + frag` rendering.
   */
  private _renderPreservedBytesElision(
    options: ToCDNOptions | undefined,
    depth: number
  ): string | undefined {
    const boundary = this.realBoundary;
    const items = (this.content as CborArray).items;
    if (
      boundary?.length !== items.length ||
      hasAdjacentStrings(items) ||
      !items.some(isPlaceholder) ||
      hasStringWithWidth(items, options)
    )
      return undefined;
    const original = this._original;

    type Segment =
      | {
          bytes: Uint8Array;
          source?: string;
          commentSyntax?: ByteCommentSyntax;
          /** Whether `literalSource` still applies as far as this goes. */
          unchanged: boolean;
        }
      | {
          ellipsis: true;
          fromByteLiteral: boolean;
          literalSource?: string;
          unchanged: boolean;
        };
    const groups: Segment[][] = [];
    // `gapComments[i]` holds already-converted comment text that sat
    // between `groups[i]` and `groups[i + 1]` in the source. Every
    // `flush(comments)` call happens exactly at such a gap — `current`
    // (about to become `groups[gapComments.length]`) is whatever came
    // *before* the gap, and whatever gets pushed to `current` right after
    // this call is what comes *after* it — so each call always records one
    // entry, except the final, argument-less flush at the very end of the
    // method (nothing follows the last group).
    const gapComments: string[][] = [];
    let current: Segment[] = [];
    const flush = (comments?: string[]) => {
      if (current.length > 0) {
        groups.push(current);
        gapComments.push(comments ?? []);
        current = [];
      }
    };

    const preserveComments = shouldEmitComments(options);
    const style = resolveCommentStyle(options);

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const sameItem =
        original?.items[i] === item &&
        (!(item instanceof CborByteString) ||
          item.value.length === original.bytes[i]!.length);
      const isUnchanged = (bytes: Uint8Array, offset: number) =>
        sameItem && matchesAt(bytes, original!.bytes[i]!, offset);
      if (i > 0 && boundary[i])
        flush(boundaryComments(items[i - 1]!, item, preserveComments, style));
      if (item instanceof CborEllipsis && item.content instanceof CborSimple) {
        current.push({
          ellipsis: true,
          fromByteLiteral: item.fromByteLiteral,
          literalSource: item.literalSource,
          unchanged: sameItem,
        });
      } else if (item instanceof CborByteString) {
        const parts = item._currentParts;
        if (parts !== undefined) {
          const [firstPart, ...restParts] = parts as [
            CborByteStringPart,
            ...CborByteStringPart[],
          ];
          current.push({
            bytes: firstPart.bytes,
            source: firstPart.source,
            commentSyntax: firstPart.commentSyntax,
            unchanged: isUnchanged(firstPart.bytes, 0),
          });
          // These parts merged into one `CborByteString` with no per-part
          // AST node of their own (no ellipsis sat between them — see
          // `CborEllipsis._hasRealConcatenation`'s doc), so a comment
          // between two of them landed as `dangling` on `item` as a whole
          // instead; re-derive which internal gap each one belongs to.
          const internalGaps = preserveComments
            ? danglingCommentsByGap(item.comments?.dangling, parts, style)
            : undefined;
          let offset = firstPart.bytes.length;
          restParts.forEach((part, j) => {
            flush(internalGaps?.[j]);
            current.push({
              bytes: part.bytes,
              source: part.source,
              commentSyntax: part.commentSyntax,
              unchanged: isUnchanged(part.bytes, offset),
            });
            offset += part.bytes.length;
          });
        } else {
          current.push({
            bytes: item.value,
            source: item._currentSource,
            commentSyntax: item.ednCommentSyntax,
            unchanged: isUnchanged(item.value, 0),
          });
        }
      } else {
        return undefined;
      }
    }
    // The closing flush has no gap after it, so it bypasses `flush()`'s own
    // comment recording — pushing directly keeps `gapComments.length` at
    // exactly `groups.length - 1`.
    if (current.length > 0) groups.push(current);
    if (groups.length === 0) return undefined;

    // What was one literal is taken apart if it can't be one any more, e.g.
    // because a byte string in it is empty now: `h'' + ... + h'03'`.
    const isOneLiteral = (group: Segment[]) =>
      group.length === 1 ||
      isAlternating(
        group.map((s) => ({
          isPlaceholder: 'ellipsis' in s,
          isEmpty: !('ellipsis' in s) && s.bytes.length === 0,
        }))
      );
    if (!groups.every(isOneLiteral)) {
      const whole = groups.splice(0);
      const gaps = gapComments.splice(0);
      whole.forEach((group, i) => {
        if (isOneLiteral(group)) {
          groups.push(group);
        } else {
          for (const s of group)
            groups.push([
              'ellipsis' in s
                ? { ellipsis: true, fromByteLiteral: false, unchanged: false }
                : s,
            ]);
          for (let n = 1; n < group.length; n++) gapComments.push([]);
        }
        if (i < gaps.length) gapComments.push(gaps[i]!);
      });
    }
    const asAppSequence = !!options?.modernConcat && groups.length > 1;
    if (asAppSequence && !fitsLiteral(items, isBytes, options))
      return undefined;
    // `... + ` can be followed by any value, but takes all the rest of the
    // chain into a nested elision; `h'...' + ` starts a chain of byte strings.
    const start = groups[0]!;
    const isBareStart =
      start.length === 1 &&
      'ellipsis' in start[0]! &&
      !start[0].fromByteLiteral &&
      items.length === 2;
    const isByteChain = !asAppSequence && !isBareStart;

    const encoding =
      options?.appPrefix === false ? 'hex' : (options?.bstrEncoding ?? 'hex');
    // A preserved source spelling can itself contain embedded newlines
    // (interior whitespace, or a surviving `#`/`//` line comment) — those
    // are only safe to re-emit verbatim when `indent` enables multi-line
    // output; see `preservedSource`. Otherwise fall back to freshly
    // re-serializing the bytes.
    const indentStr = resolveIndent(options);
    const rendered = groups.map((group) => {
      // A group with more than one segment, or a single ellipsis-only
      // group, always came from exactly one `h'xx...yy'` literal (see the
      // parser: nothing but that literal's own atoms ever ends up fused
      // together) — so any ellipsis segment's `literalSource` is that
      // whole group's original spelling.
      if (options?.preserveByteString && group.every((s) => s.unchanged)) {
        for (const s of group) {
          if (!('ellipsis' in s)) continue;
          // Always came from a BYTES_HEX_ELIDED token (see `_elidedHexAtoms`),
          // so its comment syntax is unconditionally hex's full syntax.
          const literalSource = preservedSource(
            s.literalSource,
            options,
            indentStr,
            'full'
          );
          if (literalSource !== undefined) return literalSource;
        }
      }
      const byteSegments = group.filter(
        (s): s is Exclude<Segment, { ellipsis: true }> => !('ellipsis' in s)
      );
      if (byteSegments.length === 0) {
        // Isolated ellipsis-only group with no preserved source: bare
        // `...` for a genuine standalone ellipsis token, `h'...'` when it
        // came from an elided-hex literal (even an entirely-elided one)
        // to keep its byte-typed spelling.
        const fromByteLiteral = group.some(
          (s) => 'ellipsis' in s && s.fromByteLiteral
        );
        return fromByteLiteral ? "h'...'" : '...';
      }
      if (group.length === 1) {
        const segment = byteSegments[0];
        const source = options?.preserveByteString
          ? preservedSource(
              segment.source,
              options,
              indentStr,
              segment.commentSyntax
            )
          : undefined;
        const literal =
          source ?? serializeBytes(segment.bytes, encoding, options?.sqstr);
        return isByteChain
          ? chainableBytes(literal, segment.bytes, options)
          : literal;
      }
      const hex = group
        .map((s) => ('ellipsis' in s ? '...' : bytesToHex(s.bytes)))
        .join('');
      return `h'${hex}'`;
    });
    if (isByteChain && rendered[0] === '...') rendered[0] = "h'...'";
    // ... in which `h'...'` would be an elision of its own
    if (isBareStart && isPlaceholder(items[1]!)) rendered[1] = '...';
    // `groups.length === 1` (nothing to concatenate — this method can also
    // be reached via `preserveByteString` alone, with no real `+` boundary
    // at all) has nothing for `modernConcat` to change: both branches
    // collapse to the one rendered literal, so only switch notation when
    // there's an actual boundary to show.
    if (asAppSequence) {
      return joinAppSeqParts('b1', rendered, '', indentStr, depth, gapComments);
    }
    return joinElisionParts(rendered, gapComments, indentStr, depth);
  }
}
