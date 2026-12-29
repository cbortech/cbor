/** The content of `h'…'`, `b64'…'` and their raw forms: digits, comments, `...`. */

import {
  commentEnd,
  commentMarkerAt,
  type ByteCommentSyntax,
} from '../../utils/comments';
import { isHexDigitCode, type Scanner } from './scanner';

/**
 * Read hex byte-string content, recognising `...` ellipsis sequences (§5.2).
 *
 * Returns the raw hex string (with `...` markers embedded) and a flag
 * indicating whether any ellipsis was found.
 */
export function readHexByteContentElisionAware(
  s: Scanner,
  quote: string
): {
  value: string;
  elided: boolean;
} {
  s.advance(); // opening quote
  let hex = '';
  let elided = false;
  // Tracks whether `hex` currently ends with an ellipsis, without asking
  // `hex` itself: `hex` is built by repeated `+=` and can end up as an
  // unflattened V8 rope string, where `.endsWith()` forces a flatten —
  // negligible once, but this runs per `...` occurrence in the literal,
  // making a many-ellipsis literal (e.g. thousands of `...` markers)
  // quadratic instead of linear.
  let hexEndsWithEllipsis = false;
  while (!s.eof() && s.ch() !== quote) {
    const ch = s.ch();
    // lblank = %x0A / %x20 only; HT is forbidden per §6.2.1 Figure 3
    if (ch === '\n' || ch === ' ' || ch === '\r') {
      s.advance();
      continue;
    }
    if (ch === '\t') {
      s.fail(
        'horizontal tab (HT) is not allowed inside hex byte string literals (§6.2.1)',
        s.line,
        s.col
      );
    }
    if (skipByteStringComment(s, quote)) continue;
    // Detect '...' ellipsis inside hex literal
    if (
      ch === '.' &&
      (s.input[s.pos + 1] ?? '') === '.' &&
      (s.input[s.pos + 2] ?? '') === '.'
    ) {
      s.advance();
      s.advance();
      s.advance();
      // consume any additional dots (spec says "three or more")
      while (!s.eof() && s.ch() === '.') s.advance();
      // adjacent ... separated only by whitespace collapse into a single ellipsis
      if (!hexEndsWithEllipsis) hex += '...';
      elided = true;
      hexEndsWithEllipsis = true;
      continue;
    }
    if (isHexDigitCode(ch.charCodeAt(0))) {
      // Run of hex digits — consume in bulk (digits contain no newlines)
      const runStart = s.pos;
      let p = s.pos;
      const n = s.input.length;
      while (p < n && isHexDigitCode(s.input.charCodeAt(p))) p++;
      s.col += p - runStart;
      s.pos = p;
      hex += s.input.slice(runStart, p);
      hexEndsWithEllipsis = false;
      continue;
    }
    s.fail(`unexpected character ${JSON.stringify(ch)} in hex byte string`);
  }
  if (s.eof()) s.fail('unterminated hex byte string literal');
  s.advance(); // closing quote
  return { value: hex, elided };
}

/**
 * Read raw byte-string content between `quote` chars (b64 / b64url).
 *
 * Strips whitespace and skips `# ...` line comments per §6.2.2.
 * `/` is NOT treated as a comment delimiter because it is a valid base64 character.
 */
export function readByteContent(s: Scanner, quote: string): string {
  s.advance(); // opening quote
  let raw = '';
  while (!s.eof() && s.ch() !== quote) {
    const ch = s.ch();
    // lblank = %x0A / %x20 — only LF and SP are whitespace (§6.2.2 Fig 4); HT is forbidden
    if (ch === '\n' || ch === ' ') {
      s.advance();
      continue;
    }
    if (ch === '\r') {
      // CR is not lblank; skip silently as source-level normalization only
      s.advance();
      continue;
    }
    if (ch === '\t') {
      s.fail(
        'horizontal tab (HT) is not allowed inside byte string literals (§6.2.2)',
        s.line,
        s.col
      );
    }
    // # line comment — stop at newline or the closing quote (whichever comes first)
    // Note: // is NOT treated as a comment here because / is a valid B64DIGIT;
    // treating // as a comment would corrupt base64 data that naturally contains
    // consecutive slashes (e.g. 0xFF 0xFF encodes to //8= in standard base64).
    if (skipByteStringComment(s, quote, 'hash-only')) continue;
    // Run of data characters — consume in bulk up to the next terminator.
    // Newlines terminate the run, so a plain column update is safe.
    const runStart = s.pos;
    let p = s.pos;
    const n = s.input.length;
    while (p < n) {
      const d = s.input[p];
      if (
        d === quote ||
        d === '\n' ||
        d === ' ' ||
        d === '\r' ||
        d === '\t' ||
        d === '#'
      )
        break;
      p++;
    }
    s.col += p - runStart;
    s.pos = p;
    raw += s.input.slice(runStart, p);
  }
  if (s.eof()) s.fail('unterminated byte string literal');
  s.advance(); // closing quote
  return raw;
}

