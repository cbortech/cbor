/**
 * Finding the item that a comment belongs to. This is done when all the items
 * have been parsed, by their positions in the text.
 */

import { CborAppSeqResult } from '../../ast/CborAppSeqResult';
import { CborArray } from '../../ast/CborArray';
import { CborByteString } from '../../ast/CborByteString';
import { CborEllipsis } from '../../ast/CborEllipsis';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborIndefiniteByteString } from '../../ast/CborIndefiniteByteString';
import { CborIndefiniteTextString } from '../../ast/CborIndefiniteTextString';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborTag } from '../../ast/CborTag';
import { CborTextString } from '../../ast/CborTextString';
import type { CborComment } from '../../types';
import type { LineIndex } from '../../utils/lines';
import type { EdnComment } from '../tokenizer';
import { sourceSpans } from './notation';

interface NodeInfo {
  node: CborItem;
  start: number;
  end: number;
}

export function addComments(
  node: CborItem,
  comments: readonly EdnComment[],
  source: string,
  lines: LineIndex,
  isLast: boolean
): void {
  attachComments(node, comments, source, lines, isLast);
  promoteEllipsisTailComments(node);
}

function attachComments(
  root: CborItem,
  comments: readonly EdnComment[],
  source: string,
  lines: LineIndex,
  isLast: boolean
): void {
  if (comments.length === 0) return;
  const nodes = collectNodes(root);

  // Two sorted views over the pre-order node list, so each comment resolves
  // its neighbours in O(log N) instead of re-filtering and re-sorting the
  // whole list per comment.  Both sorts are stable, so nodes with equal keys
  // keep their pre-order (parent before child) relative order. In an elision
  // like `h'...01' + h'02'`, that also tells which item is the first one at a
  // position; it isn't the one that goes further than the others.
  const byStart = [...nodes].sort((a, b) => a.start - b.start);
  const byEnd = [...nodes].sort((a, b) => a.end - b.end || a.start - b.start);

  // The tokenizer appends comments in source order; sort defensively so the
  // container sweep below stays correct for out-of-order callers.
  const ordered = [...comments].sort((a, b) => a.start - b.start);
  const endsLine = findLineEndingComments(source, ordered);
  const indicatorEnds = findIndicatorsAfterComments(source, ordered);

  // Container-sweep state shared across comments (comments are processed in
  // ascending start order, so pushes and pops are monotone).
  const enclosing: NodeInfo[] = [];
  let nextToPush = 0;
  /** Offset of the last colon found between nodes and comments. */
  let lastColon = -1;

  for (const [index, raw] of ordered.entries()) {
    const comment: CborComment = { ...raw };

    // container: innermost node with start < comment start and comment end
    // < node end.  Node spans nest properly and a comment never straddles a
    // node boundary (it is whitespace between tokens), so an interval-stack
    // sweep over byStart works: push nodes starting before the comment,
    // pop nodes that ended before it — the stack top is the container.
    while (
      nextToPush < byStart.length &&
      byStart[nextToPush].start < raw.start
    ) {
      const n = byStart[nextToPush++];
      while (
        enclosing.length > 0 &&
        enclosing[enclosing.length - 1].end <= n.start
      )
        enclosing.pop();
      enclosing.push(n);
    }
    while (
      enclosing.length > 0 &&
      enclosing[enclosing.length - 1].end <= raw.start
    )
      enclosing.pop();
    const container =
      enclosing.length > 0 ? enclosing[enclosing.length - 1] : undefined;

    // `"a" /* c */ _1`: a comment within the node, but not in any brackets.
    // The indicator is written right after the value, and the comment then.
    if (container && indicatorEnds[index] === container.end) {
      addComment(container.node, 'trailing', comment);
      continue;
    }

    // Not in the source that the node may be written as, so not part of it
    const span = container && sourceSpans.get(container.node);
    if (span && (raw.end <= span.start || raw.start >= span.end)) {
      const isBefore = raw.end <= span.start;
      if (isBefore)
        comment.sameLine = lines.lineAt(raw.end) === lines.lineAt(span.start);
      addComment(container.node, isBefore ? 'leading' : 'trailing', comment);
      continue;
    }

    // Between the parts of a string. In a chain with `h'01...02'`, the nodes
    // around the comment are not in the string, but overlap with it: `...` has
    // the position of the whole literal.
    if (
      container?.node instanceof CborByteString ||
      container?.node instanceof CborTextString
    ) {
      if (
        container.node instanceof CborTextString &&
        endsLine[index] &&
        !startsLine(source, raw.start)
      )
        comment.sameLine = true;
      addComment(container.node, 'dangling', comment);
      continue;
    }

    // prev: node with the largest end <= comment start (ties: largest start).
    // byEnd is (end asc, start asc), so this is the last index with
    // end <= raw.start, found by upper-bound binary search.
    let lo = 0;
    let hi = byEnd.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byEnd[mid].end <= raw.start) lo = mid + 1;
      else hi = mid;
    }
    const prev = lo > 0 ? byEnd[lo - 1] : undefined;

    if (prev) {
      // Look for a colon only after the comment before, which can have one
      // in it, too. That one has the same `prev` if it comes after that.
      const gapStart = Math.max(prev.end, ordered[index - 1]?.end ?? 0);
      const colon = source.slice(gapStart, raw.start).lastIndexOf(':');
      if (colon >= 0) lastColon = gapStart + colon;
    }
    if (
      prev &&
      lines.lineAt(prev.end) === raw.line &&
      lastColon < prev.end &&
      // `[1, { /* c */ }]`: not a comment on the `1`
      (!container || container.start < prev.end)
    ) {
      addComment(prev.node, 'trailing', comment);
      continue;
    }

    // next: node with the smallest start >= comment end (ties: the first one),
    // which is the first index with start >= raw.end in byStart, found by
    // lower-bound binary search.
    lo = 0;
    hi = byStart.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byStart[mid].start < raw.end) lo = mid + 1;
      else hi = mid;
    }
    const next = lo < byStart.length ? byStart[lo] : undefined;

    if (!container || (next && next.end <= container.end)) {
      if (next) {
        comment.sameLine = lines.lineAt(raw.end) === lines.lineAt(next.start);
        addComment(next.node, 'leading', comment);
        continue;
      }
    }

    // No enclosing node and no following node: the comment lies entirely
    // after `root.end` (a comment before `root.start` is always caught by
    // the `next`-leading branch above, since `root` is itself a collected
    // node).
    if (!container) {
      if (isLast) addComment(root, 'trailing', { ...comment, sameLine: false });
      continue;
    }

    addComment(container.node, 'dangling', comment);
  }
}

