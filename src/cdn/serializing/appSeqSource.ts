/**
 * Writing an app-string, an app-sequence or a tag the way it was in the source.
 *
 * The default for comments is a different one than that of `shouldEmitComments()`
 * and `resolveCommentStyle()`: leaving both `preserveComments` and `comments`
 * unset here means "don't touch this spelling's comments at all" (they stay
 * exactly as originally written, as part of the preserved text), not "strip
 * them" — an *explicit* request is required to edit them one way or the other.
 */

import type {
  AppSeqEncodingEdit,
  AppSeqSourceFeatures,
  CborItem,
} from '../../ast/CborItem';
import {
  isAsParsed,
  isStaleSource,
  staleSourceOf,
} from '../../ast/source-check';
import {
  canWritePrefix,
  isReadableSource,
  unreadableFor,
} from '../../ast/without-float';
import type { CborComment, ToCDNOptions } from '../../types';
import {
  convertCommentText,
  hasInnerComments,
  showsComments,
  type CommentOptions,
} from './comments';
import { resolveIndent } from './layout';

/** Whether the caller said anything at all about comments (either field set). */
function hasExplicitCommentRequest(
  options: CommentOptions | undefined
): boolean {
  return (
    options?.preserveComments !== undefined || options?.comments !== undefined
  );
}

/**
 * Whether an explicit request asks to strip comments from a preserved
 * source: not verbatim (`preserveComments !== true`, which always wins —
 * same precedence as `shouldEmitComments`/`resolveCommentStyle` above) and
 * no real style was requested via `comments`/the deprecated string
 * shorthand either. Safe to call unconditionally — returns `false` (leave
 * as-is) when nothing was requested at all, same as when `preserveComments`
 * is `true`.
 */
function wantsCommentsStripped(options: CommentOptions | undefined): boolean {
  if (!hasExplicitCommentRequest(options)) return false;
  if (options?.preserveComments === true) return false;
  return requestedCommentStyle(options) === undefined;
}

/**
 * The normalization style an explicit request asks for, or `undefined` for
 * verbatim (`preserveComments === true`, which always wins) / strip / no
 * explicit style (including when nothing was requested at all).
 */
function requestedCommentStyle(
  options: CommentOptions | undefined
): 'c-style' | 'cdn-style' | undefined {
  if (options?.preserveComments === true) return undefined;
  if (typeof options?.preserveComments === 'string')
    return options.preserveComments;
  const style = options?.comments;
  return style === 'strip' ? undefined : style;
}

/** Whether `source` still says what `node` is, and can be read back. */
function isUsable(
  source: string,
  node: CborItem,
  options: ToCDNOptions | undefined,
  ignoreWidth = false
): boolean {
  return (
    !node._isRounded &&
    !isStaleSource(node, source) &&
    isReadableSource(options, node, source) &&
    isAsParsed(node, ignoreWidth)
  );
}

/** How a node should render under `preserveAppPrefix`. */
export type AppSeqRenderDecision =
  'verbatim' | 'adjusted' | 'source' | 'structural' | 'normal';

