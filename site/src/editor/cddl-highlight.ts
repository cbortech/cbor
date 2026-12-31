/**
 * CDDL syntax highlighting; see token-highlight.ts.
 *
 * The color classes are the shared `cdn-*` palette tokens — they name
 * colors, not CDN constructs, so both highlighters reuse the same CSS.
 */
import { tokenizeLenient, type CddlTokenType } from '@cbortech/cbor/cddl';
import { tokenHighlighter } from './token-highlight';

const TOKEN_CLASS: Partial<Record<CddlTokenType, string>> = {
  INT: 'num',
  FLOAT: 'num',
  TSTR: 'str',
  BYTES: 'bytes',
  HASH: 'atom',
  CTLOP: 'app',
  RANGE_INCL: 'mod',
  RANGE_EXCL: 'mod',
  STAR: 'mod',
  PLUS: 'mod',
  QUEST: 'mod',
  TILDE: 'mod',
  AMP: 'mod',
  CARET: 'mod',
  ASSIGN: 'punct',
  SLASH_EQ: 'punct',
  DSLASH_EQ: 'punct',
  SLASH: 'punct',
  DSLASH: 'punct',
  ARROW: 'punct',
  COLON: 'punct',
  COMMA: 'punct',
  LPAREN: 'punct',
  RPAREN: 'punct',
  LBRACE: 'punct',
  RBRACE: 'punct',
  LBRACKET: 'punct',
  RBRACKET: 'punct',
  LT: 'punct',
  GT: 'punct',
  ERROR: 'invalid',
};

export const cddlHighlight = tokenHighlighter(tokenizeLenient, (tok, add) => {
  const color = TOKEN_CLASS[tok.type];
  if (color) add(tok.offset, tok.endOffset, color);
});
