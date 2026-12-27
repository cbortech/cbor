/**
 * The comments of draft-ietf-cbor-edn-literals §2.1 within byte literals and
 * app-strings, for all that has to find them: reading the bytes, and leaving
 * out or taking out the comments when a literal is written again. Where they
 * don't agree, a part of the bytes becomes a comment or the other way round.
 */

/**
 * - `'full'`: `#`, `//`, `/* *\/` and `/ /`, as in `h'...'`.
 * - `'hash-only'`: only `#`, as in `b64'...'`, where `/` is data.
 * - `'in-string'`: like `'full'`, but in the value of a string, as in
 *   `b32'...'`. There, `\n` is a newline, which ends a line comment.
 */
export type ByteCommentSyntax = 'full' | 'hash-only' | 'in-string';

export type CommentMarker = '#' | '//' | '/*' | '/';

export interface CommentRules {
  /**
   * The quote that ends the literal, if it is read from there: `\` escapes the
   * character after it then. In a raw literal it has no meaning, nor in the
   * value of a string.
   */
  quote?: string;
}

/** What kind of comment starts at `i`, if any. */
export function commentMarkerAt(
  text: string,
  i: number,
  syntax: ByteCommentSyntax = 'full'
): CommentMarker | undefined {
  if (text[i] === '#') return '#';
  if (text[i] !== '/' || syntax === 'hash-only') return undefined;
  const next = text[i + 1];
  return next === '/' ? '//' : next === '*' ? '/*' : '/';
}

/**
 * Where the comment with this marker at `start` ends, or -1 if a block comment
 * is not closed. A line comment ends before the newline, which can't be
 * escaped, or before the closing quote.
 */
export function commentEnd(
  text: string,
  start: number,
  marker: CommentMarker,
  { quote }: CommentRules = {}
): number {
  let i = start + marker.length;
  if (marker === '/*') {
    const end = text.indexOf('*/', i);
    return end === -1 ? -1 : end + 2;
  }
  const isBlock = marker === '/';
  for (; i < text.length; i++) {
    const ch = text[i];
    if (isBlock) {
      if (ch === '/') return i + 1;
    } else if (ch === '\n' || ch === quote) {
      return i;
    }
    if (ch === '\\' && quote !== undefined && (isBlock || text[i + 1] !== '\n'))
      i++;
  }
  return isBlock ? -1 : text.length;
}