/**
 * Decide how an extension result node — from a `prefix'...'` /
 * `` prefix`...` `` / `prefix<<...>>` source, or (for a tag-wrapper node
 * that also has a generic `CborTag` fallback to delegate to) a raw tag
 * literal `N(...)` — should render under `ToCDNOptions.preserveAppPrefix`.
 *
 * A raw-tag source is recognised by `ednSource !== undefined`: the parser
 * only ever sets a tag-wrapper's `ednSource` (the tag *number's* digit
 * spelling) when it was reached via `N(...)`, never via one of the
 * app-string/-sequence forms. Leaf (non-tag-wrapper) nodes have no raw-tag
 * form at all — always pass `undefined` for `ednSource` there.
 *
 * Returns:
 * - `'verbatim'`: re-emit `appSeqSource` as-is. Only reachable for a
 *   raw-tag source: its encoding-indicator suffixes are nested at two
 *   independent positions (tag number and inner content), so this is only
 *   safe in `'auto'` mode with no relevant sibling option overridden.
 * - `'source'`: keep a raw-tag source structurally verbatim, applying
 *   comment and encoding-indicator changes by their captured source spans.
 *   This avoids changing unrelated literal spelling or layout.
 * - `'adjusted'`: for an app-string/-sequence source, strip whatever
 *   *outer* indicator suffix is already at the end of `appSeqSource` (or,
 *   under `'never'`, also an *inner* one immediately before `<<...>>`'s
 *   closing `>>`, or behind another item — the items' own indicators) and let
 *   the caller append one recomputed via `resolveEiSuffix`/`floatSuffix`
 *   for the current mode via `adjustAppSeqIndicator` — correct in every
 *   mode, without losing the source's notation family. (An inner indicator
 *   can only be *stripped*, not *recomputed*: the item's own encoding
 *   width isn't tracked once resolved to a plain date/address string, so
 *   `'always'` cannot add a missing one — it is left absent.)
 * - `'structural'`: keep the raw-tag notation *family* (as opposed to
 *   upgrading to `prefix'...'`) but re-derive it structurally — via the
 *   node's own `CborTag` rendering — instead of using `appSeqSource`
 *   verbatim. Needed whenever verbatim text would ignore a sibling option
 *   that must apply per nested node: an explicit `preserveNumberFormat` /
 *   `preserveByteString` / `preserveTextString` / `preserveRawString` /
 *   `preserveConcatenation` override.
 *   Verbatim raw-tag text inherently contains the nested literal spelling.
 * - `'normal'`: fall through to the class's own notation regeneration
 *   (`prefix'...'`), unaffected by `preserveAppPrefix`. For `<<...>>`,
 *   this is also used when replaying its inner items would defeat an
 *   explicitly disabled, relevant literal-preservation option.
 *
 * `editsComplete` (from `CborItem.appSeqEncodingEditsComplete`, raw-tag
 * sources only) is `false` when the tag's content contains a node type
 * `collectContentEncodingEdits` doesn't cover (e.g. a `CborMap` nested in an
 * `ip` array's raw-tag content). `'source'` relies on those edits to apply
 * `encodingIndicators: 'always'`/`'never'`, so incomplete coverage would
 * silently leave the uncovered node's own indicator unchanged; `'structural'`
 * is used instead, since it re-derives every nested indicator recursively.
 *
 * Pass the node itself as `node`: if its content was changed after parsing,
 * the source no longer says what it contains, so it isn't used. It also tells
 * that there was a source which can't be used, and so isn't in `appSeqSource`
 * (`100(simple(5_1))` with `strict: false`), to keep the notation family.
 */
export function decideTaggedAppSeqRendering(
  options: ToCDNOptions | undefined,
  appSeqSource: string | undefined,
  ednSource: string | undefined,
  sourceFeatures?: AppSeqSourceFeatures,
  editsComplete?: boolean,
  node?: CborItem
): AppSeqRenderDecision {
  // Never the one to write, as `isUsable()` is false for it
  if (node)
    appSeqSource ??=
      staleSourceOf(node) ?? unreadableFor(options)?.sources.droppedOf(node);
  const keepsComments =
    node && options?.appPrefix !== false && showsComments(options);
  // Comments in `prefix<<...>>` go before all options that would rewrite it
  if (
    keepsComments &&
    ednSource === undefined &&
    appSeqSource !== undefined &&
    node.appSeqComments?.length
  )
    return isUsable(appSeqSource, node, options, true)
      ? 'adjusted'
      : 'structural';
  if (!options?.preserveAppPrefix || appSeqSource === undefined)
    // There is no place for the comments of `N(...)` in `prefix'...'`
    return keepsComments && ednSource !== undefined && hasInnerComments(node)
      ? 'structural'
      : 'normal';
  if (resolveIndent(options) === null && /[\r\n]/.test(appSeqSource))
    return 'normal';
  const isRawTagSource = ednSource !== undefined;
  // App-string/-sequence sources carry relative comment spans, so their
  // spelling can stay intact while adjustAppSeqIndicator converts or removes
  // comments. Raw tags instead have a structural CborTag fallback that
  // applies comment formatting together with all other nested-node options.
  if (!isRawTagSource) {
    const innerSourceOverridden =
      (sourceFeatures?.byteString && options?.preserveByteString === false) ||
      (sourceFeatures?.textString && options?.preserveTextString === false) ||
      (sourceFeatures?.rawString && options?.preserveRawString === false) ||
      (sourceFeatures?.concatenation &&
        options?.preserveConcatenation === false);
    // The caller writes the node's own indicator, so that may have changed
    return innerSourceOverridden ||
      (node && !isUsable(appSeqSource, node, options, true))
      ? 'normal'
      : 'adjusted';
  }
  const commentsNeedEditing =
    wantsCommentsStripped(options) ||
    requestedCommentStyle(options) !== undefined ||
    (options?.preserveComments === true && resolveIndent(options) === null);
  const mode = options?.encodingIndicators ?? 'auto';
  const siblingOverridden =
    options?.preserveNumberFormat === false ||
    (sourceFeatures?.byteString && options?.preserveByteString === false) ||
    (sourceFeatures?.textString && options?.preserveTextString === false) ||
    (sourceFeatures?.rawString && options?.preserveRawString === false) ||
    (sourceFeatures?.concatenation && options?.preserveConcatenation === false);
  if (siblingOverridden) return 'structural';
  if (mode !== 'auto' && editsComplete === false) return 'structural';
  if (node && !isUsable(appSeqSource, node, options)) return 'structural';
  return mode !== 'auto' || commentsNeedEditing ? 'source' : 'verbatim';
}

