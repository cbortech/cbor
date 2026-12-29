/** Reads one token: decides by the first character which reader it is for. */

import { bytesToHex } from '../../utils/hex';
import { textEncoder } from '../../utils/utf8';
import { readRawStringContent, readStringContent } from './strings';
import { readNumber, readSignedInfinity } from './numbers';
import { readIdent } from './identifiers';
import type { Scanner } from './scanner';
import type { Token } from './types';

export function readNext(s: Scanner): Token {
  s.skipWS();
  s.tokStart = s.pos;
  return readNextCore(s);
}

function readNextCore(s: Scanner): Token {
  const line = s.line,
    col = s.col;
  if (s.eof()) return s.tokV('EOF', '', line, col);

  const c = s.ch();

  switch (c) {
    case '[':
      s.advance();
      return s.tokV('LBRACKET', '[', line, col);
    case ']':
      s.advance();
      return s.tokV('RBRACKET', ']', line, col);
    case '{':
      s.advance();
      return s.tokV('LBRACE', '{', line, col);
    case '}':
      s.advance();
      return s.tokV('RBRACE', '}', line, col);
    case '(':
      s.advance();
      return s.tokV('LPAREN', '(', line, col);
    case ')':
      s.advance();
      return s.tokV('RPAREN', ')', line, col);
    case ':':
      s.advance();
      return s.tokV('COLON', ':', line, col);
    case ',':
      s.advance();
      return s.tokV('COMMA', ',', line, col);
    case '<':
      if ((s.input[s.pos + 1] ?? '') === '<') {
        s.advance();
        s.advance();
        return s.tokV('LT_LT', '<<', line, col);
      }
      s.fail(`unexpected character '<'`, line, col);
    case '>':
      if ((s.input[s.pos + 1] ?? '') === '>') {
        s.advance();
        s.advance();
        return s.tokV('GT_GT', '>>', line, col);
      }
      s.fail(`unexpected character '>'`, line, col);
    case '+': {
      // +Infinity[_N]
      const posInf = readSignedInfinity(s, '+', line, col);
      if (posInf !== null) return posInf;
      // Numeric literal with explicit positive sign.  A dot counts only
      // when a digit follows it: `"a"+...` is a concatenation.
      if (/^\.?[0-9]/.test(s.input.slice(s.pos + 1, s.pos + 3))) {
        s.advance(); // consume '+'
        return readNumber(s, line, col);
      }
      // String concatenation operator
      s.advance();
      return s.tokV('PLUS', '+', line, col);
    }
    case '`':
      return s.tok('RAWSTRING', readRawStringContent(s), line, col);
    case '"': {
      const strVal = readStringContent(s, '"');
      if (
        strVal === '' &&
        s.ch() === '_' &&
        !/[0-7i]/.test(s.input[s.pos + 1] ?? '')
      ) {
        s.advance(); // _
        return s.tok('EMPTY_INDEF_TEXT', '', line, col);
      }
      return s.tok('TSTR', strVal, line, col);
    }
    case "'": {
      // ''_ → empty indefinite byte string (but ''_N is sqstr + encoding indicator)
      if (
        (s.input[s.pos + 1] ?? '') === "'" &&
        (s.input[s.pos + 2] ?? '') === '_' &&
        !/[0-7i]/.test(s.input[s.pos + 3] ?? '')
      ) {
        s.advance(); // first '
        s.advance(); // second '
        s.advance(); // _
        return s.tok('EMPTY_INDEF_BYTES', '', line, col);
      }
      // 'text' → UTF-8 encoded byte string (major type 2)
      const strVal = readStringContent(s, "'");
      const utf8 = textEncoder.encode(strVal);
      const tok = s.tok('SQSTR', bytesToHex(utf8), line, col);
      // Attach the payload for the parser (see SqstrToken).  defineProperty
      // keeps it out of keys/JSON/spread; SQSTR is rare enough that the
      // defineProperty cost does not matter.
      Object.defineProperty(tok, '_sqstrBytes', { value: utf8 });
      return tok;
    }
  }

  // -Infinity (check before generic '-' handling)
  if (c === '-') {
    const negInf = readSignedInfinity(s, '-', line, col);
    if (negInf !== null) return negInf;
    return readNumber(s, line, col);
  }

  if (c >= '0' && c <= '9') return readNumber(s, line, col);
  // Leading-dot float: .5, .1e2, etc. (same as +.5 / -.5)
  if (c === '.' && /[0-9]/.test(s.input[s.pos + 1] ?? ''))
    return readNumber(s, line, col);
  if (/[a-zA-Z_]/.test(c)) return readIdent(s, line, col);

  // Three or more dots → ellipsis notation (§5.2)
  if (c === '.') {
    if (
      (s.input[s.pos + 1] ?? '') === '.' &&
      (s.input[s.pos + 2] ?? '') === '.'
    ) {
      s.advance();
      s.advance();
      s.advance();
      while (!s.eof() && s.ch() === '.') s.advance();
      return s.tok('ELLIPSIS', '...', line, col);
    }
    s.fail(`unexpected character '.'`, line, col);
  }

  s.fail(`unexpected character ${JSON.stringify(c)}`, line, col);
}
