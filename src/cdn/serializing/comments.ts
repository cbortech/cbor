/**
 * Which comments are written, where they go, and with which markers.
 */

import type { CborItem } from '../../ast/CborItem';
import type { CborComment, CborComments, ToCDNOptions } from '../../types';
import { pushAll } from '../../utils/arrays';
import { resolveIndent } from './layout';

export interface Commented {
  comments?: CborComments;
  blankLineBefore?: boolean;
}

/**
 * Option with comments to write before or after items of an array, in addition
 * to their own.
 */
export const ADDED_COMMENTS: unique symbol = Symbol('addedComments');

/** Option for an elision that has to be written in tag notation, only itself. */
export const IN_CHAIN: unique symbol = Symbol('inChain');

/**
 * Option for what is within an elision that turned out to need tag notation
 * only once its parts were rendered. Elisions in it are not to find that out in
 * the same way, as each level would double the time.
 */
export const IN_RETRY: unique symbol = Symbol('inRetry');

export type AddedComments = ReadonlyMap<
  Commented,
  { leading: CborComment[]; trailing: CborComment[] }
>;

export function hasPreservedComments(item: Commented): boolean {
  return Boolean(
    item.comments?.leading?.length ||
    item.comments?.trailing?.length ||
    item.comments?.dangling?.length
  );
}

export function hasContainerLayoutComments(item: Commented): boolean {
  // Only dangling comments force the container itself onto multiple lines —
  // they live inside the brackets on their own line. A trailing comment on
  // the container is appended after the closing bracket by the caller (root
  // `toCDN()` or the parent's `entryTrailing`), so it never needs the body
  // to break, and single/flat rendering stays available.
  return Boolean(item.comments?.dangling?.length);
}

/**
 * Subset of `ToCDNOptions` needed to resolve comment on/off + style —
 * accepted structurally so callers with a narrower/wider options type (or a
 * plain `FromCDNOptions`, which shares both fields) don't need a cast.
 */
export interface CommentOptions {
  preserveComments?: boolean | 'c-style' | 'cdn-style';
  comments?: 'strip' | 'c-style' | 'cdn-style';
}

/**
 * Whether comments should be emitted for freshly-regenerated output (as
 * opposed to a preserved app-sequence/raw-tag source — see
 * `decideTaggedAppSeqRendering`'s own comment handling for that case, which
 * has a different "nothing set" default).
 *
 * `preserveComments: true` always emits (verbatim); otherwise, comments are
 * emitted only when `comments` requests a real style (not `'strip'`,
 * the default when unset) — matching the deprecated `preserveComments:
 * 'c-style'/'cdn-style'` shorthand, which behaves the same as `comments`
 * set to that value.
 */
export function shouldEmitComments(
  options: CommentOptions | undefined
): boolean {
  if (options?.preserveComments === true) return true;
  if (typeof options?.preserveComments === 'string') return true;
  return options?.comments !== undefined && options.comments !== 'strip';
}

/**
 * The marker style to normalize emitted comments to, or `undefined` for
 * verbatim (original markers kept as-is). Only meaningful when
 * `shouldEmitComments` is `true`; see its doc for the on/off precedence.
 */
export function resolveCommentStyle(
  options: CommentOptions | undefined
): 'c-style' | 'cdn-style' | undefined {
  if (options?.preserveComments === true) return undefined;
  if (typeof options?.preserveComments === 'string')
    return options.preserveComments;
  const style = options?.comments;
  return style === 'strip' ? undefined : style;
}

/**
 * Convert a single comment's text to the requested marker style.
 *
 * Conversion table:
 *   c-style  : `#` → `//`, `/ … /` → `/* … *\/`
 *   cdn-style: `//` → `#`, `/* … *\/` → `/ … /`
 *
 * Special case for cdn-style: when the inner content of `/* … *\/` starts
 * with `*` or `/` the result would look like `/*…` or `//…` — a different
 * comment form.  A single space is inserted after the opening `/` to prevent
 * this (e.g. `/**…*\/` → `/ *…/`). An empty comment gets one for the same
 * reason: `//` would start a line comment and swallow whatever follows.
 *
 * A `/* … *\/` comment whose content can't be written between slashes — it
 * contains a `/`, or ends in a backslash that would escape the closing one —
 * keeps its original form.
 */
