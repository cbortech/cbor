/**
 * Writing what is in brackets, on one line or on several, with its comments.
 */

import type { CborItem } from '../../ast/CborItem';
import type { EncodingWidth } from '../../cbor/encode';
import type { CborComment, ToCDNOptions } from '../../types';
import { pushAll } from '../../utils/arrays';
import {
  formatDanglingComments,
  formatTrailingComments,
  hasContainerLayoutComments,
  hasPreservedComments,
  joinTrailingComments,
  resolveCommentStyle,
  shouldEmitComments,
  splitLeadingComments,
  type Commented,
  type RenderedCdn,
} from './comments';
import { canonicalEncodingWidth, resolveEiSuffix } from './indicators';
import { indentOf, resolveIndent, resolveSeparators } from './layout';
import { isPrefixedLiteralText } from './multiWord';

/**
 * Shared CDN serialization for bracketed containers (CborArray / CborMap /
 * indefinite-length string chunks `(_ ...)`):
 * encoding-indicator / `_` prefix resolution, single-line vs multi-line
 * selection, separators, and per-entry leading/trailing plus container
 * dangling comments. Single-line output (no `indent`) always strips
 * comments — line comments can only be terminated by a newline.
 *
 * Entries are accessed through per-index callbacks. All are rendered first, as
 * that tells which comments they leave to be written here, which matters for
 * the layout. `hasEntryComments` and `entryTrailing` are consulted only with
 * `indent`; `entryLeadingNode` is also consulted when `preserveBlankLines` is
 * set, independently of `preserveComments`, to read its `blankLineBefore`
 * flag. `renderEntry` receives the resolved `colSep`
 * (': ' or ':' depending on compact mode) for rendering map pairs.
 */
