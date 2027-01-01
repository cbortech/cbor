/**
 * Comments within the source of a byte literal: leaving them out, and taking them
 * out of it.
 */

import type { CborComment } from '../../types';
import {
  commentEnd,
  commentMarkerAt,
  type ByteCommentSyntax,
  type CommentMarker,
} from '../../utils/comments';
import { endsWithEscape } from './comments';

/**
 * Strip comments from inside a preserved byte-string literal's raw source,
 * keeping everything else — case, whitespace, `...` — untouched. Used when
 * `preserveByteString` is set but `preserveComments` is not: the preserved
 * spelling should still drop comments, the same as an unpreserved literal
 * re-derived from its decoded value would. `syntax` selects the comment
 * rules to apply (see `ByteCommentSyntax`); the caller is responsible for
 * knowing which one is correct — this function does not guess from `raw`.
 *
 * Only scans the content between the delimiters, by the same rules as the
 * tokenizer (`utils/comments.ts`). Returns `undefined` if that can't tell where
 * the comments are, because of escape sequences in a string: `\n` ends a line
 * comment there. The same if nothing is left of a raw literal.
 */
export function stripByteLiteralComments(
  raw: string,
  syntax: ByteCommentSyntax
): string | undefined {
  const { spans, isRaw, from, to, text } = _byteLiteralComments(raw, syntax);
  if (spans.length === 0) return raw;
  if (
    syntax === 'in-string' &&
    !isRaw &&
    // Those of a quote and of a backslash make no difference
    text
      .slice(from, to)
      .replace(/\\['\\]/g, '')
      .includes('\\')
  )
    return undefined;
  let out = text.slice(0, from);
  let pos = from;
  // Not asked of `out`, which would be searched from its start each time
  let last = '';
  for (const { start, end } of spans) {
    if (start > pos) last = text[start - 1]!;
    out += text.slice(pos, start);
    pos = end;
    // They stay two `...`
    if (last === '.' && text[pos] === '.') out += ' ';
  }
  // A raw literal can't be empty
  return isRaw &&
    out.slice(from).trim() === '' &&
    text.slice(pos, to).trim() === ''
    ? undefined
    : out + text.slice(pos);
}

interface ByteLiteralComments {
  /** The literal, without what is ignored before looking for comments. */
  text: string;
  isRaw: boolean;
  /** The content in `text`, between the delimiters. */
  from: number;
  to: number;
  spans: { marker: CommentMarker; start: number; end: number }[];
}

/** Find the comments in a byte literal, as the tokenizer does. */
function _byteLiteralComments(
  raw: string,
  syntax: ByteCommentSyntax
): ByteLiteralComments {
  const open = raw.search(/['`]/);
  const isRaw = raw[open] === '`';
  const text = isRaw ? raw.replace(/\r/g, '') : raw;
  const spans: ByteLiteralComments['spans'] = [];
  if (open === -1) return { text, isRaw, from: 0, to: 0, spans };
  let from = open + 1;
  // The delimiters of a raw literal are any number of backticks
  while (isRaw && text[from] === '`') from++;
  const to = text.lastIndexOf(text[open]!) + 1 - (from - open);
  const content = text.slice(0, to);
  const rules = isRaw ? {} : { quote: text[open]! };
  for (let i = from; i < to;) {
    const marker = commentMarkerAt(content, i, syntax);
    if (marker === undefined) {
      i++;
      continue;
    }
    const start = i;
    const end = commentEnd(content, start, marker, rules);
    i = end === -1 ? to : end;
    spans.push({ marker, start, end: i });
  }
  return { text, isRaw, from, to, spans };
}

/**
 * The comments in the raw source of a `h'xx...yy'` literal, as ones that can be
 * written outside of it. `part` is the number of parts, i.e. bytes or `...`,
 * that start before the comment.
 */
export function commentsInElidedLiteral(raw: string): {
  comments: { comment: CborComment; part: number }[];
  startsWithBytes: boolean;
  partCount: number;
} {
  const { text, isRaw, from, to, spans } = _byteLiteralComments(raw, 'full');
  const comments: { comment: CborComment; part: number }[] = [];
  let partCount = 0;
  let isEllipsis = false;
  let startsWithBytes = false;
  const countParts = (start: number, end: number) => {
    for (const [part] of text.slice(start, end).matchAll(/\.+|[0-9a-f]+/gi)) {
      const wasEllipsis = isEllipsis;
      isEllipsis = part.startsWith('.');
      if (partCount === 0) startsWithBytes = !isEllipsis;
      // Only in a raw literal, adjacent `...` are more than one
      else if (isEllipsis === wasEllipsis && !(isRaw && isEllipsis)) continue;
      partCount++;
    }
  };
  let pos = from;
  for (const { marker: sourceMarker, start, end } of spans) {
    countParts(pos, start);
    pos = end;
    const { marker, text: commentText } = _standaloneComment(
      sourceMarker,
      text.slice(start, end),
      isRaw
    );
    const isLine = marker === '#' || marker === '//';
    comments.push({
      part: partCount,
      comment: {
        kind: isLine ? 'line' : 'block',
        marker,
        text: commentText,
        start,
        end,
        line: 0,
        col: 0,
        sameLine: !isLine && !commentText.includes('\n'),
      },
    });
  }
  countParts(pos, to);
  return { comments, startsWithBytes, partCount };
}

/** A comment from within a literal as one that means the same outside of it. */
function _standaloneComment(
  marker: CommentMarker,
  text: string,
  isRaw: boolean
): Pick<CborComment, 'marker' | 'text'> {
  if (!isRaw) text = _unescapeQuotes(text);
  else if (marker === '/' && endsWithEscape(text.slice(0, -1)))
    // Only outside of a raw literal, the `\` would escape the closing `/`
    return { marker: '/*', text: `/*${text.slice(1, -1)}*/` };
  const isLine = marker === '#' || marker === '//';
  return { marker, text: isLine ? text.trimEnd() : text };
}

/** A quote has to be escaped only within a literal. */
function _unescapeQuotes(text: string): string {
  return text.replace(/\\([^])/g, (escape, char) =>
    char === "'" ? char : escape
  );
}