/**
 * For each of `comments` (in source order), whether its source line holds
 * nothing after it but further comments and a `+` — so `"a" + // note` and
 * `"a" /* note *\/ +`, but not `"a" + /* note *\/ "b"`. Scanned backwards, as
 * the answer for a comment followed by another is that of the other one.
 */
function findLineEndingComments(
  source: string,
  comments: readonly EdnComment[]
): boolean[] {
  const result = new Array<boolean>(comments.length);
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i]!;
    let after = skipBlanks(source, comment.end);
    if (source[after] === '+') after = skipBlanks(source, after + 1);
    const next = comments[i + 1];
    result[i] =
      after >= source.length ||
      source[after] === '\n' ||
      (next?.start === after && (next.text.includes('\n') || result[i + 1]!));
  }
  return result;
}

/**
 * For each of `comments` (in source order), where the encoding indicator ends
 * that comes next in the source, apart from more comments.
 */
function findIndicatorsAfterComments(
  source: string,
  comments: readonly EdnComment[]
): (number | undefined)[] {
  const result = new Array<number | undefined>(comments.length);
  for (let i = comments.length - 1; i >= 0; i--) {
    let after = comments[i]!.end;
    while (/\s/.test(source[after] ?? '')) after++;
    if (comments[i + 1]?.start === after) result[i] = result[i + 1];
    else if (/^_[0-7i]$/.test(source.slice(after, after + 2)))
      result[i] = after + 2;
  }
  return result;
}

