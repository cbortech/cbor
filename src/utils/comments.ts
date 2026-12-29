/**
 * The comments of draft-ietf-cbor-edn-literals §2.1, for all that has to find
 * them: between the tokens, within byte literals and app-strings, and in hex
 * dumps. A literal is read, and its comments are left out or taken out when it
 * is written again. Where these don't agree, a part of the bytes becomes a
 * comment or the other way round.
 */

/**
 * - `'full'`: `#`, `//`, `/* *\/` and `/ /`, as in `h'...'`.
 * - `'hash-only'`: only `#`, as in `b64'...'`, where `/` is data
 *   (`//8=` is two bytes, and not a comment).
 * - `'in-string'`: like `'full'`, but in the value of a string, as in
 *   `b32'...'`. There, `\n` is a newline, which ends a line comment.
 */
export type ByteCommentSyntax = 'full' | 'hash-only' | 'in-string';

export type CommentMarker = '#' | '//' | '/*' | '/';

export interface CommentRules {
  /** The quote that ends the literal, if the comment is read from there. */
  quote?: string;
  /**
   * Whether `\` escapes the character after it, which is the default if there
   * is a `quote`. It does between tokens, too, but has no meaning in a raw
   * literal, in the value of a string, or in a hex dump.
   */
  escapes?: boolean;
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
  { quote, escapes = quote !== undefined }: CommentRules = {}
): number {
  let i = start + marker.length;
  if (marker === '/*') {
    const end = text.indexOf('*/', i);
    return end === -1 ? -1 : end + 2;
  }
  const isBlock = marker === '/';
  if (!isBlock && quote === undefined) {
    const end = text.indexOf('\n', i);
    return end === -1 ? text.length : end;
  }
  for (; i < text.length; i++) {
    const ch = text[i];
    if (isBlock) {
      if (ch === '/') return i + 1;
    } else if (ch === '\n' || ch === quote) {
      return i;
    }
    if (ch === '\\' && escapes && (isBlock || text[i + 1] !== '\n')) i++;
  }
  return isBlock ? -1 : text.length;
}