/**
 * Post-process raw hex content from a `h``…``\` raw string (§6.3.3).
 *
 * Skips:
 *   - lblank whitespace (LF, SP; also CR for source-level normalisation)
 *   - `/ … /` block comments
 *   - `# …` line comments (up to but not including LF)
 * Detects `...` ellipsis sequences.
 *
 * A trailing `# comment` immediately before the closing delimiter is allowed
 * per §6.3.3 `r-app-string-h`.
 *
 * Returns { value: hex-string-with-ellipsis-markers, elided: boolean }
 */
export function processRawHexContent(
  s: Scanner,
  raw: string,
  tokenLine: number,
  tokenCol: number
): { value: string; elided: boolean } {
  let hex = '';
  let elided = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    // lblank / CR — skip
    if (ch === '\n' || ch === ' ' || ch === '\r') {
      i++;
      continue;
    }
    // HT is still forbidden (rawchars excludes %x09)
    if (ch === '\t') {
      s.fail(
        'horizontal tab (HT) is not allowed inside h`` raw byte string literals (§6.3.3)',
        tokenLine,
        tokenCol
      );
    }
    // Comments (§2.1)
    const afterComment = skipRawComment(
      s,
      raw,
      i,
      'h`` raw byte string',
      tokenLine,
      tokenCol
    );
    if (afterComment !== -1) {
      i = afterComment;
      continue;
    }
    // Ellipsis: ... (three or more dots)
    if (ch === '.' && raw[i + 1] === '.' && raw[i + 2] === '.') {
      i += 3;
      while (i < raw.length && raw[i] === '.') i++;
      hex += '...';
      elided = true;
      continue;
    }
    // Hex digits — consume the whole run at once
    if (isHexDigitCode(raw.charCodeAt(i))) {
      const runStart = i;
      while (i < raw.length && isHexDigitCode(raw.charCodeAt(i))) i++;
      hex += raw.slice(runStart, i);
      continue;
    }
    s.fail(
      `unexpected character ${JSON.stringify(ch)} in h\`\` raw byte string`,
      tokenLine,
      tokenCol
    );
  }
  return { value: hex, elided };
}

/**
 * Post-process raw base64 content from a `b64``…``\` raw string (§6.3.4).
 *
 * Skips:
 *   - lblank whitespace (LF, SP; also CR for source-level normalisation)
 *   - `# …` line comments (up to but not including LF)
 *
 * Returns the stripped base64 string.
 */
export function processRawB64Content(
  s: Scanner,
  raw: string,
  tokenLine: number,
  tokenCol: number
): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    // lblank / CR — skip
    if (ch === '\n' || ch === ' ' || ch === '\r') {
      i++;
      continue;
    }
    // HT forbidden
    if (ch === '\t') {
      s.fail(
        'horizontal tab (HT) is not allowed inside b64`` raw byte string literals (§6.3.4)',
        tokenLine,
        tokenCol
      );
    }
    // Line comment: # … (to end of line)
    // Note: // is NOT treated as a comment because / is a valid B64DIGIT
    // (e.g. 0xFF 0xFF encodes to //8= in standard base64).
    if (ch === '#') {
      i = commentEnd(raw, i, '#');
      continue;
    }
    // Run of data characters — consume in bulk up to the next terminator
    const runStart = i;
    while (i < raw.length) {
      const d = raw[i];
      if (d === '\n' || d === ' ' || d === '\r' || d === '\t' || d === '#')
        break;
      i++;
    }
    out += raw.slice(runStart, i);
  }
  return out;
}

