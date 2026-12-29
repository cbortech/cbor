/**
 * Writing the values of strings and floating-point numbers as literals.
 */

import { bytesToHex } from '../../utils/hex';
import { utf8Strict } from '../../utils/utf8';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _hasNativeToBase64 =
  typeof (new Uint8Array(0) as any).toBase64 === 'function';

function toBase64(bytes: Uint8Array): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (_hasNativeToBase64) return (bytes as any).toBase64({ omitPadding: true });
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, '');
}

function toBase64Url(bytes: Uint8Array): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (_hasNativeToBase64)
    return (bytes as any).toBase64({
      alphabet: 'base64url',
      omitPadding: true,
    });
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

const B32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const H32_ALPHA = '0123456789ABCDEFGHIJKLMNOPQRSTUV';

function base32Encode(bytes: Uint8Array, alpha: string): string {
  let result = '';
  let buf = 0,
    bufBits = 0;
  for (const b of bytes) {
    buf = (buf << 8) | b;
    bufBits += 8;
    while (bufBits >= 5) {
      bufBits -= 5;
      result += alpha[(buf >> bufBits) & 0x1f];
    }
  }
  if (bufBits > 0) result += alpha[(buf << (5 - bufBits)) & 0x1f];
  return result;
}

/**
 * Returns true if the string contains any C0 control character (U+0000–U+001F)
 * or DEL (U+007F).
 */
function _hasNonPrintable(s: string): boolean {
  for (const char of s) {
    const cp = char.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) return true;
  }
  return false;
}

/**
 * The decoded text `bytes` would render as under a bare sqstr literal
 * (`'...'`) for the given `sqstr` option, or `null` when it would instead
 * render as a prefixed literal (`h'...'`, `b64'...'`, ...). Shared by
 * `serializeBytes` (the actual rendering decision) and `isMultiWordByteString`
 * (which needs to know the same thing without rendering).
 */
export function sqstrTextOrNull(
  bytes: Uint8Array,
  sqstr?: 'printable-string' | 'string' | 'none'
): string | null {
  if (sqstr === 'string') {
    const s = _tryDecodeUtf8(bytes);
    if (s != null) return s;
  }
  if (sqstr === 'printable-string' || sqstr === undefined) {
    const s = _tryDecodeUtf8(bytes);
    if (s != null && !_hasNonPrintable(s)) return s;
  }
  return null;
}

export function serializeBytes(
  bytes: Uint8Array,
  encoding?: 'hex' | 'base64' | 'base64url' | 'base32' | 'base32hex',
  sqstr?: 'printable-string' | 'string' | 'none'
): string {
  const sqstrText = sqstrTextOrNull(bytes, sqstr);
  if (sqstrText !== null) return _escapeSingleQuoted(sqstrText);
  switch (encoding) {
    case 'base64':
      return `b64'${toBase64(bytes)}'`;
    case 'base64url':
      return `b64'${toBase64Url(bytes)}'`;
    case 'base32':
      return `b32'${base32Encode(bytes, B32_ALPHA)}'`;
    case 'base32hex':
      return `h32'${base32Encode(bytes, H32_ALPHA)}'`;
    case 'hex':
    default:
      return `h'${bytesToHex(bytes)}'`;
  }
}

/** Decode bytes as UTF-8; returns null if the bytes are not valid UTF-8. */
function _tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Returns true if `s` contains any character that {@link _escapeQuoted}
 * would escape: the quote, backslash, C0 controls, DEL, U+2028/U+2029,
 * U+200B–U+200D, or U+FEFF.  charCodeAt is safe here — every escaped
 * character is a single UTF-16 unit, and surrogate halves never match.
 */
function _needsEscape(s: string, quoteCode: number): boolean {
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc === quoteCode || cc === 0x5c || cc < 0x20 || cc === 0x7f)
      return true;
    if (cc >= 0x2000) {
      if (
        cc === 0x2028 ||
        cc === 0x2029 ||
        (cc >= 0x200b && cc <= 0x200d) ||
        cc === 0xfeff
      )
        return true;
    }
  }
  return false;
}

/**
 * Core EDN string escaper.
 *
 * Produces a quoted literal delimited by `quote` (`"` or `'`).
 * Iterates by Unicode code point so characters above U+FFFF are emitted as a
 * single character rather than two surrogate `\uXXXX` escapes.
 *
 * Always escapes:
 *   - the delimiter character itself
 *   - `\` (backslash)
 *   - `\n`, `\r`, `\t`
 *   - U+0000–U+001F (C0 controls), U+007F (DEL)
 *   - U+2028 / U+2029 (JS line terminators)
 *   - U+200B–U+200D (zero-width characters), U+FEFF (BOM)
 */
function _escapeQuoted(s: string, quote: string): string {
  const quoteCP = quote.codePointAt(0)!;
  // Fast path: nothing to escape (the common case) — a single concatenation.
  if (!_needsEscape(s, quoteCP)) return quote + s + quote;
  let result = quote;
  for (const char of s) {
    const cp = char.codePointAt(0)!;
    switch (cp) {
      case quoteCP:
        result += `\\${quote}`;
        break;
      case 0x5c: // \
        result += '\\\\';
        break;
      case 0x0a: // \n
        result += '\\n';
        break;
      case 0x0d: // \r
        result += '\\r';
        break;
      case 0x09: // \t
        result += '\\t';
        break;
      default:
        if (
          cp < 0x20 ||
          cp === 0x7f ||
          cp === 0x2028 ||
          cp === 0x2029 ||
          cp === 0x200b ||
          cp === 0x200c ||
          cp === 0x200d ||
          cp === 0xfeff
        )
          result += `\\u${cp.toString(16).padStart(4, '0')}`;
        else result += char;
    }
  }
  return result + quote;
}

/** Produce a single-quoted EDN byte string literal `'...'` from a string value. */
function _escapeSingleQuoted(s: string): string {
  return _escapeQuoted(s, "'");
}

/**
 * Produce a single-quoted EDN app-string content `'...'` from a string value.
 * Exported for use by app-extension `_toCDN` implementations.
 */
export function escapeAppString(s: string): string {
  return _escapeQuoted(s, "'");
}

/**
 * Produce an EDN double-quoted string literal `"..."` from a string value.
 */
export function escapeString(s: string): string {
  return _escapeQuoted(s, '"');
}

/** Produce the numeric string for a float value (with decimal point if needed). */
export function floatValueToString(value: number): string {
  if (isNaN(value)) return 'NaN';
  if (!isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
  if (Object.is(value, -0)) return '-0.0';
  const s = value.toString();
  // Ensure a decimal point is present to distinguish from CBOR integer types
  return s.includes('.') || s.includes('e') ? s : s + '.0';
}