/**
 * Replacement text for a comment being stripped entirely (not converted):
 * empty, unless removing it would fuse two otherwise-separate tokens
 * together — e.g. "24/x/h'...'" would become "24h'...'", which the parser
 * rejects as two array items with no separator between them. A single
 * space keeps the tokens apart in that case, the same concern
 * `sourceSuffixEdit`'s own separator handles for an inserted indicator.
 *
 * The two neighbouring characters are checked generically (any non-space,
 * non-comma character needs a separator), not just "word" characters —
 * `24/x/'abc'` needs the same space as `24/x/h'...'` even though `'` isn't
 * itself part of a token that could lexically fuse with `24`: the parser's
 * "array items must be separated" check is purely positional (are the two
 * tokens flush against each other), not about what those tokens are. A
 * comma on either side never needs a separator of its own, since it's
 * already a valid separator by itself.
 */
function stripCommentReplacement(before: string, after: string): string {
  const needsSeparator = (ch: string) => ch !== '' && !/[\s,]/.test(ch);
  return needsSeparator(before) && needsSeparator(after) ? ' ' : '';
}

interface SourceEdit {
  start: number;
  end: number;
  /** The new text, or how to get it from the characters around it. */
  replacement: string | ((before: string, after: string) => string);
}

/**
 * Apply edits that don't overlap, from right to left, so that `after` is what
 * follows once the later edits are done. An insertion goes before a text that
 * is replaced at the same offset. The pieces are joined only at the end, as
 * there can be a lot of comments.
 */
function applySourceEdits(source: string, edits: SourceEdit[]): string {
  const pieces: string[] = [];
  let from = source.length;
  let after = '';
  const add = (piece: string) => {
    if (piece === '') return;
    pieces.push(piece);
    after = piece[0]!;
  };
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const { start, end, replacement } of edits) {
    add(source.slice(end, from));
    add(
      typeof replacement === 'string'
        ? replacement
        : replacement(source[start - 1] ?? '', after)
    );
    from = start;
  }
  add(source.slice(0, from));
  return pieces.reverse().join('');
}

/**
 * Apply comment/EI options directly to a preserved source. Edits are given for
 * a raw tag, and in `adjustAppSeqIndicator()`.
 */
export function adjustRawAppSeqSource(
  appSeqSource: string,
  options: ToCDNOptions | undefined,
  comments: readonly CborComment[] | undefined,
  encodingEdits: readonly AppSeqEncodingEdit[] | undefined
): string {
  const replacements: SourceEdit[] = [];
  if (hasExplicitCommentRequest(options) && comments?.length) {
    const stripComments =
      wantsCommentsStripped(options) || resolveIndent(options) === null;
    const style = requestedCommentStyle(options);
    for (const comment of comments)
      replacements.push({
        start: comment.start,
        end: comment.end,
        replacement: stripComments
          ? stripCommentReplacement
          : convertCommentText(comment, style),
      });
  }
  const mode = options?.encodingIndicators ?? 'auto';
  if (mode !== 'auto' && encodingEdits)
    for (const edit of encodingEdits)
      replacements.push({
        start: edit.start,
        end: edit.end,
        replacement: mode === 'always' ? edit.always : edit.never,
      });

  return applySourceEdits(appSeqSource, replacements);
}