export function convertCommentText(
  comment: CborComment,
  style: 'c-style' | 'cdn-style' | undefined
): string {
  if (!style) return comment.text;
  const { marker, text } = comment;

  if (style === 'c-style') {
    if (marker === '#') return '//' + text.slice(1);
    if (marker === '/') return '/*' + text.slice(1, -1) + '*/';
    return text; // already // or /*...*/
  }

  // cdn-style
  if (marker === '//') return '#' + text.slice(2);
  if (marker === '/*') {
    const inner = text.slice(2, -2);
    // A '/' in the content would end a / … / comment early. A backslash there
    // escapes the character after it, so an odd run of them at the end would
    // escape the closing '/' and extend the comment into what follows.
    if (inner.includes('/') || endsWithEscape(inner)) return text;
    const safeInner =
      inner === '' || inner.startsWith('*') || inner.startsWith('/')
        ? ' ' + inner
        : inner;
    return '/' + safeInner + '/';
  }
  return text; // already # or /.../
}

/**
 * Bucket a flat, source-ordered list of comments (typically a node's own
 * `comments.dangling`) by which gap between two consecutive `parts` each
 * one's offset falls into — `result[i]` sits between `parts[i]` and
 * `parts[i + 1]`, already converted to the requested marker style.
 *
 * Used for a comment that sits between two `+`-joined fragments merged into
 * a single value with no per-fragment AST node of its own to attach to (a
 * concatenated `CborByteString`'s own `ednParts`, or — inside a bytes
 * elision — a `CborEllipsis` item's `ednParts`): `attachComments` can only
 * land such a comment on the merged node as a whole, as `dangling`, so this
 * re-derives which specific gap it belongs in from each part's own
 * `start`/`end` span. A comment is dropped (as it already was before this
 * function existed) when either neighbouring part lacks a known span — a
 * part merged from a single elided literal's own internal segments, which
 * cannot have a comment between them anyway (see `elidedHexAtoms()`).
 *
 * Returns `undefined` (rather than an all-empty array) when nothing landed
 * in any gap, so callers can cheaply skip the mid-comment rendering path
 * entirely in the common case.
 */
export function danglingCommentsByGap(
  dangling: readonly CborComment[] | undefined,
  parts: readonly { start?: number; end?: number }[] | undefined,
  style: 'c-style' | 'cdn-style' | undefined
): string[][] | undefined {
  return groupCommentsByGap(dangling, parts)?.map((gap) =>
    gap.map((comment) => convertCommentText(comment, style))
  );
}

/**
 * `danglingCommentsByGap` without the marker-style conversion, for a caller
 * that also needs each comment's own placement (`CborComment.sameLine`).
 */
export function groupCommentsByGap(
  dangling: readonly CborComment[] | undefined,
  parts: readonly { start?: number; end?: number }[] | undefined
): CborComment[][] | undefined {
  if (!dangling || dangling.length === 0 || !parts || parts.length < 2)
    return undefined;
  const gaps: CborComment[][] = parts.slice(1).map(() => []);
  let anyFound = false;
  // Comments and parts both run in source order, so a single forward pass
  // over the gaps covers every comment.
  let i = 0;
  let previousStart = -Infinity;
  for (const comment of dangling) {
    // Only a hand-edited `comments.dangling` can be out of order.
    if (comment.start < previousStart) i = 0;
    previousStart = comment.start;
    while (i < gaps.length) {
      const nextStart = parts[i + 1]!.start;
      if (nextStart !== undefined && comment.end <= nextStart) break;
      i++;
    }
    const prevEnd = parts[i]!.end;
    if (i < gaps.length && prevEnd !== undefined && comment.start >= prevEnd) {
      gaps[i]!.push(comment);
      anyFound = true;
    }
  }
  return anyFound ? gaps : undefined;
}

/** Those of `comments` that `groupCommentsByGap` finds no gap for. */
export function commentsOutsideGaps(
  comments: readonly CborComment[],
  parts: readonly { start?: number; end?: number }[] | undefined
): readonly CborComment[] {
  const gaps = groupCommentsByGap(comments, parts);
  if (gaps === undefined) return comments;
  const inGaps = new Set(gaps.flat());
  return comments.filter((comment) => !inGaps.has(comment));
}

/**
 * Split an item's leading comments into ones that get their own line above
 * it, and a trailing run of comments the parser found on the same source
 * line as the item itself (`CborComment.sameLine`) — e.g.
 * `/ protected / << ... >>,` in an RFC 9052-style annotated array. Since
 * comments and the item they lead up to appear in strictly increasing
 * source order, `sameLine` comments always form a contiguous run at the end
 * of the list (nothing can sit between a same-line comment and the item
 * without itself being on that same line).
 *
 * `ownLines` renders like `formatLeadingComments` used to; `inlinePrefix` is
 * meant to be prepended directly to the item's own rendered line (already
 * includes a trailing space per comment, or `''` when there is none).
 */
