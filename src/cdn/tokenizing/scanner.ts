/**
 * The state of the CDN lexer: the position in the input, and what was found on
 * the way (comments, warnings). The readers in this folder take it as `s`.
 *
 * Token content is consumed in bulk runs: a charCodeAt loop locates the next
 * character that needs individual handling, and everything before it is
 * appended with a single slice instead of per-character concatenation.
 */

import { CdnSyntaxError } from '../errors';
import {
  commentEnd,
  commentMarkerAt,
  type CommentMarker,
} from '../../utils/comments';
import { positionAt } from '../../utils/lines';
import type {
  EdnComment,
  EscapeWarning,
  Token,
  TokenizerOptions,
  TokenType,
} from './types';

export function isHexDigitCode(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) || // 0-9
    (c >= 0x61 && c <= 0x66) || // a-f
    (c >= 0x41 && c <= 0x46) // A-F
  );
}

/** Inverse of positionAt; only used on the cold error path. */
function offsetAt(input: string, line: number, col: number): number {
  let l = 1;
  let c = 1;
  for (let i = 0; i < input.length; i++) {
    if (l === line && c === col) return i;
    if (input[i] === '\n') {
      l++;
      c = 1;
    } else {
      c++;
    }
  }
  return input.length;
}

export class Scanner {
  pos: number;
  line: number;
  col: number;
  /** Start offset of the token currently being read (set by readNext). */
  tokStart = 0;
  private readonly skipRS: boolean;
  /** Comments encountered while scanning, appended in source order. */
  readonly comments: EdnComment[] = [];
  /** See `Tokenizer.onEscapeWarning`. */
  onEscapeWarning?: (...warning: EscapeWarning) => void;
  private readonly holdWarnings: 'first' | 'all' | undefined;
  /** Those of the latest token (`holdWarnings`). */
  private heldWarnings: EscapeWarning[] = [];

  constructor(
    readonly input: string,
    options?: TokenizerOptions
  ) {
    const offset = options?.offset ?? 0;
    this.skipRS = options?.skipRS ?? false;
    this.holdWarnings = options?.holdWarnings;
    if (!Number.isInteger(offset) || offset < 0 || offset > input.length)
      throw new RangeError(
        `EDN parse offset must be an integer between 0 and ${input.length}`
      );
    const position = options?.position ?? positionAt(input, offset);
    this.pos = offset;
    this.line = position.line;
    this.col = position.column;
  }

  ch(): string {
    return this.input[this.pos] ?? '';
  }

  eof(): boolean {
    return this.pos >= this.input.length;
  }

  advance(): string {
    const c = this.input[this.pos++] ?? '';
    if (c === '\n') {
      this.line++;
      this.col = 1;
    } else {
      this.col++;
    }
    return c;
  }

  advanceTo(end: number): void {
    // Not with `indexOf()`: it would look for a newline behind `end`, too
    for (let i = this.pos; i < end; i++) {
      if (this.input.charCodeAt(i) !== 0x0a) continue;
      this.line++;
      this.col = this.pos - i; // so that the column after it is 1
    }
    this.col += end - this.pos;
    this.pos = end;
  }

  /** Advance past a run of hex digits.  Digits contain no newlines, so a
   *  plain column update is safe. */
  skipHexDigits(): void {
    let p = this.pos;
    const n = this.input.length;
    while (p < n && isHexDigitCode(this.input.charCodeAt(p))) p++;
    this.col += p - this.pos;
    this.pos = p;
  }

  /** Advance past a run of decimal digits (same newline-free guarantee). */
  skipDecimalDigits(): void {
    let p = this.pos;
    const n = this.input.length;
    while (p < n) {
      const c = this.input.charCodeAt(p);
      if (c < 0x30 || c > 0x39) break;
      p++;
    }
    this.col += p - this.pos;
    this.pos = p;
  }

