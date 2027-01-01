/** Keywords, encoding indicators, and prefixed literals (app-strings etc.). */

import { readRawStringContent, readStringContent } from './strings';
import {
  processRawB64Content,
  processRawHexContent,
  readByteContent,
  readHexByteContentElisionAware,
} from './bytes';
import type { Scanner } from './scanner';
import type { Token } from './types';

export function readIdent(s: Scanner, line: number, col: number): Token {
  // Idents contain no newlines, so a plain column update is safe.
  const identStart = s.pos;
  {
    let p = s.pos;
    const n = s.input.length;
    while (p < n) {
      const cc = s.input.charCodeAt(p);
      const isIdentChar =
        (cc >= 0x61 && cc <= 0x7a) || // a-z
        (cc >= 0x41 && cc <= 0x5a) || // A-Z
        (cc >= 0x30 && cc <= 0x39) || // 0-9
        cc === 0x5f; // _
      if (!isIdentChar) break;
      p++;
    }
    s.col += p - s.pos;
    s.pos = p;
  }
  let ident = s.input.slice(identStart, s.pos);

  // Known keywords — checked first so they are never shadowed by app-strings.
  switch (ident) {
    case 'true':
      return s.tokV('TRUE', ident, line, col);
    case 'false':
      return s.tokV('FALSE', ident, line, col);
    case 'null':
      return s.tokV('NULL', ident, line, col);
    case 'undefined':
      return s.tokV('UNDEFINED', ident, line, col);
    case 'NaN':
    case 'NaN_0':
    case 'NaN_1':
    case 'NaN_2':
    case 'NaN_3':
    case 'NaN_4':
    case 'NaN_5':
    case 'NaN_6':
    case 'NaN_7':
    case 'NaN_i':
    case 'Infinity':
    case 'Infinity_0':
    case 'Infinity_1':
    case 'Infinity_2':
    case 'Infinity_3':
    case 'Infinity_4':
    case 'Infinity_5':
    case 'Infinity_6':
    case 'Infinity_7':
    case 'Infinity_i':
      return s.tokV('FLOAT', ident, line, col);
    case 'simple':
      return s.tokV('SIMPLE', ident, line, col);
    case '_':
      return s.tokV('UNDERSCORE', '_', line, col);
    // Encoding indicators used in array/map/string/bytes contexts
    case '_0':
      return s.tok('ENCODING_INDICATOR', '0', line, col);
    case '_1':
      return s.tok('ENCODING_INDICATOR', '1', line, col);
    case '_2':
      return s.tok('ENCODING_INDICATOR', '2', line, col);
    case '_3':
      return s.tok('ENCODING_INDICATOR', '3', line, col);
    case '_4':
      return s.tok('ENCODING_INDICATOR', '4', line, col);
    case '_5':
      return s.tok('ENCODING_INDICATOR', '5', line, col);
    case '_6':
      return s.tok('ENCODING_INDICATOR', '6', line, col);
    case '_7':
      // _7 = AI 31 = indefinite-length; kept as ENCODING_INDICATOR so that
      // bare `_` (UNDERSCORE) and explicit `_7` stay distinguishable.
      return s.tok('ENCODING_INDICATOR', '7', line, col);
    case '_i':
      return s.tok('ENCODING_INDICATOR', 'i', line, col);
  }

  // Byte-string prefixes or app-string extensions.
  // App-prefix grammar (§6.1 of draft-ietf-cbor-edn-literals-27):
  //   app-prefix = lcalpha *lcldh / ucalpha *ucldh
  //   lcldh = lcalpha / DIGIT / "-"
  //   ucldh = ucalpha / DIGIT / "-"
  // Mixed-case or underscore-containing idents are not valid app-prefixes.
  const firstChar = ident[0] ?? '';
  const isLower = firstChar >= 'a' && firstChar <= 'z';
  const isUpper = firstChar >= 'A' && firstChar <= 'Z';

  if (isLower || isUpper) {
    // Validate chars already consumed by the main loop (no underscore, correct case).
    const restAlreadyRead = ident.slice(1);
    const restValid = isLower
      ? /^[a-z0-9]*$/.test(restAlreadyRead)
      : /^[A-Z0-9]*$/.test(restAlreadyRead);

    if (restValid) {
      // Extend the prefix with any remaining lcldh / ucldh chars.
      // The main loop stops at '-', so we need to consume hyphen-segments here.
      const extStart = s.pos;
      while (!s.eof()) {
        const ch = s.ch();
        const validCh = isLower
          ? (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-'
          : (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-';
        if (!validCh) break;
        s.pos++;
      }
      if (s.pos > extStart) {
        s.col += s.pos - extStart;
        ident += s.input.slice(extStart, s.pos);
      }

      const q = s.ch();
      // Double quotes are not valid for app-string / byte-string prefixes.
      // app-string = app-prefix sqstr  (sqstr uses single quotes only)
      if (q === '"')
        s.fail(
          `"${ident}" prefix requires single quotes or backticks, not double quotes`,
          line,
          col
        );
      if (q === "'") {
        switch (ident) {
          case 'h': {
            const { value: hexVal, elided } = readHexByteContentElisionAware(
              s,
              q
            );
            return s.tok(
              elided ? 'BYTES_HEX_ELIDED' : 'BYTES_HEX',
              hexVal,
              line,
              col
            );
          }
          case 'b64':
            return s.tok('BYTES_B64', readByteContent(s, q), line, col);
          default:
            return s.tok(
              'APP_STRING',
              readStringContent(s, q),
              line,
              col,
              ident
            );
        }
      }

      // app-rstring: prefix followed by backtick raw string (§2.3.3 / app-rstring)
      if (q === '`') {
        const raw = readRawStringContent(s);
        switch (ident) {
          case 'h': {
            // §6.3.3: lblank + / / block comments + # line comments + ellipsis
            const { value: hexVal, elided } = processRawHexContent(
              s,
              raw,
              line,
              col
            );
            return s.tok(
              elided ? 'BYTES_HEX_ELIDED' : 'BYTES_HEX',
              hexVal,
              line,
              col
            );
          }
          case 'b64':
            // §6.3.4: lblank + # line comments
            return s.tok(
              'BYTES_B64',
              processRawB64Content(s, raw, line, col),
              line,
              col
            );
          default:
            return s.tok('APP_STRING', raw, line, col, ident);
        }
      }

      // App-sequence extension: prefix<<items...>>
      // The tokenizer consumes only prefix + "<<"; the parser reads items until ">>".
      if (q === '<' && (s.input[s.pos + 1] ?? '') === '<') {
        s.advance();
        s.advance(); // <<
        return s.tok('APP_SEQUENCE', '', line, col, ident);
      }
    }
  }

  s.fail(`unknown identifier ${JSON.stringify(ident)}`, line, col);
}
