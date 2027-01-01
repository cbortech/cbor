/** Quoted and raw string literals, with their escape sequences (§2.3). */

import type { Scanner } from './scanner';

/**
 * Read content between `quote` delimiters, processing escape sequences.
 *
 * Strict spec compliance:
 * - Literal LF (U+000A) is allowed; all other C0 controls and U+007F are rejected.
 * - Literal CR (U+000D) is silently stripped (source-level CRLF normalisation).
 * - Only spec-defined escape sequences are accepted; `\q` etc. throw SyntaxError.
 * - `\/` is valid only in double-quoted strings (not in escapable-s, §6.1).
 * - `\\` (backslash) is valid in both single- and double-quoted strings.
 * - `\uXXXX` for a high surrogate must be immediately followed by `\uXXXX` for
 *   the corresponding low surrogate; lone surrogates are rejected.
 * - `\u{N}` … `\u{10FFFF}` extended syntax is supported; surrogates are rejected.
 * - In single-quoted strings, `\u` escapes to printable ASCII (U+0020–U+007E)
 *   are forbidden (hexchar-s restriction, draft-ietf-cbor-edn-literals-27 §6.1).
 */
export function readStringContent(s: Scanner, quote: string): string {
  s.advance(); // opening quote
  const quoteCode = quote.charCodeAt(0);
  const inputLen = s.input.length;
  let out = '';
  while (!s.eof() && s.ch() !== quote) {
    // Fast path: bulk-consume a run of ordinary characters up to the next
    // delimiter, backslash, CR, or control character.  LF is ordinary
    // content; it is counted here so line/col stay correct.
    let p = s.pos;
    let newlines = 0;
    let lastNewline = -1;
    while (p < inputLen) {
      const cc = s.input.charCodeAt(p);
      if (cc === quoteCode || cc === 0x5c /* \ */ || cc === 0x7f /* DEL */)
        break;
      if (cc < 0x20) {
        if (cc !== 0x0a) break; // CR / other C0 controls → slow path
        newlines++;
        lastNewline = p;
      }
      p++;
    }
    if (p > s.pos) {
      out += s.input.slice(s.pos, p);
      if (newlines > 0) {
        s.line += newlines;
        s.col = p - lastNewline;
      } else {
        s.col += p - s.pos;
      }
      s.pos = p;
      continue;
    }

    const ch = s.ch();

    // Strip literal CR (cross-platform source normalisation — spec §1.3.5)
    if (ch === '\r') {
      s.advance();
      continue;
    }

    // Reject unescaped C0 control characters (except LF) and DEL — spec §6.1 unescaped
    const cp = ch.codePointAt(0)!;
    if ((cp < 0x20 && cp !== 0x0a) || cp === 0x7f)
      s.fail(
        `unescaped control character U+${cp.toString(16).padStart(4, '0')} is not allowed in string literals`
      );

    if (ch === '\\') {
      // Capture position of the backslash itself before consuming it.
      const eOffset = s.pos,
        eLine = s.line,
        eCol = s.col;
      s.advance();
      const e = s.advance();
      switch (e) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case '\\':
          out += '\\';
          break;
        case 'u':
          out += readUnicodeEscape(s, quote, eOffset, eLine, eCol);
          break;
        default:
          // Escaped delimiter char (e.g. \' inside '...' or \" inside "...")
          if (e === quote) {
            out += e;
            break;
          }
          if (e === '/') {
            if (quote === "'")
              s.fail(
                `\\/ is not a valid escape in single-quoted byte strings (§6.1)`,
                eLine,
                eCol
              );
            out += '/';
            break;
          }
          // Non-standard JS escape sequences — accepted when onEscapeWarning is set.
          if (s.onEscapeWarning) {
            if (e === '0') {
              s.warnOfEscape(
                '\\0 is a non-standard escape sequence; use \\u0000 instead',
                eOffset,
                eLine,
                eCol,
                s.pos
              );
              out += '\0';
              break;
            }
            if (e === 'v') {
              s.warnOfEscape(
                '\\v is a non-standard escape sequence; use \\u000b instead',
                eOffset,
                eLine,
                eCol,
                s.pos
              );
              out += '\v';
              break;
            }
            if (e === 'x') {
              // \xHH — two hex digits
              const h1 = s.ch();
              const h2 = s.input[s.pos + 1] ?? '';
              if (!/[0-9a-fA-F]/.test(h1) || !/[0-9a-fA-F]/.test(h2)) {
                s.fail(
                  '\\x escape requires exactly two hex digits',
                  eLine,
                  eCol
                );
              }
              s.advance();
              s.advance();
              const codePoint = parseInt(h1 + h2, 16);
              s.warnOfEscape(
                `\\x${h1}${h2} is a non-standard escape sequence; use \\u00${h1}${h2} instead`,
                eOffset,
                eLine,
                eCol,
                s.pos
              );
              out += String.fromCharCode(codePoint);
              break;
            }
            // Cross-quote delimiter (e.g. \" inside '...' or \' inside "...")
            if (e === '"' || e === "'") {
              s.warnOfEscape(
                `\\${e} inside ${quote === '"' ? 'double' : 'single'}-quoted string is non-standard`,
                eOffset,
                eLine,
                eCol,
                s.pos
              );
              out += e;
              break;
            }
            // JS line continuation: \ + LF / CR / CRLF → nothing added
            if (e === '\n' || e === '\r') {
              if (e === '\r' && s.ch() === '\n') s.advance(); // consume CRLF
              s.warnOfEscape(
                'line continuation (\\<newline>) is non-standard; the newline is ignored',
                eOffset,
                eLine,
                eCol,
                s.pos
              );
              break;
            }
            // Identity escape: \X → X (JS accepts any \X as just X)
            s.warnOfEscape(
              `\\${e} is an unknown escape sequence; interpreted as '${e}'`,
              eOffset,
              eLine,
              eCol,
              s.pos
            );
            out += e;
            break;
          }
          s.fail(
            `invalid escape sequence \\${e} in ${quote === '"' ? 'double' : 'single'}-quoted string`,
            eLine,
            eCol
          );
      }
    } else {
      out += s.advance();
    }
  }
  if (s.eof()) s.fail('unterminated string literal');
  s.advance(); // closing quote
  return out;
}

