/**
 * CDN lexer (internal).
 *
 * Used by parser.ts for parsing and by CborTextString serialization to collect
 * source offsets after parseCDN() has already validated embedded CDN.
 */

import { Scanner } from './tokenizing/scanner';
import { readNext } from './tokenizing/tokens';
import type {
  EdnComment,
  EscapeWarning,
  Token,
  TokenizerOptions,
} from './tokenizing/types';

export type {
  EdnComment,
  SqstrToken,
  Token,
  TokenizerOptions,
  TokenType,
} from './tokenizing/types';

export class Tokenizer {
  private readonly scanner: Scanner;
  private _peeked: Token | null = null;
  private readonly holdErrors: boolean;
  private _heldError: { readonly error: unknown } | undefined;
  private _lastConsumedEndOffset: number;

  constructor(input: string, options?: TokenizerOptions) {
    this.scanner = new Scanner(input, options);
    this.holdErrors = options?.holdErrors ?? false;
    this._lastConsumedEndOffset = this.scanner.pos;
  }

  /** Comments encountered while scanning, appended in source order. */
  get comments(): EdnComment[] {
    return this.scanner.comments;
  }

  /**
   * When set, non-standard-but-JS-valid escape sequences are accepted instead
   * of throwing.  The callback receives a message and the position of the `\`
   * (offset, line, column) plus the offset just past the escape sequence, so
   * the parser can forward it as a range-carrying ParseWarning.
   */
  set onEscapeWarning(
    callback: ((...warning: EscapeWarning) => void) | undefined
  ) {
    this.scanner.onEscapeWarning = callback;
  }

  peek(): Token {
    if (this._peeked === null) this._peeked = this._scan();
    return this._peeked;
  }

  consume(): Token {
    const tok = this._peeked !== null ? this._peeked : this._scan();
    this._peeked = null;
    this._lastConsumedEndOffset = tok.endOffset;
    this.scanner.reportHeldWarnings();
    return tok;
  }

  private _scan(): Token {
    if (!this._heldError)
      try {
        return readNext(this.scanner);
      } catch (error) {
        if (!this.holdErrors) {
          this.scanner.reportHeldWarnings();
          throw error;
        }
        this._heldError = { error };
      }
    const { line, col, pos } = this.scanner;
    return {
      type: 'EOF',
      value: '',
      raw: '',
      line,
      col,
      offset: pos,
      endOffset: pos,
    };
  }

  /** Throw the error that the tokens ended with, if any (`holdErrors`). */
  throwHeldError(): void {
    if (!this._heldError) return;
    this.scanner.reportHeldWarnings();
    throw this._heldError.error;
  }

  /** Report the warnings of `token` if it was only peeked at (`holdWarnings`). */
  reportHeldWarnings(token: Token): void {
    if (token === this._peeked) this.scanner.reportHeldWarnings();
  }

  /**
   * Whether the `(` that was read last, by peek() or consume(), starts an
   * indefinite-length string (`(_ ...)`). The content of a tag never starts
   * with `_`, so this tells the two apart after a number.
   */
  parenStartsChunks(): boolean {
    const s = this.scanner;
    const { pos, line, col, comments } = s;
    const commentCount = comments.length;
    try {
      s.skipWS();
      return s.ch() === '_';
    } catch {
      return false; // an unterminated comment, reported when it is read
    } finally {
      s.pos = pos;
      s.line = line;
      s.col = col;
      comments.length = commentCount;
    }
  }

  /** Character offset just past the last character of the most recently consumed token. */
  get lastEndOffset(): number {
    return this._lastConsumedEndOffset;
  }

  /** The full source text supplied to this tokenizer. */
  get source(): string {
    return this.scanner.input;
  }
}
