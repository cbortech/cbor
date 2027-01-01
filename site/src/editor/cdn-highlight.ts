/** CDN syntax highlighting; see token-highlight.ts. */
import {
  tokenizeLenient,
  type TokenizeLenientResult,
  type TokenType,
} from '@cbortech/cbor/cdn';
import { tokenHighlighter } from './token-highlight';

const TOKEN_CLASS: Partial<Record<TokenType, string>> = {
  INTEGER: 'num',
  FLOAT: 'num',
  TSTR: 'str',
  RAWSTRING: 'str',
  EMPTY_INDEF_TEXT: 'str',
  SQSTR: 'bytes',
  BYTES_HEX: 'bytes',
  BYTES_HEX_ELIDED: 'bytes',
  BYTES_B64: 'bytes',
  EMPTY_INDEF_BYTES: 'bytes',
  APP_STRING: 'app',
  APP_SEQUENCE: 'app',
  TRUE: 'atom',
  FALSE: 'atom',
  NULL: 'atom',
  UNDEFINED: 'atom',
  SIMPLE: 'atom',
  ENCODING_INDICATOR: 'mod',
  UNDERSCORE: 'mod',
  ELLIPSIS: 'mod',
  PLUS: 'punct',
  COLON: 'punct',
  COMMA: 'punct',
  LBRACKET: 'punct',
  RBRACKET: 'punct',
  LBRACE: 'punct',
  RBRACE: 'punct',
  LPAREN: 'punct',
  RPAREN: 'punct',
  LT_LT: 'punct',
  GT_GT: 'punct',
  ERROR: 'invalid',
};

const tokenizeSequence = (text: string): TokenizeLenientResult =>
  tokenizeLenient(text, { sequence: true });

export const cdnHighlight = tokenHighlighter(tokenizeSequence, (tok, add) => {
  if (tok.type === 'APP_SEQUENCE' && tok.appPrefix !== undefined) {
    // Color the prefix (e.g. "same") as 'app' and the '<<' as 'punct',
    // so '<<' matches the closing '>>' (GT_GT → 'punct').
    const prefixEnd = tok.offset + tok.appPrefix.length;
    add(tok.offset, prefixEnd, 'app');
    add(prefixEnd, tok.endOffset, 'punct');
    return;
  }
  const color = TOKEN_CLASS[tok.type];
  if (color) add(tok.offset, tok.endOffset, color);
});