/**
 * Skip a comment in a quoted byte string literal (h'', b64'').
 * Returns true if a comment was consumed, false if the current char is not a
 * comment start. `quote` is the closing delimiter character.
 *
 * Supports / ... /, /* *\/, //, and # comment forms (§2.1).
 */
function skipByteStringComment(
  s: Scanner,
  quote: string,
  syntax?: ByteCommentSyntax
): boolean {
  const marker = commentMarkerAt(s.input, s.pos, syntax);
  if (marker === undefined) return false;
  const { line, col } = s;
  const end = commentEnd(s.input, s.pos, marker, { quote });
  const stop = end === -1 ? s.input.length : end;
  while (s.pos < stop) {
    const isEscape = s.advance() === '\\';
    if (marker !== '#' || syntax === 'hash-only') continue;
    if (isEscape && s.pos < stop && s.advance() === 'u')
      validateHexCommentUnicodeEscape(s, quote);
  }
  if (end === -1) s.fail('unterminated block comment', line, col);
  return true;
}

/**
 * Validate a `\uXXXX` or `\u{N}` escape inside a hex-string comment.
 *
 * Called immediately after the `u` character has been consumed.  Rejects
 * lone surrogates and invalid surrogate pairs; tolerates truncated/
 * non-hex sequences (comments are informational, but surrogates are
 * always illegal).
 */
function validateHexCommentUnicodeEscape(s: Scanner, quote: string): void {
  const line = s.line,
    col = s.col;

  // Extended form \u{XXXXXX}
  if (!s.eof() && s.ch() === '{') {
    s.advance(); // {
    let hex = '';
    while (!s.eof() && !['}', '\n', quote].includes(s.ch())) hex += s.advance();
    if (!s.eof() && s.ch() === '}') s.advance(); // }
    const cp = parseInt(hex || '0', 16);
    if (cp >= 0xd800 && cp <= 0xdfff)
      s.fail(
        `\\u{${hex}} is a surrogate code point, not allowed in hex string comments`,
        line,
        col
      );
    return;
  }

  // Standard \uXXXX — read up to 4 hex digits
  let hex = '';
  for (let i = 0; i < 4; i++) {
    if (s.eof() || s.ch() === '\n') break;
    if (!/[0-9a-fA-F]/.test(s.ch())) break;
    hex += s.advance();
  }
  if (hex.length < 4) return; // truncated / non-hex — not our problem

  const cp = parseInt(hex, 16);

  // High surrogate: must be followed immediately by a low-surrogate escape
  if (cp >= 0xd800 && cp <= 0xdbff) {
    if (s.ch() !== '\\' || (s.input[s.pos + 1] ?? '') !== 'u')
      s.fail(`lone high surrogate \\u${hex} in hex string comment`, line, col);
    s.advance(); // \
    s.advance(); // u
    let hex2 = '';
    for (let i = 0; i < 4; i++) {
      if (s.eof() || s.ch() === '\n') break;
      if (!/[0-9a-fA-F]/.test(s.ch())) break;
      hex2 += s.advance();
    }
    const cp2 = parseInt(hex2 || '0', 16);
    if (cp2 < 0xdc00 || cp2 > 0xdfff)
      s.fail(
        `\\u${hex} (high surrogate) not followed by valid low surrogate in hex string comment`,
        line,
        col
      );
    return;
  }

  if (cp >= 0xdc00 && cp <= 0xdfff)
    s.fail(`lone low surrogate \\u${hex} in hex string comment`, line, col);
}

/**
 * Skip a comment in a raw byte string (h``).
 * Called with `i` pointing at the comment-start character.
 * Returns the index after the comment, or -1 if no comment was found.
 *
 * Supports / ... /, /* *\/, //, and # comment forms (§2.1).
 * `context` is used in unterminated-comment error messages.
 */
function skipRawComment(
  s: Scanner,
  raw: string,
  i: number,
  context: string,
  tokenLine: number,
  tokenCol: number
): number {
  const marker = commentMarkerAt(raw, i);
  if (marker === undefined) return -1;
  const end = commentEnd(raw, i, marker);
  if (end === -1)
    s.fail(`unterminated block comment in ${context}`, tokenLine, tokenCol);
  return end;
}
