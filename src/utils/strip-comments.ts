import { commentEnd, commentMarkerAt } from './comments';

/**
 * Strip whitespace and EDN §2.1 comments from app-string content.
 *
 * Used by extensions whose content allows the same comment syntax as byte
 * string literals (b32, h32, float, …):
 *   SP / LF / CR       — whitespace, skipped
 *   # … LF             — line comment
 *   // … LF            — line comment
 *   /* … *\/           — block comment (unterminated → SyntaxError)
 *   / … /              — block comment (unterminated → SyntaxError)
 */
export function stripComments(str: string): string {
  let out = '';
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === ' ' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    const marker = commentMarkerAt(str, i);
    if (marker !== undefined) {
      i = commentEnd(str, i, marker);
      if (i === -1) throw new SyntaxError('unterminated block comment');
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
