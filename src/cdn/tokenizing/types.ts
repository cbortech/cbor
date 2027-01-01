/** The tokens and comments that the CDN lexer produces, and its options. */

import type { CommentMarker } from '../../utils/comments';

export type TokenType =
  | 'INTEGER'
  | 'FLOAT'
  | 'TSTR'
  | 'SQSTR'
  | 'RAWSTRING'
  | 'BYTES_HEX'
  | 'BYTES_HEX_ELIDED'
  | 'BYTES_B64'
  | 'APP_STRING'
  | 'APP_SEQUENCE'
  | 'EMPTY_INDEF_BYTES'
  | 'EMPTY_INDEF_TEXT'
  | 'TRUE'
  | 'FALSE'
  | 'NULL'
  | 'UNDEFINED'
  | 'SIMPLE'
  | 'LBRACKET'
  | 'RBRACKET'
  | 'LBRACE'
  | 'RBRACE'
  | 'LPAREN'
  | 'RPAREN'
  | 'COLON'
  | 'COMMA'
  | 'PLUS'
  | 'UNDERSCORE'
  | 'ENCODING_INDICATOR'
  | 'LT_LT'
  | 'GT_GT'
  | 'ELLIPSIS'
  | 'EOF'
  /** Synthetic token emitted by tokenizeLenient() for the unscannable tail. */
  | 'ERROR';

export interface Token {
  type: TokenType;
  /** Processed value: decoded string content, raw number text, raw byte content, etc. */
  value: string;
  /** Original source text for this token. */
  raw: string;
  line: number;
  col: number;
  /** Character offset of the first character of this token in the source input. */
  offset: number;
  /** Character offset just past the last character of this token in the source input. */
  endOffset: number;
  /** Extension prefix (e.g. 'dt', 'DT'), set only for APP_STRING and APP_SEQUENCE tokens. */
  appPrefix?: string;
}

/**
 * @internal
 * SQSTR tokens carry the UTF-8 payload the tokenizer already encoded, so the
 * parser does not decode the hex `value` back into the same bytes.  The
 * property is non-enumerable and deliberately absent from the public `Token`
 * type: the tokenize() API shape (keys, JSON.stringify, spread) is unchanged.
 */
export interface SqstrToken extends Token {
  readonly _sqstrBytes?: Uint8Array;
}

export interface TokenizerOptions {
  /** Character offset at which tokenization starts. */
  offset?: number;
  /**
   * The position of `offset`, if known or not needed. Otherwise it is worked
   * out from all the text before it.
   */
  position?: { line: number; column: number };
  /** When true, RS (U+001E, RFC 7464 record separator) is treated as whitespace. */
  skipRS?: boolean;
  /**
   * When true, input that can't be read ends the tokens as if there was
   * nothing more, and `throwHeldError()` is what throws. So something before
   * it can still be completed that needs a look at the next token.
   */
  holdErrors?: boolean;
  /**
   * Call `onEscapeWarning` when a token is consumed, not already when it is
   * peeked at: for all the warnings of the token, or only for the first, which
   * is enough if that one throws.
   */
  holdWarnings?: 'first' | 'all';
}

/** What `onEscapeWarning` is called with. */
export type EscapeWarning = [
  msg: string,
  offset: number,
  line: number,
  col: number,
  endOffset: number,
];

export interface EdnComment {
  kind: 'line' | 'block';
  marker: CommentMarker;
  text: string;
  start: number;
  end: number;
  line: number;
  col: number;
}