/**
 * Parse a Unicode escape immediately after `\u` has been consumed.
 *
 * @param quote - The enclosing string delimiter (`"` or `'`).
 *
 * Handles two forms:
 * - `\u{N}` … `\u{10FFFF}`: direct Unicode scalar value (surrogates rejected)
 * - `\uXXXX`: exactly four hex digits; a high surrogate must be followed by
 *   `\uXXXX` for the matching low surrogate to form a valid surrogate pair,
 *   which is then decoded into the corresponding non-BMP code point.
 *
 * In single-quoted strings (`quote === "'"`), `\u` escapes that resolve to
 * printable ASCII (U+0020–U+007E) are rejected per draft-ietf-cbor-edn-literals-27
 * §6.1 hexchar-s.
 * Use `\\` for backslash (U+005C) and `\'` for the single-quote delimiter.
 */
function readUnicodeEscape(
  s: Scanner,
  quote: string,
  bsOffset?: number,
  bsLine?: number,
  bsCol?: number
): string {
  const line = s.line,
    col = s.col;

  /** Warn or throw when this is a single-quoted string and the code point is printable ASCII. */
  const checkSingleQuotedPrintable = (cp: number): void => {
    // Per draft-ietf-cbor-edn-literals-27 §6.1 hexchar-s, \u escapes for printable ASCII (U+0020–U+007E)
    // are not valid in single-quoted strings.  Use \\ for backslash and \' for
    // the single-quote delimiter.  In lenient mode (onEscapeWarning set) we emit
    // a warning and accept the value rather than hard-failing.
    if (quote === "'" && cp >= 0x20 && cp <= 0x7e) {
      const msg = `\\u escape for printable ASCII U+${cp.toString(16).padStart(4, '0').toUpperCase()} is not allowed in single-quoted strings (§6.1 hexchar-s)`;
      if (s.onEscapeWarning) {
        s.warnOfEscape(
          msg,
          bsOffset ?? s.pos,
          bsLine ?? line,
          bsCol ?? col,
          s.pos
        );
        return;
      }
      s.fail(msg, line, col);
    }
  };

  // Extended form \u{NNN}
  if (!s.eof() && s.ch() === '{') {
    s.advance(); // {
    let hex = '';
    while (!s.eof() && s.ch() !== '}') {
      const c = s.ch();
      if (!/[0-9a-fA-F]/.test(c))
        s.fail(
          `invalid character in \\u{} escape: ${JSON.stringify(c)}`,
          line,
          col
        );
      hex += s.advance();
    }
    if (s.eof()) s.fail('unterminated \\u{} escape', line, col);
    s.advance(); // }
    if (hex.length === 0) s.fail('empty \\u{} escape', line, col);
    const cp = parseInt(hex, 16);
    if (cp > 0x10_ffff)
      s.fail(
        `\\u{${hex}} exceeds maximum Unicode code point U+10FFFF`,
        line,
        col
      );
    if (cp >= 0xd800 && cp <= 0xdfff)
      s.fail(
        `\\u{${hex}} is a surrogate code point, which is not a valid Unicode scalar value`,
        line,
        col
      );
    checkSingleQuotedPrintable(cp);
    return String.fromCodePoint(cp);
  }

  // Standard form \uXXXX
  let hex = '';
  for (let i = 0; i < 4; i++) {
    if (s.eof()) s.fail('truncated \\uXXXX escape', line, col);
    const c = s.ch();
    if (!/[0-9a-fA-F]/.test(c))
      s.fail(
        `invalid hex digit in \\uXXXX escape: ${JSON.stringify(c)}`,
        line,
        col
      );
    hex += s.advance();
  }
  const cp = parseInt(hex, 16);

  // High surrogate: must be immediately followed by a low-surrogate escape
  if (cp >= 0xd800 && cp <= 0xdbff) {
    if (s.ch() !== '\\' || (s.input[s.pos + 1] ?? '') !== 'u')
      s.fail(
        `lone high surrogate \\u${hex} must be followed by \\uDC00–\\uDFFF`,
        line,
        col
      );
    s.advance(); // \
    s.advance(); // u
    const line2 = s.line,
      col2 = s.col;
    let hex2 = '';
    for (let i = 0; i < 4; i++) {
      if (s.eof()) s.fail('truncated low-surrogate escape', line2, col2);
      hex2 += s.advance();
    }
    const cp2 = parseInt(hex2, 16);
    if (cp2 < 0xdc00 || cp2 > 0xdfff)
      s.fail(
        `\\u${hex} (high surrogate) not followed by a valid low surrogate (got \\u${hex2})`,
        line,
        col
      );
    // Surrogate pairs always resolve to non-BMP (> U+FFFF), never printable ASCII
    return String.fromCodePoint(
      0x10000 + (cp - 0xd800) * 0x400 + (cp2 - 0xdc00)
    );
  }

  // Low surrogate without a preceding high surrogate is invalid
  if (cp >= 0xdc00 && cp <= 0xdfff)
    s.fail(`lone low surrogate \\u${hex} is not valid`, line, col);

  checkSingleQuotedPrintable(cp);
  return String.fromCharCode(cp);
}