function skipBlanks(source: string, offset: number): number {
  while (/[ \t\r]/.test(source[offset] ?? '')) offset++;
  return offset;
}

/** Whether only blanks precede `offset` on its source line. */
function startsLine(source: string, offset: number): boolean {
  let before = offset - 1;
  while (/[ \t\r]/.test(source[before] ?? '')) before--;
  return before < 0 || source[before] === '\n';
}

function collectNodes(root: CborItem): NodeInfo[] {
  const out: NodeInfo[] = [];
  const visit = (node: CborItem) => {
    if (node.start !== undefined && node.end !== undefined)
      out.push({ node, start: node.start, end: node.end });
    if (node instanceof CborArray || node instanceof CborEmbeddedCBOR) {
      for (const item of node.items) visit(item);
      return;
    }
    if (node instanceof CborMap) {
      for (const [key, value] of node.entries) {
        visit(key);
        visit(value);
      }
      return;
    }
    if (
      node instanceof CborIndefiniteByteString ||
      node instanceof CborIndefiniteTextString
    ) {
      for (const chunk of node.chunks) visit(chunk);
      return;
    }
    if (node instanceof CborTag) visit(node.content);
    // Its comments are also needed when it is written instead of the source
    if (node instanceof CborAppSeqResult) visit(node.inner);
  };
  visit(root);
  return out;
}

function addComment(
  node: CborItem,
  placement: 'leading' | 'trailing' | 'dangling',
  comment: CborComment
): void {
  node.comments ??= {};
  node.comments[placement] ??= [];
  node.comments[placement].push(comment);
}

/**
 * A comment right after the very last fragment of a `+`/`...` chain ties,
 * in source position, with the enclosing `CborEllipsis`'s own end — there
 * is no closing delimiter after the last fragment (unlike an array's `]` or
 * a map's `}`) to give the chain a later end of its own — so
 * `attachComments`'s prev/next tie-break resolves it in favour of the more
 * specific, innermost node: the comment lands as `trailing` on the last
 * fragment itself, not on the `CborEllipsis`.
 *
 * Move it up onto the `CborEllipsis`'s own `comments.trailing` so the
 * ordinary `entryTrailing`/root-`toCDN()` machinery renders it after
 * whatever separator the parent adds (`,`, `:`, a closing bracket) instead
 * of `CborEllipsis._toCDN()` folding it into the chain's own body — which
 * would place a `#`/`//` line comment *before* that separator, swallowing
 * it into the comment on re-parse (e.g. `[h'aa' + ..., # next\n 1]` would
 * otherwise render the trailing `,` inside the comment text itself).
 */
function promoteEllipsisTailComments(node: CborItem): void {
  if (node instanceof CborEllipsis) {
    if (node.content instanceof CborArray) {
      const items = node.content.items;
      for (const item of items) promoteEllipsisTailComments(item);
      const last = items[items.length - 1];
      const lastTrailing = last?.comments?.trailing;
      // `888([..., "a" /* c */])` does have a delimiter after the fragment
      if (lastTrailing?.length && last!.end === node.end) {
        node.comments ??= {};
        node.comments.trailing = [
          ...lastTrailing,
          ...(node.comments.trailing ?? []),
        ];
        last.comments!.trailing = undefined;
      }
    }
    return;
  }
  if (node instanceof CborArray || node instanceof CborEmbeddedCBOR) {
    for (const item of node.items) promoteEllipsisTailComments(item);
    return;
  }
  if (node instanceof CborMap) {
    for (const [key, value] of node.entries) {
      promoteEllipsisTailComments(key);
      promoteEllipsisTailComments(value);
    }
    return;
  }
  if (
    node instanceof CborIndefiniteByteString ||
    node instanceof CborIndefiniteTextString
  ) {
    for (const chunk of node.chunks) promoteEllipsisTailComments(chunk);
    return;
  }
  if (node instanceof CborTag) promoteEllipsisTailComments(node.content);
  if (node instanceof CborAppSeqResult) promoteEllipsisTailComments(node.inner);
}