  fail(msg: string, line = this.line, col = this.col): never {
    const offset =
      line === this.line && col === this.col
        ? this.pos
        : offsetAt(this.input, line, col);
    // The scan position sits at the end of the offending construct when the
    // failure was reported against an earlier start position; cover at least
    // one character so tooling can underline a range (zero-width only at EOF).
    const endOffset = Math.min(
      Math.max(this.pos, offset + 1),
      this.input.length
    );
    throw new CdnSyntaxError(msg, { offset, line, column: col, endOffset });
  }

  warnOfEscape(...warning: EscapeWarning): void {
    if (!this.holdWarnings) this.onEscapeWarning?.(...warning);
    else if (this.holdWarnings === 'all' || this.heldWarnings.length === 0)
      this.heldWarnings.push(warning);
  }

  reportHeldWarnings(): void {
    if (this.heldWarnings.length === 0) return;
    const warnings = this.heldWarnings;
    this.heldWarnings = [];
    for (const warning of warnings) this.onEscapeWarning?.(...warning);
  }

  skipWS(): void {
    for (;;) {
      // Skip whitespace characters.  Common ASCII whitespace is matched with
      // direct comparisons; printable ASCII can never match /\s/, so the
      // regex only runs for the rare remaining characters (e.g. \f, NBSP).
      for (;;) {
        const ws = this.input[this.pos];
        if (ws === undefined) return;
        if (
          ws === ' ' ||
          ws === '\n' ||
          ws === '\t' ||
          ws === '\r' ||
          (this.skipRS && ws === '\x1e')
        ) {
          this.advance();
          continue;
        }
        if (ws > ' ' && ws <= '~') break; // printable ASCII — not whitespace
        if (/\s/.test(ws)) {
          this.advance();
          continue;
        }
        break;
      }

      const marker = commentMarkerAt(this.input, this.pos);
      if (marker === undefined) return;
      this.readComment(marker);
    }
  }

  /** Read a comment between tokens (§2.1) into `comments`. */
  private readComment(marker: CommentMarker): void {
    const { input, pos: start, line, col } = this;
    const end = commentEnd(input, start, marker, { escapes: true });
    this.advanceTo(end === -1 ? input.length : end);
    if (end === -1) this.fail('unterminated block comment', line, col);
    this.comments.push({
      kind: marker === '#' || marker === '//' ? 'line' : 'block',
      marker,
      text: input.slice(start, end),
      start,
      end,
      line,
      col,
    });
  }

  /**
   * Build a complete Token for the source range [tokStart, pos).
   * Every token is constructed exactly once here — the previous two-step
   * "partial object, then spread in raw/offsets" cost an extra object and a
   * property-copy pass per token on the parse hot path.
   *
   * `appPrefix` is added only for app-string/app-sequence tokens so that
   * ordinary tokens keep `'appPrefix' in tok === false`, matching the public
   * tokenize() API shape documented on the Token interface.
   *
   * `raw` stays an eagerly-sliced own data property: Token is public API, and
   * a getter would vanish under the consumer's own `{ ...token }` spread or
   * JSON.stringify. The slice cost is minor next to the removed extra object.
   */
  tok(
    type: TokenType,
    value: string,
    line: number,
    col: number,
    appPrefix?: string
  ): Token {
    const offset = this.tokStart;
    const tok: Token = {
      type,
      value,
      raw: this.input.slice(offset, this.pos),
      line,
      col,
      offset,
      endOffset: this.pos,
    };
    if (appPrefix !== undefined) tok.appPrefix = appPrefix;
    return tok;
  }

  /**
   * {@link tok} variant for tokens whose processed `value` IS the raw source
   * text — punctuation, keywords, and numbers without a leading `+`.  Reuses
   * `value` as `raw`, skipping a per-token slice on the densest token kinds.
   * Callers must guarantee `value === input.slice(tokStart, pos)`.
   */
  tokV(type: TokenType, value: string, line: number, col: number): Token {
    return {
      type,
      value,
      raw: value,
      line,
      col,
      offset: this.tokStart,
      endOffset: this.pos,
    };
  }
}