export function serializeContainer(p: {
  node: Commented;
  options: ToCDNOptions | undefined;
  depth: number;
  openChar: string;
  closeChar: string;
  count: number;
  indefiniteLength: boolean;
  /**
   * Whether an indefinite-length container shows the `_` marker
   * (`(_ "a", "b")`) before its content. Defaults to `true`; set `false` for
   * a container that denotes an indefinite-length value through some other
   * notation entirely (e.g. `ilts<<"a", "b">>`) rather than through the
   * `_`-marked legacy streamstring form — the value is still genuinely
   * indefinite-length (so `indefiniteLength: true` still correctly
   * suppresses any encoding-width suffix, which has no meaning for it), but
   * that other notation has no `_` marker of its own to show.
   */
  indefiniteMarker?: boolean;
  encodingWidth: EncodingWidth | undefined;
  /**
   * Where the resolved encoding-indicator suffix is placed.
   * - `'open'` (default): right after `openChar`, before the content
   *   (`[_2 1,2,3]`) — the head this indicator describes encodes entry count.
   * - `'close'`: right after `closeChar`, with no separating space
   *   (`<<1,2>>_1`) — for `CborEmbeddedCBOR`, whose byte-string head encodes
   *   content byte length, not entry count.
   */
  eiPosition?: 'open' | 'close';
  /**
   * Basis for canonical-encoding-width detection (`encodingIndicators:
   * 'auto'`/`'always'` with no explicit `encodingWidth`). Defaults to
   * `count`, matching the CBOR array/map head. `CborEmbeddedCBOR` overrides
   * this to its encoded content's byte length instead.
   */
  canonicalCount?: () => bigint;
  /**
   * Whether entry `i` structurally has any captured comments (parse-time
   * presence only — not whether they'll actually be shown; see `hasComments`
   * in the implementation, which additionally consults `entryOptions(i)` so
   * an entry whose own override hides its comments doesn't force multi-line
   * layout, and an entry whose own override *shows* comments the container's
   * own `preserveComments` would otherwise hide still gets the chance to).
   */
  hasEntryComments: (i: number) => boolean;
  /** Render entry `i` at child depth (`item` or `key: value`). */
  renderEntry: (i: number, colSep: string) => RenderedCdn;
  /**
   * Whether entry `i` contains no nested array/map, so it may stay on the
   * container's line under `inlineLeafContainers` (or always, when
   * `alwaysInlineLeaf` is set). Omitted = always a leaf (used by
   * `CborEmbeddedCBOR`, where an entry that is itself a container still
   * inlines as long as its own rendering fits on one line).
   */
  entryIsLeaf?: (i: number) => boolean;
  /**
   * Whether entry `i` is, or wraps, a text string or byte string with two or
   * more words (`isMultiWordText` / `isMultiWordByteString`). When true,
   * disqualifies the container from staying on one line under
   * `inlineLeafContainers` (or `alwaysInlineLeaf`) even though the entry has
   * no nested array/map — a multi-word string reads better with a line of
   * its own. This does *not* also cover a prefixed literal like `h'...'`
   * (which has no word count to check at all, but still disqualifies under
   * the strict rule) or an app-string like `dt'...'` (word-counted, strict
   * rule only) — that's covered separately, generically, by
   * `isPrefixedLiteralText` (checked against the rendered entry `s` below)
   * or, for a `CborTag`, `isMultiWordRenderedLiteral`. Omitted = never
   * disqualifies.
   */
  entryIsMultiWordText?: (i: number, rendered: string) => boolean;
  /**
   * Always run the one-line collapse probe, regardless of
   * `options.inlineLeafContainers`. Set only by `CborEmbeddedCBOR`
   * (`<<...>>`): unlike `CborArray`/`CborMap`, where spreading entries one
   * per line is a deliberate structural default that `inlineLeafContainers`
   * opts out of, a flat sequence of encoded items has no such structure to
   * display — there's nothing gained by always breaking it, so it
   * collapses onto one line whenever it fits independent of the option.
   * Indefinite-length string groups (`(_ "a", "b")`) do *not* get this
   * treatment — they follow CborArray/CborMap's option-gated default
   * instead, providing `entryIsLeaf` the same way (see `strict` below),
   * despite also being a "loose rule" container in the
   * `_containsCdnContainer`/`entryHasContainer` sense (a chunk can never
   * actually be an array/map, so that distinction is moot for them in
   * practice). This flag and the loose/strict distinction are genuinely
   * independent concerns, not the same thing.
   */
  alwaysInlineLeaf?: boolean;
  /** Node whose leading comments are emitted above entry `i` (item / map key). */
  entryLeadingNode: (i: number) => Commented;
  /** Pre-formatted trailing comment text for entry `i` (starts with ' ', or ''). */
  entryTrailing: (
    i: number,
    /** What `renderEntry` left out. */
    unwritten: readonly CborComment[],
    /** Those of the entry, if it has its own (see `entryOptions`). */
    options: ToCDNOptions | undefined,
    /** Of the entry, for comments that need lines of their own. */
    indent: string
  ) => string;
  /**
   * Per-entry options for entry `i`'s own comment handling (whether to
   * emit its comments at all, and in which style) — distinct from
   * `options` above, which still governs the container-wide layout
   * decisions (single-line vs multi-line, `hasComments`'s own gate, the
   * container's own dangling comments). Omitted when the caller never
   * resolves per-entry options at all (`toCDN()`'s `itemOptions` isn't in
   * play), in which case every entry falls back to `options` — identical
   * to this parameter not existing.
   */
  entryOptions?: (i: number) => ToCDNOptions | undefined;
}): string {
  const { options, depth, openChar, closeChar, count } = p;
  const indentStr = resolveIndent(options);
  const preserveComments = shouldEmitComments(options);
  const commentStyle = resolveCommentStyle(options);
  const { inlineSep, multilineSep, trailSep, colSep } = resolveSeparators(
    options,
    indentStr === null
  );
  // Which comments the entries leave to be written here is only known once
  // they are rendered, and the layout depends on it.
  const entries: RenderedCdn[] = [];
  for (let i = 0; i < count; i++) entries.push(p.renderEntry(i, colSep));
  // Whether *any* comment will actually end up visible — not merely
  // captured — decides whether to go multi-line at all. The container's own
  // layout comments (its dangling comments) follow the container-wide
  // `options`, same as their own emission below; each entry's own captured
  // comments are only counted when that entry's own resolved options (see
  // `entryOptions`) would actually show them, so an override hiding the one
  // entry that has comments doesn't force an otherwise-pointless multi-line
  // layout, and an override showing comments for one entry still triggers
  // multi-line layout even when the container-wide `preserveComments` alone
  // would not have.
  let anyEntryHasVisibleComments = false;
  if (indentStr !== null) {
    for (let i = 0; i < count; i++) {
      if (
        (entries[i]!.unwritten.length > 0 || p.hasEntryComments(i)) &&
        shouldEmitComments(p.entryOptions ? p.entryOptions(i) : options)
      ) {
        anyEntryHasVisibleComments = true;
        break;
      }
    }
  }
  const hasComments =
    indentStr !== null &&
    ((preserveComments && hasContainerLayoutComments(p.node)) ||
      anyEntryHasVisibleComments);
  const preserveBlankLines =
    indentStr !== null && !!options?.preserveBlankLines;
  let hasBlankLines = false;
  if (preserveBlankLines) {
    for (let i = 0; i < count; i++) {
      if (p.entryLeadingNode(i).blankLineBefore) {
        hasBlankLines = true;
        break;
      }
    }
  }
  const eiPosition = p.eiPosition ?? 'open';
  const eiRaw = p.indefiniteLength
    ? ''
    : resolveEiSuffix(options, p.encodingWidth, () =>
        canonicalEncodingWidth(
          p.canonicalCount ? p.canonicalCount() : BigInt(count)
        )
      );
  const eiSuffix = eiPosition === 'open' && eiRaw ? eiRaw + ' ' : '';
  const closeSuffix = eiPosition === 'close' ? eiRaw : '';
  const showIndef =
    p.indefiniteLength &&
    (p.indefiniteMarker ?? true) &&
    (options?.encodingIndicators ?? 'auto') !== 'never';

  const singleLine = (inner: string): string => {
    if (p.indefiniteLength) {
      return showIndef
        ? count === 0
          ? `${openChar}_ ${closeChar}`
          : `${openChar}_ ${inner}${closeChar}`
        : `${openChar}${inner}${closeChar}`;
    }
    return `${openChar}${eiSuffix}${inner}${closeChar}${closeSuffix}`;
  };

  if (indentStr === null || (count === 0 && !hasComments)) {
    // single-line
    let inner = '';
    for (let i = 0; i < count; i++) {
      if (i > 0) inner += inlineSep;
      inner += entries[i]!.text;
    }
    return singleLine(inner);
  }

  // inlineLeafContainers: keep the container on one line when no entry holds
  // a nested array/map, no entry is a multi-word string, and every entry
  // renders without a line break. `alwaysInlineLeaf` runs the same probe
  // unconditionally (see its doc) — the container-specific option value
  // doesn't otherwise change what the probe checks.
  // Nothing in here may render an entry again (see `entries`): that would
  // take exponential time when containers are nested. What there is to know
  // about the text is found out from the text.
  if (
    (options?.inlineLeafContainers || p.alwaysInlineLeaf) &&
    count > 0 &&
    !hasComments &&
    !hasBlankLines
  ) {
    // `entryIsLeaf`'s presence doubles as the strict/loose signal here:
    // CborArray/CborMap and the indefinite-length string groups (the
    // strict rule) all provide it — only CborEmbeddedCBOR (the one
    // container whose collapse isn't gated behind `inlineLeafContainers`
    // at all) omits it. Reused below to gate `isPrefixedLiteralText`
    // (and, for a `CborTag`, `isMultiWordRenderedLiteral`'s equivalent
    // gating): a prefixed literal like `h'...'` disqualifies under the
    // strict rule but is an ordinary leaf under the loose one — e.g.
    // `<<h'00'>>` stays inline, but `(_ h'00')`/`[h'00']` still disqualify.
    const strict = !!p.entryIsLeaf;
    let flat = true;
    for (let i = 0; i < count; i++) {
      if (p.entryIsLeaf && !p.entryIsLeaf(i)) {
        flat = false;
        break;
      }
      const s = entries[i]!.text;
      if (s.includes('\n') || p.entryIsMultiWordText?.(i, s)) {
        flat = false;
        break;
      }
      if (strict && isPrefixedLiteralText(s)) {
        flat = false;
        break;
      }
    }
    if (flat) return singleLine(entries.map((e) => e.text).join(inlineSep));
  }

  // multi-line
  const childIndent = indentOf(indentStr, depth + 1);
  const closeIndent = indentOf(indentStr, depth);
  const open = p.indefiniteLength
    ? showIndef
      ? `${openChar}_ `
      : openChar
    : `${openChar}${eiSuffix}`;
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    if (preserveBlankLines && p.entryLeadingNode(i).blankLineBefore) {
      lines.push('');
    }
    // Entry `i`'s own comment handling — whether to emit at all, and in
    // which style — comes from *its own* resolved options (see
    // `entryOptions`), not the container-wide `preserveComments`/
    // `commentStyle` above, so an `itemOptions` override on this one entry
    // (e.g. `{ preserveComments: false, comments: 'strip' }`) takes effect
    // for it specifically.
    const eOptions = p.entryOptions ? p.entryOptions(i) : options;
    const ePreserveComments = shouldEmitComments(eOptions);
    let inlinePrefix = '';
    if (ePreserveComments) {
      const { ownLines, inlinePrefix: prefix } = splitLeadingComments(
        p.entryLeadingNode(i),
        childIndent,
        resolveCommentStyle(eOptions)
      );
      pushAll(lines, ownLines);
      inlinePrefix = prefix;
    }
    const sep = i < count - 1 ? multilineSep : trailSep;
    const { text, unwritten } = entries[i]!;
    lines.push(
      `${childIndent}${inlinePrefix}${text}${sep}${ePreserveComments ? p.entryTrailing(i, unwritten, eOptions, childIndent) : ''}`
    );
  }
  if (preserveComments)
    pushAll(lines, formatDanglingComments(p.node, childIndent, commentStyle));
  const body = lines.join('\n');
  return `${open}\n${body}\n${closeIndent}${closeChar}${closeSuffix}`;
}