export function splitLeadingComments(
  item: Commented,
  indent: string,
  style?: 'c-style' | 'cdn-style' | undefined
): { ownLines: string[]; inlinePrefix: string } {
  const leading = item.comments?.leading ?? [];
  let splitAt = leading.length;
  while (splitAt > 0 && leading[splitAt - 1]!.sameLine) splitAt--;
  return {
    ownLines: leading
      .slice(0, splitAt)
      .map((comment) => indent + convertCommentText(comment, style)),
    inlinePrefix: leading
      .slice(splitAt)
      .map((comment) => convertCommentText(comment, style) + ' ')
      .join(''),
  };
}

/**
 * A node as text, and the comments from within it that are not part of that
 * because the notation has no place for them.
 */
export interface RenderedCdn {
  text: string;
  unwritten: readonly CborComment[];
}

/** `options` are those that `item` itself is written with. */
export function formatTrailingComments(
  item: Commented,
  unwritten: readonly CborComment[],
  options: ToCDNOptions | undefined,
  indent: string
): string {
  return joinTrailingComments(
    trailingComments(item, unwritten),
    resolveCommentStyle(options),
    indent
  );
}

/**
 * The comments to write after `item`: its own trailing ones, and before them
 * those from within it that are `unwritten`.
 */
export function trailingComments(
  item: Commented,
  unwritten: readonly CborComment[]
): readonly CborComment[] {
  const trailing = item.comments?.trailing ?? [];
  return unwritten.length === 0
    ? trailing
    : [
        ...unwritten.map((comment) => ({ ...comment, sameLine: undefined })),
        ...trailing,
      ];
}

/**
 * Comments that go after something on the same line, except for those that
 * can't: nothing can follow a line comment.
 */
export function joinTrailingComments(
  comments: readonly CborComment[],
  style: 'c-style' | 'cdn-style' | undefined,
  indent: string
): string {
  let ownLine = false;
  return comments
    .map((comment) => {
      ownLine ||= comment.sameLine === false;
      const separator = ownLine ? `\n${indent}` : ' ';
      // Not only the next one: a comment that follows one on a line of its own
      // would get another line when this is parsed and written again
      ownLine ||= comment.kind === 'line';
      return separator + convertCommentText(comment, style).trimEnd();
    })
    .join('');
}

/**
 * All comments on `node`, for a caller that shows its contents in some other
 * way than by rendering it, so that nothing in it is written at all.
 */
export function allComments(node: Commented): readonly CborComment[] {
  const { leading, dangling, trailing } = node.comments ?? {};
  return [...(leading ?? []), ...(dangling ?? []), ...(trailing ?? [])];
}

/**
 * Whether there are comments inside of the brackets of `tag` that a notation
 * without brackets would have no place for. Only values and arrays of them
 * have such a notation, so this doesn't look into other tags, maps etc.: they
 * would be searched again for each tag around them.
 */
export function hasInnerComments(tag: CborItem): boolean {
  if (tag.comments?.dangling?.length) return true;
  const { content } = tag as { content?: CborItem };
  const stack = content ? [content] : [];
  for (let item = stack.pop(); item; item = stack.pop()) {
    if (hasPreservedComments(item)) return true;
    const { items, inner } = item as {
      items?: readonly CborItem[];
      inner?: CborItem;
    };
    if (items) pushAll(stack, items);
    if (inner) stack.push(inner);
  }
  return false;
}

/**
 * `options` for a `+` chain that has comments between its parts, if they are
 * to be written: joining the parts would leave no place for them.
 */
export function keepingCommentedParts(
  options: ToCDNOptions | undefined,
  hasCommentsBetween: boolean
): ToCDNOptions | undefined {
  return hasCommentsBetween &&
    !options?.preserveConcatenation &&
    showsComments(options)
    ? { ...options, preserveConcatenation: true }
    : options;
}

/** Whether `options` are such that comments are written at all. */
export function showsComments(options: ToCDNOptions | undefined): boolean {
  return shouldEmitComments(options) && resolveIndent(options) !== null;
}

export function formatDanglingComments(
  item: Commented,
  indent: string,
  style?: 'c-style' | 'cdn-style' | undefined
): string[] {
  return (item.comments?.dangling ?? []).map(
    (comment) => indent + convertCommentText(comment, style)
  );
}

/** Whether an odd number of backslashes is at the end. */
export function endsWithEscape(text: string): boolean {
  // Counted from the end: /\\*$/ would retry at every backslash of a long run
  // that isn't at the end.
  let i = text.length;
  while (i > 0 && text[i - 1] === '\\') i--;
  return (text.length - i) % 2 === 1;
}