/**
 * The edits for the indicators of the items in a `prefix<<item, ...>>` source.
 * `itemEnds` (see `CborItem.appSeqInnerEnd`) tells where these can be. They
 * can only be removed: where an item has none, its width isn't known here.
 */
export function innerIndicatorEdits(
  source: string,
  itemEnds: number | readonly number[] | undefined
): AppSeqEncodingEdit[] {
  if (itemEnds === undefined) return [];
  const edits: AppSeqEncodingEdit[] = [];
  for (const end of typeof itemEnds === 'number' ? [itemEnds] : itemEnds) {
    const start = end - 2;
    const indicator = source.slice(Math.max(0, start), end);
    if (/^_[0-3i]$/.test(indicator))
      edits.push({ start, end, always: indicator, never: '' });
  }
  return edits;
}

/**
 * Adjust an `'adjusted'` app-string/-sequence source: apply requested comment
 * conversion/removal by captured source span, strip the existing
 * encoding-indicator suffix(es), then append `newSuffix` (the outer/wrapper
 * indicator recomputed for the current mode) — see
 * `decideTaggedAppSeqRendering`.
 *
 * Under `encodingIndicators: 'never'`, the inner indicators, which are those
 * of the items, are also stripped, using `innerItemEnd` (see
 * `CborItem.appSeqInnerEnd`) to find them by their actual parsed positions
 * rather than by pattern-matching text near the closing `>>` — whitespace, a
 * trailing comma, and/or a comment can all separate the two, in any
 * combination, so a position-based cut is the only fully reliable way to
 * locate them.
 */
export function adjustAppSeqIndicator(
  appSeqSource: string,
  newSuffix: string,
  options: ToCDNOptions | undefined,
  innerItemEnd: number | readonly number[] | undefined,
  comments: readonly CborComment[] | undefined
): string {
  const text = adjustRawAppSeqSource(
    appSeqSource,
    options,
    comments,
    innerIndicatorEdits(appSeqSource, innerItemEnd)
  );
  return text.replace(/_[0-3i]$/, '') + newSuffix;
}

/**
 * Write the node of an extension in its own notation: with the preserved
 * source as far as the options ask for that, or else as `literal()`, e.g.
 * `dt'…'`. Returns `undefined` when the caller has to write it in the generic
 * notation of its type.
 *
 * @param tagSource - `ednSource` of a tag node, which tells that the source
 *   was `N(...)`. Not to be passed for others: theirs is a number's spelling.
 * @param indicator - The encoding indicator to put behind the notation.
 * @param literal - The notation without the indicator; `undefined` if the
 *   node has a content that it can't stand for.
 * @param canWrite - Whether what `literal()` returns can be read back, going by
 *   its prefix and whether that is followed by `<<`. It is another function for
 *   the extensions of others: see `extension-literal.ts`.
 */
export function renderAppLiteral(
  node: CborItem,
  options: ToCDNOptions | undefined,
  tagSource: string | undefined,
  indicator: () => string,
  literal: () => string | undefined,
  canWrite: (
    options: ToCDNOptions | undefined,
    prefix: string,
    isSequence: boolean
  ) => boolean = canWritePrefix
): string | undefined {
  if (options?.appPrefix === false) return undefined;
  const source = node.appSeqSource;
  switch (
    decideTaggedAppSeqRendering(
      options,
      source,
      tagSource,
      node.appSeqSourceFeatures,
      node.appSeqEncodingEditsComplete,
      node
    )
  ) {
    case 'structural':
      return undefined;
    case 'verbatim':
      return source!;
    case 'source':
      return adjustRawAppSeqSource(
        source!,
        options,
        node.appSeqComments,
        node.appSeqEncodingEdits
      );
    case 'adjusted':
      return adjustAppSeqIndicator(
        source!,
        indicator(),
        options,
        node.appSeqInnerEnd,
        node.appSeqComments
      );
    case 'normal': {
      const text = literal();
      if (text === undefined) return undefined;
      const prefix = /^[^'`<]*/.exec(text)![0];
      const isSequence = text[prefix.length] === '<';
      return canWrite(options, prefix, isSequence)
        ? text + indicator()
        : undefined;
    }
  }
}