/**
 * Single-child counterpart to `serializeContainer`, for a wrapper that
 * holds exactly one child inside `openChar`/`closeChar` (currently just
 * `CborTag`'s `(content)`) rather than a comma-separated list of entries.
 *
 * Emits the child's own leading/trailing comments, and the wrapper node's
 * `dangling` comments (a comment positioned after the child but still
 * inside the brackets, with nothing following it to attach to as leading —
 * mirroring how `serializeContainer` handles a container's own dangling
 * comments). Falls back to the plain single-line `(content)` form — the
 * common, zero-allocation-beyond-string-concat path — when comments aren't
 * requested/applicable (no indent, no `preserveComments`, or neither the
 * child nor the wrapper has any).
 *
 * `renderChild` is called with the child's depth exactly once, as rendering
 * twice would add up when tags are nested. So the depth has to be resolved
 * *before* calling it: `depth + 1` when comments force (or, see
 * `CborItem._mayLeaveComments`, may turn out to force) multi-line rendering, `depth` otherwise (matching a plain value's existing
 * "transparent" nesting — `tag(content)` doesn't indent `content` an extra
 * level when there's nothing to justify going multi-line for).
 *
 * `childOptions` — the child's own resolved options, distinct from
 * `options` (the wrapper's) when `toCDN()`'s `itemOptions` has overridden
 * something for the child specifically (see `CborTag._toCDN`) — governs
 * only the child's *own* leading/trailing comments (whether to show them
 * at all, and in which style); `options` still governs whether to go
 * multi-line at all and the wrapper's own dangling comments, the same way
 * `serializeContainer`'s container-wide `options` does for its own
 * dangling comments even when its `entryOptions` resolves per-entry ones.
 */
