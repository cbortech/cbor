/** Number literals, with the encoding indicator that is part of the token. */

import type { Scanner } from './scanner';
import type { Token, TokenType } from './types';

export function readNumber(s: Scanner, line: number, col: number): Token {
  // The token value is the raw consumed text; it is collected with a single
  // slice at the end instead of per-character string concatenation.
  const start = s.pos;
  const consumed = () => s.input.slice(start, s.pos);
  // consumed() is the exact source range unless a leading '+' was eaten
  // by the caller before readNumber; only then does raw need its own slice.
  const numTok = (type: TokenType): Token =>
    start === s.tokStart
      ? s.tokV(type, consumed(), line, col)
      : s.tok(type, consumed(), line, col);
  const noDigits = (): never =>
    s.fail(`number has no digits: ${JSON.stringify(consumed())}`, line, col);
  if (s.ch() === '-') s.advance();

  // Alternative bases: 0x 0o 0b
  if (s.ch() === '0') {
    const next = s.input[s.pos + 1] ?? '';
    if (next === 'x' || next === 'X') {
      s.advance();
      s.advance(); // '0x'
      const intStart = s.pos;
      s.skipHexDigits();
      const hasIntDigits = s.pos > intStart;
      // Hex float: optional '.[hex]' fractional part followed by 'p'/'P' exponent
      let isHexFloat = false;
      let hasFracDigits = false;
      if (!s.eof() && s.ch() === '.') {
        isHexFloat = true;
        s.advance();
        const fracStart = s.pos;
        s.skipHexDigits();
        hasFracDigits = s.pos > fracStart;
      }
      if (!s.eof() && (s.ch() === 'p' || s.ch() === 'P')) {
        isHexFloat = true;
        // Validate mantissa: need at least one hex digit before or after dot
        if (!hasIntDigits && !hasFracDigits)
          s.fail(`hex float has no mantissa digits: ${consumed()}`, line, col);
        s.advance();
        if (!s.eof() && (s.ch() === '+' || s.ch() === '-')) s.advance();
        const expStart = s.pos;
        s.skipDecimalDigits();
        // Validate exponent: at least one decimal digit required
        if (s.pos === expStart)
          s.fail(`hex float missing exponent digits: ${consumed()}`, line, col);
      } else if (isHexFloat) {
        // Had a dot but no 'p' — missing exponent
        s.fail(`hex float missing 'p' exponent: ${consumed()}`, line, col);
      }
      if (!hasIntDigits && !isHexFloat) noDigits();
      if (isHexFloat) {
        // Encoding-indicator suffix _0/_1/_2/_3/_4/_5/_6/_7/_i for hex floats
        tryConsumeEncodingSuffix(s);
        return numTok('FLOAT');
      }
      return numTok('INTEGER');
    }
    if (next === 'o' || next === 'O') {
      s.advance();
      s.advance();
      const digitsStart = s.pos;
      while (!s.eof() && s.ch() >= '0' && s.ch() <= '7') s.advance();
      if (s.pos === digitsStart) noDigits();
      return numTok('INTEGER');
    }
    if (next === 'b' || next === 'B') {
      s.advance();
      s.advance();
      const digitsStart = s.pos;
      while (!s.eof() && (s.ch() === '0' || s.ch() === '1')) s.advance();
      if (s.pos === digitsStart) noDigits();
      return numTok('INTEGER');
    }
  }

  // Decimal digits — at least one is required before or after the dot
  const intStart = s.pos;
  s.skipDecimalDigits();
  let hasDigits = s.pos > intStart;

  let isFloat = false;
  if (!s.eof() && s.ch() === '.') {
    isFloat = true;
    s.advance();
    const fracStart = s.pos;
    s.skipDecimalDigits();
    if (s.pos > fracStart) hasDigits = true;
  }
  if (!hasDigits) noDigits();
  if (!s.eof() && (s.ch() === 'e' || s.ch() === 'E')) {
    isFloat = true;
    s.advance();
    if (!s.eof() && (s.ch() === '+' || s.ch() === '-')) s.advance();
    const expStart = s.pos;
    s.skipDecimalDigits();
    if (s.pos === expStart)
      s.fail(
        `float exponent has no digits: ${JSON.stringify(consumed())}`,
        line,
        col
      );
  }

  // Encoding-indicator suffix _0–_7 / _i (no whitespace, not followed by
  // more ident chars).  The suffix is included in the token value.
  // isFloat is NOT set here — a float is only a float when it contains
  // '.' or 'e'/'E'.  The parser extracts encoding width from the suffix.
  tryConsumeEncodingSuffix(s);

  return numTok(isFloat ? 'FLOAT' : 'INTEGER');
}

/**
 * Try to read `Infinity[_N]` immediately after a `+`/`-` sign at `s.pos`.
 *
 * Returns null when the input is not an Infinity literal (e.g. an identifier
 * like `Infinityx` that merely starts with "Infinity"); the caller then
 * falls back to its sign handling.
 *
 * All encoding-indicator suffixes _0–_7/_i are tokenized here; the parser
 * validates them and rejects/warns on the invalid ones (_0, _4–_7, _i).
 *
 * Uses startsWith with a position argument instead of slicing the remainder
 * of the input, which would allocate a substring for every sign token.
 */
export function readSignedInfinity(
  s: Scanner,
  sign: '+' | '-',
  line: number,
  col: number
): Token | null {
  if (!s.input.startsWith('Infinity', s.pos + 1)) return null;
  const after = s.input[s.pos + 9] ?? '';
  const hasSuffix =
    after === '_' &&
    /[0-7i]/.test(s.input[s.pos + 10] ?? '') &&
    !/[a-zA-Z0-9_]/.test(s.input[s.pos + 11] ?? '');
  if (/[a-zA-Z0-9_]/.test(after) && !hasSuffix) return null;
  s.advance(); // sign
  for (let i = 0; i < 8; i++) s.advance(); // Infinity
  let value = sign === '-' ? '-Infinity' : 'Infinity';
  if (hasSuffix) value += s.advance() + s.advance(); // _N
  return s.tok('FLOAT', value, line, col);
}

/**
 * Consume a trailing _0–_7/_i encoding-indicator suffix when present and
 * not followed by another identifier character.
 */
function tryConsumeEncodingSuffix(s: Scanner): void {
  if (s.ch() !== '_') return;
  const d = s.input[s.pos + 1] ?? '';
  const after = s.input[s.pos + 2] ?? '';
  if (((d >= '0' && d <= '7') || d === 'i') && !/[0-9a-zA-Z_]/.test(after)) {
    s.advance();
    s.advance();
  }
}