/**
 * Read raw text-string content between N-backtick delimiters
 * (§2.3.3 of draft-ietf-cbor-edn-literals-27).
 *
 * - The opening delimiter is the maximal run of consecutive backticks (N ≥ 1).
 * - No escape sequences are processed — content is taken verbatim.
 * - Literal CR is stripped for source-level CRLF normalisation (§1.3.5).
 * - The closing delimiter is a run of exactly N backticks (alikerawdelim);
 *   shorter runs are content, longer runs are an error.
 * - A single leading newline (LF or CRLF) is stripped; if that rule did not
 *   apply and the inner string both starts and ends with a space, exactly
 *   one leading and one trailing space are stripped.
 */
export function readRawStringContent(s: Scanner): string {
  const openLine = s.line,
    openCol = s.col;

  // Count opening backticks (greedy)
  let n = 0;
  while (!s.eof() && s.ch() === '`') {
    s.advance();
    n++;
  }

  // Strip a single leading CRLF or LF (§2.3.3, first trimming rule)
  let newlineStripped = false;
  if (!s.eof() && s.ch() === '\r') s.advance(); // CR
  if (!s.eof() && s.ch() === '\n') {
    s.advance(); // LF
    newlineStripped = true;
  }

  const inputLen = s.input.length;
  let out = '';
  while (!s.eof()) {
    // Fast path: bulk-consume a run of ordinary characters up to the next
    // backtick, CR, or control character.  LF is ordinary content; it is
    // counted here so line/col stay correct.
    let p = s.pos;
    let newlines = 0;
    let lastNewline = -1;
    while (p < inputLen) {
      const cc = s.input.charCodeAt(p);
      if (cc === 0x60 /* ` */ || cc === 0x7f /* DEL */) break;
      if (cc < 0x20) {
        if (cc !== 0x0a) break; // CR / other C0 controls → slow path
        newlines++;
        lastNewline = p;
      }
      p++;
    }
    if (p > s.pos) {
      out += s.input.slice(s.pos, p);
      if (newlines > 0) {
        s.line += newlines;
        s.col = p - lastNewline;
      } else {
        s.col += p - s.pos;
      }
      s.pos = p;
      continue;
    }

    const ch = s.ch();

    // Source-level CRLF normalisation: strip bare CR
    if (ch === '\r') {
      s.advance();
      continue;
    }

    if (ch === '`') {
      // Count this backtick run
      let m = 0;
      const runLine = s.line,
        runCol = s.col;
      while (!s.eof() && s.ch() === '`') {
        s.advance();
        m++;
      }
      if (m === n) {
        // Closing delimiter found (alikerawdelim: exactly N backticks).
        // Second trimming rule (§2.3.3): if no leading newline was
        // stripped and the inner string starts AND ends with a space,
        // strip exactly one of each.
        if (
          !newlineStripped &&
          out.length >= 2 &&
          out.startsWith(' ') &&
          out.endsWith(' ')
        )
          out = out.slice(1, -1);
        if (out === '')
          s.fail('raw string must not be empty (§2.3.3)', openLine, openCol);
        return out;
      }
      if (m > n) {
        // Longer runs can neither be content (shortrawdelim) nor close the
        // string (alikerawdelim) — §2.3.3 / §6.1.
        s.fail(
          `raw string contains a run of ${m} backquotes, longer than the ${n}-backquote delimiter; use longer delimiters`,
          runLine,
          runCol
        );
      }
      // Shorter run — all backticks become content
      out += '`'.repeat(m);
    } else {
      const cp = ch.codePointAt(0)!;
      // rawchars = 1*(%x0a/%x0d / %x20-5f / %x61-7e / NONASCII) — HT and other C0 controls forbidden
      if (cp < 0x20 && cp !== 0x0a && cp !== 0x0d) {
        s.fail(
          `raw string content must not contain control character U+${cp.toString(16).toUpperCase().padStart(4, '0')} (§2.3.3)`,
          s.line,
          s.col
        );
      }
      if (cp === 0x7f) {
        s.fail(
          'raw string content must not contain DEL (U+007F) (§2.3.3)',
          s.line,
          s.col
        );
      }
      out += s.advance();
    }
  }

  s.fail('unterminated raw string literal', openLine, openCol);
}