export function renderSingleChildWithComments(
  child: CborItem,
  wrapper: Commented,
  options: ToCDNOptions | undefined,
  childOptions: ToCDNOptions | undefined,
  depth: number,
  renderChild: (childDepth: number) => RenderedCdn,
  openChar: '(',
  closeChar: ')'
): string {
  const indentStr = resolveIndent(options);
  const preserveComments = shouldEmitComments(options);
  const childShowsComments = shouldEmitComments(childOptions);
  // Same "actually visible, not merely captured" gate as
  // `serializeContainer`'s own `hasComments` — the wrapper's own (dangling)
  // comments follow the wrapper-level `options`, while the child's own
  // leading/trailing comments follow the child's own resolved `childOptions`
  // (see `CborTag._toCDN`), so an override hiding the child's comments while
  // the wrapper has none of its own collapses back to the single-line form,
  // and one showing the child's comments still goes multi-line even when
  // the wrapper-level `options` alone would not have.
  const hasKnownComments =
    indentStr !== null &&
    ((childShowsComments &&
      (hasPreservedComments(child) ||
        child._unwrittenComments(childOptions).length > 0)) ||
      (preserveComments && hasContainerLayoutComments(wrapper)));
  const { text, unwritten } = renderChild(
    hasKnownComments ||
      (indentStr !== null &&
        childShowsComments &&
        child._mayLeaveComments(childOptions))
      ? depth + 1
      : depth
  );
  const hasComments =
    hasKnownComments ||
    (indentStr !== null && childShowsComments && unwritten.length > 0);
  if (!hasComments) return `${openChar}${text}${closeChar}`;
  const commentStyle = resolveCommentStyle(options);
  const childCommentStyle = resolveCommentStyle(childOptions);
  const childIndent = indentOf(indentStr!, depth + 1);
  const closeIndent = indentOf(indentStr!, depth);
  const { ownLines, inlinePrefix } = childShowsComments
    ? splitLeadingComments(child, childIndent, childCommentStyle)
    : { ownLines: [] as string[], inlinePrefix: '' };
  const lines = [
    ...ownLines,
    `${childIndent}${inlinePrefix}${text}${childShowsComments ? formatTrailingComments(child, unwritten, childOptions, childIndent) : ''}`,
    ...(preserveComments
      ? formatDanglingComments(wrapper, childIndent, commentStyle)
      : []),
  ];
  return `${openChar}\n${lines.join('\n')}\n${closeIndent}${closeChar}`;
}

/**
 * `(text)` with comments before and after `text`, for something that has no
 * node of its own. Laid out like the content of a tag.
 */
export function encloseWithComments(
  text: string,
  before: readonly CborComment[],
  after: readonly CborComment[],
  options: ToCDNOptions | undefined,
  depth: number
): string {
  const indentStr = resolveIndent(options)!;
  const style = resolveCommentStyle(options);
  const childIndent = indentOf(indentStr, depth + 1);
  const { ownLines, inlinePrefix } = splitLeadingComments(
    {
      comments: {
        leading: before.map((c) => ({ ...c, sameLine: c.kind === 'block' })),
      },
    },
    childIndent,
    style
  );
  const lines = [
    ...ownLines,
    `${childIndent}${inlinePrefix}${text}${joinTrailingComments(after, style, childIndent)}`,
  ];
  return `(\n${lines.join('\n')}\n${indentOf(indentStr, depth)})`;
}
