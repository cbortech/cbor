import { describe, test, expect, vi } from 'vitest';
import { CBOR } from '../cbor';
import { parseCDN } from './parser';
import { CdnSyntaxError } from './errors';
import type { EncodingWidth } from '../cbor/encode';
import type {
  CborExtension,
  FromCDNOptions,
  ParseWarning,
  ToCDNOptions,
} from '../types';
import { decideTaggedAppSeqRendering } from './serializing/appSeqSource';
import { toCDN } from './serializer';
import { decodeCBOR } from '../cbor/decoder';
import type { CborWriter } from '../cbor/encode';
import { CborItem } from '../ast/CborItem';
import { CborUint } from '../ast/CborUint';
import { CborNint } from '../ast/CborNint';
import { CborByteString } from '../ast/CborByteString';
import { CborIndefiniteByteString } from '../ast/CborIndefiniteByteString';
import { CborTextString } from '../ast/CborTextString';
import { CborIndefiniteTextString } from '../ast/CborIndefiniteTextString';
import { CborArray } from '../ast/CborArray';
import { CborMap } from '../ast/CborMap';
import { CborTag } from '../ast/CborTag';
import { CborFloat } from '../ast/CborFloat';
import { CborSimple } from '../ast/CborSimple';
import { CborAppSeqResult } from '../ast/CborAppSeqResult';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborUnresolvedAppExt } from '../ast/CborUnresolvedAppExt';
import { CborEllipsis } from '../ast/CborEllipsis';
import { b32, h32 } from '../extensions/b32';
import { dt } from '../extensions/dt';
import {
  CborEpochDtExtUint,
  CborEpochDtExtNint,
  CborEpochDtExtFloat,
} from '../extensions/dt';
import { ip } from '../extensions/ip';
import { cri } from '../extensions/cri';
import { float } from '../extensions/float';
import { same } from '../extensions/same';
import { createERefExtension } from '../extensions/eref';
import { CDDL } from '../cddl';
import { BUILTIN_EXTENSIONS } from '../extensions/default-set';

/** Convert Uint8Array to lowercase hex string. */
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ─── Unsigned integers ────────────────────────────────────────────────────────

describe('parseCDN — unsigned integers', () => {
  test('0', () => {
    const n = parseCDN('0') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(0n);
  });
  test('42', () => {
    const n = parseCDN('42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('18446744073709551615 (uint64 max)', () => {
    const n = parseCDN('18446744073709551615') as CborUint;
    expect(n.value).toBe(18_446_744_073_709_551_615n);
  });
  test('0xff (hex)', () => {
    const n = parseCDN('0xff') as CborUint;
    expect(n.value).toBe(255n);
  });
  test('0xFF (hex uppercase)', () => {
    const n = parseCDN('0xFF') as CborUint;
    expect(n.value).toBe(255n);
  });
  test('0o17 (octal)', () => {
    const n = parseCDN('0o17') as CborUint;
    expect(n.value).toBe(15n);
  });
  test('0b1010 (binary)', () => {
    const n = parseCDN('0b1010') as CborUint;
    expect(n.value).toBe(10n);
  });
});

// ─── Negative integers ────────────────────────────────────────────────────────

describe('parseCDN — negative integers', () => {
  test('-1', () => {
    const n = parseCDN('-1') as CborNint;
    expect(n).toBeInstanceOf(CborNint);
    expect(n.value).toBe(-1n);
  });
  test('-1000', () => {
    const n = parseCDN('-1000') as CborNint;
    expect(n.value).toBe(-1000n);
  });
  test('-0xff', () => {
    const n = parseCDN('-0xff') as CborNint;
    expect(n.value).toBe(-255n);
  });
});

// ─── Floating-point ───────────────────────────────────────────────────────────

describe('parseCDN — floats', () => {
  test('0.0', () => {
    const n = parseCDN('0.0') as CborFloat;
    expect(n).toBeInstanceOf(CborFloat);
    expect(n.value).toBe(0.0);
    expect(n.precision).toBeUndefined();
  });
  test('-0.0', () => {
    const n = parseCDN('-0.0') as CborFloat;
    expect(Object.is(n.value, -0)).toBe(true);
  });
  test('1.5', () => {
    const n = parseCDN('1.5') as CborFloat;
    expect(n.value).toBe(1.5);
  });
  test('1.1', () => {
    expect((parseCDN('1.1') as CborFloat).value).toBeCloseTo(1.1);
  });
  test('NaN', () => {
    expect(isNaN((parseCDN('NaN') as CborFloat).value)).toBe(true);
  });
  test('Infinity', () => {
    expect((parseCDN('Infinity') as CborFloat).value).toBe(Infinity);
  });
  test('-Infinity', () => {
    expect((parseCDN('-Infinity') as CborFloat).value).toBe(-Infinity);
  });
  test('3.14e-2', () => {
    const n = parseCDN('3.14e-2') as CborFloat;
    expect(n.value).toBeCloseTo(0.0314);
  });

  // ── positive sign ─────────────────────────────────────────────────────────
  // Per draft-ietf-cbor-edn-literals-27 §2.2: 0, +0, -0 are all uint (00).

  test('+0 → uint 0 (same as 0)', () => {
    const n = parseCDN('+0') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(0n);
  });
  test('-0 → uint 0 (same as 0)', () => {
    const n = parseCDN('-0') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(0n);
  });
  // ── leading-dot floats ────────────────────────────────────────────────────

  test('.5 → 0.5', () => {
    expect((parseCDN('.5') as CborFloat).value).toBe(0.5);
  });
  test('.1 → 0.1', () => {
    expect((parseCDN('.1') as CborFloat).value).toBeCloseTo(0.1);
  });
  test('.1e2 → 10', () => {
    expect((parseCDN('.1e2') as CborFloat).value).toBe(10);
  });

  test('+0.0 → positive zero float', () => {
    const n = parseCDN('+0.0') as CborFloat;
    expect(n).toBeInstanceOf(CborFloat);
    expect(Object.is(n.value, +0)).toBe(true);
  });
  test('+1.5 → 1.5', () => {
    expect((parseCDN('+1.5') as CborFloat).value).toBe(1.5);
  });
  test('+Infinity', () => {
    expect((parseCDN('+Infinity') as CborFloat).value).toBe(Infinity);
  });
  test('+Infinity_2 → precision=single', () => {
    const n = parseCDN('+Infinity_2') as CborFloat;
    expect(n.value).toBe(Infinity);
    expect(n.precision).toBe('single');
  });

  // ── NaN with encoding indicator ───────────────────────────────────────────

  test('NaN_1 → precision=half', () => {
    const n = parseCDN('NaN_1') as CborFloat;
    expect(isNaN(n.value)).toBe(true);
    expect(n.precision).toBe('half');
  });
  test('NaN_2 → precision=single', () => {
    const n = parseCDN('NaN_2') as CborFloat;
    expect(isNaN(n.value)).toBe(true);
    expect(n.precision).toBe('single');
  });
  test('NaN_3 → precision=double', () => {
    const n = parseCDN('NaN_3') as CborFloat;
    expect(isNaN(n.value)).toBe(true);
    expect(n.precision).toBe('double');
  });
  test('NaN_i → SyntaxError', () => {
    expect(() => parseCDN('NaN_i')).toThrow(SyntaxError);
  });
  test('NaN_0 → SyntaxError (_0 is not valid for floats)', () => {
    expect(() => parseCDN('NaN_0')).toThrow(SyntaxError);
  });

  // ── Infinity with encoding indicator ─────────────────────────────────────

  test('Infinity_1 → precision=half', () => {
    const n = parseCDN('Infinity_1') as CborFloat;
    expect(n.value).toBe(Infinity);
    expect(n.precision).toBe('half');
  });
  test('Infinity_2 → precision=single', () => {
    const n = parseCDN('Infinity_2') as CborFloat;
    expect(n.value).toBe(Infinity);
    expect(n.precision).toBe('single');
  });
  test('-Infinity_1 → precision=half', () => {
    const n = parseCDN('-Infinity_1') as CborFloat;
    expect(n.value).toBe(-Infinity);
    expect(n.precision).toBe('half');
  });
  test('-Infinity_2 → precision=single', () => {
    const n = parseCDN('-Infinity_2') as CborFloat;
    expect(n.value).toBe(-Infinity);
    expect(n.precision).toBe('single');
  });
  test('Infinity_i → SyntaxError', () => {
    expect(() => parseCDN('Infinity_i')).toThrow(SyntaxError);
  });
  test('Infinity_0 → SyntaxError (_0 is not valid for floats)', () => {
    expect(() => parseCDN('Infinity_0')).toThrow(SyntaxError);
  });
  test('-Infinity_0 → SyntaxError (_0 is not valid for floats)', () => {
    expect(() => parseCDN('-Infinity_0')).toThrow(SyntaxError);
  });
  test('+Infinity_0 → SyntaxError (_0 is not valid for floats)', () => {
    expect(() => parseCDN('+Infinity_0')).toThrow(SyntaxError);
  });
  test('+Infinity_7 → SyntaxError mentioning indefinite-length (same as -Infinity_7)', () => {
    expect(() => parseCDN('+Infinity_7')).toThrow(/indefinite/);
    expect(() => parseCDN('-Infinity_7')).toThrow(/indefinite/);
  });

  // ── hex float literals ────────────────────────────────────────────────────

  test('0x1p+0 → 1.0', () => {
    expect((parseCDN('0x1p+0') as CborFloat).value).toBe(1.0);
  });
  test('0x1.8p+0 → 1.5', () => {
    expect((parseCDN('0x1.8p+0') as CborFloat).value).toBe(1.5);
  });
  test('-0x1.8p+0 → -1.5', () => {
    expect((parseCDN('-0x1.8p+0') as CborFloat).value).toBe(-1.5);
  });
  test('0x0p+0 → +0 float', () => {
    const n = parseCDN('0x0p+0') as CborFloat;
    expect(Object.is(n.value, 0)).toBe(true);
  });

  // Malformed hex floats must throw, not silently return NaN/0
  test('0x1p — no exponent digits → SyntaxError', () =>
    expect(() => parseCDN('0x1p')).toThrow(SyntaxError));
  test('0x.p+1 — no mantissa digits → SyntaxError', () =>
    expect(() => parseCDN('0x.p+1')).toThrow(SyntaxError));
  test('0xp+0 — no mantissa digits → SyntaxError', () =>
    expect(() => parseCDN('0xp+0')).toThrow(SyntaxError));

  // Number literals without digits must be reported at their own position,
  // in lenient mode too, not silently become 0/NaN or a bare BigInt() error
  describe('numbers without digits', () => {
    const errorOf = (cdn: string, options?: FromCDNOptions): unknown => {
      try {
        parseCDN(cdn, options);
      } catch (e) {
        return e;
      }
      return undefined;
    };

    test.each([
      ['-', 1],
      ['-.', 2],
      ['-e1', 1],
      ['-.e1', 2],
      ['-_1', 1],
      ['-NaN', 1],
      ['-(1)', 1],
      ['0x', 2],
      ['0X', 2],
      ['-0x', 3],
      ['0x_1', 2],
      ['+0x', 3],
      ['0xg', 2],
      ['0b', 2],
      ['0b2', 2],
      ['-0b_1', 3],
      ['0o', 2],
      ['0o8', 2],
    ])('%s', (literal, length) => {
      for (const strict of [true, false]) {
        const e = errorOf(`[1,\n  ${literal}]`, { strict, silent: true });
        expect(e).toBeInstanceOf(CdnSyntaxError);
        expect(e).toMatchObject({
          message: expect.stringContaining('number has no digits'),
          offset: 6,
          endOffset: 6 + length,
          line: 2,
          column: 3,
        });
      }
    });

    test.each(['+', '+.', '+e1', '+.e1', '+_1'])(
      '%s is a stray + operator',
      (literal) => {
        for (const strict of [true, false])
          expect(errorOf(literal, { strict, silent: true })).toMatchObject({
            name: 'CdnSyntaxError',
            offset: 0,
            endOffset: 1,
          });
      }
    );

    test('"a"+... is a concatenation, not a number', () => {
      for (const text of ['"a"+...', '"a"+...+"b"', "h'01'+..."])
        expect(parseCDN(text).toCDN()).toBe(
          parseCDN(text.replaceAll('+', ' + ')).toCDN()
        );
    });

    test('digits on either side of the dot are enough', () => {
      for (const [cdn, value] of [
        ['1.', 1],
        ['-1.', -1],
        ['.5', 0.5],
        ['-.5', -0.5],
        ['+.5', 0.5],
        ['1.e3', 1000],
        ['.5e1', 5],
      ] as const)
        expect((parseCDN(cdn) as CborFloat).value).toBe(value);
    });
  });

  test('1.0_1 → precision=half', () => {
    const n = parseCDN('1.0_1') as CborFloat;
    expect(n.value).toBe(1.0);
    expect(n.precision).toBe('half');
  });
  test('1.0_2 → precision=single', () => {
    const n = parseCDN('1.0_2') as CborFloat;
    expect(n.precision).toBe('single');
  });
  test('1.0_3 → precision=double', () => {
    const n = parseCDN('1.0_3') as CborFloat;
    expect(n.precision).toBe('double');
  });
});

// ─── Text strings ─────────────────────────────────────────────────────────────

describe('parseCDN — text strings', () => {
  test('empty ""', () => {
    const n = parseCDN('""') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('');
  });
  test('"hello"', () => {
    expect((parseCDN('"hello"') as CborTextString).value).toBe('hello');
  });
  test('escape sequences', () => {
    expect((parseCDN('"\\n\\t\\r"') as CborTextString).value).toBe('\n\t\r');
  });
  test('\\u escape', () => {
    expect((parseCDN('"\\u00fc"') as CborTextString).value).toBe('ü');
  });
  test('string concatenation "a" + "b"', () => {
    const n = parseCDN('"hello" + " " + "world"') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('hello world');
  });
  test('"Hello" + h\'20\' + "world" → CborTextString "Hello world"', () => {
    // text-leading: byte chunks are decoded as UTF-8 into the text string
    const n = parseCDN('"Hello" + h\'20\' + "world"');
    expect(n).toBeInstanceOf(CborTextString);
    expect((n as CborTextString).value).toBe('Hello world');
  });
  test('"Hello" + h\'48656c6c6f20776f726c64\' → same as "Hello world"', () => {
    const n = parseCDN('"" + h\'48656c6c6f20776f726c64\' + ""');
    expect(n).toBeInstanceOf(CborTextString);
    expect((n as CborTextString).value).toBe('Hello world');
  });
  test("'Hello ' + 'world' → CborByteString (bytes concat)", () => {
    // byte-leading: result is a byte string
    const n = parseCDN("'Hello ' + 'world'");
    expect(n).toBeInstanceOf(CborByteString);
    expect((n as CborByteString).value).toEqual(
      new Uint8Array([
        0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64,
      ])
    );
  });
  test("'Hello' + h'20' + 'world' → CborByteString (byte concat)", () => {
    const n = parseCDN("'Hello' + h'20' + 'world'");
    expect(n).toBeInstanceOf(CborByteString);
    expect((n as CborByteString).value).toEqual(
      new Uint8Array([
        0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64,
      ])
    );
  });
  test('byte-leading concat with double-quoted text → strict:true throws', () => {
    // draft-25 §5.1: text string on the right of a byte-leading concat is not allowed
    expect(() => parseCDN('h\'48\' + "ello"')).toThrow(SyntaxError);
  });
  test('byte-leading concat with double-quoted text → strict:false warns + UTF-8 encodes', () => {
    const warnings: ParseWarning[] = [];
    const n = parseCDN('h\'48\' + "ello"', {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new TextEncoder().encode('Hello'));
    expect(warnings[0].message).toMatch(
      /text string in a byte-string concatenation/
    );
  });
  test('byte-leading concat with backtick raw string → strict:true throws', () => {
    expect(() => parseCDN("'' + `a`")).toThrow(SyntaxError);
  });
  test('byte-leading concat with backtick raw string → strict:false warns + UTF-8 encodes', () => {
    const warnings: ParseWarning[] = [];
    const n = parseCDN("'' + `a`", {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new TextEncoder().encode('a'));
    expect(warnings[0].message).toMatch(
      /text string in a byte-string concatenation/
    );
  });

  test('text-leading concat with invalid UTF-8 byte chunk → SyntaxError by default', () => {
    // h'ff' is not valid UTF-8; should throw without allowInvalidUtf8
    expect(() => parseCDN('"a" + h\'ff\'')).toThrow(SyntaxError);
  });

  test('text-leading concat with invalid UTF-8 byte chunk → U+FFFD with allowInvalidUtf8', () => {
    const n = parseCDN('"a" + h\'ff\'', {
      allowInvalidUtf8: true,
    }) as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('a\uFFFD');
  });
  test('escaped quote', () => {
    expect((parseCDN('"\\""') as CborTextString).value).toBe('"');
  });
  test('escaped backslash', () => {
    expect((parseCDN('"\\\\"') as CborTextString).value).toBe('\\');
  });

  // ── Unicode escape \u{NNN} ──────────────────────────────────────────────────

  test('\\u{41} → "A"', () => {
    expect((parseCDN('"\\u{41}"') as CborTextString).value).toBe('A');
  });
  test('\\u{FC} → "ü"', () => {
    expect((parseCDN('"\\u{fc}"') as CborTextString).value).toBe('ü');
  });
  test('\\u{1F600} → emoji 😀', () => {
    expect((parseCDN('"\\u{1F600}"') as CborTextString).value).toBe('😀');
  });
  test('\\u{10FFFF} → last Unicode code point', () => {
    const val = (parseCDN('"\\u{10FFFF}"') as CborTextString).value;
    expect(val.codePointAt(0)).toBe(0x10ffff);
  });
  test('\\u{110000} → SyntaxError (out of range)', () => {
    expect(() => parseCDN('"\\u{110000}"')).toThrow(SyntaxError);
  });
  test('\\u{D800} → SyntaxError (surrogate not a scalar value)', () => {
    expect(() => parseCDN('"\\u{D800}"')).toThrow(SyntaxError);
  });
  test('\\u{DFFF} → SyntaxError (surrogate not a scalar value)', () => {
    expect(() => parseCDN('"\\u{DFFF}"')).toThrow(SyntaxError);
  });
  test('\\u{} → SyntaxError (empty)', () => {
    expect(() => parseCDN('"\\u{}"')).toThrow(SyntaxError);
  });

  // ── Surrogate pair \uXXXX\uXXXX ────────────────────────────────────────────

  test('valid surrogate pair \\uD83D\\uDE00 → "😀"', () => {
    expect((parseCDN('"\\uD83D\\uDE00"') as CborTextString).value).toBe('😀');
  });
  test('valid surrogate pair \\uD800\\uDC00 → U+10000', () => {
    const val = (parseCDN('"\\uD800\\uDC00"') as CborTextString).value;
    expect(val.codePointAt(0)).toBe(0x10000);
  });
  test('lone high surrogate \\uD800 → SyntaxError', () => {
    expect(() => parseCDN('"\\uD800"')).toThrow(SyntaxError);
  });
  test('lone low surrogate \\uDFFF → SyntaxError', () => {
    expect(() => parseCDN('"\\uDFFF"')).toThrow(SyntaxError);
  });
  test('high surrogate followed by non-surrogate → SyntaxError', () => {
    expect(() => parseCDN('"\\uD800\\u0041"')).toThrow(SyntaxError);
  });

  // ── Literal LF and CR in source ─────────────────────────────────────────────

  test('literal LF inside string is allowed (spec §2.3.1)', () => {
    const val = (parseCDN('"hello\nworld"') as CborTextString).value;
    expect(val).toBe('hello\nworld');
  });
  test('literal CR is stripped (cross-platform normalisation)', () => {
    const val = (parseCDN('"hello\rworld"') as CborTextString).value;
    expect(val).toBe('helloworld');
  });
  test('literal CRLF → only LF kept', () => {
    const val = (parseCDN('"hello\r\nworld"') as CborTextString).value;
    expect(val).toBe('hello\nworld');
  });

  // ── Escaped newline (§6.1 escapable1: \ newline is not escapable) ───────────

  // §6.1 escapable1 does not include backslash-newline.
  test('backslash-LF is a SyntaxError (draft-27 §6.1)', () => {
    expect(() => parseCDN('"hello\\\nworld"')).toThrow(SyntaxError);
  });
  test('backslash-CRLF is a SyntaxError (draft-27 §6.1)', () => {
    expect(() => parseCDN('"hello\\\r\nworld"')).toThrow(SyntaxError);
  });
  test('backslash-CR is a SyntaxError (draft-27 §6.1)', () => {
    expect(() => parseCDN('"hello\\\rworld"')).toThrow(SyntaxError);
  });
});

// ─── Raw string literals (backtick strings) ───────────────────────────────────

describe('parseCDN — raw string literals (backtick)', () => {
  // ── Single-backtick delimiter ────────────────────────────────────────────

  test('simple content `hello`', () => {
    expect((parseCDN('`hello`') as CborTextString).value).toBe('hello');
  });

  test('backslash is not an escape (literal \\n)', () => {
    // In a raw string, \n is two characters: backslash + n
    expect((parseCDN('`\\n`') as CborTextString).value).toBe('\\n');
  });

  test('backslash sequences stay literal', () => {
    expect((parseCDN('`\\t\\r\\u0041`') as CborTextString).value).toBe(
      '\\t\\r\\u0041'
    );
  });

  test('double-quote inside raw string', () => {
    expect((parseCDN('`say "hello"`') as CborTextString).value).toBe(
      'say "hello"'
    );
  });

  test('single-quote inside raw string', () => {
    expect((parseCDN("`it's`") as CborTextString).value).toBe("it's");
  });

  test('multiline content (no leading newline to strip)', () => {
    const n = parseCDN('`line1\nline2`') as CborTextString;
    expect(n.value).toBe('line1\nline2');
  });

  test('CRLF is normalized to LF within content', () => {
    // \r before line2 is stripped; \n becomes content
    const n = parseCDN('`line1\r\nline2`') as CborTextString;
    expect(n.value).toBe('line1\nline2');
  });

  // ── Leading newline stripping (§2.3.3) ───────────────────────────────────

  test('leading LF is stripped', () => {
    // `\nhello` → "hello"
    expect((parseCDN('`\nhello`') as CborTextString).value).toBe('hello');
  });

  test('leading CRLF is stripped', () => {
    expect((parseCDN('`\r\nhello`') as CborTextString).value).toBe('hello');
  });

  test('only the first leading newline is stripped', () => {
    // `\n\nhello` → "\nhello"
    expect((parseCDN('`\n\nhello`') as CborTextString).value).toBe('\nhello');
  });

  // ── Multi-backtick delimiter (N > 1) ─────────────────────────────────────

  test('double-backtick delimiter allows single backtick in content (spec §2.3.3 example)', () => {
    // ``[^ \t\n\r"'`]`` from the spec
    const n = parseCDN('``[^ \\t\\n\\r"\'`]``') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('[^ \\t\\n\\r"\'`]');
  });

  test('triple-backtick delimiter allows double backtick in content', () => {
    // ```a``b``` → "a``b"
    const n = parseCDN('```a``b```') as CborTextString;
    expect(n.value).toBe('a``b');
  });

  test('backtick run longer than the delimiter throws (§2.3.3 alikerawdelim)', () => {
    // Draft-25 allowed ```a = ``foo````` (excess closing backticks became
    // content); draft-26 requires the closing delimiter to be exactly as
    // long as the opening one, so a longer run is an error.
    expect(() => parseCDN('```a = ``foo`````')).toThrow(SyntaxError);
  });

  test('trailing-backtick content is notated with the space rule (§2.3.3)', () => {
    // ``` a = ``foo`` ``` → "a = ``foo``"
    const n = parseCDN('``` a = ``foo`` ```') as CborTextString;
    expect(n.value).toBe('a = ``foo``');
  });

  test('leading newline stripped with multi-backtick delimiter', () => {
    // ```\na``` → "a"
    const n = parseCDN('```\na```') as CborTextString;
    expect(n.value).toBe('a');
  });

  test('double-backtick delimiter strips one leading and trailing space', () => {
    const n = parseCDN('`` x ``') as CborTextString;
    expect(n.value).toBe('x');
  });

  test('triple-backtick delimiter strips spaces while preserving embedded backticks', () => {
    const n = parseCDN('``` x`` ```') as CborTextString;
    expect(n.value).toBe('x``');
  });

  test('multi-backtick delimiter strips at most one space on each side', () => {
    const n = parseCDN('``  x  ``') as CborTextString;
    expect(n.value).toBe(' x ');
  });

  test('space rule applies to single-backtick delimiters too (§2.3.3)', () => {
    const n = parseCDN('` x `') as CborTextString;
    expect(n.value).toBe('x');
  });

  test('space rule requires both a leading and a trailing space (§2.3.3)', () => {
    expect((parseCDN('`` x``') as CborTextString).value).toBe(' x');
    expect((parseCDN('``x ``') as CborTextString).value).toBe('x ');
  });

  test('space rule does not apply after the leading-newline rule (§2.3.3)', () => {
    // Inner "\n`a` " — newline rule strips the LF; the space rule is skipped.
    const n = parseCDN('``\n`a` ``') as CborTextString;
    expect(n.value).toBe('`a` ');
  });

  test('a single-space inner string is kept as-is', () => {
    expect((parseCDN('` `') as CborTextString).value).toBe(' ');
  });

  // ── Encoding indicator and concatenation ─────────────────────────────────

  test('encoding indicator `hello`_1', () => {
    const n = parseCDN('`hello`_1') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('hello');
    expect(n.encodingWidth).toBe(1);
  });

  test('concatenation `foo` + `bar`', () => {
    const n = parseCDN('`foo` + `bar`') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('foobar');
  });

  test('mixed concatenation `foo` + " " + `bar`', () => {
    const n = parseCDN('`foo` + " " + `bar`') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('foo bar');
  });

  // ── Error cases ──────────────────────────────────────────────────────────

  test('unterminated raw string throws SyntaxError', () => {
    expect(() => parseCDN('`oops')).toThrow(SyntaxError);
  });

  test('unterminated double-backtick raw string throws SyntaxError', () => {
    expect(() => parseCDN('``oops`')).toThrow(SyntaxError);
  });

  // ── Empty raw strings are forbidden (§2.3.3) ─────────────────────────────

  test('empty bare raw string `` throws SyntaxError', () => {
    expect(() => parseCDN('``')).toThrow(SyntaxError);
  });

  test('empty double-backtick raw string ```` throws SyntaxError', () => {
    expect(() => parseCDN('````')).toThrow(SyntaxError);
  });

  test('raw string with only a leading newline (stripped → empty) throws SyntaxError', () => {
    expect(() => parseCDN('`\n`')).toThrow(SyntaxError);
  });

  // rawchars forbids HT (draft-27 §2.3.3)
  test('raw string containing literal HT (tab) throws SyntaxError', () => {
    expect(() => parseCDN('`foo\tbar`')).toThrow(SyntaxError);
  });

  test('empty h backtick h`` throws SyntaxError', () => {
    expect(() => parseCDN('h``')).toThrow(SyntaxError);
  });

  test('empty b64 backtick b64`` throws SyntaxError', () => {
    expect(() => parseCDN('b64``')).toThrow(SyntaxError);
  });

  test('empty dt backtick dt`` throws SyntaxError', () => {
    expect(() => parseCDN('dt``')).toThrow(SyntaxError);
  });
});

// ─── Byte strings ─────────────────────────────────────────────────────────────

describe('parseCDN — byte strings', () => {
  test("h'' (empty hex)", () => {
    const n = parseCDN("h''") as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array(0));
  });
  test("h'0102'", () => {
    const n = parseCDN("h'0102'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });
  test("h'deadbeef'", () => {
    const n = parseCDN("h'deadbeef'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("b64'AQIDBA==' (padded) is accepted", () => {
    const n = parseCDN("b64'AQIDBA=='") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
  test("b64'AQIDBA' (missing ==) is accepted — draft-27 allows omitting padding", () => {
    const n = parseCDN("b64'AQIDBA'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
  test("b64'3q2-7w==' (base64url, padded) is accepted", () => {
    // 0xDE 0xAD 0xBE 0xEF in base64url
    const n = parseCDN("b64'3q2-7w=='") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("b64'3q2-7w' (base64url, missing ==) is accepted", () => {
    const n = parseCDN("b64'3q2-7w'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test('base64 mixed classic and URL-safe chars in one literal (b64dig, draft-27 §6.2.2)', () => {
    // 3q2+7w== = 0xDE 0xAD 0xBE 0xEF in classic base64 (+ instead of -)
    // draft-27 b64dig allows +, /, -, _ in any combination
    const n = parseCDN("b64'3q2+7w=='") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("b64'AA=' (partial padding: 1 of 2) throws in strict mode", () => {
    // AA needs == (rem=2, expectedPad=2), but only 1 '=' given
    expect(() => parseCDN("b64'AA='")).toThrow(SyntaxError);
  });
  test("b64'AA=' (partial padding) warns and decodes in lenient mode", () => {
    const warnings: string[] = [];
    const n = parseCDN("b64'AA='", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x00]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/needs exactly 2/i);
  });
  test("b64'AA===' (excess padding: 3 of max 2) throws in strict mode", () => {
    expect(() => parseCDN("b64'AA==='")).toThrow(SyntaxError);
  });
  test("b64'AA===' (excess padding) warns and decodes in lenient mode", () => {
    const warnings: string[] = [];
    const n = parseCDN("b64'AA==='", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x00]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/requires at most 2/i);
  });
  test("b64'AQID====' (excess padding: 4 of max 0) throws in strict mode", () => {
    expect(() => parseCDN("b64'AQID===='")).toThrow(SyntaxError);
  });
  test("b64'AQID====' (excess padding) warns and decodes in lenient mode", () => {
    const warnings: string[] = [];
    const n = parseCDN("b64'AQID===='", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/requires at most 0/i);
  });
  test('base64 with rem=1 always throws (no valid byte sequence yields 1 mod 4)', () => {
    // 'A' alone = 1 char, rem=1 — never a valid base64 sequence
    expect(() => parseCDN("b64'A'")).toThrow(SyntaxError);
    expect(() => parseCDN("b64'A'", { strict: false })).toThrow(SyntaxError);
  });
  test("b64'AE==' (non-zero trailing bits) throws in strict mode (RFC 4648 §3.5)", () => {
    // A=0, E=4=000100; 2-char quantum, mask=0x0f; 000100 & 0x0f = 4 ≠ 0
    expect(() => parseCDN("b64'AE=='")).toThrow(SyntaxError);
  });
  test("b64'AE==' (non-zero trailing bits) warns and decodes in lenient mode", () => {
    // A=0, E=4=000100; bottom 4 bits = 0100 ≠ 0
    const warnings: string[] = [];
    const n = parseCDN("b64'AE=='", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    // The actual byte decoded: 000000 000100 → top 8 bits = 00000000 = 0x00
    expect(n.value).toEqual(new Uint8Array([0x00]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/trailing bits|RFC 4648.*3\.5/i);
  });
  test('base64 with invalid character always throws', () => {
    expect(() => parseCDN("b64'AQ!D'")).toThrow(SyntaxError);
    expect(() => parseCDN("b64'AQ!D'", { strict: false })).toThrow(SyntaxError);
  });
  test("hex with spaces h'01 02 03'", () => {
    const n = parseCDN("h'01 02 03'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3]));
  });

  // ── h'...' comments (§3.1) ────────────────────────────────────────────────

  test("h'...' with / block comment /", () => {
    const n = parseCDN("h'01 /first byte/ 02'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });
  test("h'...' with multi-word block comment", () => {
    const n = parseCDN("h'dead /skip this/ beef'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("h'...' with # line comment", () => {
    const n = parseCDN("h'01 # first\n02'") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });
  test("h'...' with mixed comments", () => {
    const n = parseCDN(
      "h'\n  01 /byte one/\n  02 # byte two\n'"
    ) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });
  test("h'...' invalid character throws SyntaxError", () => {
    expect(() => parseCDN("h'0g'")).toThrow(SyntaxError);
  });

  // lblank = %x0A / %x20 only — HT forbidden (draft-27 §6.2.1)
  test("h'...' with HT (tab) throws SyntaxError", () => {
    expect(() => parseCDN("h'01\t02'")).toThrow(SyntaxError);
  });

  // ── b64'...' comments — only # line comment; / is a base64 char ─────────────

  // lblank = %x0A / %x20 only — HT forbidden (draft-27 §6.2.2)
  test("b64'...' with HT (tab) throws SyntaxError", () => {
    expect(() => parseCDN("b64'AQID\tBA=='")).toThrow(SyntaxError);
  });

  test("b64'...' with # line comment", () => {
    // AQID = [1, 2, 3], BA== = [4]
    const n = parseCDN("b64'AQID # first three\nBA=='") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
  test("b64'...' / is treated as base64 character, not comment", () => {
    // '/' is a valid base64 character and must not be treated as a comment delimiter
    const n = parseCDN("b64'AQIDBA=='") as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});

describe('parseCDN — indefinite byte string', () => {
  test("(_ h'0102', h'030405')", () => {
    const n = parseCDN("(_ h'0102', h'030405')") as CborIndefiniteByteString;
    expect(n).toBeInstanceOf(CborIndefiniteByteString);
    expect(n.chunks).toHaveLength(2);
    expect(n.chunks[0].value).toEqual(new Uint8Array([0x01, 0x02]));
    expect(n.chunks[1].value).toEqual(new Uint8Array([0x03, 0x04, 0x05]));
  });
  test("''_ (empty indefinite byte string)", () => {
    const n = parseCDN("''_") as CborIndefiniteByteString;
    expect(n).toBeInstanceOf(CborIndefiniteByteString);
    expect(n.chunks).toHaveLength(0);
  });
  test("''_i → empty byte string with _i encoding indicator (not indefinite)", () => {
    const n = parseCDN("''_i") as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array(0));
    expect(n.encodingWidth).toBe('i');
  });
  test("''_1 → empty byte string with _1 encoding indicator (not indefinite)", () => {
    const n = parseCDN("''_1") as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array(0));
    expect(n.encodingWidth).toBe(1);
  });
  test('(_ ) throws — ambiguous', () => {
    expect(() => parseCDN('(_ )')).toThrow(SyntaxError);
  });
  test("(_ 'Hello', \" \", 'world') — mixed chunk types → SyntaxError", () => {
    expect(() => parseCDN("(_ 'Hello', \" \", 'world')")).toThrow(SyntaxError);
  });
});

describe('parseCDN — indefinite text string', () => {
  test('(_ "strea", "ming")', () => {
    const n = parseCDN('(_ "strea", "ming")') as CborIndefiniteTextString;
    expect(n).toBeInstanceOf(CborIndefiniteTextString);
    expect(n.chunks).toHaveLength(2);
    expect(n.chunks[0].value).toBe('strea');
    expect(n.chunks[1].value).toBe('ming');
  });
  test('""_ (empty indefinite text string)', () => {
    const n = parseCDN('""_') as CborIndefiniteTextString;
    expect(n).toBeInstanceOf(CborIndefiniteTextString);
    expect(n.chunks).toHaveLength(0);
  });
  test('""_i → empty text string with _i encoding indicator (not indefinite)', () => {
    const n = parseCDN('""_i') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('');
    expect(n.encodingWidth).toBe('i');
  });
  test('""_1 → empty text string with _1 encoding indicator (not indefinite)', () => {
    const n = parseCDN('""_1') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('');
    expect(n.encodingWidth).toBe(1);
  });
  test('(_ "Hello", h\'20\', "world") — mixed chunk types → SyntaxError', () => {
    expect(() => parseCDN('(_ "Hello", h\'20\', "world")')).toThrow(
      SyntaxError
    );
  });
});

describe('parseCDN — indefinite group: _7 alias and missing _ recovery', () => {
  test('(_7 "a", "b") strict: false warns and parses as indefinite text string', () => {
    const warnings: ParseWarning[] = [];
    const n = parseCDN('(_7 "a", "b")', {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborIndefiniteTextString;
    expect(n).toBeInstanceOf(CborIndefiniteTextString);
    expect(n.chunks).toHaveLength(2);
    expect(n.chunks[0].value).toBe('a');
    expect(n.chunks[1].value).toBe('b');
    // _7 is non-standard but valid — warns without throwing
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toMatch(/_7.*non-standard/);
    // Warning is on the group node, not on a chunk
    expect(n.warnings).toHaveLength(1);
    expect(n.chunks[0].warnings).toBeUndefined();
  });

  test("(_7 h'aa', h'bb') strict: false warns and parses as indefinite byte string", () => {
    const n = parseCDN("(_7 h'aa', h'bb')", {
      strict: false,
      silent: true,
    }) as CborIndefiniteByteString;
    expect(n).toBeInstanceOf(CborIndefiniteByteString);
    expect(n.chunks[0].value).toEqual(new Uint8Array([0xaa]));
    expect(n.chunks[1].value).toEqual(new Uint8Array([0xbb]));
    expect(n.warnings).toHaveLength(1);
    expect(n.warnings![0].message).toMatch(/_7.*non-standard/);
  });

  test('(_7 "a") strict: true throws', () => {
    expect(() => parseCDN('(_7 "a")')).toThrow(SyntaxError);
  });

  test('("a", "b") strict: true throws', () => {
    expect(() => parseCDN('("a", "b")')).toThrow(SyntaxError);
  });

  test('("a", "b") strict: false warns and parses as indefinite text string', () => {
    const warnings: ParseWarning[] = [];
    const n = parseCDN('("a", "b")', {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborIndefiniteTextString;
    expect(n).toBeInstanceOf(CborIndefiniteTextString);
    expect(n.chunks).toHaveLength(2);
    expect(n.chunks[0].value).toBe('a');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toMatch(/missing _/);
    expect(n.warnings).toHaveLength(1);
  });

  test("(h'aa', h'bb') strict: false warns and parses as indefinite byte string", () => {
    const warnings: ParseWarning[] = [];
    const n = parseCDN("(h'aa', h'bb')", {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborIndefiniteByteString;
    expect(n).toBeInstanceOf(CborIndefiniteByteString);
    expect(n.chunks[0].value).toEqual(new Uint8Array([0xaa]));
    expect(warnings[0].message).toMatch(/missing _/);
  });
});

// ─── Arrays ───────────────────────────────────────────────────────────────────

describe('parseCDN — arrays', () => {
  test('[]', () => {
    const n = parseCDN('[]') as CborArray;
    expect(n).toBeInstanceOf(CborArray);
    expect(n.items).toHaveLength(0);
    expect(n.indefiniteLength).toBe(false);
  });
  test('[1, 2, 3]', () => {
    const n = parseCDN('[1, 2, 3]') as CborArray;
    expect(n.items).toHaveLength(3);
    expect((n.items[0] as CborUint).value).toBe(1n);
  });
  test('[_ ]', () => {
    const n = parseCDN('[_ ]') as CborArray;
    expect(n.indefiniteLength).toBe(true);
    expect(n.items).toHaveLength(0);
  });
  test('[_ 1, 2, 3]', () => {
    const n = parseCDN('[_ 1, 2, 3]') as CborArray;
    expect(n.indefiniteLength).toBe(true);
    expect(n.items).toHaveLength(3);
  });
  test('nested [1, [2, 3]]', () => {
    const n = parseCDN('[1, [2, 3]]') as CborArray;
    expect(n.items[1]).toBeInstanceOf(CborArray);
    expect(((n.items[1] as CborArray).items[0] as CborUint).value).toBe(2n);
  });

  // ── optional commas ──────────────────────────────────────────────────────────

  test('[1 2 3] whitespace-separated (no commas)', () => {
    const n = parseCDN('[1 2 3]') as CborArray;
    expect(n.items).toHaveLength(3);
    expect((n.items[0] as CborUint).value).toBe(1n);
    expect((n.items[2] as CborUint).value).toBe(3n);
  });
  test('[1 2,3] mixed comma and no-comma', () => {
    const n = parseCDN('[1 2,3]') as CborArray;
    expect(n.items).toHaveLength(3);
  });
  test('[1,] trailing comma', () => {
    const n = parseCDN('[1,]') as CborArray;
    expect(n.items).toHaveLength(1);
  });
});

// ─── Maps ─────────────────────────────────────────────────────────────────────

describe('parseCDN — maps', () => {
  test('{}', () => {
    const n = parseCDN('{}') as CborMap;
    expect(n).toBeInstanceOf(CborMap);
    expect(n.entries).toHaveLength(0);
    expect(n.indefiniteLength).toBe(false);
  });
  test('{1: 2, 3: 4}', () => {
    const n = parseCDN('{1: 2, 3: 4}') as CborMap;
    expect(n.entries).toHaveLength(2);
    expect((n.entries[0][0] as CborUint).value).toBe(1n);
    expect((n.entries[0][1] as CborUint).value).toBe(2n);
  });
  test('{_ "a": 1}', () => {
    const n = parseCDN('{_ "a": 1}') as CborMap;
    expect(n.indefiniteLength).toBe(true);
    expect(n.entries).toHaveLength(1);
    expect((n.entries[0][0] as CborTextString).value).toBe('a');
  });
  test('{_ }', () => {
    const n = parseCDN('{_ }') as CborMap;
    expect(n.indefiniteLength).toBe(true);
    expect(n.entries).toHaveLength(0);
  });

  // ── optional commas ──────────────────────────────────────────────────────────

  test('{1: 2 3: 4} whitespace-separated (no commas)', () => {
    const n = parseCDN('{1: 2 3: 4}') as CborMap;
    expect(n.entries).toHaveLength(2);
    expect((n.entries[1][0] as CborUint).value).toBe(3n);
  });
  test('{1: 2,} trailing comma', () => {
    const n = parseCDN('{1: 2,}') as CborMap;
    expect(n.entries).toHaveLength(1);
  });
});

// ─── Tags ─────────────────────────────────────────────────────────────────────

describe('parseCDN — tags', () => {
  test('0("2013-03-21T20:04:00Z")', () => {
    const n = parseCDN('0("2013-03-21T20:04:00Z")') as CborTag;
    expect(n).toBeInstanceOf(CborTag);
    expect(n.tag).toBe(0n);
    expect((n.content as CborTextString).value).toBe('2013-03-21T20:04:00Z');
  });
  test('1(1363896240)', () => {
    const n = parseCDN('1(1363896240)') as CborTag;
    expect(n.tag).toBe(1n);
    expect((n.content as CborUint).value).toBe(1363896240n);
  });
  test("23(h'01020304')", () => {
    const n = parseCDN("23(h'01020304')") as CborTag;
    expect(n.tag).toBe(23n);
    expect((n.content as CborByteString).value).toEqual(
      new Uint8Array([1, 2, 3, 4])
    );
  });
  test('nested tag: 1([1, 2])', () => {
    const n = parseCDN('1([1, 2])') as CborTag;
    expect(n.tag).toBe(1n);
    expect(n.content).toBeInstanceOf(CborArray);
  });

  describe('number followed by an indefinite-length string', () => {
    test.each([
      ["[1 (_ 'a', 'b')]", "[1, (_ 'a', 'b')]"],
      ['[1\n(_ "a")]', '[1, (_ "a")]'],
      ['[1 /c/ (_ "a")]', '[1, (_ "a")]'],
      ['[1/c/(_ "a")]', '[1, (_ "a")]'],
      ['[1 # c\n(_ "a")]', '[1, (_ "a")]'],
      ['[-1 (_ "a")]', '[-1, (_ "a")]'],
      ['[1_1 (_ "a")]', '[1_1, (_ "a")]'],
      ['[0x10 (_ "a")]', '[16, (_ "a")]'],
      ['[0x10_1 (_ "a")]', '[16_1, (_ "a")]'],
      ['[18446744073709551616 (_ "a")]', '[18446744073709551616, (_ "a")]'],
      ['[-18446744073709551617 (_ "a")]', '[-18446744073709551617, (_ "a")]'],
      ['{1: 2 (_ "a"): 3}', '{1: 2, (_ "a"): 3}'],
      ['<<1 (_ "a")>>', '<<1, (_ "a")>>'],
    ])('%j equals %j', (spaced, separated) => {
      expect(parseCDN(spaced).toCBOR()).toEqual(parseCDN(separated).toCBOR());
    });

    test('in a sequence', () => {
      const items = [...CBOR.fromCDNSeq('1\n(_ "a")\n2')];
      expect(items.map((item) => item.toCDN())).toEqual(['1', '(_ "a")', '2']);
    });

    test('(_7 ...) with strict: false', () => {
      const n = parseCDN('[1 (_7 "a")]', { strict: false, silent: true });
      expect(n.toCDN()).toBe('[1,(_ "a")]');
    });

    test.each([
      '[1, (_ "a", "b"), -1, (_ h\'01\')]',
      '{1: 2, (_ "a"): 3, 4: 16_1, (_ "b"): 5}',
      '<<1, (_ "a")>>',
      '100([18446744073709551616, (_ "a")])',
    ])("the output of %j with commas: 'none' can be read", (text) => {
      const node = parseCDN(text);
      for (const indent of [undefined, 2]) {
        const output = node.toCDN({ commas: 'none', indent });
        expect(parseCDN(output).toCBOR()).toEqual(node.toCBOR());
      }
    });

    test('directly after the number it is still an error', () => {
      for (const strict of [true, false])
        expect(() => parseCDN('[1(_ "a")]', { strict })).toThrow(
          'unexpected token: "_"'
        );
    });

    test('other content after a space is a tag with strict: false', () => {
      const options = { strict: false, silent: true };
      for (const text of ['100 (2)', '100\n(2)', '100 /c/ (2)', '100 ( /c/ 2)'])
        expect(parseCDN(text, options).toCDN()).toBe('100(2)');
      expect(parseCDN('100 ((_ "a"))', options).toCDN()).toBe('100((_ "a"))');
      expect(parseCDN('[1 ( /c/ _ "a")]', options).toCDN()).toBe('[1,(_ "a")]');
    });

    test('comments around the paren are kept once', () => {
      const n = parseCDN('[1 /c/ ( /d/ _ "a")]', {
        preserveComments: true,
        strict: false,
        silent: true,
      });
      const output = n.toCDN({ indent: 2, preserveComments: true });
      expect(output.match(/\/c\//g)).toHaveLength(1);
      expect(output.match(/\/d\//g)).toHaveLength(1);
    });

    test('an unterminated comment after the paren is reported', () => {
      expect(() => parseCDN('[1 ( /c')).toThrow(/comment/);
    });
  });
});

// ─── Blank space around indicators and parentheses ───────────────────────────

describe('parseCDN — blank space that the grammar does not allow', () => {
  const cases: [text: string, offset: number, end: number, repaired: string][] =
    [
      // Before the `(` of a tag or simple()
      ['100 (2)', 4, 5, '100(2)'],
      ['100\n(2)', 4, 5, '100(2)'],
      ['100/c/(2)', 6, 7, '100(2)'],
      ['100_1 (2)', 6, 7, '100_1(2)'],
      ['simple (1)', 7, 8, 'simple(1)'],
      ['simple/c/(1)', 9, 10, 'simple(1)'],
      // Before the indicator of a number or a string
      ['1 _1', 2, 4, '1_1'],
      ['1/c/_1', 4, 6, '1_1'],
      ['-1 _1', 3, 5, '-1_1'],
      ['0x10 _1', 5, 7, '16_1'],
      ['1.5 _2', 4, 6, '1.5_2'],
      ['+1.5/c/_2', 7, 9, '1.5_2'],
      ['-1.5e1\n_3', 7, 9, '-15.0_3'],
      ['0x1.8p0 _2', 8, 10, '1.5_2'],
      ['NaN _2', 4, 6, 'NaN_2'],
      ['-Infinity _3', 10, 12, '-Infinity_3'],
      ['100 _1(2)', 4, 6, '100_1(2)'],
      ['"a" _1', 4, 6, '"a"_1'],
      ['"a" # c\n_1', 8, 10, '"a"_1'],
      ["'a' _1", 4, 6, "'a'_1"],
      ["h'01' _1", 6, 8, "h'01'_1"],
      ["b64'AA' _1", 8, 10, "b64'AA'_1"],
      ['`a` _1', 4, 6, '"a"_1'],
      ['"a" + "b" _1', 10, 12, '"ab"_1'],
      ['<<1>> _1', 6, 8, '<<1>>_1'],
      ["ip'1.2.3.4' _1", 12, 14, "ip'1.2.3.4'_1"],
      ['t1<<"a">> _1', 10, 12, 't1<<"a">>_1'],
      // Between an opening bracket and an indicator
      ['[ _ 1]', 2, 3, '[_ 1]'],
      ['[/c/_ 1]', 4, 5, '[_ 1]'],
      ['[ _1 1]', 2, 4, '[_1 1]'],
      ['[ _]', 2, 3, '[_ ]'],
      ['{ _ 1: 2}', 2, 3, '{_ 1:2}'],
      ['{\n_1 1: 2}', 2, 4, '{_1 1:2}'],
      ['( _ "a")', 2, 3, '(_ "a")'],
      ['( /c/ _ "a")', 6, 7, '(_ "a")'],
    ];
  test.each(cases)('%j', (text, offset, endOffset, repaired) => {
    const message = `whitespace and comments are not allowed before ${JSON.stringify(text.slice(offset, endOffset))}`;
    expectViolation(text, { message, offset, endOffset }, repaired);
  });

  // `specms` in the grammar
  test.each<[text: string, offset: number, end: number, repaired: string]>([
    ['[_"a"]', 2, 5, '[_ "a"]'],
    ['[_[1]]', 2, 3, '[_ [1]]'],
    ['[_1"a"]', 3, 6, '[_1 "a"]'],
    ['[_-1]', 2, 4, '[_ -1]'],
    ['{_"a": 1}', 2, 5, '{_ "a":1}'],
    ['{_1"a": 1}', 3, 6, '{_1 "a":1}'],
    ['(_"a")', 2, 5, '(_ "a")'],
  ])('missing after an indicator: %j', (text, offset, endOffset, repaired) => {
    const message = `${JSON.stringify(text.slice(1, offset))} must be followed by whitespace or a comment`;
    expectViolation(text, { message, offset, endOffset }, repaired);
  });

  function expectViolation(
    text: string,
    violation: { message: string; offset: number; endOffset: number },
    repaired: string
  ): void {
    let error: unknown;
    try {
      parseCDN(text, { silent: true });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CdnSyntaxError);
    expect(error).toMatchObject({
      offset: violation.offset,
      endOffset: violation.endOffset,
      message: expect.stringContaining(violation.message),
    });

    const warnings: ParseWarning[] = [];
    const node = parseCDN(text, {
      strict: false,
      onWarning: (warning) => warnings.push(warning),
    });
    expect(warnings).toEqual([expect.objectContaining(violation)]);
    expect(node.warnings).toEqual(warnings);
    expect(node.toCDN()).toBe(repaired);
    expect(parseCDN(repaired).toCBOR()).toEqual(node.toCBOR());
  }

  test.each(['[_', '[_1', '{_', '{_1', '(_', '[_}', '[_1,2]', '{_:1}', '[_+'])(
    'whitespace is not what %j lacks',
    (text) => {
      const end = /_1?/.exec(text)!;
      const offset = end.index + end[0].length;
      for (const strict of [true, false]) {
        const messages: string[] = [];
        const onWarning = ({ message }: ParseWarning) => messages.push(message);
        let error: unknown;
        try {
          parseCDN(text, { strict, onWarning });
        } catch (e) {
          error = e;
        }
        expect(error).toMatchObject({
          offset,
          message: expect.stringContaining('unexpected token'),
        });
        expect(messages).toEqual([]);
      }
    }
  );

  test('the indicator of a float is checked as without the space', () => {
    for (const [spaced, joined] of [
      ['1.1 _1', '1.1_1'],
      ['1.5 _0', '1.5_0'],
      ['1.5 _4', '1.5_4'],
      ['1.5 _7', '1.5_7'],
    ]) {
      const read = (text: string) => {
        const warnings: string[] = [];
        const node = parseCDN(text, {
          strict: false,
          onWarning: ({ message }) => warnings.push(message),
        });
        return { cbor: node.toCBOR(), cdn: node.toCDN(), warnings };
      };
      const expected = read(joined);
      expect(expected.warnings).toHaveLength(1);
      expect(read(spaced)).toEqual({
        ...expected,
        warnings: [
          expect.stringContaining('not allowed before'),
          ...expected.warnings,
        ],
      });
    }
  });

  test.each([
    // An indicator that is wrong for the type is reported where it is
    ['1.5\n_0', { line: 2, column: 1, offset: 4, endOffset: 6 }],
    ['1.5\n_4', { line: 2, column: 1, offset: 4, endOffset: 6 }],
    ['1.5\n_7', { line: 2, column: 1, offset: 4, endOffset: 6 }],
    ['NaN /c/\n _i', { line: 2, column: 2, offset: 9, endOffset: 11 }],
    ['1\n_7', { line: 2, column: 1, offset: 2, endOffset: 4 }],
    ['1.5_7', { line: 1, column: 1, offset: 0, endOffset: 5 }],
    // A value that doesn't fit is reported at the value
    ['1.1\n_1', { line: 1, column: 1, offset: 0, endOffset: 3 }],
    ['256\n_0', { line: 1, column: 1, offset: 0, endOffset: 3 }],
  ])('the position of the warning about the indicator in %j', (text, at) => {
    const warnings: ParseWarning[] = [];
    parseCDN(text, { strict: false, onWarning: (w) => warnings.push(w) });
    expect(warnings).toHaveLength(/\s/.test(text) ? 2 : 1);
    expect(warnings.at(-1)).toMatchObject(at);
  });

  test('items after a float with a spaced indicator are kept', () => {
    const options = { strict: false, silent: true };
    expect(parseCDN('[1.5 _2, NaN _2 3]', options).toCDN()).toBe(
      '[1.5_2,NaN_2,3]'
    );
    expect(
      [...CBOR.fromCDNSeq('1.5 _2 42', options)].map((item) => item.toCDN())
    ).toEqual(['1.5_2', '42']);
  });

  test('a wrong indicator of a float is reported before what follows', () => {
    expect(() => parseCDN('[1.5_7 _x]', { silent: true })).toThrow(
      'indefinite-length encoding (_7) is not valid'
    );
  });

  test('a second indicator is not read', () => {
    for (const text of ['[1.5_1 _2]', '[1_1 _2]'])
      expect(() => parseCDN(text, { strict: false })).toThrow(
        'unexpected token: "2"'
      );
  });

  test('each violation is reported', () => {
    const offsets: (number | undefined)[] = [];
    parseCDN('[ _1"a" _1, 100 _1 (2)]', {
      strict: false,
      onWarning: ({ offset }) => offsets.push(offset),
    });
    expect(offsets).toEqual([2, 4, 8, 16, 19]);
  });

  test.each([
    '100( 2 )',
    '100(/c/ 2 /d/)',
    'simple( 1 )',
    '[_]',
    '[_ ]',
    '[_1]',
    '[_/c/1]',
    '[_#c\n1]',
    '{_}',
    '{_1}',
    '{_/c/1: 2}',
    '(_/c/"a")',
    '[ 1 ]',
    '[1_1 , 2]',
    '"a"_1 /c/',
  ])('%j is allowed', (text) => {
    expect(() => parseCDN(text)).not.toThrow();
  });

  test('an item in a sequence', () => {
    expect(() => [...CBOR.fromCDNSeq('1, 100 (2)', { silent: true })]).toThrow(
      'not allowed before "("'
    );
    expect(() => [...CBOR.fromCDNSeq('1\n[ _ 2]', { silent: true })]).toThrow(
      'not allowed before "_"'
    );
  });

  test.each([
    ['52(["x"])', '52_0([_i "x"_i])'],
    ['52([[24]])', '52_0([_i [_i 24_0]])'],
    ["52([h'01'])", "52_0([_i h'01'_i])"],
    ["52(['ab'])", "52_0([_i 'ab'_i])"],
    ["52([/c/h'01'])", "52_0([_i/c/h'01'_i])"],
    ['52([])', '52_0([_i])'],
  ])('an indicator added to the source of %j', (text, expected) => {
    const output = CBOR.format(text, {
      preserveAppPrefix: true,
      encodingIndicators: 'always',
    });
    expect(output).toBe(expected);
    expect(() => parseCDN(output)).not.toThrow();
  });
});

// ─── Simple values ────────────────────────────────────────────────────────────

describe('parseCDN — simple values', () => {
  test('true', () => {
    const n = parseCDN('true') as CborSimple;
    expect(n).toBeInstanceOf(CborSimple);
    expect(n.value).toBe(21);
  });
  test('false', () => {
    const n = parseCDN('false') as CborSimple;
    expect(n).toBeInstanceOf(CborSimple);
    expect(n.value).toBe(20);
  });
  test('null', () => {
    const n = parseCDN('null') as CborSimple;
    expect(n).toBeInstanceOf(CborSimple);
    expect(n.value).toBe(22);
  });
  test('undefined', () => {
    const n = parseCDN('undefined') as CborSimple;
    expect(n).toBeInstanceOf(CborSimple);
    expect(n.value).toBe(23);
  });
  test('simple(16)', () => {
    const n = parseCDN('simple(16)') as CborSimple;
    expect(n).toBeInstanceOf(CborSimple);
    expect(n.value).toBe(16);
  });
  test('simple(255)', () => {
    expect((parseCDN('simple(255)') as CborSimple).value).toBe(255);
  });
  test.each(['256', '-1', '99999999999999999999'])(
    'simple(%s) is out of range, reported at the number',
    (n) => {
      expect(() => parseCDN(`[simple(${n})]`)).toThrow(
        expect.objectContaining({
          name: 'CdnSyntaxError',
          message: expect.stringContaining('out of range'),
          offset: 8,
          endOffset: 8 + n.length,
        })
      );
    }
  );

  test.each(['24', '31', '0x18'])('simple(%s) is reserved', (arg) => {
    const text = `[1, simple(${arg})]`;
    expect(() => parseCDN(text)).toThrow(
      expect.objectContaining({
        name: 'CdnSyntaxError',
        message: expect.stringContaining('is reserved'),
        offset: 11,
        endOffset: 11 + arg.length,
      })
    );
    // Kept, as `fromCBOR()` does with `strict: false`
    const warnings: ParseWarning[] = [];
    const node = parseCDN(text, {
      strict: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toMatchObject([{ offset: 11 }]);
    expect(toHex(node.toCBOR())).toBe(`8201f8${arg === '31' ? '1f' : '18'}`);
  });

  test.each([23, 32])('simple(%i) is not reserved', (n) => {
    const bytes = parseCDN(`simple(${n})`).toCBOR();
    expect((decodeCBOR(bytes) as CborSimple).value).toBe(n);
  });

  test.each<[text: string, offset: number, end: number, repaired: string]>([
    ['simple(5_1)', 7, 10, 'simple(5)'],
    ['simple(5_i)', 7, 10, 'simple(5)'],
    ['simple(42_0)', 7, 11, 'simple(42)'],
    ['simple(5_7)', 7, 10, 'simple(5)'],
    // Here the indicator is a token of its own
    ['simple(0x5_1)', 10, 12, 'simple(0x5)'],
    ['simple(5 _1)', 9, 11, 'simple(5)'],
  ])('no indicator in %s', (text, offset, endOffset, repaired) => {
    const violation = {
      message: expect.stringContaining('is not allowed inside simple()'),
      offset,
      endOffset,
    };
    expect(() => parseCDN(text)).toThrow(expect.objectContaining(violation));
    const warnings: ParseWarning[] = [];
    const node = parseCDN(text, {
      strict: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toMatchObject([violation]);
    // What is written has to be valid, also with the spelling kept
    expect(node.toCDN({ preserveNumberFormat: true })).toBe(repaired);
  });

  test.each([
    ['same<<simple(5_1)>>', 'simple(5)'],
    ['same<<simple(0x5_1)>>', 'simple(0x5)'],
    ['52([simple(5_1)])', '52([simple(5)])'],
  ])('the ignored indicator is not in the source kept of %s', (text, cdn) => {
    const node = parseCDN(text, {
      strict: false,
      silent: true,
      extensions: [same],
    });
    expect(node.toCDN({ preserveAll: true })).toBe(cdn);
  });
});

// ─── Whitespace tolerance ─────────────────────────────────────────────────────

describe('parseCDN — whitespace', () => {
  test('whitespace around brackets', () => {
    const n = parseCDN('  [  1 ,  2  ]  ') as CborArray;
    expect(n.items).toHaveLength(2);
  });
  test('newlines inside map', () => {
    const n = parseCDN('{\n  "a": 1,\n  "b": 2\n}') as CborMap;
    expect(n.entries).toHaveLength(2);
  });
});

// ─── Offset / trailing input ─────────────────────────────────────────────────

describe('parseCDN — offset and trailing input', () => {
  test('allowTrailing parses one item and reports source offsets', () => {
    const first = parseCDN('1 2', { allowTrailing: true }) as CborUint;
    expect(first.value).toBe(1n);
    expect(first.start).toBe(0);
    expect(first.end).toBe(1);

    const second = parseCDN('1 2', {
      offset: first.end,
      allowTrailing: true,
    }) as CborUint;
    expect(second.value).toBe(2n);
    expect(second.start).toBe(2);
    expect(second.end).toBe(3);
  });

  test('offset starts parsing from the requested character position', () => {
    const n = parseCDN('1  2', { offset: 1 }) as CborUint;
    expect(n.value).toBe(2n);
    expect(n.start).toBe(3);
    expect(n.end).toBe(4);
  });

  test('trailing tokens still throw unless allowTrailing is true', () => {
    expect(() => parseCDN('1 2', { offset: 0 })).toThrow(SyntaxError);
  });

  test('last sequence item can omit allowTrailing to catch unexpected data', () => {
    const first = parseCDN('1 2 3', { allowTrailing: true }) as CborUint;
    const last = parseCDN('1 2', { offset: first.end }) as CborUint;
    expect(last.value).toBe(2n);
    expect(last.end).toBe(3);

    expect(() => parseCDN('1 2 3', { offset: first.end })).toThrow(SyntaxError);
  });

  test('offset at end of input is EOF, while offset beyond input is out of range', () => {
    expect(() => parseCDN('1', { offset: 1 })).toThrow(SyntaxError);
    expect(() => parseCDN('1', { offset: 2 })).toThrow(RangeError);
  });
});

// ─── Trailing tokens — strict: false ─────────────────────────────────────────

describe('parseCDN — trailing tokens with strict: false', () => {
  test('{}, emits warning and returns the map', () => {
    const warnings: ParseWarning[] = [];
    const node = parseCDN('{},', {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborMap;
    expect(node).toBeInstanceOf(CborMap);
    expect(node.entries).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/unexpected token after value/);
    expect(node.warnings).toHaveLength(1);
    expect(node.warnings![0]!.message).toMatch(/unexpected token after value/);
  });

  test('{}, in strict mode (default) still throws', () => {
    expect(() => parseCDN('{},', { strict: true })).toThrow(SyntaxError);
    expect(() => parseCDN('{},', {})).toThrow(SyntaxError);
  });

  test('{}, "unterminated throws even with strict: false', () => {
    expect(() => parseCDN('{}, "unterminated', { strict: false })).toThrow(
      SyntaxError
    );
  });

  test('{}, 1 emits warning and ignores the trailing integer', () => {
    const warnings: ParseWarning[] = [];
    const node = parseCDN('{}, 1', {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborMap;
    expect(node).toBeInstanceOf(CborMap);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/unexpected token after value/);
  });
});

// ─── Error cases ──────────────────────────────────────────────────────────────

describe('parseCDN — errors', () => {
  test('empty input throws', () => {
    expect(() => parseCDN('')).toThrow(SyntaxError);
  });
  test('trailing garbage throws', () => {
    expect(() => parseCDN('1 2')).toThrow(SyntaxError);
  });
  test('unclosed array throws', () => {
    expect(() => parseCDN('[1, 2')).toThrow(SyntaxError);
  });
  test('unclosed map throws', () => {
    expect(() => parseCDN('{1: 2')).toThrow(SyntaxError);
  });
  test('invalid token throws', () => {
    expect(() => parseCDN('@')).toThrow(SyntaxError);
  });
  test('missing colon in map', () => {
    expect(() => parseCDN('{1 2}')).toThrow(SyntaxError);
  });
  test('negative tag number throws', () => {
    expect(() => parseCDN('-1(42)')).toThrow(SyntaxError);
  });
  test('h"abcd" → SyntaxError (double quotes not valid for byte prefix)', () => {
    expect(() => parseCDN('h"abcd"')).toThrow(SyntaxError);
  });
  test('b64"AQID" → SyntaxError', () => {
    expect(() => parseCDN('b64"AQID"')).toThrow(SyntaxError);
  });
  test('IP"192.0.2.42" → SyntaxError', () => {
    expect(() => parseCDN('IP"192.0.2.42"')).toThrow(SyntaxError);
  });
  test('dt"2013-03-21T20:04:00Z" → SyntaxError', () => {
    expect(() => parseCDN('dt"2013-03-21T20:04:00Z"')).toThrow(SyntaxError);
  });

  // ── #1: invalid escape sequences ────────────────────────────────────────
  test('\\q is not a valid escape sequence → SyntaxError', () => {
    expect(() => parseCDN('"\\q"')).toThrow(SyntaxError);
  });
  test('\\/ is valid in double-quoted strings', () => {
    expect((parseCDN('"\\/url"') as CborTextString).value).toBe('/url');
  });
  test('\\/ is invalid in single-quoted strings (§6.1)', () => {
    expect(() => parseCDN("'\\/url'")).toThrow(SyntaxError);
  });
  test('\\\\ (backslash) is valid in double-quoted strings', () => {
    expect((parseCDN('"a\\\\b"') as CborTextString).value).toBe('a\\b');
  });
  test('\\\\ (backslash) is valid in single-quoted strings (§6.1 escapable1)', () => {
    const v = parseCDN("'a\\\\b'") as CborByteString;
    expect(v).toBeInstanceOf(CborByteString);
    expect(new TextDecoder().decode(v.value)).toBe('a\\b');
  });
  test('\\u005C (U+005C) in single-quoted strings is a SyntaxError in strict mode', () => {
    expect(() => parseCDN("'a\\u005Cb'")).toThrow(SyntaxError);
  });
  test('\\u005C (U+005C) in single-quoted strings emits a warning in lenient mode', () => {
    const warnings: string[] = [];
    const v = parseCDN("'a\\u005Cb'", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    expect(v).toBeInstanceOf(CborByteString);
    expect(new TextDecoder().decode(v.value)).toBe('a\\b');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/\\u.*005C.*single-quoted/i);
  });
  test('\\u{5C} (U+005C) in single-quoted strings emits a warning in lenient mode', () => {
    const warnings: string[] = [];
    const v = parseCDN("'a\\u{5C}b'", {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    }) as CborByteString;
    expect(v).toBeInstanceOf(CborByteString);
    expect(new TextDecoder().decode(v.value)).toBe('a\\b');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/\\u.*005C.*single-quoted/i);
  });

  // ── #2: unescaped C0 control characters ─────────────────────────────────
  test('unescaped NUL (U+0000) in string → SyntaxError', () => {
    expect(() => parseCDN('"a\x00b"')).toThrow(SyntaxError);
  });
  test('unescaped TAB (U+0009) in string → SyntaxError', () => {
    expect(() => parseCDN('"a\x09b"')).toThrow(SyntaxError);
  });
  test('unescaped DEL (U+007F) in string → SyntaxError', () => {
    expect(() => parseCDN('"a\x7fb"')).toThrow(SyntaxError);
  });
  test('literal LF inside string is allowed', () => {
    // LF is explicitly permitted per spec
    expect((parseCDN('"a\nb"') as CborTextString).value).toBe('a\nb');
  });

  // ── #3: \\u printable ASCII in single-quoted strings ────────────────────
  test("\\u0041 ('A') in single-quoted string → SyntaxError", () => {
    expect(() => parseCDN("'\\u0041'")).toThrow(SyntaxError);
  });
  test('\\u0020 (space) in single-quoted string → SyntaxError', () => {
    expect(() => parseCDN("'\\u0020'")).toThrow(SyntaxError);
  });
  test("\\u007E ('~') in single-quoted string → SyntaxError", () => {
    expect(() => parseCDN("'\\u007e'")).toThrow(SyntaxError);
  });
  test("\\u00fc ('ü') in single-quoted string is allowed (non-printable-ASCII)", () => {
    // U+00FC is not in U+0020–U+007E, so it is valid
    const n = parseCDN("'\\u00fc'") as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new TextEncoder().encode('ü'));
  });
  test('\\u0041 in double-quoted string is allowed', () => {
    expect((parseCDN('"\\u0041"') as CborTextString).value).toBe('A');
  });

  // ── #4: non-standard JS escape sequences (strict: false) ────────────────
  describe('non-standard JS escape sequences (strict: false)', () => {
    const opts = { strict: false as const, silent: true };

    test('\\0 → U+0000, warns, strict: true throws', () => {
      expect(() => parseCDN('"\\0"')).toThrow(SyntaxError);
      const warnings: ParseWarning[] = [];
      const r = parseCDN('"\\0"', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }) as CborTextString;
      expect(r.value).toBe('\0');
      expect(warnings[0].message).toMatch(/\\0.*non-standard/);
      expect(r.warnings).toHaveLength(1);
    });

    test('\\v → U+000B (vertical tab), warns', () => {
      expect(() => parseCDN('"\\v"')).toThrow(SyntaxError);
      const r = parseCDN('"\\v"', opts) as CborTextString;
      expect(r.value).toBe('\v');
      expect(r.warnings?.[0]?.message).toMatch(/\\v.*non-standard/);
    });

    test('\\xHH → hex character, warns', () => {
      expect(() => parseCDN('"\\x41"')).toThrow(SyntaxError);
      const r = parseCDN('"\\x41"', opts) as CborTextString;
      expect(r.value).toBe('A');
      expect(r.warnings?.[0]?.message).toMatch(/\\x41.*non-standard/);
    });

    test('\\x in single-quoted string → byte', () => {
      expect(() => parseCDN("'\\x41'")).toThrow(SyntaxError);
      // \x41 = 'A' (ASCII), UTF-8 encoding is the same single byte 0x41
      const r = parseCDN("'\\x41'", opts) as CborByteString;
      expect(r).toBeInstanceOf(CborByteString);
      expect(r.value[0]).toBe(0x41);
    });

    test('identity escape \\a → "a", warns', () => {
      expect(() => parseCDN('"\\a"')).toThrow(SyntaxError);
      const r = parseCDN('"\\a"', opts) as CborTextString;
      expect(r.value).toBe('a');
      expect(r.warnings?.[0]?.message).toMatch(/unknown escape/);
    });

    test("cross-quote \\' in double-quoted string, warns", () => {
      expect(() => parseCDN('"\\\'"')).toThrow(SyntaxError);
      const r = parseCDN('"\\\'"', opts) as CborTextString;
      expect(r.value).toBe("'");
      expect(r.warnings?.[0]?.message).toMatch(/non-standard/);
    });

    test('cross-quote \\" in single-quoted string, warns', () => {
      expect(() => parseCDN("'\\\"'")).toThrow(SyntaxError);
      const r = parseCDN("'\\\"'", opts) as CborByteString;
      expect(r).toBeInstanceOf(CborByteString);
      expect(new TextDecoder().decode(r.value)).toBe('"');
      expect(r.warnings?.[0]?.message).toMatch(/non-standard/);
    });

    test('warning is attached to the string node, not a sibling', () => {
      const r = parseCDN('[1, "\\v"]', opts) as CborArray;
      expect(r.items[0].warnings).toBeUndefined();
      expect(r.items[1].warnings).toHaveLength(1);
    });

    test('warning is attached to the first string, not its container', () => {
      const array = parseCDN('["\\v" "a"]', opts) as CborArray;
      expect(array.warnings).toBeUndefined();
      expect(array.items[0].warnings).toHaveLength(1);
      const map = parseCDN('{"\\v": 1}', opts) as CborMap;
      expect(map.warnings).toBeUndefined();
      expect(map.entries[0][0].warnings).toHaveLength(1);
    });

    test('warning of a string that is an error itself', () => {
      const warnings: ParseWarning[] = [];
      expect(() =>
        parseCDN('{"a" + ip\'\\q\'}', {
          strict: false,
          onWarning: (w) => warnings.push(w),
        })
      ).toThrow(/expected string or byte string/);
      expect(warnings).toMatchObject([{ offset: 10 }]);
    });

    test('multiple escapes produce multiple warnings', () => {
      const warnings: ParseWarning[] = [];
      const r = parseCDN('"\\v\\0"', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }) as CborTextString;
      expect(r.value).toBe('\v\0');
      expect(warnings).toHaveLength(2);
      expect(r.warnings).toHaveLength(2);
    });

    test('onWarning is called before throw in strict: true', () => {
      const warnings: ParseWarning[] = [];
      expect(() =>
        parseCDN('"\\v"', { onWarning: (w) => warnings.push(w) })
      ).toThrow(SyntaxError);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/\\v.*non-standard/);
    });

    test('line continuation \\<LF> adds nothing, warns', () => {
      expect(() => parseCDN('"a\\\nb"')).toThrow(SyntaxError);
      const r = parseCDN('"a\\\nb"', opts) as CborTextString;
      expect(r.value).toBe('ab');
      expect(r.warnings?.[0]?.message).toMatch(/line continuation/);
    });

    test('line continuation \\<CRLF> adds nothing, warns', () => {
      const r = parseCDN('"a\\\r\nb"', opts) as CborTextString;
      expect(r.value).toBe('ab');
      expect(r.warnings?.[0]?.message).toMatch(/line continuation/);
    });

    test('warning position points to the backslash, not the escape char', () => {
      // "  \v" — the backslash is at offset 3, column 4 (1-based), \v at column 5
      const warnings: ParseWarning[] = [];
      parseCDN('"  \\v"', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(warnings[0].offset).toBe(3);
      expect(warnings[0].column).toBe(4);
    });
  });
});

describe('parseCDN — position of errors', () => {
  class CustomError extends SyntaxError {}
  const throws = (error: unknown) => ({
    appStringPrefixes: ['bad'],
    tagNumbers: [123n],
    parseAppString() {
      throw error;
    },
    parseAppSequence() {
      throw error;
    },
    parseTag() {
      throw error;
    },
  });

  test.each([
    ["ip'x'", 0, 5],
    ["ip<<'x'>>", 0, 4],
    ["float'zz'", 0, 9],
    ["ip<<h'ff'>>", 0, 4],
    ["IP<<h'ff'>>", 0, 4],
    ["dt<<h'ff'>>", 0, 4],
    ["DT<<h'ff'>>", 0, 4],
    ["cri<<h'ff'>>", 0, 5],
    ["CRI<<h'ff'>>", 0, 5],
    ["24(h'ff')", 0, 2],
    ["float''_1", 0, 7],
    // Was 1.0, without the last byte
    ["float'3ff0000000000000ff'_1", 0, 25],
    ['(_ 1)', 3, 4],
    ["(_ h'01', 'a', \"b\", 1)", 15, 18],
    ['(_ "a", 1, h\'01\')', 8, 9],
    ['(_ )', 0, 1],
  ])('%s', (text, start, end) => {
    expect(() => parseCDN(`[1,\n ${text}]`)).toThrow(
      expect.objectContaining({
        name: 'CdnSyntaxError',
        offset: 5 + start,
        endOffset: 5 + end,
        line: 2,
        column: 2 + start,
      })
    );
  });

  test.each(["bad'x'", 'bad<<1>>', '123(1)'])(
    'an error thrown by an extension: %s',
    (item) => {
      const parse = (error: unknown) => {
        try {
          parseCDN(`[1, ${item}]`, { extensions: [throws(error)] });
        } catch (e) {
          return e;
        }
      };
      const plain = new SyntaxError('no');
      const thrown = parse(plain) as CdnSyntaxError;
      expect(thrown).toBeInstanceOf(CdnSyntaxError);
      expect(thrown.message).toBe('EDN parse error at line 1, column 5: no');
      expect(thrown.offset).toBe(4);
      expect(thrown.cause).toBe(plain);
      // These may be what the caller looks for
      for (const error of [new CustomError('no'), new TypeError('no'), 'no'])
        expect(parse(error)).toBe(error);
    }
  );

  test('an extension for tag 24 is not the built-in one', () => {
    const error = new Error('no');
    expect(() =>
      parseCDN("24(h'ff')", {
        extensions: [{ ...throws(error), tagNumbers: [24n] }],
      })
    ).toThrow(error);
  });

  test('strict: false still warns with the message of the extension', () => {
    const warnings: ParseWarning[] = [];
    parseCDN("[1, bad'x']", {
      strict: false,
      extensions: [throws(new SyntaxError('no'))],
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toMatchObject([{ message: 'no', offset: 4 }]);
  });
});

// ─── Options for the content of tag 24 ────────────────────────────────────────

describe("parseCDN — options apply to the bytes in 24(h'...')", () => {
  const invalid: [string, string][] = [
    ["24(h'ff')", 'unexpected break'],
    ["24(h'')", 'unexpected end'],
    ["24(h'0101')", 'trailing'],
    ["24_1(h'0101')", 'trailing'],
    ["24(h'61ff')", 'invalid UTF-8'],
  ];

  test.each(invalid)(
    'strict: false keeps the bytes of %s and warns once',
    (item, message) => {
      const warnings: ParseWarning[] = [];
      const node = parseCDN(`[1,\n ${item}, 2]`, {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }) as CborArray;
      expect(node.toCDN({ preserveByteString: true })).toBe(`[1,${item},2]`);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        message: expect.stringContaining(message),
        offset: 5,
        line: 2,
        column: 2,
      });
      expect(node.items[1].warnings).toEqual(warnings);
    }
  );

  test('strict: false still decodes what loses nothing', () => {
    const options = { strict: false, silent: true };
    expect(parseCDN("24(h'd818420102')", options).toCDN()).toBe(
      "24(<<24(h'0102')>>)"
    );
    expect(parseCDN("24(h'a201010102')", options).toCDN()).toBe(
      '24(<<{1:1,1:2}>>)'
    );
    expect(parseCDN("24(h'd81841ff')", options).toCDN()).toBe(
      "24(<<24(h'ff')>>)"
    );
  });

  // U+FFFD takes three bytes, so what is decoded is longer than the content:
  // 26 bytes don't fit in _i, and 257 bytes don't fit in _0
  test.each([
    `24(h'68${'ff'.repeat(8)}'_i)`,
    `24(h'7855${'ff'.repeat(85)}'_0)`,
  ])(
    'invalid UTF-8 that is too long for the encoding width when replaced: %s',
    (item) => {
      expect(parseCDN(item, { strict: false, silent: true }).toCDN()).toBe(
        item
      );
      expect(() => parseCDN(item, { silent: true })).toThrow(CdnSyntaxError);
    }
  );

  test.each(["24(h'ff')", "24(h'68ffffffffffffffff'_i)"])(
    'the rest of a sequence is read with strict: false: %s',
    (item) => {
      const items = CBOR.fromCDNSeq(`1 ${item} 2`, {
        strict: false,
        silent: true,
      });
      expect([...items].map((n) => n.toCDN())).toEqual(['1', item, '2']);
    }
  );

  test('an error thrown by an extension is not taken for invalid bytes', () => {
    class CustomError extends Error {}
    for (const strict of [true, false])
      for (const error of [
        new TypeError('mine'),
        new Error('mine'),
        new CustomError('mine'),
        'mine',
      ]) {
        const extension = {
          tagNumbers: [100n],
          parseTag: (tag: bigint) => {
            if (tag === 100n) throw error;
            return undefined;
          },
        };
        const options = { extensions: [extension], strict, silent: true };
        for (const item of ['100(0)', "24(h'd86400')", "24(h'd81843d86400')"]) {
          let thrown: unknown;
          try {
            parseCDN(item, options);
          } catch (e) {
            thrown = e;
          }
          expect(thrown).toBe(error);
        }
      }
  });

  test('nothing is printed with silent or onWarning', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [item] of invalid)
        for (const strict of [true, false])
          for (const options of [{ silent: true }, { onWarning: () => {} }]) {
            const parse = () => parseCDN(item, { strict, ...options });
            if (strict) expect(parse).toThrow(CdnSyntaxError);
            else parse();
          }
      expect(spy).not.toHaveBeenCalled();

      parseCDN("24(h'0101')", { strict: false });
      expect(spy.mock.calls).toEqual([
        [expect.stringMatching(/^CDN strict violation at line 1, column 1: /)],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('an extension that decodes CBOR itself fails as it does outside of tag 24', () => {
    const extension: CborExtension = {
      tagNumbers: [100n],
      parseTag: (tag, value, options) =>
        tag === 100n
          ? CBOR.fromCBOR((value as CborByteString).value, options)
          : undefined,
    };
    for (const strict of [true, false]) {
      const options = { extensions: [extension], strict, silent: true };
      for (const item of [
        "100(h'ff')",
        "24(h'd86441ff')",
        "24(h'd81844d86441ff')",
      ]) {
        const parse = () => parseCDN(item, options);
        expect(parse).toThrow('CBOR decode error: unexpected break code');
        expect(parse).not.toThrow(CdnSyntaxError);
      }
      expect(parseCDN("24(h'd8644101')", options).toCDN()).toBe('24(<<1>>)');
    }
  });

  test('invalid bytes in nested tags 24 have a position', () => {
    expect(() => parseCDN("24(h'd81843d81841ff')", { silent: true })).toThrow(
      CdnSyntaxError
    );
  });

  test('an error thrown by onWarning is not changed', () => {
    const error = new Error('mine');
    for (const strict of [true, false])
      expect(() =>
        parseCDN("24(h'0101')", {
          strict,
          onWarning: () => {
            throw error;
          },
        })
      ).toThrow(error);
  });

  test('the enabled extensions are used', () => {
    expect(parseCDN("24(h'c100')").toCDN()).toBe(
      "24(<<DT'1970-01-01T00:00:00Z'>>)"
    );
    expect(parseCDN("24(h'c100')", { builtinExtensions: false }).toCDN()).toBe(
      '24(<<1(0)>>)'
    );
    const custom = {
      tagNumbers: [100n],
      parseTag: (tag: bigint) =>
        tag === 100n ? new CborTextString('custom') : undefined,
    };
    expect(parseCDN("24(h'd86400')", { extensions: [custom] }).toCDN()).toBe(
      '24(<<"custom">>)'
    );
  });
});

// ─── Encoding indicators ──────────────────────────────────────────────────────

describe('parseCDN — encoding indicators on integers', () => {
  test('1_0 → CborUint(1n, encodingWidth=0)', () => {
    const n = parseCDN('1_0') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(1n);
    expect(n.encodingWidth).toBe(0);
  });
  test('1_1 → CborUint(1n, encodingWidth=1) — NOT a float', () => {
    const n = parseCDN('1_1') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(1n);
    expect(n.encodingWidth).toBe(1);
  });
  test('1_2 → CborUint(1n, encodingWidth=2)', () => {
    const n = parseCDN('1_2') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.encodingWidth).toBe(2);
  });
  test('1_3 → CborUint(1n, encodingWidth=3)', () => {
    const n = parseCDN('1_3') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.encodingWidth).toBe(3);
  });
  test('-1_1 → CborNint(-1n, encodingWidth=1)', () => {
    const n = parseCDN('-1_1') as CborNint;
    expect(n).toBeInstanceOf(CborNint);
    expect(n.value).toBe(-1n);
    expect(n.encodingWidth).toBe(1);
  });
  test('0_0 → CborUint(0n, encodingWidth=0)', () => {
    const n = parseCDN('0_0') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(0n);
    expect(n.encodingWidth).toBe(0);
  });
  test('0xff_1 → CborUint(255n, encodingWidth=1)', () => {
    const n = parseCDN('0xff_1') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(255n);
    expect(n.encodingWidth).toBe(1);
  });

  test.each([
    '18446744073709551616_3',
    '18446744073709551616_i',
    '0x10000000000000000_1',
    '-18446744073709551617_0',
  ])('no indicator fits a bignum: %s', (text) => {
    expect(() => parseCDN(text)).toThrow(/does not fit in encoding indicator/);
    const warnings: ParseWarning[] = [];
    const node = parseCDN(text, {
      strict: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toMatchObject([{ offset: 0 }]);
    expect(node.toCDN()).toBe(parseCDN(text.slice(0, -2)).toCDN());
  });

  test('the largest integers that are not bignums keep _3', () => {
    for (const text of ['18446744073709551615_3', '-18446744073709551616_3'])
      expect(parseCDN(text).toCDN()).toBe(text);
  });
});

describe('parseCDN — encoding indicators on tags', () => {
  test('5_1(42) → CborTag(5n, CborUint(42n), encodingWidth=1)', () => {
    const n = parseCDN('5_1(42)') as CborTag;
    expect(n).toBeInstanceOf(CborTag);
    expect(n.tag).toBe(5n);
    expect(n.encodingWidth).toBe(1);
    expect((n.content as CborUint).value).toBe(42n);
  });

  test('1_1(4711) → encodingWidth=1 preserved through DT extension parseTag', () => {
    // Bug: encodingWidth was discarded when ext.parseTag() returned a result.
    // Expected CBOR: D9 00 01 (tag 1, 2-byte) 19 12 67 (uint 4711, 2-byte).
    const n = parseCDN('1_1(4711)') as CborTag;
    expect(n).toBeInstanceOf(CborTag);
    expect(n.encodingWidth).toBe(1);
    expect(toHex(n.toCBOR())).toBe('d90001191267');
  });
});

describe('parseCDN — encoding indicators on app-strings (generic post-processing)', () => {
  test("dt'1970-01-01T00:01:00Z'_1 → CborEpochDtExtUint with encodingWidth=1", () => {
    // 60 seconds fits in _1 (max 65535); 0x19003C = 1-byte-uint 60
    const n = parseCDN("dt'1970-01-01T00:01:00Z'_1", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborEpochDtExtUint);
    expect((n as CborUint).encodingWidth).toBe(1);
    expect(toHex(n.toCBOR())).toBe('19003c');
  });

  test("dt'1970-01-02T00:00:00Z'_2 → CborEpochDtExtUint with encodingWidth=2", () => {
    // 86400 seconds; 0x1A00015180 = 4-byte-uint 86400
    const n = parseCDN("dt'1970-01-02T00:00:00Z'_2", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborEpochDtExtUint);
    expect((n as CborUint).encodingWidth).toBe(2);
    expect(toHex(n.toCBOR())).toBe('1a00015180');
  });

  test("dt'1969-12-31T23:59:00Z'_1 → CborEpochDtExtNint with encodingWidth=1", () => {
    // -60 seconds → CBOR argument 59; 0x39003B = 1-byte-nint argument 59
    const n = parseCDN("dt'1969-12-31T23:59:00Z'_1", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborEpochDtExtNint);
    expect((n as CborNint).encodingWidth).toBe(1);
    expect(toHex(n.toCBOR())).toBe('39003b');
  });

  test("dt'1970-01-02T00:00:01.5Z'_2 → CborEpochDtExtFloat with precision='single'", () => {
    // 86401.5 s is exactly representable as float32
    const n = parseCDN("dt'1970-01-02T00:00:01.5Z'_2", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborEpochDtExtFloat);
    expect((n as CborFloat).precision).toBe('single');
    expect(toHex(n.toCBOR()).startsWith('fa')).toBe(true);
  });

  test("dt'1970-01-01T00:01:00Z'_1 toCDN() round-trips EI", () => {
    const n = parseCDN("dt'1970-01-01T00:01:00Z'_1", { extensions: [dt] });
    const cdn = toCDN(n);
    expect(cdn).toBe("dt'1970-01-01T00:01:00Z'_1");
    const n2 = parseCDN(cdn, { extensions: [dt] });
    expect(toHex(n2.toCBOR())).toBe('19003c');
  });

  test("dt'1969-12-31T23:59:00Z'_1 toCDN() round-trips EI (nint)", () => {
    const n = parseCDN("dt'1969-12-31T23:59:00Z'_1", { extensions: [dt] });
    expect(toCDN(n)).toBe("dt'1969-12-31T23:59:00Z'_1");
  });

  test("dt'1970-01-02T00:00:01.5Z'_2 toCDN() drops canonical EI in auto mode (float, date normalized)", () => {
    // epochToRfc3339 normalises .5Z → .500Z.
    // 86401.5 fits exactly in single-precision (canonical), so 'auto' drops _2.
    const n = parseCDN("dt'1970-01-02T00:00:01.5Z'_2", { extensions: [dt] });
    expect(toCDN(n)).toBe("dt'1970-01-02T00:00:01.500Z'");
    expect(toCDN(n, { encodingIndicators: 'always' })).toBe(
      "dt'1970-01-02T00:00:01.500Z'_2"
    );
    expect(toCDN(n, { encodingIndicators: 'never' })).toBe(
      "dt'1970-01-02T00:00:01.500Z'"
    );
  });

  test('dt float with non-canonical EI round-trips in auto mode', () => {
    // 1.5 fits in half-precision; _2 (single) is non-canonical → preserved in auto.
    const n = parseCDN("dt'1970-01-01T00:00:01.5Z'_2", { extensions: [dt] });
    const cdn = toCDN(n);
    expect(cdn).toBe("dt'1970-01-01T00:00:01.500Z'_2");
    const n2 = parseCDN(cdn, { extensions: [dt] });
    expect(toHex(n2.toCBOR())).toBe(toHex(n.toCBOR()));
  });

  test("DT'2027-01-01T00:00:00Z'_3 → encodingWidth=3 on tag, inner uint canonical, toCDN round-trips", () => {
    // Per §4.1, _3 applies to the tag number (tag 1), not to the inner content.
    const n = parseCDN("DT'2027-01-01T00:00:00Z'_3", { extensions: [dt] });
    // The tag itself should carry encodingWidth=3; inner uint is canonical.
    expect((n as CborTag).encodingWidth).toBe(3);
    expect(((n as CborTag).content as CborUint).encodingWidth).toBeUndefined();
    // CBOR: DB 00 00 00 00 00 00 00 01 (tag 1, 8-byte) + canonical uint
    expect(toHex(n.toCBOR()).startsWith('db0000000000000001')).toBe(true);
    // toCDN() should include the _3 suffix.
    expect(toCDN(n)).toBe("DT'2027-01-01T00:00:00Z'_3");
  });

  test('dt uint _1 overflow → throws (strict mode)', () => {
    // 1781395200 does not fit in _1 (max 65535)
    expect(() =>
      parseCDN("dt'2026-06-14T00:00:00Z'_1", { extensions: [dt] })
    ).toThrow(/does not fit/);
  });

  test('dt float lossy _2 → throws (strict mode)', () => {
    // 1781395200.5 cannot be exactly represented as float32
    expect(() =>
      parseCDN("dt'2026-06-14T00:00:00.5Z'_2", { extensions: [dt] })
    ).toThrow(/cannot be exactly represented/);
  });
});

describe('parseCDN — encoding indicators on app-sequences', () => {
  test("dt<<'1970-01-01T00:01:00Z'>>_1 → CborEpochDtExtUint with encodingWidth=1", () => {
    // 60 s fits in _1 (max 65535); 19 003c = 2-byte uint
    const n = parseCDN("dt<<'1970-01-01T00:01:00Z'>>_1", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborEpochDtExtUint);
    expect((n as CborUint).encodingWidth).toBe(1);
    expect(toHex(n.toCBOR())).toBe('19003c');
  });

  test("dt<<'1970-01-01T00:01:00Z'>>_1 toCDN auto round-trips EI", () => {
    const n = parseCDN("dt<<'1970-01-01T00:01:00Z'>>_1", { extensions: [dt] });
    expect(n.toCDN({ appPrefix: true })).toBe("dt'1970-01-01T00:01:00Z'_1");
  });

  test("DT<<'2026-06-14T00:00:00Z'>>_3 → encodingWidth=3 on tag per §4.1", () => {
    // Per §4.1 the EI applies to the tag number (tag 1 with 8-byte header).
    const n = parseCDN("DT<<'2026-06-14T00:00:00Z'>>_3", { extensions: [dt] });
    expect(n).toBeInstanceOf(CborTag);
    expect((n as CborTag).encodingWidth).toBe(3);
    // DB 0000000000000001 = tag 1 with 8-byte width; inner uint is canonical
    expect(toHex(n.toCBOR()).startsWith('db0000000000000001')).toBe(true);
  });

  test("DT<<'2026-06-14T00:00:00Z'>>_3 toCDN auto round-trips EI", () => {
    const n = parseCDN("DT<<'2026-06-14T00:00:00Z'>>_3", { extensions: [dt] });
    expect(n.toCDN({ appPrefix: true })).toBe("DT'2026-06-14T00:00:00Z'_3");
  });

  test("IP<<'192.0.2.1'>>_3 → encodingWidth=3 on tag per §4.1", () => {
    // Tag 52 (IPv4) with 8-byte header; content = 4-byte IPv4 address bytes
    const n = parseCDN("IP<<'192.0.2.1'>>_3", { extensions: [ip] });
    expect(n).toBeInstanceOf(CborTag);
    expect((n as CborTag).encodingWidth).toBe(3);
    // DB 0000000000000034 (tag 52, 8-byte) + 44 c0000201 (IPv4 byte string)
    expect(toHex(n.toCBOR())).toBe('db000000000000003444c0000201');
  });

  test("IP<<'192.0.2.1'>>_3 toCDN auto round-trips EI", () => {
    const n = parseCDN("IP<<'192.0.2.1'>>_3", { extensions: [ip] });
    expect(n.toCDN({ appPrefix: true })).toBe("IP'192.0.2.1'_3");
  });

  test('user extension: myext<<42>>_2 → CborUint with encodingWidth=2', () => {
    // parseAppSequence returns the first item (CborUint 42); _2 sets encodingWidth=2
    const n = parseCDN('myext<<42>>_2', {
      extensions: [
        {
          appStringPrefixes: ['myext'],
          parseAppString: (_p, s) => new CborTextString(s),
          parseAppSequence: (_p, items) => items[0]!,
        },
      ],
    });
    expect(n).toBeInstanceOf(CborUint);
    expect((n as CborUint).encodingWidth).toBe(2);
    expect(toHex(n.toCBOR())).toBe('1a0000002a'); // 4-byte uint 42
  });

  test("dt<<'2026-06-14T00:00:00Z'>>_1 overflow → throws (strict mode)", () => {
    // Epoch 1781395200 does not fit in _1 (max 65535)
    expect(() =>
      parseCDN("dt<<'2026-06-14T00:00:00Z'>>_1", { extensions: [dt] })
    ).toThrow(/does not fit/);
  });

  test('preserved app-sequence delegates recursively in always mode', () => {
    const n = parseCDN('same<<[1]>>', { extensions: [same] });
    expect(n.toCDN()).toBe('same<<[1]>>');
    expect(n.toCDN({ encodingIndicators: 'always' })).toBe('[_i 1_i]');
  });

  test('preserved app-sequence removes nested indicators in never mode', () => {
    const n = parseCDN('same<<[1_1]>>_3', { extensions: [same] });
    expect(n.toCDN()).toBe('same<<[1_1]>>_3');
    expect(n.toCDN({ encodingIndicators: 'never' })).toBe('[1]');
  });

  // `always` shows what the indicator was applied to
  test.each<[text: string, hex: string, always: string]>([
    ['same<<<<1>>>>_1', '59000101', '<<1_i>>_1'],
    ['same<<<<1>>>>_i', '4101', '<<1_i>>_i'],
    ["same<<<<1>>, h'01'>>_0", '580101', '<<1_i>>_0'],
    ['same<<<<>>>>_2', '5a00000000', '<<>>_2'],
    // An indicator that the item has itself takes precedence
    ['same<<<<1>>_0>>_1', '580101', '<<1_i>>_0'],
    ["same<<h'01'_0>>_1", '580101', "h'01'_0"],
    // So does an indefinite length
    ["same<<(_ 'a')>>_1", '5f4161ff', "(_ 'a'_i)"],
    ['same<<(_ "a"_0, "b")>>_i', '7f7801616162ff', '(_ "a"_0,"b"_i)'],
    ["same<<''_>>_1", '5fff', "''_"],
    ["ilbs<<'a'>>_1", '5f4161ff', "(_ 'a'_i)"],
    ["ilts<<'a'>>_1", '7f6161ff', '(_ "a"_i)'],
    ['same<<[_ 1]>>_1', '9f01ff', '[_ 1_i]'],
    // Within the result of another extension
    ['same<<same<<1>>>>_1', '190001', '1_1'],
    ['same<<same<<same<<<<1>>>>>>>>_1', '59000101', '<<1_i>>_1'],
    ['same<<same<<1>>_0>>_1', '1801', '1_0'],
    ['same<<t1<<"a">>>>_1', '79000161', '"a"_1'],
    ["same<<ilbs<<'a'>>>>_1", '5f4161ff', "(_ 'a'_i)"],
  ])('%s', (text, hex, always) => {
    const n = parseCDN(text, { extensions: [same] });
    expect(toHex(n.toCBOR())).toBe(hex);
    expect(n.toCDN()).toBe(text);
    expect(n.toCDN({ encodingIndicators: 'always' })).toBe(always);
  });

  test("ilbs'a'_1 is indefinite, too", () => {
    expect(toHex(parseCDN("ilbs'a'_1").toCBOR())).toBe('5f4161ff');
    expect(toHex(parseCDN('ilts`a`_1').toCBOR())).toBe('7f6161ff');
  });

  test('an indicator that is too small for <<...>> in an app-sequence', () => {
    const text = `same<<<<h'${'00'.repeat(23)}'>>>>`;
    const violation = {
      message: expect.stringContaining('does not fit in encoding indicator _i'),
      offset: text.length,
      endOffset: text.length + 2,
    };
    expect(() => parseCDN(`${text}_i`, { extensions: [same] })).toThrow(
      expect.objectContaining(violation)
    );
    const warnings: ParseWarning[] = [];
    const n = parseCDN(`${text}_i`, {
      extensions: [same],
      strict: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toMatchObject([violation]);
    expect(n.toCBOR()).toEqual(parseCDN(text, { extensions: [same] }).toCBOR());
    expect(n.toCDN()).toBe(text);
  });

  // With `strict: false`. What is written has to be valid.
  test.each<[text: string, expected: string]>([
    ['same<<300>>_0', 'same<<300>>'],
    ['same<<1>>_7', 'same<<1>>'],
    ['same<<true>>_1', 'same<<true>>'],
    ['same<<1.5>>_0', 'same<<1.5>>'],
    ['same<<100(1)>>_i', 'same<<100(1)>>'],
    ["float'3c00'_0", "float'3c00'"],
    ["DT<<'1970-01-01T00:05:00Z'>>_5", "DT<<'1970-01-01T00:05:00Z'>>"],
    ["DT'1970-01-01T00:05:00Z'_5", "DT'1970-01-01T00:05:00Z'"],
    // It is within the source of another notation
    ['same<<same<<300>>_0>>', 'same<<300>>'],
    ['same<<[same<<300>>_0, 1]>>', '[same<<300>>,1]'],
    ['same<<same<<300>>_0>>_2', '300_2'],
    ['same<<same<<1.5>>_0>>_2', '1.5_2'],
    ['same<<[300_0, 0x12c]>>', '[300,0x12c]'],
    ['same<<<<300>>_7>>', '<<300>>'],
    ["DT<<'1970-01-01T00:05:00Z'_7>>", "DT'1970-01-01T00:05:00Z'"],
    ['1_7(0x12c)', '1(0x12c)'],
    ['1(0x12c_0)', '1(0x12c)'],
    ["same<<(_1 'a')>>_1", "(_ 'a')"],
    ['same<<[(_0 "a"), 1]>>', '[(_ "a"),1]'],
    ['same<<1_>>', '1'],
    ['same<<[same<<2>>_, 1]>>', '[same<<2>>,1]'],
    // These have an effect, or are valid without one
    ['[300_0, same<<300>>_2]', '[300,same<<300>>_2]'],
    ['same<<300_2>>_1', 'same<<300_2>>_1'],
    ["same<<(_ 'a')>>_1", "same<<(_ 'a')>>_1"],
  ])('an ignored indicator is not written: %s', (text, expected) => {
    const extensions = [same, float];
    const n = parseCDN(text, { extensions, strict: false, silent: true });
    expect(n.toCDN({ preserveAll: true })).toBe(expected);
    expect(parseCDN(expected, { extensions }).toCBOR()).toEqual(n.toCBOR());
  });

  test('an ignored indicator of a float within an app-sequence', () => {
    const options = { extensions: [same], strict: false, silent: true };
    expect(parseCDN('same<<1.5_0>>', options).toCDN()).toBe('1.5');
  });

  // Written on one line, these are without the app-sequence that has the
  // indicator, which the source of the tag doesn't have
  test.each([
    ['1(300)', '1_1(300)', 'd9000119012c'],
    ["52(h'01020304')", "52_1(h'01020304')", 'd900344401020304'],
    ['99([-4,["a"]])', '99_1([-4,["a"]])', 'd900638223816161'],
  ])('the indicator for the tag of %s is not lost', (tag, expected, hex) => {
    const options = { extensions: [same] };
    for (const item of [tag, `same<<${tag}>>`, `same<<same<<${tag}>>>>`]) {
      const text = `same<<\n${item}\n>>_1`;
      const n = parseCDN(text, options);
      expect(toHex(n.toCBOR())).toBe(hex);
      for (const preserve of [
        { preserveAppPrefix: true },
        { preserveAll: true },
      ]) {
        expect(n.toCDN(preserve)).toBe(expected);
        expect(n.toCDN({ ...preserve, indent: 2 })).toBe(text);
        expect(n.toCDN({ ...preserve, encodingIndicators: 'always' })).toMatch(
          /^\d+_1\(/
        );
      }
      expect(toHex(parseCDN(expected, options).toCBOR())).toBe(hex);
      expect(toHex(parseCDN(n.toCDN(), options).toCBOR())).toBe(hex);
    }
  });

  describe('extensions that return an item they were given', () => {
    const opt: CborExtension = {
      appStringPrefixes: ['opt'],
      preserveAppSeqSource: 'optional',
      parseAppSequence: (_prefix, items) => items[0]!,
    };
    const hold = (prefix: string, how: <T>(item: T) => T): CborExtension => ({
      appStringPrefixes: [prefix],
      parseAppSequence: (_prefix, items) => how(items[0]!),
    });
    const extensions = [
      same,
      float,
      opt,
      hold('seal', Object.seal),
      hold('fix', Object.preventExtensions),
    ];

    test('the source has the indicator after a tag', () => {
      const n = parseCDN('opt<<1(300)>>_1', { extensions });
      expect(n.toCDN({ preserveAppPrefix: true })).toBe('opt<<1(300)>>_1');
    });

    // `opt` may have changed the inner `same`, so if an indicator in there was
    // ignored, that is written without its source
    test.each([
      ['opt<<same<<300_0>>>>', '300'],
      ['opt<<same<<300>>_0>>', '300'],
      ['opt<<same<<1>>, 300_0>>_2', '1_2'],
      ['opt<<same<<1>>, 300>>_2', '1_2'],
      ['opt<<opt<<same<<1>>, 300_0>>_2>>', '1_2'],
      ['opt<<same<<1.5>>>>', 'same<<1.5>>'],
      ['opt<<same<<1.5>>>>_3', '1.5_3'],
      ['opt<<seal<<1.5>>>>_3', '1.5_3'],
      ['opt<<same<<1.5>>, 300_0>>_3', '1.5_3'],
      ["opt<<float'3c00'>>_2", '1.0_2'],
    ])('with an inner app-sequence: %s', (text, expected) => {
      const n = parseCDN(text, { extensions, strict: false, silent: true });
      expect(n.toCDN()).toBe(expected);
      expect(parseCDN(expected, { extensions }).toCBOR()).toEqual(n.toCBOR());
    });

    test('an app-string for a float that has a source', () => {
      const half: CborExtension = {
        appStringPrefixes: ['half'],
        preserveAppSeqSource: 'optional',
        parseAppString: (_prefix, text) => {
          const result = new CborFloat(Number(text));
          result.ednSource = "float'3e00'";
          return result;
        },
      };
      const options = { extensions: [float, half] };
      expect(parseCDN("half'1.5'", options).toCDN()).toBe("float'3e00'");
      const n = parseCDN("half'1.5'_3", options);
      expect(n.toCDN()).toBe('1.5_3');
      expect(parseCDN(n.toCDN(), options).toCBOR()).toEqual(n.toCBOR());
    });

    describe('an item that the extension has kept', () => {
      const returning = (item: CborItem): CborExtension => ({
        appStringPrefixes: ['own'],
        parseAppString: () => item,
        parseAppSequence: () => item,
      });
      const parse = (text: string, item: CborItem) =>
        parseCDN(text, { extensions: [same, returning(item)] });

      test.each([
        ['1', '[1_1,1_2]'],
        ['-1', '[-1_1,-1_2]'],
        ['"a"', '["a"_1,"a"_2]'],
        ["'a'", "['a'_1,'a'_2]"],
        ['[1]', '[[_1 1],[_2 1]]'],
        ['{1: 2}', '[{_1 1:2},{_2 1:2}]'],
        ['<<1>>', '[<<1>>_1,<<1>>_2]'],
        ['100(1)', '[100_1(1),100_2(1)]'],
        ['same<<1>>', '[1_1,1_2]'],
        ['same<<same<<<<1>>>>>>', '[<<1>>_1,<<1>>_2]'],
        ["DT'1970-01-01T00:00:01Z'"],
        ["DT'1970-01-01T00:00:01.5Z'"],
        ["dt'1970-01-01T00:00:01Z'"],
        ["dt'1969-12-31T23:59:59Z'"],
        ["IP'1.2.3.4'"],
        ["ip'1.2.3.4'"],
        ["IP'1.2.3.0/24'"],
        ["ip'1.2.3.0/24'"],
        ["CRI'https://a'"],
        ["cri'https://a'"],
        ['18446744073709551616'],
        ['-18446744073709551617'],
        ['...'],
      ])('has each of the indicators: %s', (text, expected?: string) => {
        const item = parseCDN(text, { extensions: [same] });
        const [cbor, cdn] = [item.toCBOR(), item.toCDN()];
        const n = parse('[own<<0>>_1, own<<0>>_2]', item);
        const separate = [1, 2].map((width) =>
          toHex(
            parseCDN(`same<<${text}>>_${width}`, {
              extensions: [same],
            }).toCBOR()
          )
        );
        expect(toHex(n.toCBOR())).toBe(`82${separate.join('')}`);
        if (expected) expect(n.toCDN()).toBe(expected);
        expect(toHex(parseCDN(n.toCDN()).toCBOR())).toBe(toHex(n.toCBOR()));
        expect(item.toCBOR()).toEqual(cbor);
        expect(item.toCDN()).toBe(cdn);
      });

      test('has each of the indicators: floats', () => {
        for (const text of [
          '1.5',
          "float'3e00'",
          "dt'1970-01-01T00:00:01.5Z'",
        ]) {
          const item = parseCDN(text);
          const cbor = item.toCBOR();
          const n = parse('[own<<0>>_2, own<<0>>_3]', item);
          expect(toHex(n.toCBOR())).toBe('82fa3fc00000fb3ff8000000000000');
          expect(item.toCBOR()).toEqual(cbor);
        }
      });

      test('the width is checked each time', () => {
        const item = parseCDN(`<<h'${'00'.repeat(23)}'>>`);
        expect(() => parse('[own<<1>>_1, own<<1>>_i]', item)).toThrow(
          CdnSyntaxError
        );
      });

      test('the result of an earlier call stays as it was', () => {
        const old = parseCDN('same<<1>>', { extensions: [same] });
        expect(toHex(parse("own'x'_2", old).toCBOR())).toBe('1a00000001');
        expect(toHex(parse("same<<own'x'>>_2", old).toCBOR())).toBe(
          '1a00000001'
        );
        expect(toHex(old.toCBOR())).toBe('01');
        expect(old.toCDN()).toBe('same<<1>>');
      });

      test('it can be one of the arguments', () => {
        let kept: CborItem | undefined;
        const keep: CborExtension = {
          appStringPrefixes: ['keep'],
          parseAppSequence: (_prefix, items) => (kept ??= items[0]!),
        };
        const n = parseCDN('[keep<<1>>_1, keep<<1>>_2]', {
          extensions: [keep],
        });
        expect(n.toCDN()).toBe('[1_1,1_2]');
        expect(toHex(kept!.toCBOR())).toBe('01');
      });

      test('it can be frozen', () => {
        const n = parse(
          '[own<<0>>_1, own<<0>>_2]',
          Object.freeze(new CborUint(1n))
        );
        expect(n.toCDN()).toBe('[1_1,1_2]');
      });

      test('a source that was dropped for it is not used for the copy', () => {
        const extensions = [
          same,
          returning(parseCDN('1.5')),
          hold('any', (item) => item),
        ];
        const n = parseCDN('same<<any<<own<<1>>>>_7>>_2', {
          extensions,
          strict: false,
          silent: true,
        });
        expect(n.toCDN()).toBe('1.5_2');
        expect(toHex(n.toCBOR())).toBe('fa3fc00000');
      });

      test('without a change, it is in the result itself', () => {
        for (const text of ['own<<0>>', 'own<<0>>_1', 'same<<own<<0>>>>_2']) {
          const item = parseCDN('1_1');
          const n = parse(text, item);
          expect(n instanceof CborAppSeqResult ? n.inner : n).toBe(item);
        }
      });

      test('a class of the extension is not copied', () => {
        class Secret extends CborUint {
          #secret = 7;
          override _toCDN(): string {
            return `${this.#secret}`;
          }
        }
        const item = new Secret(1n);
        const n = parse('own<<0>>_1', item);
        expect(n).toBe(item);
        expect(n.toCDN()).toBe('7');
        expect(toHex(n.toCBOR())).toBe('190001');
      });

      test('the source of the copy is for what was read', () => {
        const source = "DT'1970-01-01T00:00:01+00:00'";
        const n = parseCDN(`any<<${source}>>_2`, {
          extensions: [hold('any', (item) => item)],
        }) as CborTag;
        const options = { preserveAppPrefix: true };
        expect(n.toCDN(options)).toBe(`${source}_2`);
        (n as { content: CborItem }).content = new CborUint(2n);
        expect(n.toCDN(options)).toBe("DT'1970-01-01T00:00:02Z'_2");
      });

      test('comments and warnings are only added to the copy', () => {
        const item = parseCDN('/a/ 1', { preserveComments: true });
        const before = JSON.stringify(item.comments);
        const n = parseCDN('/b/ own<<0>>_1 /c/', {
          extensions: [returning(item)],
          preserveComments: true,
        });
        expect(n.comments!.leading).toHaveLength(2);
        expect(JSON.stringify(item.comments)).toBe(before);
      });
    });

    // These take no new properties
    test.each([
      ['seal<<100(1)>>_2', '100_2(1)'],
      ['fix<<100(1)>>_2', '100_2(1)'],
      ['seal<<1(300)>>_1', '1_1(300)'],
      ['fix<<1(300)>>_1', '1_1(300)'],
      ['seal<<same<<1>>>>_1', '1_1'],
      ['seal<<same<<1.5>>>>_2', 'seal<<same<<1.5>>>>_2'],
      ['seal<<same<<1(300)>>>>_1', '1_1(300)'],
    ])('without new properties: %s', (text, expected) => {
      for (const strict of [true, false]) {
        const warnings: ParseWarning[] = [];
        const n = parseCDN(text, {
          extensions,
          strict,
          onWarning: (w) => warnings.push(w),
        });
        expect(warnings).toEqual([]);
        expect(n.toCDN({ preserveAppPrefix: true })).toBe(expected);
        expect(parseCDN(expected, { extensions }).toCBOR()).toEqual(n.toCBOR());
      }
    });
  });

  test('a source that is not used any more adds no visible property', () => {
    const n = parseCDN('same<<same<<1(300)>>>>_1', { extensions: [same] });
    const { inner } = n as CborAppSeqResult;
    const plain = parseCDN('same<<1(300)>>', { extensions: [same] });
    // Symbols, too
    expect(Reflect.ownKeys({ ...inner })).toEqual(
      Reflect.ownKeys({ ...plain })
    );
  });

  // One that is within itself is an error, and not an endless loop
  test.each([true, false])('a cyclic result with strict: %s', (strict) => {
    const wrap: CborExtension = {
      appStringPrefixes: ['wrap'],
      parseAppSequence: (_prefix, items) => {
        const inner = new CborAppSeqResult(items[0]!, 'a');
        const outer = new CborAppSeqResult(inner, 'b');
        return Object.assign(inner, { inner: outer });
      },
    };
    const options = { extensions: [wrap], strict, silent: true };
    const tooDeep = 'nested more than 512 levels deep';
    expect(() => parseCDN('[wrap<<1>>]', options)).toThrow(tooDeep);
    expect(() => parseCDN('[wrap<<1>>_1]', options)).toThrow(
      strict ? 'is not applicable' : tooDeep
    );
  });

  test.each(['true', 'null', 'simple(5)', 'same<<true>>'])(
    'an indicator is still not applicable to %s',
    (item) => {
      expect(() =>
        parseCDN(`same<<${item}>>_1`, { extensions: [same] })
      ).toThrow('is not applicable');
    }
  );

  // On one line, the source of the outer app-sequence can't be written. That of
  // the inner one can, but doesn't have the indicator.
  test.each<[inner: string, width: string, expected: string]>([
    ['same<<1>>', '_1', '1_1'],
    ['same<<same<<<<1>>>>>>', '_1', '<<1>>_1'],
    ['t1<<"a">>', '_1', '"a"_1'],
    ['wrap<<same<<1.5>>>>', '_2', '1.5_2'],
    // Nothing is changed by these
    ['same<<1_0>>', '_1', 'same<<1_0>>'],
    ['same<<1>>_0', '_1', 'same<<1>>_0'],
    ["ilbs<<'a'>>", '_1', "ilbs<<'a'>>"],
  ])('the indicator after %s is not lost: %s', (inner, width, expected) => {
    const wrap: CborExtension = {
      appStringPrefixes: ['wrap'],
      parseAppSequence: (_prefix, items) =>
        new CborAppSeqResult(items[0]!, 'wrap<<same<<1.5>>>>'),
    };
    const options = { extensions: [same, wrap] };
    const n = parseCDN(`same<<\n${inner}\n>>${width}`, options);
    expect(n.toCDN()).toBe(expected);
    expect(parseCDN(expected, options).toCBOR()).toEqual(n.toCBOR());
    expect(n.toCDN({ indent: 2 })).toBe(`same<<\n${inner}\n>>${width}`);
  });

  test('comments in a source that is not used any more are kept', () => {
    const options = { extensions: [same], preserveComments: true };
    const write = (text: string) =>
      (parseCDN(text, options) as CborAppSeqResult).inner.toCDN({
        indent: 2,
        preserveComments: true,
      });
    const inner = 'same<</* a */ 1 /* b */>>';
    expect(write(`same<<${inner}>>`)).toBe(inner);
    expect(write(`same<<${inner}>>_1`)).toBe('1_1 /* a */ /* b */');
  });
});

describe('parseCDN — encoding indicators on strings', () => {
  test('"A"_1 → CborTextString("A", encodingWidth=1)', () => {
    const n = parseCDN('"A"_1') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('A');
    expect(n.encodingWidth).toBe(1);
  });
  test("h'ff'_1 → CborByteString([0xff], encodingWidth=1)", () => {
    const n = parseCDN("h'ff'_1") as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0xff]));
    expect(n.encodingWidth).toBe(1);
  });
  test('"A" + "B"_1 → CborTextString("AB", encodingWidth=1)', () => {
    const n = parseCDN('"A" + "B"_1') as CborTextString;
    expect(n).toBeInstanceOf(CborTextString);
    expect(n.value).toBe('AB');
    expect(n.encodingWidth).toBe(1);
  });
});

describe('parseCDN — encoding indicators on arrays', () => {
  test('[_0 1, 2] → CborArray, encodingWidth=0', () => {
    const n = parseCDN('[_0 1, 2]') as CborArray;
    expect(n).toBeInstanceOf(CborArray);
    expect(n.indefiniteLength).toBe(false);
    expect(n.encodingWidth).toBe(0);
    expect(n.items).toHaveLength(2);
  });
  test('[_1 ] → empty CborArray, encodingWidth=1', () => {
    const n = parseCDN('[_1 ]') as CborArray;
    expect(n.encodingWidth).toBe(1);
    expect(n.items).toHaveLength(0);
  });
});

describe('parseCDN — encoding indicators on maps', () => {
  test('{_1 "a": 1} → CborMap, encodingWidth=1', () => {
    const n = parseCDN('{_1 "a": 1}') as CborMap;
    expect(n).toBeInstanceOf(CborMap);
    expect(n.indefiniteLength).toBe(false);
    expect(n.encodingWidth).toBe(1);
    expect(n.entries).toHaveLength(1);
  });
});

describe('toCDN — encoding indicators', () => {
  test('CborUint(1n, {encodingWidth:0}) → "1_0"', () => {
    expect(toCDN(new CborUint(1n, { encodingWidth: 0 }))).toBe('1_0');
  });
  test('CborUint(1n, {encodingWidth:1}) → "1_1"', () => {
    expect(toCDN(new CborUint(1n, { encodingWidth: 1 }))).toBe('1_1');
  });
  test('CborNint(-1n, {encodingWidth:1}) → "-1_1"', () => {
    expect(toCDN(new CborNint(-1n, { encodingWidth: 1 }))).toBe('-1_1');
  });
  test('CborTag(1n, ..., {encodingWidth:1}) → "1_1(...)"', () => {
    expect(
      toCDN(new CborTag(1n, new CborUint(42n), { encodingWidth: 1 }))
    ).toBe('1_1(42)');
  });
  test('CborTextString("A", {encodingWidth:1}) → \'"A"_1\'', () => {
    expect(toCDN(new CborTextString('A', { encodingWidth: 1 }))).toBe('"A"_1');
  });
  test('CborByteString([0xff], {encodingWidth:1}) → "h\'ff\'_1"', () => {
    expect(
      toCDN(new CborByteString(new Uint8Array([0xff]), { encodingWidth: 1 }))
    ).toBe("h'ff'_1");
  });
  test('CborArray with encodingWidth=0 → "[_0 1, 2]"', () => {
    expect(
      toCDN(
        new CborArray([new CborUint(1n), new CborUint(2n)], {
          encodingWidth: 0,
        })
      )
    ).toBe('[_0 1,2]');
  });
  test('CborMap with encodingWidth=1 → \'{_1 "a": 1}\'', () => {
    expect(
      toCDN(
        new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
          encodingWidth: 1,
        })
      )
    ).toBe('{_1 "a":1}');
  });
});

// ─── encodingIndicators option ('always' | 'auto' | 'never') ─────────────────

describe('toCDN — encodingIndicators option', () => {
  // ── uint ──────────────────────────────────────────────────────────────────
  describe('uint', () => {
    test('canonical, no stored EI: auto → no suffix, always → _i, never → no suffix', () => {
      const n = new CborUint(1n); // canonical: _i
      expect(n.toCDN()).toBe('1');
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('1_i');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('1');
    });
    test('non-canonical encodingWidth=1: auto → _1, always → _1, never → no suffix', () => {
      const n = new CborUint(1n, { encodingWidth: 1 });
      expect(n.toCDN()).toBe('1_1');
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('1_1');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('1');
    });
  });

  // ── nint ──────────────────────────────────────────────────────────────────
  describe('nint', () => {
    test('non-canonical encodingWidth=1: auto → _1, never → no suffix', () => {
      const n = new CborNint(-1n, { encodingWidth: 1 });
      expect(n.toCDN()).toBe('-1_1');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('-1');
    });
    test('canonical, no stored EI: always → _i', () => {
      const n = new CborNint(-1n); // argument 0, canonical _i
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('-1_i');
    });
  });

  // ── byte string ───────────────────────────────────────────────────────────
  describe('byte string', () => {
    test('non-canonical encodingWidth=1: auto → _1, never → no suffix', () => {
      const n = new CborByteString(new Uint8Array([0xff]), {
        encodingWidth: 1,
      });
      expect(n.toCDN()).toBe("h'ff'_1");
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe("h'ff'");
    });
    test('canonical, no stored EI: always emits canonical EI', () => {
      const n = new CborByteString(new Uint8Array([0xff])); // length 1, canonical _i
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe("h'ff'_i");
    });
  });

  // ── text string ───────────────────────────────────────────────────────────
  describe('text string', () => {
    test('non-canonical encodingWidth=1: auto → _1, never → no suffix', () => {
      const n = new CborTextString('A', { encodingWidth: 1 });
      expect(n.toCDN()).toBe('"A"_1');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('"A"');
    });
    test('canonical, no stored EI: always emits canonical EI', () => {
      const n = new CborTextString('A'); // UTF-8 length 1, canonical _i
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('"A"_i');
    });
  });

  // ── array ─────────────────────────────────────────────────────────────────
  describe('array', () => {
    test('non-canonical encodingWidth=1: auto → [_1 ...], never → [...]', () => {
      const n = new CborArray([new CborUint(1n), new CborUint(2n)], {
        encodingWidth: 1,
      });
      expect(n.toCDN()).toBe('[_1 1,2]');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('[1,2]');
    });
    test('canonical, no stored EI: always emits _i on outer and inner items', () => {
      // 2 items → canonical outer = _i; CborUint(1/2) → canonical _i each
      const n = new CborArray([new CborUint(1n), new CborUint(2n)]);
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('[_i 1_i,2_i]');
    });
  });

  // ── map ───────────────────────────────────────────────────────────────────
  describe('map', () => {
    test('non-canonical encodingWidth=1: auto → {_1 ...}, never → {...}', () => {
      const n = new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
        encodingWidth: 1,
      });
      expect(n.toCDN()).toBe('{_1 "a":1}');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('{"a":1}');
    });
    test('canonical, no stored EI: always emits _i', () => {
      const n = new CborMap([[new CborTextString('a'), new CborUint(1n)]]);
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('{_i "a"_i:1_i}');
    });
  });

  // ── tag ───────────────────────────────────────────────────────────────────
  describe('tag', () => {
    test('non-canonical encodingWidth=1: auto → 1_1(...), never → 1(...)', () => {
      const n = new CborTag(1n, new CborUint(42n), { encodingWidth: 1 });
      expect(n.toCDN()).toBe('1_1(42)');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('1(42)');
    });
    test('canonical, no stored EI: always emits _i on tag and content', () => {
      // tag 1 ≤ 23 → canonical _i; content CborUint(5) ≤ 23 → canonical _i
      const n = new CborTag(1n, new CborUint(5n));
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('1_i(5_i)');
    });
  });

  // ── float ─────────────────────────────────────────────────────────────────
  describe('float', () => {
    test('canonical (auto-selected precision): auto → no suffix, always → _1, never → no suffix', () => {
      // 1.5 auto-selects half (_1); canonical, no stored precision
      const n = new CborFloat(1.5);
      expect(n.toCDN()).toBe('1.5');
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('1.5_1');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('1.5');
    });
    test('non-canonical precision=single for 1.5: auto → _2, always → _2, never → no suffix', () => {
      // 1.5 fits in half; storing single is non-canonical
      const n = new CborFloat(1.5, { precision: 'single' });
      expect(n.toCDN()).toBe('1.5_2');
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('1.5_2');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('1.5');
    });
  });

  // ── embedded CBOR ─────────────────────────────────────────────────────────
  describe('embedded CBOR (<<...>>)', () => {
    test('non-canonical encodingWidth=1: auto → <<...>>_1, never → <<...>>', () => {
      const n = new CborEmbeddedCBOR([new CborUint(1n), new CborUint(2n)], {
        encodingWidth: 1,
      });
      expect(n.toCDN()).toBe('<<1,2>>_1');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('<<1,2>>');
    });
    test('canonical, no stored EI: always emits _i on outer and inner items', () => {
      // content = 2 bytes (0x01 0x02), canonical _i; items CborUint → _i each
      const n = new CborEmbeddedCBOR([new CborUint(1n), new CborUint(2n)]);
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('<<1_i,2_i>>_i');
    });
  });

  // ── indefinite-length array ────────────────────────────────────────────────
  describe('indefinite-length array', () => {
    test('auto → [_ ...], never → [...]', () => {
      const n = new CborArray([new CborUint(1n), new CborUint(2n)], {
        indefiniteLength: true,
      });
      expect(n.toCDN()).toBe('[_ 1,2]');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('[1,2]');
    });
    test('empty: auto → [_ ], never → []', () => {
      const n = new CborArray([], { indefiniteLength: true });
      expect(n.toCDN()).toBe('[_ ]');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('[]');
    });
    test('always still emits [_ with indicators on items', () => {
      const n = new CborArray([new CborUint(1n)], { indefiniteLength: true });
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('[_ 1_i]');
    });
  });

  // ── indefinite-length map ──────────────────────────────────────────────────
  describe('indefinite-length map', () => {
    test('auto → {_ ...}, never → {...}', () => {
      const n = new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
        indefiniteLength: true,
      });
      expect(n.toCDN()).toBe('{_ "a":1}');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('{"a":1}');
    });
    test('empty: auto → {_ }, never → {}', () => {
      const n = new CborMap([], { indefiniteLength: true });
      expect(n.toCDN()).toBe('{_ }');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('{}');
    });
    test('always still emits {_ with indicators on items', () => {
      const n = new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
        indefiniteLength: true,
      });
      expect(n.toCDN({ encodingIndicators: 'always' })).toBe('{_ "a"_i:1_i}');
    });
  });

  // ── indefinite-length byte string ──────────────────────────────────────────
  describe('indefinite-length byte string', () => {
    test("auto → (_ h'aa', h'bb'), never → h'aabb'", () => {
      const n = new CborIndefiniteByteString([
        new CborByteString(new Uint8Array([0xaa])),
        new CborByteString(new Uint8Array([0xbb])),
      ]);
      expect(n.toCDN()).toBe("(_ h'aa',h'bb')");
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe("h'aabb'");
    });
    test("empty: auto → ''_, never → '' (sqstr applies to empty bytes)", () => {
      const n = new CborIndefiniteByteString([]);
      expect(n.toCDN()).toBe("''_");
      // empty Uint8Array is valid UTF-8 with no non-printable chars → sqstr form
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe("''");
    });
    test("empty with bstrEncoding:hex: never → h''", () => {
      const n = new CborIndefiniteByteString([]);
      expect(n.toCDN({ encodingIndicators: 'never', sqstr: 'none' })).toBe(
        "h''"
      );
    });
  });

  // ── indefinite-length text string ──────────────────────────────────────────
  describe('indefinite-length text string', () => {
    test('auto → (_ "hello", " world"), never → "hello world"', () => {
      const n = new CborIndefiniteTextString([
        new CborTextString('hello'),
        new CborTextString(' world'),
      ]);
      expect(n.toCDN()).toBe('(_ "hello"," world")');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('"hello world"');
    });
    test('empty: auto → ""_, never → ""', () => {
      const n = new CborIndefiniteTextString([]);
      expect(n.toCDN()).toBe('""_');
      expect(n.toCDN({ encodingIndicators: 'never' })).toBe('""');
    });
  });
});

// ─── encodingWidth value-overflow validation ──────────────────────────────────

describe('parseCDN — _i encoding indicator (immediate / inline encoding)', () => {
  test('5_i → CborUint(5n, encodingWidth="i")', () => {
    const n = parseCDN('5_i') as CborUint;
    expect(n).toBeInstanceOf(CborUint);
    expect(n.value).toBe(5n);
    expect(n.encodingWidth).toBe('i');
  });
  test('23_i → CborUint(23n, encodingWidth="i") — boundary', () => {
    const n = parseCDN('23_i') as CborUint;
    expect(n.value).toBe(23n);
    expect(n.encodingWidth).toBe('i');
  });
  test('-1_i → CborNint(-1n, encodingWidth="i")', () => {
    const n = parseCDN('-1_i') as CborNint;
    expect(n).toBeInstanceOf(CborNint);
    expect(n.value).toBe(-1n);
    expect(n.encodingWidth).toBe('i');
  });
  test('[_i 1, 2] → CborArray with encodingWidth="i"', () => {
    const a = parseCDN('[_i 1, 2]') as CborArray;
    expect(a).toBeInstanceOf(CborArray);
    expect(a.indefiniteLength).toBe(false);
    expect(a.encodingWidth).toBe('i');
    expect(a.items).toHaveLength(2);
  });
  test('{_i "a": 1} → CborMap with encodingWidth="i"', () => {
    const m = parseCDN('{_i "a": 1}') as CborMap;
    expect(m).toBeInstanceOf(CborMap);
    expect(m.indefiniteLength).toBe(false);
    expect(m.encodingWidth).toBe('i');
  });
  test('5_i(42) → CborTag with encodingWidth="i"', () => {
    const t = parseCDN('5_i(42)') as CborTag;
    expect(t).toBeInstanceOf(CborTag);
    expect(t.tag).toBe(5n);
    expect(t.encodingWidth).toBe('i');
  });
  test('1.5_i → SyntaxError (float cannot use _i)', () => {
    expect(() => parseCDN('1.5_i')).toThrow(SyntaxError);
  });
  test('1.5_0 → SyntaxError (float cannot use _0)', () => {
    expect(() => parseCDN('1.5_0')).toThrow(SyntaxError);
  });
  test('0.0_0 → SyntaxError (float cannot use _0)', () => {
    expect(() => parseCDN('0.0_0')).toThrow(SyntaxError);
  });
});

describe('toCBOR / toCDN — _i encoding indicator round-trip', () => {
  test('CborUint(5n, _i).toCBOR() → 0x05 (inline)', () => {
    expect(toHex(new CborUint(5n, { encodingWidth: 'i' }).toCBOR())).toBe('05');
  });
  test('CborUint(23n, _i).toCBOR() → 0x17 (boundary)', () => {
    expect(toHex(new CborUint(23n, { encodingWidth: 'i' }).toCBOR())).toBe(
      '17'
    );
  });
  test('CborUint(24n, _i).toCBOR() → RangeError (24 > 23)', () => {
    expect(() => new CborUint(24n, { encodingWidth: 'i' }).toCBOR()).toThrow(
      RangeError
    );
  });
  test('CborUint(5n, _i).toCDN() → "5_i"', () => {
    expect(toCDN(new CborUint(5n, { encodingWidth: 'i' }))).toBe('5_i');
  });
  test('CborNint(-1n, _i).toCDN() → "-1_i"', () => {
    expect(toCDN(new CborNint(-1n, { encodingWidth: 'i' }))).toBe('-1_i');
  });
  test('CborArray(2 items, _i).toCBOR() → 0x82 ... (inline length)', () => {
    const a = new CborArray([new CborUint(1n), new CborUint(2n)], {
      encodingWidth: 'i',
    });
    expect(toHex(a.toCBOR())).toBe('820102');
  });
  test('CborArray(24 items, _i).toCBOR() → RangeError (24 > 23)', () => {
    const items = Array.from({ length: 24 }, () => new CborUint(0n));
    expect(() => new CborArray(items, { encodingWidth: 'i' }).toCBOR()).toThrow(
      RangeError
    );
  });
  test('parse(toCDN(ast)) round-trip preserves _i on array', () => {
    const ast = new CborArray([new CborUint(1n), new CborUint(2n)], {
      encodingWidth: 'i',
    });
    const reparsed = parseCDN(toCDN(ast)) as CborArray;
    expect(reparsed.encodingWidth).toBe('i');
    expect(toHex(reparsed.toCBOR())).toBe(toHex(ast.toCBOR()));
  });
});

describe('writeHead — encodingWidth overflow raises RangeError', () => {
  // Integers
  test('CborUint(256n, _0) → RangeError (256 > 0xFF)', () => {
    expect(() => new CborUint(256n, { encodingWidth: 0 }).toCBOR()).toThrow(
      RangeError
    );
  });
  test('CborUint(65536n, _1) → RangeError (65536 > 0xFFFF)', () => {
    expect(() => new CborUint(65536n, { encodingWidth: 1 }).toCBOR()).toThrow(
      RangeError
    );
  });
  test('CborUint(0x1_0000_0000n, _2) → RangeError (> 0xFFFFFFFF)', () => {
    expect(() =>
      new CborUint(0x1_0000_0000n, { encodingWidth: 2 }).toCBOR()
    ).toThrow(RangeError);
  });
  test('CborNint(-256n, _0) via argument=255 → fits in _0 (no error)', () => {
    // argument = -1 - (-256) = 255, which fits in 1 byte
    expect(() =>
      new CborNint(-256n, { encodingWidth: 0 }).toCBOR()
    ).not.toThrow();
  });
  test('CborNint(-257n, _0) via argument=256 → RangeError (256 > 0xFF)', () => {
    // argument = -1 - (-257) = 256, which does not fit in 1 byte
    expect(() => new CborNint(-257n, { encodingWidth: 0 }).toCBOR()).toThrow(
      RangeError
    );
  });

  // Boundary: values that exactly fit should not throw
  test('CborUint(255n, _0) → no error (boundary)', () => {
    expect(() =>
      new CborUint(255n, { encodingWidth: 0 }).toCBOR()
    ).not.toThrow();
  });
  test('CborUint(65535n, _1) → no error (boundary)', () => {
    expect(() =>
      new CborUint(65535n, { encodingWidth: 1 }).toCBOR()
    ).not.toThrow();
  });

  // Small values with explicit wider encoding are valid (non-canonical but correct)
  test('CborUint(0n, _0) → no error (non-canonical but valid CBOR)', () => {
    expect(() => new CborUint(0n, { encodingWidth: 0 }).toCBOR()).not.toThrow();
  });

  // Byte/text strings: the length must fit in the specified width
  test('CborByteString(256 bytes, _0) → RangeError (length 256 > 0xFF)', () => {
    const bytes = new Uint8Array(256);
    expect(() =>
      new CborByteString(bytes, { encodingWidth: 0 }).toCBOR()
    ).toThrow(RangeError);
  });
  test('CborTextString(256 chars, _0) → RangeError (UTF-8 length > 0xFF)', () => {
    const s = 'a'.repeat(256);
    expect(() => new CborTextString(s, { encodingWidth: 0 }).toCBOR()).toThrow(
      RangeError
    );
  });

  // Arrays and maps: the item/entry count must fit
  test('CborArray(256 items, _0) → RangeError (count 256 > 0xFF)', () => {
    const items = Array.from({ length: 256 }, () => new CborUint(0n));
    expect(() => new CborArray(items, { encodingWidth: 0 }).toCBOR()).toThrow(
      RangeError
    );
  });
  test('CborMap(256 entries, _0) → RangeError (count 256 > 0xFF)', () => {
    const entries = Array.from(
      { length: 256 },
      (_, i): [CborUint, CborUint] => [
        new CborUint(BigInt(i)),
        new CborUint(0n),
      ]
    );
    expect(() => new CborMap(entries, { encodingWidth: 0 }).toCBOR()).toThrow(
      RangeError
    );
  });

  // Tags: the tag number must fit
  test('CborTag(256n, ..., _0) → RangeError (tag 256 > 0xFF)', () => {
    expect(() =>
      new CborTag(256n, new CborSimple(22), { encodingWidth: 0 }).toCBOR()
    ).toThrow(RangeError);
  });
});

describe('toCBOR — encoding indicator forces non-shortest header', () => {
  function toHex(bytes: Uint8Array): string {
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  test('CborUint(1n, encodingWidth=0) → 0x18 0x01', () => {
    expect(toHex(new CborUint(1n, { encodingWidth: 0 }).toCBOR())).toBe('1801');
  });
  test('CborUint(1n, encodingWidth=1) → 0x19 0x00 0x01', () => {
    expect(toHex(new CborUint(1n, { encodingWidth: 1 }).toCBOR())).toBe(
      '190001'
    );
  });
  test('CborUint(1n, encodingWidth=2) → 0x1a 0x00 0x00 0x00 0x01', () => {
    expect(toHex(new CborUint(1n, { encodingWidth: 2 }).toCBOR())).toBe(
      '1a00000001'
    );
  });
  test('CborUint(1n, encodingWidth=3) → 0x1b … 0x01', () => {
    expect(toHex(new CborUint(1n, { encodingWidth: 3 }).toCBOR())).toBe(
      '1b0000000000000001'
    );
  });
  test('CborNint(-1n, encodingWidth=0) → 0x38 0x00', () => {
    expect(toHex(new CborNint(-1n, { encodingWidth: 0 }).toCBOR())).toBe(
      '3800'
    );
  });
  test('CborArray([], encodingWidth=0) → 0x98 0x00', () => {
    expect(toHex(new CborArray([], { encodingWidth: 0 }).toCBOR())).toBe(
      '9800'
    );
  });
  test('CborMap([], encodingWidth=1) → 0xb9 0x00 0x00', () => {
    expect(toHex(new CborMap([], { encodingWidth: 1 }).toCBOR())).toBe(
      'b90000'
    );
  });
});

// ─── Round-trip: parse(serialize(ast)).toCBOR() === ast.toCBOR() ──────────────

describe('round-trip: parse(toCDN(node)).toCBOR() === node.toCBOR()', () => {
  function rt(node: ReturnType<typeof parseCDN>): void {
    const edn = toCDN(node);
    const reparsed = parseCDN(edn);
    expect(toHex(reparsed.toCBOR())).toBe(toHex(node.toCBOR()));
  }

  test('CborUint(42)', () => rt(new CborUint(42n)));
  test('CborNint(-5)', () => rt(new CborNint(-5n)));
  test('CborFloat(1.5)', () => rt(new CborFloat(1.5)));
  test('CborFloat(1.0, precision=single)', () =>
    rt(new CborFloat(1.0, { precision: 'single' })));
  test('CborFloat(NaN)', () => rt(new CborFloat(NaN)));
  test('CborFloat(-Infinity)', () => rt(new CborFloat(-Infinity)));
  test('CborFloat(-0.0)', () => rt(new CborFloat(-0.0)));
  test('CborTextString("hello")', () => rt(new CborTextString('hello')));
  test('CborTextString with escapes', () => rt(new CborTextString('a\nb\tc')));
  test('CborByteString([1,2,3])', () =>
    rt(new CborByteString(new Uint8Array([1, 2, 3]))));
  test('CborByteString(empty)', () => rt(new CborByteString(new Uint8Array())));
  test('CborIndefiniteByteString', () =>
    rt(
      new CborIndefiniteByteString([
        new CborByteString(new Uint8Array([1, 2])),
        new CborByteString(new Uint8Array([3, 4])),
      ])
    ));
  test('CborIndefiniteByteString empty', () =>
    rt(new CborIndefiniteByteString([])));
  test('CborIndefiniteTextString', () =>
    rt(
      new CborIndefiniteTextString([
        new CborTextString('strea'),
        new CborTextString('ming'),
      ])
    ));
  test('CborIndefiniteTextString empty', () =>
    rt(new CborIndefiniteTextString([])));
  test('CborArray([1,2,3])', () =>
    rt(new CborArray([new CborUint(1n), new CborUint(2n), new CborUint(3n)])));
  test('CborArray indefinite', () =>
    rt(
      new CborArray([new CborUint(1n), new CborUint(2n)], {
        indefiniteLength: true,
      })
    ));
  test('CborMap string keys', () =>
    rt(
      new CborMap([
        [new CborTextString('a'), new CborUint(1n)],
        [new CborTextString('b'), new CborUint(2n)],
      ])
    ));
  test('CborMap integer keys', () =>
    rt(
      new CborMap([
        [new CborUint(1n), new CborUint(2n)],
        [new CborUint(3n), new CborUint(4n)],
      ])
    ));
  test('CborMap indefinite', () =>
    rt(
      new CborMap([[new CborTextString('x'), new CborUint(1n)]], {
        indefiniteLength: true,
      })
    ));
  test('CborTag(0, text)', () =>
    rt(new CborTag(0n, new CborTextString('2013-03-21T20:04:00Z'))));
  test('CborSimple.TRUE', () => rt(CborSimple.TRUE));
  test('CborSimple.NULL', () => rt(CborSimple.NULL));
  test('CborSimple(16)', () => rt(new CborSimple(16)));
  test('nested [1, {2: "x"}]', () =>
    rt(
      new CborArray([
        new CborUint(1n),
        new CborMap([[new CborUint(2n), new CborTextString('x')]]),
      ])
    ));
  test('CborUint(1n, encodingWidth=0)', () =>
    rt(new CborUint(1n, { encodingWidth: 0 })));
  test('CborUint(1n, encodingWidth=1)', () =>
    rt(new CborUint(1n, { encodingWidth: 1 })));
  test('CborNint(-1n, encodingWidth=1)', () =>
    rt(new CborNint(-1n, { encodingWidth: 1 })));
  test('CborTag(5n, content, encodingWidth=1)', () =>
    rt(new CborTag(5n, new CborUint(42n), { encodingWidth: 1 })));
  test('CborTextString("A", encodingWidth=1)', () =>
    rt(new CborTextString('A', { encodingWidth: 1 })));
  test('CborByteString([0xff], encodingWidth=1)', () =>
    rt(new CborByteString(new Uint8Array([0xff]), { encodingWidth: 1 })));
  test('CborArray([1,2], encodingWidth=0)', () =>
    rt(
      new CborArray([new CborUint(1n), new CborUint(2n)], { encodingWidth: 0 })
    ));
  test('CborMap([["a",1]], encodingWidth=1)', () =>
    rt(
      new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
        encodingWidth: 1,
      })
    ));
  test('multi-line EDN round-trips', () => {
    const node = new CborArray([
      new CborUint(1n),
      new CborUint(2n),
      new CborUint(3n),
    ]);
    const edn = toCDN(node, { indent: 2 });
    const reparsed = parseCDN(edn);
    expect(toHex(reparsed.toCBOR())).toBe(toHex(node.toCBOR()));
  });
});

// ─── CDN → CBOR → CDN: EI survives encoding round-trip ──────────────────────

describe('CDN → CBOR → CDN: encoding indicator survives CBOR round-trip', () => {
  /**
   * Parse CDN with EI, encode to CBOR bytes, decode back, verify:
   *   1. The decoded AST carries the same encodingWidth / precision.
   *   2. toCDN() on the decoded node still includes the EI suffix.
   */
  function rt(cdn: string): {
    decoded: ReturnType<typeof decodeCBOR>;
    cdn: string;
  } {
    const ast = parseCDN(cdn);
    const bytes = ast.toCBOR();
    const decoded = decodeCBOR(bytes);
    return { decoded, cdn: decoded.toCDN() };
  }

  test('uint 1_1 → CBOR 19 0001 → decoded toCDN "1_1"', () => {
    const { decoded, cdn } = rt('1_1');
    expect((decoded as CborUint).encodingWidth).toBe(1);
    expect(cdn).toBe('1_1');
  });

  test('nint -1_1 → CBOR 39 0000 → decoded toCDN "-1_1"', () => {
    const { decoded, cdn } = rt('-1_1');
    expect((decoded as CborNint).encodingWidth).toBe(1);
    expect(cdn).toBe('-1_1');
  });

  test("byte string h'ff'_1 → CBOR 59 0001 ff → decoded toCDN \"h'ff'_1\"", () => {
    const { decoded, cdn } = rt("h'ff'_1");
    expect((decoded as CborByteString).encodingWidth).toBe(1);
    expect(cdn).toBe("h'ff'_1");
  });

  test('"A"_1 → CBOR 79 0001 41 → decoded toCDN \'"A"_1\'', () => {
    const { decoded, cdn } = rt('"A"_1');
    expect((decoded as CborTextString).encodingWidth).toBe(1);
    expect(cdn).toBe('"A"_1');
  });

  test('[_1 1, 2] → CBOR 99 0002 ... → decoded toCDN "[_1 1,2]"', () => {
    const { decoded, cdn } = rt('[_1 1, 2]');
    expect((decoded as CborArray).encodingWidth).toBe(1);
    expect(cdn).toBe('[_1 1,2]');
  });

  test('{_1 "a": 1} → CBOR b9 0001 ... → decoded toCDN \'{_1 "a":1}\'', () => {
    const { decoded, cdn } = rt('{_1 "a": 1}');
    expect((decoded as CborMap).encodingWidth).toBe(1);
    expect(cdn).toBe('{_1 "a":1}');
  });

  test('42_1(1) → CBOR d9 002a ... → decoded toCDN "42_1(1)"', () => {
    // Tag 42 (no built-in handler) with 2-byte header; canonical for 42 is _0
    const { decoded, cdn } = rt('42_1(1)');
    expect((decoded as CborTag).encodingWidth).toBe(1);
    expect(cdn).toBe('42_1(1)');
  });

  test('1.5_2 → CBOR fa 3fc00000 → decoded toCDN "1.5_2"', () => {
    // 1.5 fits in half; single-precision is non-canonical
    const { decoded, cdn } = rt('1.5_2');
    expect((decoded as CborFloat).precision).toBe('single');
    expect(cdn).toBe('1.5_2');
  });
});

// ─── Comments ─────────────────────────────────────────────────────────────────

describe('parseCDN — CDN comments (always enabled)', () => {
  test('# line comment before value', () => {
    const n = parseCDN('# comment\n42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('# line comment after value is ignored', () => {
    const n = parseCDN('42 # comment') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('# comment inside array', () => {
    const a = parseCDN('[1, # one\n2]') as CborArray;
    expect(a.items).toHaveLength(2);
  });
  test('/ block comment / before value', () => {
    const n = parseCDN('/this is a comment/42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('/ block comment / between array items', () => {
    const a = parseCDN('[1, /comment/ 2]') as CborArray;
    expect(a.items).toHaveLength(2);
  });
  test('/ block comment / spanning lines', () => {
    const n = parseCDN('/line1\nline2/42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('unterminated / comment throws SyntaxError', () => {
    expect(() => parseCDN('/unterminated 42')).toThrow(SyntaxError);
  });
  test('multiple comments and whitespace', () => {
    const n = parseCDN('# first\n/second/ 99 # trailing') as CborUint;
    expect(n.value).toBe(99n);
  });
});

describe('parseCDN — comments (§2.1)', () => {
  test('// line comment before value', () => {
    const n = parseCDN('// comment\n42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('// line comment after value', () => {
    const n = parseCDN('42 // comment') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('/* block comment */ before value', () => {
    const n = parseCDN('/* comment */42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('/* block comment */ spanning lines', () => {
    const n = parseCDN('/* line1\nline2 */42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('/* block comment */ inside array', () => {
    const a = parseCDN('[1, /* comment */ 2]') as CborArray;
    expect(a.items).toHaveLength(2);
  });
  test('/* block comment */ with slash in content', () => {
    const n = parseCDN('/* HMAC 256/64 */42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('unterminated /* comment throws SyntaxError', () => {
    expect(() => parseCDN('/* unterminated 42')).toThrow(SyntaxError);
  });
  test('# comment still works', () => {
    const n = parseCDN('# edn comment\n42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('/ ... / block comment still works', () => {
    const n = parseCDN('/edn block/42') as CborUint;
    expect(n.value).toBe(42n);
  });
  test('mixed: // and /.../ and # in same input', () => {
    const a = parseCDN(
      `[
        // line comment
        1,
        /* block comment */ 2,
        # EDN line comment
        /EDN block/ 3
      ]`
    ) as CborArray;
    expect(a.items).toHaveLength(3);
  });

  // Comments inside h'...' byte string literals
  test("h'...' with // comment", () => {
    const b = parseCDN("h'dead // skip\nbeef'") as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("h'...' with /* */ comment containing slash", () => {
    const b = parseCDN("h'de /* algo 1/2 */ ad beef'") as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  // b64'...' supports only # comments (/ is a valid B64DIGIT so // is ambiguous)
  test("b64'...' with # comment", () => {
    const b = parseCDN("b64'3q2+7w== # deadbeef in base64'") as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });
  test("b64'//8=' parses // as base64 chars, not a comment", () => {
    // 0xFF 0xFF encodes to //8= in standard base64
    const b = parseCDN("b64'//8='") as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0xff, 0xff]));
  });

  // Comments inside b32'...' byte string literals (AAAAAAAA = 5 zero bytes)
  test("b32'...' with // comment", () => {
    const b = parseCDN("b32'AA // skip\nAAAAAA'", {
      extensions: [b32],
    }) as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]));
  });
  test("b32'...' with /* */ comment", () => {
    const b = parseCDN("b32'AAAA /* skip */ AAAA'", {
      extensions: [b32],
    }) as CborByteString;
    expect(b.value).toEqual(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]));
  });
});

describe('parseCDN — embedded CBOR sequence (§2.3.4)', () => {
  test('<<>> — empty sequence', () => {
    const n = parseCDN('<<>>') as CborEmbeddedCBOR;
    expect(n).toBeInstanceOf(CborEmbeddedCBOR);
    expect(n.items).toHaveLength(0);
    expect(n.toCBOR()).toEqual(new Uint8Array([0x40])); // h''
  });

  test('<<1>> — single item', () => {
    const n = parseCDN('<<1>>') as CborEmbeddedCBOR;
    expect(n).toBeInstanceOf(CborEmbeddedCBOR);
    expect(n.toCBOR()).toEqual(new Uint8Array([0x41, 0x01])); // h'01'
  });

  test('<<1, 2>>', () => {
    const n = parseCDN('<<1, 2>>') as CborEmbeddedCBOR;
    expect(n.toCBOR()).toEqual(new Uint8Array([0x42, 0x01, 0x02])); // h'0102'
  });

  test('<<"hello", null>>', () => {
    // "hello" = 65 68656c6c6f, null/f6 — byte string wrapping both
    const n = parseCDN('<<"hello", null>>') as CborEmbeddedCBOR;
    expect(n.toCBOR()).toEqual(
      new Uint8Array([0x47, 0x65, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xf6])
    );
  });

  test('toJS() returns Uint8Array of content bytes', () => {
    const n = parseCDN('<<1, 2>>') as CborEmbeddedCBOR;
    expect(n.toJS()).toEqual(new Uint8Array([0x01, 0x02]));
  });

  test('toCDN() round-trips as <<...>>', () => {
    const n = parseCDN('<<1, 2>>') as CborEmbeddedCBOR;
    expect(n.toCDN()).toBe('<<1,2>>');
  });

  test('toCDN() empty', () => {
    expect(parseCDN('<<>>').toCDN()).toBe('<<>>');
  });

  test('nested: <<1, <<2>>>>', () => {
    const n = parseCDN('<<1, <<2>>>>') as CborEmbeddedCBOR;
    expect(n).toBeInstanceOf(CborEmbeddedCBOR);
    expect(n.items[1]).toBeInstanceOf(CborEmbeddedCBOR);
  });

  test('trailing comma allowed', () => {
    const n = parseCDN('<<1, 2,>>') as CborEmbeddedCBOR;
    expect(n.items).toHaveLength(2);
  });

  test('<<1, 2>>_3 → encodingWidth=3, toCBOR uses 8-byte length header', () => {
    const n = parseCDN('<<1, 2>>_3') as CborEmbeddedCBOR;
    expect(n).toBeInstanceOf(CborEmbeddedCBOR);
    expect(n.encodingWidth).toBe(3);
    // 5b = MT_BYTES | AI_8BYTE; 0000000000000002 = length 2; 01 02 = content
    expect(toHex(n.toCBOR())).toBe('5b00000000000000020102');
  });

  test('<<>>_3 → encodingWidth=3, empty content with 8-byte length', () => {
    const n = parseCDN('<<>>_3') as CborEmbeddedCBOR;
    expect(n.encodingWidth).toBe(3);
    expect(toHex(n.toCBOR())).toBe('5b0000000000000000');
  });

  test('<<1, 2>>_3 toCDN auto round-trips EI', () => {
    const n = parseCDN('<<1, 2>>_3') as CborEmbeddedCBOR;
    expect(n.toCDN()).toBe('<<1,2>>_3');
  });

  test('<<1, 2>>_3 toCDN never suppresses EI', () => {
    const n = parseCDN('<<1, 2>>_3') as CborEmbeddedCBOR;
    expect(n.toCDN({ encodingIndicators: 'never' })).toBe('<<1,2>>');
  });

  test('<<1, 2>> without EI toCDN always emits canonical EI', () => {
    // Content is 2 bytes (01 02), canonical encoding width is _i (≤ 23)
    const n = parseCDN('<<1, 2>>') as CborEmbeddedCBOR;
    expect(n.toCDN({ encodingIndicators: 'always' })).toBe('<<1_i,2_i>>_i');
  });

  describe('a width that is too small for the content', () => {
    const zeros = (length: number) => `h'${'00'.repeat(length)}'`;
    const custom = (item: CborItem): CborExtension => ({
      appStringPrefixes: ['own'],
      parseAppString: () => item,
    });
    // How long the content is: right at the limit, and one byte more
    test.each([
      ['i', 23, (n: number) => zeros(n - 1)],
      ['i', 23, (n: number) => Array(n).fill(1).join()],
      ['i', 23, (n: number) => `"${'a'.repeat(n - 1)}"`],
      ['i', 23, (n: number) => `"é${'a'.repeat(n - 3)}"`],
      ['i', 23, (n: number) => `"a"_2, "${'a'.repeat(n - 7)}"`],
      ['i', 23, (n: number) => `1.5, 1.1, 100000.0, ${zeros(n - 18)}`],
      ['i', 23, (n: number) => `1000, 100000, ${zeros(n - 9)}`],
      ['i', 23, (n: number) => `10000000000, ${zeros(n - 10)}`],
      ['i', 23, (n: number) => `[_ 1, {2: 3}], ${zeros(n - 7)}`],
      ['i', 23, (n: number) => `<<${zeros(n - 2)}>>`],
      ['i', 23, (n: number) => `<<<<1>>_1>>, ${zeros(n - 6)}`],
      ['i', 23, (n: number) => `(_ ${zeros(n - 3)})`],
      ['i', 23, (n: number) => `1(${zeros(n - 2)})`],
      ['0', 255, (n: number) => zeros(n - 2)],
      ['0', 255, (n: number) => `<<${zeros(n - 4)}>>`],
      ['0', 255, (n: number) => `${zeros(n - 4)}, <<1>>`],
      ['1', 65535, (n: number) => zeros(n - 3)],
      ['1', 65535, (n: number) => Array(n).fill(1).join()],
    ])('_%s: %i bytes (%#)', (width, max, content) => {
      const longest = `<<${content(max)}>>_${width}`;
      const node = parseCDN(longest) as CborEmbeddedCBOR;
      expect(node.encodingWidth).toBe(width === 'i' ? 'i' : Number(width));
      expect((node.toJS() as Uint8Array).length).toBe(max);
      expect(parseCDN(node.toCDN()).toCBOR()).toEqual(node.toCBOR());

      const text = `<<${content(max + 1)}>>`;
      const message = `content of more than ${max} bytes does not fit in encoding indicator _${width}`;
      expect(() => parseCDN(`${text}_${width}`)).toThrow(message);
      const onWarning = vi.fn();
      const options = { strict: false, silent: true, onWarning };
      const lax = parseCDN(`${text}_${width}`, options) as CborEmbeddedCBOR;
      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(onWarning.mock.calls[0]![0]).toMatchObject({
        message,
        offset: text.length,
      });
      expect(lax.warnings).toHaveLength(1);
      expect(lax.encodingWidth).toBeUndefined();
      expect(lax.toCBOR()).toEqual(parseCDN(text).toCBOR());
    });

    test('is reported wherever it is', () => {
      const embedded = `<<${zeros(23)}>>_i`;
      for (const text of [
        `[1, ${embedded}]`,
        `24(${embedded})`,
        `<<${embedded}, 1>>`,
        `{1: ${embedded}}`,
        `same<<${embedded}>>`,
      ]) {
        const onWarning = vi.fn();
        const options = { extensions: [same], silent: true, onWarning };
        expect(() => parseCDN(text, options)).toThrow(CdnSyntaxError);
        const offset = text.indexOf('_i');
        expect(onWarning.mock.calls[0]![0].offset).toBe(offset);
      }
    });

    test('`_2` and `_3` always fit', () => {
      const long = zeros(70000);
      for (const [width, head] of [
        [2, 5],
        [3, 9],
      ] as const)
        expect(parseCDN(`<<${long}>>_${width}`).toCBOR().length).toBe(
          70000 + 5 + head
        );
    });

    test('with an item that has an encoding of its own', () => {
      class Own extends CborUint {
        constructor(private readonly size: number) {
          super(0n);
        }
        override _toCBOR(): Uint8Array {
          if (this.size < 0) throw new Error('not today');
          return new Uint8Array(this.size);
        }
      }
      const read = (size: number, width: string) =>
        parseCDN(`<<own''>>_${width}`, { extensions: [custom(new Own(size))] });
      expect(read(23, 'i').toCBOR()).toHaveLength(24);
      expect(() => read(24, 'i')).toThrow('more than 23 bytes');
      expect(() => read(256, '0')).toThrow('more than 255 bytes');
      // That is an error of its own, when it is encoded
      const node = read(-1, 'i') as CborEmbeddedCBOR;
      expect(node.encodingWidth).toBe('i');
      expect(() => node.toCBOR()).toThrow('not today');
    });

    test('for nested ones', () => {
      const nest = (depth: number, width: string) =>
        '<<'.repeat(depth) + zeros(10) + `>>_${width}`.repeat(depth);
      // Each adds its head: one byte with `_i`, or two with `_0`
      const fits = parseCDN(nest(13, 'i'));
      expect((fits.toJS() as Uint8Array).length).toBe(23);
      expect(() => parseCDN(nest(14, 'i'), { silent: true })).toThrow(
        'more than 23 bytes'
      );
      expect((parseCDN(nest(123, '0')).toJS() as Uint8Array).length).toBe(255);
      expect(() => parseCDN(nest(124, '0'), { silent: true })).toThrow(
        'more than 255 bytes'
      );
      // With `strict: false`, all that are too long are reported
      const onWarning = vi.fn();
      const options = { strict: false, silent: true, onWarning };
      const lax = parseCDN(nest(20, 'i'), options);
      expect(onWarning).toHaveBeenCalledTimes(7);
      expect(lax.toCBOR()).toHaveLength(11 + 13 + 2 * 7);
      // One that is too long for `_i` can still fit in `_0`, or not
      for (const [size, count] of [
        [30, 1],
        [252, 1],
        [253, 2],
      ] as const) {
        onWarning.mockClear();
        const text = `<<[<<${Array(size).fill(1).join()}>>_i]>>_0`;
        const node = parseCDN(text, options) as CborEmbeddedCBOR;
        expect(onWarning).toHaveBeenCalledTimes(count);
        const { length } = node.toJS() as Uint8Array;
        expect(length).toBe(size + 3);
        expect(length > 255).toBe(count === 2);
      }
    });

    test('for nested ones that an extension changes', () => {
      const add = (content: CborItem) => {
        const { items } = content as CborEmbeddedCBOR;
        items.push(new CborByteString(new Uint8Array(20)));
        return content;
      };
      const extensions: CborExtension[] = [
        { tagNumbers: [100n], parseTag: (_tag, content) => add(content) },
        {
          appStringPrefixes: ['add'],
          parseAppSequence: (_prefix, items) => add(items[0]!),
        },
      ];
      // Or one that it got before
      let before: CborItem;
      const later: CborExtension = {
        tagNumbers: [100n],
        appStringPrefixes: ['add'],
        parseTag: (_tag, content) => (before = content),
        parseAppString: () => (add(before), new CborUint(0n)),
      };
      for (const [text, extension] of [
        ['<<100(<<1>>_0)>>', extensions[0]!],
        ['<<add<<<<1>>_0>>>>', extensions[1]!],
        ["<<<<100(<<1>>)>>_0,add''>>", later],
      ] as const) {
        const options = { extensions: [extension], silent: true };
        expect(() => parseCDN(`${text}_i`, options)).toThrow(
          'more than 23 bytes'
        );
        const { length } = parseCDN(`${text}_0`, options).toJS() as Uint8Array;
        expect(length).toBe(extension === later ? 26 : 24);
      }
    });

    test('and its items get the options for encoding', () => {
      const encode = vi.fn(() => Uint8Array.of(0));
      const node = Object.assign(new CborUint(0n), { _toCBOR: encode });
      const options = { marker: 1 } as object;
      new CborEmbeddedCBOR([node]).toCBOR(options);
      expect(encode).toHaveBeenCalledWith(expect.objectContaining(options));
    });

    describe('nested ones are only gone through once', () => {
      const countIntegers = (text: string, options?: FromCDNOptions) => {
        const spy = vi.spyOn(CborUint.prototype, '_encodeTo');
        try {
          parseCDN(text, { strict: false, silent: true, ...options });
          return spy.mock.calls.length;
        } finally {
          spy.mockRestore();
        }
      };
      const nest = (content: string, depth: number, width: string) =>
        '<<'.repeat(depth) + content + `>>_${width}`.repeat(depth);
      const ones = (length: number) => Array(length).fill(1).join();

      test.each([
        ['text', (n: number) => `"${'a'.repeat(n)}"`],
        ['bytes', zeros],
        ['many items', (n: number) => `[${'"",'.repeat(n)}]`],
      ])('%s', (_name, long) => {
        expect(countIntegers(nest(`1, ${long(24)}`, 500, 'i'))).toBe(1);
        const content = `${ones(1000)}, ${long(65000)}`;
        expect(countIntegers(nest(content, 50, '1'))).toBe(1000);
        // Neither if it fits
        const short = `${ones(1000)}, ${long(1000)}`;
        expect(countIntegers(nest(short, 50, '1'))).toBe(1000);
      });

      test('with tags for embedded CBOR', () => {
        const text = '24(<<'.repeat(50) + ones(1000) + '>>_1)'.repeat(50);
        expect(countIntegers(text)).toBe(1000);
        // Bytes are decoded, but no other extension is called for these
        const bytes =
          '<<'.repeat(50) + ones(1000) + ",24(h'00')>>_1".repeat(50);
        expect(countIntegers(bytes)).toBe(1050);
      });

      test('for what an extension returns in many places', () => {
        let calls = 0;
        class Own extends CborUint {
          override _toCBOR(): Uint8Array {
            calls++;
            return Uint8Array.of(0x19, 0x03, 0xe8);
          }
        }
        const own = new Own(1000n);
        const tag = new CborTag(1n, new CborUint(1n));
        class Pair extends CborItem {
          override _encodeTo(writer: CborWriter): void {
            tag._encode(writer);
            tag._encode(writer);
          }
          override _toCDN(): string {
            return 'pair';
          }
          override _toJS(): unknown {
            return undefined;
          }
        }
        for (const item of [own, tag, new Pair()]) {
          const node = new CborArray(Array<CborItem>(1000).fill(item));
          const options = { extensions: [custom(node)] };
          // The integer in the tag, or none
          const count = countIntegers("<<own''>>_1", options);
          expect(count).toBe(item === own ? 0 : 1);
        }
        expect(calls).toBe(1);
      });

      test('for strings with many chunks', () => {
        const count = (
          itemClass: typeof CborByteString | typeof CborTextString,
          item: CborItem
        ) => {
          const node = new CborArray(Array<CborItem>(100).fill(item));
          const encode = vi.spyOn(itemClass.prototype, '_encodeTo');
          try {
            parseCDN("<<own''>>_2", { extensions: [custom(node)] });
            return encode.mock.calls.length;
          } finally {
            encode.mockRestore();
          }
        };
        const list = Array.from({ length: 100 });
        const bytes = list.map(() => new CborByteString(new Uint8Array()));
        const text = list.map(() => new CborTextString(''));
        const strings = [
          count(CborByteString, new CborIndefiniteByteString(bytes)),
          count(CborTextString, new CborIndefiniteTextString(text)),
        ];
        expect(strings).toEqual([100, 100]);
      });

      test('for long text', () => {
        const long = new CborTextString('é'.repeat(100));
        const node = new CborArray(Array<CborItem>(100).fill(long));
        const encode = vi.spyOn(TextEncoder.prototype, 'encode');
        try {
          parseCDN("<<own''>>_1", { extensions: [custom(node)] });
          const isLong = ([text]: [string?]) => text === long.value;
          expect(encode.mock.calls.filter(isLong)).toHaveLength(1);
        } finally {
          encode.mockRestore();
        }
      });

      test('with another extension', () => {
        const unused = custom(new CborUint(0n));
        const text = nest(`${ones(1000)}, "${'a'.repeat(65000)}"`, 50, '1');
        for (const [content, width] of [
          [text, 1],
          [nest(ones(1000), 50, '1'), 1],
          [nest(ones(1000), 50, '2'), 2],
        ] as const)
          expect(
            countIntegers(content, { extensions: [unused] }),
            `_${width}`
          ).toBe(1000);
      });
    });

    test('and that an extension changes while it reads `24(...)`', () => {
      const own = new CborEmbeddedCBOR([new CborUint(1n)]);
      const extension: CborExtension = {
        tagNumbers: [100n, 101n],
        parseTag: (tag, content) => {
          if (tag === 101n)
            own.items.push(new CborByteString(new Uint8Array(20)));
          else if (tag === 100n) own.items.push(content);
          return tag === 100n ? own : undefined;
        },
      };
      const options = { extensions: [extension], silent: true };
      // The content of the first item gets longer with the second one
      const text = "<<<<100(2)>>_0, 24(h'd86501')>>";
      expect(() => parseCDN(`${text}_i`, options)).toThrow(
        'more than 23 bytes'
      );
    });

    test('with `_2`, if an extension returns that much', () => {
      const chunk = new CborByteString(new Uint8Array(65533));
      const read = (item: CborItem, options?: FromCDNOptions) =>
        parseCDN("<<own''>>_2", { extensions: [custom(item)], ...options });
      const max = 2 ** 32 - 1;
      // `max` - 5 bytes for the array head, and 65536 for each chunk
      const longest = new CborArray([
        ...Array<CborItem>(65535).fill(chunk),
        new CborByteString(new Uint8Array(max - 5 - 65535 * 65536 - 3)),
      ]);
      const fits = read(longest) as CborEmbeddedCBOR;
      expect(fits.encodingWidth).toBe(2);
      const message = `content of more than ${max} bytes does not fit in encoding indicator _2`;
      const huge = new CborArray(Array<CborItem>(65536).fill(chunk));
      const onWarning = vi.fn();
      const options = { silent: true, onWarning };
      expect(() => read(huge, options)).toThrow(message);
      expect(() =>
        parseCDN("<<own''>>_2", {
          builtinExtensions: [custom(huge)],
          silent: true,
        })
      ).toThrow(message);
      const lax = read(huge, { ...options, strict: false }) as CborEmbeddedCBOR;
      expect(lax.encodingWidth).toBeUndefined();
      expect(onWarning).toHaveBeenCalledTimes(2);
    });

    test('with `_2`, if the options change while they are read', () => {
      const chunk = new CborByteString(new Uint8Array(65533));
      const huge = new CborArray(Array<CborItem>(65536).fill(chunk));
      for (const name of ['extensions', 'builtinExtensions'] as const) {
        let reads = 0;
        const options: FromCDNOptions = {
          silent: true,
          get [name]() {
            return ++reads === 1 ? [custom(huge)] : [];
          },
        };
        expect(() => parseCDN("<<own''>>_2", options)).toThrow(
          'does not fit in encoding indicator _2'
        );
      }
    });

    describe('and `24(...)` is read with the same extensions', () => {
      // Its second result makes the first one longer
      const makeExtension = () => {
        const shared = new CborArray([]);
        const parseTag = vi.fn((tag: bigint) => {
          if (tag === 100n) return shared;
          shared.items.push(new CborByteString(new Uint8Array(16)));
          return new CborUint(1n);
        });
        return { tagNumbers: [100n, 101n], parseTag };
      };
      const text = "<<<<24(h'd86401')>>_0,24(h'd86501')>>_i";
      const names = ['extensions', 'builtinExtensions'] as const;

      test.each(names)('if `%s` is another one when read again', (name) => {
        const extension = makeExtension();
        for (const isFirst of [true, false]) {
          let reads = 0;
          const options: FromCDNOptions = {
            silent: true,
            get [name]() {
              return (++reads === 1) === isFirst ? [extension] : [];
            },
          };
          if (isFirst) {
            expect(() => parseCDN(text, options)).toThrow('more than 23 bytes');
            expect(extension.parseTag).toHaveBeenCalledTimes(2);
          } else {
            const node = parseCDN(text, options) as CborEmbeddedCBOR;
            expect(node.encodingWidth).toBe('i');
            expect(node.toCBOR()).toHaveLength(15);
            expect(extension.parseTag).not.toHaveBeenCalled();
          }
          expect(reads).toBe(1);
          extension.parseTag.mockClear();
        }
      });

      test.each(names)('if `onWarning` adds one to `%s`', (name) => {
        const extension = makeExtension();
        const list: CborExtension[] = [];
        const node = parseCDN(`[1 _i,${text}]`, {
          strict: false,
          [name]: list,
          onWarning: () => list.push(extension),
        }) as CborArray;
        expect(list).toHaveLength(1);
        expect(extension.parseTag).not.toHaveBeenCalled();
        expect((node.items[1] as CborEmbeddedCBOR).encodingWidth).toBe('i');
        expect(node.toCBOR()).toHaveLength(17);
      });

      test('and so is `NaN`, which may have to avoid `float`', () => {
        const reads = { extensions: 0, builtinExtensions: 0 };
        const options: FromCDNOptions = {
          get extensions() {
            reads.extensions++;
            return [custom(new CborUint(0n))];
          },
          get builtinExtensions() {
            return ++reads.builtinExtensions === 1 ? ([] as []) : undefined;
          },
        };
        parseCDN("[NaN,own'',24(h'f97e00'),NaN]", options);
        expect(reads).toEqual({ extensions: 1, builtinExtensions: 1 });
      });
    });

    test('for nested ones that `onWarning` changes', () => {
      const parse = (text: string, message: string) => {
        const shared = new CborArray([]);
        let isChanged = false;
        const node = parseCDN(text, {
          strict: false,
          extensions: [custom(shared)],
          onWarning: (warning) => {
            if (isChanged || !warning.message.includes(message)) return;
            isChanged = true;
            shared.items.push(new CborByteString(new Uint8Array(20)));
          },
        }) as CborEmbeddedCBOR;
        expect(isChanged).toBe(true);
        expect(node.encodingWidth).toBeUndefined();
        expect((node.toJS() as Uint8Array).length).toBeGreaterThan(23);
        expect(node.toCBOR()[0]).toBe(0x58);
      };
      parse("<<<<own''>>_0,1 _i>>_i", 'whitespace');
      parse("<<<<own''>>_0,'\\q'>>_i", 'escape');
      parse("<<<<own''>>_0,b32'AA'>>_i", 'b32');
      // What is reported for the width itself
      parse("<<<<<<own''>>_0,'0123456789012345678901234'>>_i>>_i", 'more than');
    });

    test('with an item that is in several places', () => {
      // Three times 6 bytes, after one for the array
      const shared = new CborArray([new CborByteString(new Uint8Array(4))]);
      const items = (length: number) => [
        shared,
        new CborByteString(new Uint8Array(length)),
        shared,
        shared,
      ];
      const read = (length: number) =>
        parseCDN("<<own''>>_i", {
          extensions: [custom(new CborArray(items(length)))],
          silent: true,
        });
      expect((read(3).toJS() as Uint8Array).length).toBe(23);
      expect(() => read(4)).toThrow('more than 23 bytes');
    });

    test('with an item that contains itself', () => {
      const items: CborItem[] = [new CborByteString(new Uint8Array(100))];
      const node = new CborArray(items);
      items.push(node);
      const encode = vi.spyOn(items[0] as CborByteString, '_encodeTo');
      for (const width of ['i', '0', '1', '2']) {
        encode.mockClear();
        const options = { extensions: [custom(node)], silent: true };
        expect(() => parseCDN(`<<own''>>_${width}`, options)).toThrow(
          'does not fit'
        );
        expect(encode).toHaveBeenCalledTimes(1);
      }
    });

    test('is found without going through everything', () => {
      // 2 ** 40 items, but only 41 nodes
      for (const wrap of [
        (item: CborItem) => new CborArray([item, item]),
        (item: CborItem) => new CborEmbeddedCBOR([item, item]),
        (item: CborItem) => new CborMap([[item, item]]),
        (item: CborItem) =>
          new CborAppSeqResult(
            new CborTag(1n, new CborArray([item, item])),
            ''
          ),
      ]) {
        let node: CborItem = new CborUint(0n);
        for (let i = 0; i < 40; i++) node = wrap(node);
        for (const width of ['i', '0', '1', '2'])
          expect(() =>
            parseCDN(`<<own''>>_${width}`, {
              extensions: [custom(node)],
              silent: true,
            })
          ).toThrow('does not fit');
      }
    });
  });

  test('<<1, 2>>_1 toCDN always emits stored EI', () => {
    const n = parseCDN('<<1, 2>>_1') as CborEmbeddedCBOR;
    expect(n.toCDN({ encodingIndicators: 'always' })).toBe('<<1_i,2_i>>_1');
  });
});

describe('parseCDN — base32 / base32hex byte strings', () => {
  // b32'...' — RFC 4648 §6 alphabet: A-Z 2-7
  test("b32'AEBAGBA' decodes correctly", () => {
    // AEBAGBA = [0x01, 0x02, 0x03, 0x04]
    const n = parseCDN("b32'AEBAGBA'", { extensions: [b32] }) as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
    expect(n.ednEncoding).toBe('base32');
  });
  test('b32 round-trips via toCDN', () => {
    const n = parseCDN("b32'AEBAGBA'", { extensions: [b32] });
    expect(n.toCDN()).toBe("b32'AEBAGBA'");
  });
  test("b32'GE======' (padded) is accepted", () => {
    // GE====== = [0x31]
    const n = parseCDN("b32'GE======'", {
      extensions: [b32],
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x31]));
  });
  test('b32 strips long optional padding without regex backtracking', () => {
    const n = parseCDN(`b32'GE${'='.repeat(4096)}'`, {
      extensions: [b32],
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x31]));
  });
  test('b32 accepts lowercase', () => {
    const n = parseCDN("b32'aebagba'", { extensions: [b32] }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  });
  test('b32 accepts whitespace and # comment', () => {
    const n = parseCDN("b32'AEBA # first two bytes\nGBA'", {
      extensions: [b32],
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  });
  test('b32 accepts /.../ block comment', () => {
    const n = parseCDN("b32'AEBA /mid/ GBA'", {
      extensions: [b32],
    }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  });
  test('b32 invalid character throws SyntaxError', () => {
    expect(() => parseCDN("b32'1!'", { extensions: [b32] })).toThrow(
      SyntaxError
    );
  });
  // RFC 4648: invalid unpadded lengths (mod 8 ∈ {1, 3, 6})
  test("b32'A' (length 1 mod 8) throws SyntaxError", () => {
    expect(() => parseCDN("b32'A'", { extensions: [b32] })).toThrow(
      SyntaxError
    );
  });
  test("b32'AAA' (length 3 mod 8) throws SyntaxError", () => {
    expect(() => parseCDN("b32'AAA'", { extensions: [b32] })).toThrow(
      SyntaxError
    );
  });
  test("b32'AAAAAA' (length 6 mod 8) throws SyntaxError", () => {
    expect(() => parseCDN("b32'AAAAAA'", { extensions: [b32] })).toThrow(
      SyntaxError
    );
  });
  // RFC 4648 §3.5: non-zero trailing bits must be rejected
  test("b32'AB' non-zero trailing bits throws SyntaxError", () => {
    // A=0, B=1 → 00000 00001 → 1 byte (8 bits) + 2 trailing bits = 01 (non-zero)
    expect(() => parseCDN("b32'AB'", { extensions: [b32] })).toThrow(
      SyntaxError
    );
  });
  test("b32'AA' zero trailing bits is valid (0x00)", () => {
    // A=0, A=0 → 00000 00000 → 1 byte = 0x00, trailing 2 bits = 00 (zero)
    const n = parseCDN("b32'AA'", { extensions: [b32] }) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x00]));
  });

  // h32'...' — RFC 4648 §7 alphabet: 0-9 A-V
  test("h32'04106' decodes correctly", () => {
    // 04106 in base32hex = [0x01, 0x02, 0x03]
    const n = parseCDN("h32'04106'", { extensions: [h32] }) as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
    expect(n.ednEncoding).toBe('base32hex');
  });
  test('h32 round-trips via toCDN', () => {
    const n = parseCDN("h32'04106'", { extensions: [h32] });
    expect(n.toCDN()).toBe("h32'04106'");
  });
  test('h32 invalid character throws SyntaxError', () => {
    expect(() => parseCDN("h32'ZZ'", { extensions: [h32] })).toThrow(
      SyntaxError
    );
  });

  // Unterminated block comments must throw (regression guard: previously caught by tokenizer)
  test("b32'AE /* unterminated' throws SyntaxError", () => {
    expect(() =>
      parseCDN("b32'AE /* unterminated'", { extensions: [b32] })
    ).toThrow(SyntaxError);
  });
  test("b32'AE /unterminated' throws SyntaxError", () => {
    expect(() =>
      parseCDN("b32'AE /unterminated'", { extensions: [b32] })
    ).toThrow(SyntaxError);
  });
  test('b32` AE /* unterminated` throws SyntaxError', () => {
    expect(() =>
      parseCDN('b32`AE /* unterminated`', { extensions: [b32] })
    ).toThrow(SyntaxError);
  });
  test('b32` AE /unterminated` throws SyntaxError', () => {
    expect(() =>
      parseCDN('b32`AE /unterminated`', { extensions: [b32] })
    ).toThrow(SyntaxError);
  });
});

// ─── app-rstring: prefix + backtick raw string (§2.3.3 / app-rstring) ──────────

describe('parseCDN — app-rstring (prefix + backtick)', () => {
  test('h`0102` → CborByteString [0x01, 0x02]', () => {
    const n = parseCDN('h`0102`') as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });

  test('h`01 02 03` with whitespace', () => {
    const n = parseCDN('h`01 02 03`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
  });

  test('b64`AQID` → CborByteString [0x01, 0x02, 0x03]', () => {
    const n = parseCDN('b64`AQID`') as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
  });

  test('IP`192.0.2.42` → app-string extension picks it up', () => {
    const n = parseCDN('IP`192.0.2.42`');
    // IP extension handles this — same result as IP'192.0.2.42'
    const expected = parseCDN("IP'192.0.2.42'");
    expect(n.toCDN()).toBe(expected.toCDN());
  });

  test('dt`2013-03-21T20:04:00Z` → same as dt app-string', () => {
    const n = parseCDN('dt`2013-03-21T20:04:00Z`');
    const expected = parseCDN("dt'2013-03-21T20:04:00Z'");
    expect(n.toCDN()).toBe(expected.toCDN());
  });

  test('multi-backtick delimiter for app-rstring', () => {
    // h``0102`` - double backtick delimiter
    const n = parseCDN('h``0102``') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });

  // ── §6.3.3: h`` with block comments and ellipsis ──────────────────────────

  test('h`` with / block comment / (§6.3.3)', () => {
    const n = parseCDN('h`01 /first byte/ 02`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });

  test('h`` with multi-word block comment', () => {
    const n = parseCDN('h`dead /skip this/ beef`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  test('h`` with # line comment (§6.3.3)', () => {
    const n = parseCDN('h`01 # first byte\n02`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0x01, 0x02]));
  });

  test('h`` with trailing # comment before closing delimiter (§6.3.3)', () => {
    const n = parseCDN('h`\n  deadbeef\n  # the bytes\n`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  test('h`` with ellipsis produces CborEllipsis (§6.3.3)', () => {
    const n = parseCDN('h`01...ff`');
    expect(n).toBeInstanceOf(CborEllipsis);
  });

  test('h`` ellipsis with surrounding comments', () => {
    const n = parseCDN('h`\n  01 /start/\n  ... # elided\n  ff\n`');
    expect(n).toBeInstanceOf(CborEllipsis);
  });

  // ── §6.3.4: b64`` with # line comments ───────────────────────────────────

  test('b64`` with # line comment (§6.3.4)', () => {
    const n = parseCDN('b64`AQID # first three\nBA==`') as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  test('b64`` with trailing # comment before closing delimiter', () => {
    const n = parseCDN(
      'b64`\n  AQIDBA==\n  # these are the bytes [1,2,3,4]\n`'
    ) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  test('b64`` multiline with # comments between chunks', () => {
    const n = parseCDN(
      'b64`\n  AQID # first three bytes\n  BA== # fourth byte\n`'
    ) as CborByteString;
    expect(n.value).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  // ── b32`` and h32`` support same comment grammar as quoted b32''/h32'' ────

  test("b32`` with / block comment / (same as b32'')", () => {
    // AEBA = [0x01, 0x02] in base32
    const quoted = parseCDN("b32'AEBA'", {
      extensions: [b32],
    }) as CborByteString;
    const raw = parseCDN('b32`AEBA`', { extensions: [b32] }) as CborByteString;
    expect(raw.value).toEqual(quoted.value);
  });

  test('b32`` with / block comment / does not regress', () => {
    const n = parseCDN('b32`AE /skip/ BA`', {
      extensions: [b32],
    }) as CborByteString;
    const expected = parseCDN("b32'AEBA'", {
      extensions: [b32],
    }) as CborByteString;
    expect(n.value).toEqual(expected.value);
  });

  test('h32`` with # line comment', () => {
    // "00" in base32hex encodes a single zero byte
    const n = parseCDN('h32`00 # comment\n`', {
      extensions: [h32],
    }) as CborByteString;
    expect(n).toBeInstanceOf(CborByteString);
    expect(n.value).toEqual(new Uint8Array([0x00]));
  });
});

describe('parseCDN — pluggable app-string extensions', () => {
  test("user-defined extension: myext'hello' → CborTextString", () => {
    const result = parseCDN("myext'hello'", {
      extensions: [
        {
          appStringPrefixes: ['myext'],
          parseAppString: (_p, s) => new CborTextString(s + '!'),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborTextString);
    expect((result as CborTextString).value).toBe('hello!');
  });

  test('user extension overrides built-in dt', () => {
    const result = parseCDN("dt'custom'", {
      extensions: [
        {
          appStringPrefixes: ['dt'],
          parseAppString: (_p, s) => new CborTextString(s),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborTextString);
    expect((result as CborTextString).value).toBe('custom');
  });

  test('unknown extension produces CPA999 stand-in by default', () => {
    expect(parseCDN("unknown'hello'")).toBeInstanceOf(CborUnresolvedAppExt);
  });

  // The CPA999 tag has no place for it. It is valid, so that's only a hint.
  describe('encoding indicator of an unresolved literal', () => {
    const later: CborExtension = {
      appStringPrefixes: ['later'],
      preserveAppSeqSource: 'optional',
      parseAppString: (prefix, content) =>
        new CborUnresolvedAppExt(prefix, [new CborTextString(content)]),
    };

    test.each<[text: string, offset: number, repaired: string]>([
      ["unk'a'_1", 6, "unk'a'"],
      ['unk`a`_i', 6, "unk'a'"],
      ['unk<<1>>_1', 8, 'unk<<1>>'],
      ['unk<<"a">>_0', 10, "unk'a'"],
      ["[1, unk'a'_3]", 10, "[1,unk'a']"],
      // As the extension was told the width, `later'a'` may be something else
      ["later'a'_2", 8, '999(["later","a"])'],
      ["same<<unk'a'>>_1", 14, "same<<unk'a'>>"],
      ["same<<same<<unk'a'>>>>_1", 22, "same<<same<<unk'a'>>>>"],
      // Nor is it in the source that is kept of what it is in
      ["same<<unk'a'_1>>", 12, "unk'a'"],
      ["same<<same<<unk'a'_1>>>>", 18, "unk'a'"],
      ["52([unk'a'_1])", 10, "52([unk'a'])"],
    ])('%s', (text, offset, repaired) => {
      const hint = {
        message: expect.stringContaining('is ignored'),
        offset,
        endOffset: offset + 2,
        hint: true,
      };
      for (const strict of [true, false]) {
        const warnings: ParseWarning[] = [];
        const node = parseCDN(text, {
          strict,
          extensions: [same, later],
          preserveComments: true,
          onWarning: (w) => warnings.push(w),
        });
        expect(warnings).toMatchObject([hint]);
        expect(
          node.toCDN({ preserveAppPrefix: true, preserveComments: true })
        ).toBe(repaired);
      }
    });

    test('does not change what an extension returns', () => {
      const first: CborExtension = {
        appStringPrefixes: ['x'],
        preserveAppSeqSource: true,
        parseAppSequence: (_prefix, items) => items[0]!,
      };
      const options = { extensions: [first], silent: true };
      const without = parseCDN(`unk<<x<<"a",unk'b'>>>>`, options);
      const node = parseCDN(`unk<<x<<"a",unk'b'_1>>>>`, options);
      expect(toHex(node.toCBOR())).toBe(toHex(without.toCBOR()));
      expect(node.toCDN({ appPrefix: false })).toBe('999(["unk",["a"]])');
      expect(node.toCDN()).not.toContain('_1');
    });

    test('is not in the source of a wrapper that an extension returns', () => {
      const first: CborExtension = {
        appStringPrefixes: ['x'],
        preserveAppSeqSource: 'optional',
        parseAppSequence: (_prefix, items) => items[0]!,
      };
      const node = parseCDN("x<<same<<unk'a'_1>>>>", {
        extensions: [first, same],
        silent: true,
      });
      expect(node.toCDN()).toBe("unk'a'");
      expect(node.toCDN({ preserveAll: true })).toBe("unk'a'");
    });

    test('one after nested app-sequences is still applied to other items', () => {
      const node = parseCDN('same<<same<<1>>>>_1', { extensions: [same] });
      expect(toHex(node.toCBOR())).toBe('190001');
      expect(node.toCDN({ appPrefix: false })).toBe('1_1');
    });

    describe.each(['seal', 'preventExtensions'] as const)(
      'a node that takes no new properties: Object.%s()',
      (method) => {
        const closed: CborExtension = {
          appStringPrefixes: ['x'],
          parseAppSequence: (_prefix, items) => Object[method](items[0]!),
        };
        test.each([
          // Without and with a source of its own
          ['x<<100(1)>>_2', 'da0000006401', '100_2(1)'],
          ['x<<1(2)>>_2', 'da0000000102', "DT'1970-01-01T00:00:02Z'_2"],
          ['x<<same<<1>>>>_1', '190001', '1_1'],
        ])('%s', (text, hex, cdn) => {
          for (const strict of [true, false]) {
            const extensions = [closed, same];
            const node = parseCDN(text, { strict, extensions });
            expect(toHex(node.toCBOR())).toBe(hex);
            expect(node.toCDN()).toBe(cdn);
          }
        });

        test.each([true, 'optional'] as const)(
          'an ignored indicator in it, with preserveAppSeqSource: %s',
          (preserveAppSeqSource) => {
            const extensions = [{ ...closed, preserveAppSeqSource }];
            const options = { extensions, silent: true };
            for (const text of ["x<<unk'a'_1>>", "x<<52([unk'a'_1])>>"]) {
              const node = parseCDN(text, options);
              const cdn = node.toCDN({ preserveAll: true });
              expect(cdn).toBe(text.slice(3, -2).replace('_1', ''));
            }
          }
        );
      }
    );

    test('the marks for stale sources are not enumerable', () => {
      const keys = (text: string) =>
        Object.keys(parseCDN(text, { extensions: [same], silent: true }));
      expect(keys("same<<unk'a'_1>>")).toEqual(keys("same<<unk'a'>>"));
    });

    // Also for what isn't a hint, and if the extension reports it
    test.each([
      "same<<unk'a'>>_1",
      "later'a'_1",
      "unk'a'_1",
      'same<<300>>_0',
      "dt'2024-01-01T00:00:00Z'_0",
      "bad'a'",
      'bad<<1>>',
      "b64'AB'",
    ])('what onWarning() throws gets to the caller: %s', (text) => {
      const bad: CborExtension = {
        appStringPrefixes: ['bad'],
        parseAppString: (_prefix, _content, onError) => {
          onError?.('wrong');
          return new CborUint(1n);
        },
        parseAppSequence: (_prefix, items, onError) => {
          onError?.('wrong');
          return items[0]!;
        },
      };
      // A plain `SyntaxError` of an extension would be replaced
      for (const error of [new Error('stop'), new SyntaxError('stop')])
        for (const strict of [true, false]) {
          const onWarning = vi.fn(() => {
            if (onWarning.mock.calls.length === 1) throw error;
          });
          let thrown: unknown;
          try {
            parseCDN(text, {
              strict,
              extensions: [same, later, bad],
              onWarning,
            });
          } catch (e) {
            thrown = e;
          }
          expect(thrown).toBe(error);
          expect(onWarning).toHaveBeenCalledTimes(1);
        }
    });

    describe('an extension that writes `appSeqSource` by itself', () => {
      class OwnTag extends CborTag {
        override _toCDN(options: ToCDNOptions | undefined, depth: number) {
          return options?.preserveAppPrefix && this.appSeqSource
            ? this.appSeqSource
            : super._toCDN(options, depth);
        }
      }
      // As in extensions for versions without the last argument, `node`
      class DecidingTag extends CborTag {
        override _toCDN(options: ToCDNOptions | undefined, depth: number) {
          const decision = decideTaggedAppSeqRendering(
            options,
            this.appSeqSource,
            this.ednSource,
            this.appSeqSourceFeatures,
            this.appSeqEncodingEditsComplete
          );
          return decision === 'verbatim' || decision === 'adjusted'
            ? this.appSeqSource!
            : super._toCDN(options, depth);
        }
      }

      describe.each([OwnTag, DecidingTag])('%o', (Tag) => {
        const own: CborExtension = {
          tagNumbers: [100n],
          appStringPrefixes: ['own'],
          preserveAppSeqSource: 'optional',
          parseTag: (tag, content) => new Tag(tag, content),
          parseAppString: (_prefix, _content, _onError, options) =>
            new Tag(100n, new CborUint(1n, options)),
          parseAppSequence: (_prefix, items) => new Tag(100n, items[0]!),
        };
        test.each([
          ["100(unk'a'_1)", "100(unk'a')"],
          ['100(simple(5_1))', '100(simple(5))'],
          ["own<<unk'a'_1>>", "100(unk'a')"],
          // On one line, so that only the inner notation can be written
          ['same<<\nsame<<100(1)>>\n>>_2', '100_2(1)'],
          // Not `own'x'_2`, as the extension is told that width
          ["same<<\nown'x'>>_2", '100_2(1)'],
          ['same<<\nown<<1>>>>_2', '100_2(1)'],
          // What can be used still is
          ['100( 1 )', '100( 1 )'],
          ['own<< 1 >>_2', 'own<< 1 >>_2'],
        ])('%j', (text, cdn) => {
          const extensions = [same, own];
          const options = { extensions, strict: false, silent: true };
          const node = parseCDN(text, options);
          expect(node.toCDN({ preserveAppPrefix: true })).toBe(cdn);
          const onWarning = vi.fn();
          const again = parseCDN(cdn, { extensions, onWarning });
          expect(toHex(again.toCBOR())).toBe(toHex(node.toCBOR()));
          expect(onWarning).not.toHaveBeenCalled();
        });

        test('that another extension has made read-only', () => {
          const lock: CborExtension = {
            appStringPrefixes: ['lock'],
            parseAppSequence: (_prefix, [item]) =>
              Object.defineProperty(item!, 'appSeqSource', { writable: false }),
          };
          const node = parseCDN('lock<<100(1)>>_2', {
            extensions: [own, lock],
          });
          expect(node.toCDN({ preserveAppPrefix: true })).toBe('100_2(1)');
        });
      });
    });

    describe.each([undefined, true, 'optional'] as const)(
      'an extension that changes its arguments, preserveAppSeqSource: %s',
      (preserveAppSeqSource) => {
        const add = (item: CborItem, added: CborItem) => {
          while (item instanceof CborAppSeqResult) item = item.inner;
          ((item as CborTag).content as CborArray).items.push(added);
        };
        const extensions: CborExtension[] = [
          same,
          {
            appStringPrefixes: ['add', 'addin'],
            preserveAppSeqSource,
            parseAppSequence: (prefix, [first, second]) => {
              add(first!, second!);
              return prefix === 'add' ? first! : new CborArray([first!]);
            },
          },
          {
            tagNumbers: [100n],
            preserveAppSeqSource,
            parseTag: (tag, content) => {
              add((content as CborArray).items[0]!, new CborUint(2n));
              return new CborTag(tag, content);
            },
          },
        ];
        test.each([
          ["add<<52([1]),unk'a'_1>>", "52([1,unk'a'])"],
          ["add<<99([1]),unk'a'_1>>", "99([1,unk'a'])"],
          ["add<<same<<52([1])>>,unk'a'_1>>", "52([1,unk'a'])"],
          ["addin<<52([1]),unk'a'_1>>", "[52([1,unk'a'])]"],
          ["same<<[addin<<\n52([1]),2>>,unk'a'_1]>>", "[[52([1,2])],unk'a']"],
          ['same<<same<<\naddin<<52([1]),2>>>>>>_1', '[_1 52([1,2])]'],
          ['same<<\nadd<<52([1]),2>>>>_2', '52_2([1,2])'],
          ["100([52([1]),unk'a'_1])", "100([52([1,2]),unk'a'])"],
        ])('%j', (text, cdn) => {
          const node = parseCDN(text, { extensions, silent: true });
          const written = node.toCDN({ preserveAppPrefix: true });
          expect(written).toBe(cdn);
          // Without the extensions, as the change is in there now
          expect(toHex(parseCDN(written).toCBOR())).toBe(toHex(node.toCBOR()));
        });
      }
    );

    test.each([
      ['lock<<1(2)>>_2', 'da0000000102', '1_2(2)'],
      ['lock<<52([1])>>_2', 'da000000348101', '52_2([1])'],
      ["lock<<ip'1.2.3.4'>>_2", '5a0000000401020304', "ip'1.2.3.4'_2"],
      ["lock<<1(2),unk'a'_1>>", 'c102', '1(2)'],
    ])('a read-only `appSeqSource`: %s', (text, hex, cdn) => {
      for (const configurable of [true, false])
        for (const strict of [true, false]) {
          const lock: CborExtension = {
            appStringPrefixes: ['lock'],
            parseAppSequence: (_prefix, [item]) =>
              Object.defineProperty(item!, 'appSeqSource', {
                writable: false,
                configurable,
              }),
          };
          const options = { extensions: [lock], strict, silent: true };
          const node = parseCDN(text, options);
          expect(toHex(node.toCBOR())).toBe(hex);
          expect(node.toCDN({ preserveAppPrefix: true })).toBe(cdn);
        }
    });

    test.each([true, 'optional'] as const)(
      'changed arguments in a new tag, preserveAppSeqSource: %s',
      (preserveAppSeqSource) => {
        class OwnTag extends CborTag {
          override _toCDN(options: ToCDNOptions | undefined, depth: number) {
            return options?.preserveAppPrefix && this.appSeqSource
              ? this.appSeqSource
              : super._toCDN(options, depth);
          }
        }
        const own: CborExtension = {
          appStringPrefixes: ['own'],
          preserveAppSeqSource,
          parseAppSequence: (_prefix, [first, second]) => {
            ((first as CborTag).content as CborArray).items.push(second!);
            return new OwnTag(100n, first!);
          },
        };
        const extensions = [same, own];
        const node = parseCDN('same<<\nown<<52([1]),2>>>>_0', { extensions });
        expect(toHex(node.toCBOR())).toBe('d864d834820102');
        expect(node.toCDN({ preserveAppPrefix: true })).toBe(
          '100_0(52([1,2]))'
        );
      }
    );

    describe.each([undefined, true, 'optional'] as const)(
      'a byte string of an extension, preserveAppSeqSource: %s',
      (preserveAppSeqSource) => {
        const bytesFor = (
          width: EncodingWidth | undefined,
          ednSource?: string
        ) =>
          new CborByteString(Uint8Array.of(Number(width ?? 9)), { ednSource });
        const extensions: CborExtension[] = [
          same,
          {
            // Told the width, which is part of the value here
            appStringPrefixes: ['own', 'src'],
            preserveAppSeqSource,
            parseAppString: (prefix, _content, _onError, options) =>
              bytesFor(
                options?.encodingWidth,
                prefix === 'src' ? "src'x'" : undefined
              ),
            parseAppSequence: (_prefix, items) => items[0]!,
          },
          {
            appStringPrefixes: ['copy'],
            preserveAppSeqSource,
            parseAppSequence: (_prefix, [item]) => {
              const { ednSource } = item as CborByteString;
              return bytesFor(undefined, ednSource);
            },
          },
          {
            appStringPrefixes: ['wide'],
            preserveAppSeqSource,
            parseAppSequence: (_prefix, [item]) => {
              (item as CborByteString).encodingWidth = 2;
              return item!;
            },
          },
        ];
        test.each([
          ["own<<own'x',unk'a'_1>>_2", "h'09'_2", '5a0000000109'],
          ["own<<src'x',unk'a'_1>>_2", "h'09'_2", '5a0000000109'],
          ["copy<<own'x',unk'a'_1>>_2", "h'09'_2", '5a0000000109'],
          ["wide<<own'x'_1,unk'a'_1>>", "h'01'_2", '5a0000000101'],
          ["same<<\nown<<own'x'>>>>_2", "h'09'_2", '5a0000000109'],
          // What the library reads means the same with another indicator
          ["wide<<h'01'_1,unk'a'_1>>", "h'01'_2", '5a0000000101'],
          ["wide<<'a',unk'a'_1>>", "'a'_2", '5a0000000161'],
          ["wide<<b32'ME'_1,unk'a'_1>>", "b32'ME'_2", '5a0000000161'],
          ["same<<\nb32'ME'>>_2", "b32'ME'_2", '5a0000000161'],
        ])('%j', (text, cdn, hex) => {
          const all = { extensions: [...extensions, b32], silent: true };
          const node = parseCDN(text, all);
          expect(toHex(node.toCBOR())).toBe(hex);
          const written = node.toCDN({ preserveAll: true });
          expect(written).toBe(cdn);
          expect(toHex(parseCDN(written, all).toCBOR())).toBe(hex);
        });

        test('with an indicator of its own', () => {
          for (const text of ["own'x'_2", "src'x'_2"]) {
            const node = parseCDN(text, { extensions });
            expect(toHex(node.toCBOR())).toBe('5a0000000102');
            if (preserveAppSeqSource !== 'optional' || text[0] === 's')
              expect(node.toCDN({ preserveByteString: true })).toBe(text);
          }
        });
      }
    );

    test.each([
      // Which comments the literal can have says nothing about the width
      [
        { ednSource: "own'x'", ednCommentSyntax: 'in-string' as const },
        "own<<own'x',unk'a'_1>>_2",
        "h'09'_2",
      ],
      [
        { ednSource: "b32'x'", ednCommentSyntax: 'in-string' as const },
        "own<<b32'x',unk'a'_1>>_2",
        "h'09'_2",
      ],
      // One that the extension has chosen, and that wasn't in the input
      [{ encodingWidth: 1 as const }, "own<<own'x',unk'a'_1>>", "h'09'_1"],
      [{ encodingWidth: 1 as const }, "own<<own'x'_2,unk'a'_1>>", "h'02'_1"],
      [{ encodingWidth: 1 as const }, "own<<own'x'_1,unk'a'_1>>", "own'x'_1"],
      [{}, "own<<own'x'_1,unk'a'_1>>", "own'x'_1"],
      [{}, "own<<own'x',unk'a'_1>>", "own'x'"],
    ])('a byte string of an extension with %j: %s', (made, text, cdn) => {
      const own: CborExtension = {
        appStringPrefixes: ['own', 'b32'],
        preserveAppSeqSource: true,
        parseAppString: (_prefix, _content, _onError, options) =>
          new CborByteString(
            Uint8Array.of(Number(options?.encodingWidth ?? 9)),
            made
          ),
        parseAppSequence: (_prefix, items) => items[0]!,
      };
      const options = { extensions: [own], silent: true };
      const node = parseCDN(text, options);
      expect(node.toCDN({ preserveAll: true })).toBe(cdn);
      // Nor is an indicator added or removed if that is asked for
      for (const encodingIndicators of ['auto', 'always', 'never'] as const) {
        const written = node.toCDN({ preserveAll: true, encodingIndicators });
        expect(parseCDN(written, options).toJS()).toEqual(node.toJS());
      }
    });

    describe('a byte string of an extension with `ednEncoding: "base32"`', () => {
      const bytesFor = (width: EncodingWidth | undefined) =>
        new CborByteString(Uint8Array.of(Number(width ?? 9)), {
          ednEncoding: 'base32',
        });
      const own: CborExtension = {
        appStringPrefixes: ['own', 'in'],
        preserveAppSeqSource: true,
        parseAppString: (_prefix, _content, _onError, options) =>
          bytesFor(options?.encodingWidth),
        parseAppSequence: (prefix, items) =>
          prefix === 'own'
            ? items[0]!
            : new CborArray([
                items[0]!,
                new CborIndefiniteByteString([bytesFor(5 as EncodingWidth)]),
              ]),
      };
      test.each([
        ["own<<own'x',unk'a'_1>>_2", "h'09'_2"],
        ["in<<own'x'_1,unk'a'_1>>", "[own'x'_1,(_ h'05')]"],
        ["in<<own<<own'x'>>,unk'a'_1>>_1", "[_1 own'x',(_ h'05')]"],
      ])('%s', (text, cdn) => {
        const options = { extensions: [own], silent: true };
        const node = parseCDN(text, options);
        expect(node.toCDN({ preserveAll: true })).toBe(cdn);
        for (const written of [cdn, node.toCDN()])
          expect(toHex(parseCDN(written, options).toCBOR())).toBe(
            toHex(node.toCBOR())
          );
      });

      test.each([true, false])('on its own, strict: %s', (strict) => {
        const options = {
          extensions: [{ ...own, preserveAppSeqSource: undefined }],
          strict,
          silent: true,
        };
        const node = parseCDN("52([own'x',unk'a'_1])", options);
        const written = node.toCDN({ preserveAppPrefix: true });
        expect(written).toBe("52([h'09',unk'a'])");
        expect(toHex(parseCDN(written, options).toCBOR())).toBe(
          toHex(node.toCBOR())
        );
      });

      test('that it returns again and again', () => {
        const shared = [
          bytesFor(undefined),
          new CborUnresolvedAppExt('own', [new CborTextString('x')]),
        ];
        const cached: CborExtension = {
          appStringPrefixes: ['own'],
          parseAppSequence: () => new CborArray([...shared]),
        };
        const all = { extensions: [cached, b32, h32], silent: true };
        const some = { extensions: [cached], silent: true };
        const first = parseCDN('own<<1>>', all);
        expect(first.toCDN()).toBe("[b32'BE',own'x']");
        const second = parseCDN("[own<<unk'a'_1>>]", some);
        for (const again of [first, parseCDN('own<<1>>', all)])
          expect(again.toCDN()).toBe("[b32'BE',own'x']");
        expect(second.toCDN()).toBe('[[h\'09\',999(["own","x"])]]');
        // What a callback gets hasn't any internal options
        const itemOptions = vi.fn();
        second.toCDN({ itemOptions });
        for (const [, { options }] of itemOptions.mock.calls)
          expect(Object.getOwnPropertySymbols(options)).toEqual([]);
      });

      test('is still written as b32 if that can be read', () => {
        const extensions = [own, b32, h32];
        const node = parseCDN("own<<own'x',unk'a'_1>>", { extensions });
        expect(node.toCDN()).toBe("b32'BE'");
      });
    });

    test.each([Object.seal, Object.preventExtensions])(
      'a byte string that takes no new properties: %o',
      (close) => {
        const own: CborExtension = {
          appStringPrefixes: ['own'],
          preserveAppSeqSource: true,
          parseAppString: (_prefix, _content, _onError, options) =>
            close(
              new CborByteString(
                Uint8Array.of(Number(options?.encodingWidth ?? 9)),
                { ednSource: "own'x'" }
              )
            ) as CborByteString,
          parseAppSequence: (_prefix, [item]) => {
            Reflect.set(item!, 'encodingWidth', undefined);
            return item!;
          },
        };
        const options = { extensions: [own], silent: true };
        const node = parseCDN("own<<own'x'_1,unk'a'_1>>", options);
        expect(toHex(node.toCBOR())).toBe('4101');
        expect(node.toCDN({ preserveAll: true })).toBe("h'01'");
      }
    );

    test('only a date-time is asked for the value that it is encoded as', () => {
      class OwnTag extends CborTag {
        get value(): never {
          throw new Error('value');
        }
        get _encodedValue(): never {
          throw new Error('_encodedValue');
        }
        override _toCDN(options: ToCDNOptions | undefined, depth: number) {
          const decision = decideTaggedAppSeqRendering(
            options,
            this.appSeqSource,
            this.ednSource,
            this.appSeqSourceFeatures,
            this.appSeqEncodingEditsComplete,
            this
          );
          return decision === 'verbatim'
            ? this.appSeqSource!
            : super._toCDN(options, depth);
        }
      }
      const own: CborExtension = {
        tagNumbers: [100n],
        preserveAppSeqSource: 'optional',
        parseTag: (tag, content) => new OwnTag(tag, content),
      };
      const node = parseCDN('100( 1 )', { extensions: [own] });
      expect(node.toCDN({ preserveAppPrefix: true })).toBe('100( 1 )');
    });

    test('comments of a date-time that was rounded are kept', () => {
      const text = "dt<</c/'1970-01-01T00:00:00.1Z'>>_1";
      const node = parseCDN(text, {
        strict: false,
        silent: true,
        preserveComments: true,
      });
      const written = node.toCDN({ preserveAll: true, indent: 1 });
      expect(written).toContain('/c/');
      expect(toHex(parseCDN(written).toCBOR())).toBe('f92e66');
    });

    test.each([
      [
        "52([unk'a'_1,dt'1970-01-01T00:00:00.1Z'_1])",
        "52([unk'a',dt'1970-01-01T00:00:00.0999755859375Z'])",
      ],
      [
        "[dt'1970-01-01T00:00:00.1Z'_1]",
        "[dt'1970-01-01T00:00:00.0999755859375Z']",
      ],
      [
        "[dt<<'1970-01-01T00:00:00.1Z'>>_2]",
        "[dt'1970-01-01T00:00:00.10000000149011612Z']",
      ],
      ['[dt`1970-01-01T00:00:00.5Z`_1]', '[dt`1970-01-01T00:00:00.5Z`]'],
    ])('a date-time that its indicator is too narrow for: %s', (text, cdn) => {
      const node = parseCDN(text, { strict: false, silent: true });
      const written = node.toCDN({ preserveAll: true });
      expect(written).toBe(cdn);
      expect(toHex(parseCDN(written, { silent: true }).toCBOR())).toBe(
        toHex(node.toCBOR())
      );
    });

    test('a raw tag of a built-in extension stays one without its source', () => {
      const options = { extensions: [same], silent: true };
      const node = parseCDN('same<<\n1(2)>>_2', options);
      expect(node.toCDN({ preserveAppPrefix: true })).toBe('1_2(2)');
      expect(node.toCDN()).toBe("DT'1970-01-01T00:00:02Z'_2");
    });

    test('what an extension throws is its own error, whatever was before', () => {
      // The same object or value, which `onWarning()` has thrown before
      for (const error of [new SyntaxError('bad'), 'bad']) {
        const bad: CborExtension = {
          appStringPrefixes: ['bad'],
          parseAppString: (_prefix, content, onError) => {
            if (content === 'own') throw error;
            try {
              onError?.('wrong');
            } catch {
              // Goes on, or fails for another reason
              if (content === 'other') throw new SyntaxError('other');
            }
            return new CborUint(1n);
          },
        };
        for (const first of ['caught', 'other']) {
          let calls = 0;
          const node = parseCDN(`[bad'${first}',bad'own']`, {
            extensions: [bad],
            strict: false,
            onWarning: () => {
              if (++calls === 1) throw error;
            },
          });
          const items = [first === 'caught' ? '1' : "bad'other'", "bad'own'"];
          expect(node.toCDN()).toBe(`[${items.join(',')}]`);
        }
      }
    });

    test('a result that is within itself is an error', () => {
      const cyclic: CborExtension = {
        appStringPrefixes: ['cyc'],
        parseAppSequence: (_prefix, items) => {
          const wrapper = new CborAppSeqResult(items[0]!, 'cyc<<1>>');
          Object.defineProperty(wrapper, 'inner', { value: wrapper });
          return wrapper;
        },
      };
      expect(() => parseCDN('cyc<<1>>_1', { extensions: [cyclic] })).toThrow(
        'is not applicable to this app-string result type'
      );
    });

    test('the comments next to it are kept without that source', () => {
      const node = parseCDN("same<</* c */ unk'a'_1 /* d */>>", {
        extensions: [same],
        preserveComments: true,
        silent: true,
      });
      const cdn = node.toCDN({ indent: 2, preserveComments: true });
      expect(cdn).toContain('/* c */');
      expect(cdn).toContain('/* d */');
      expect(cdn).not.toContain('_1');
      expect(parseCDN(cdn).toCDN()).toBe("unk'a'");
    });

    test('does not affect the source of what comes before or after', () => {
      const text = "[same<<1_1>>,unk'a'_1,same<<1_1>>]";
      const options = { extensions: [same], silent: true };
      expect(parseCDN(text, options).toCDN()).toBe(
        "[same<<1_1>>,unk'a',same<<1_1>>]"
      );
    });

    test('is valid for CBOR.validate()', () => {
      const result = CBOR.validate("unk'a'_1", { type: 'cdn' });
      expect(result).toMatchObject({ valid: true, warnings: [] });
      expect(result.hints).toMatchObject([{ offset: 6, endOffset: 8 }]);
    });

    test('is an error if reserved, or if the extension has to be known', () => {
      expect(() => parseCDN("unk'a'_4")).toThrow('is reserved');
      expect(() =>
        parseCDN("unk'a'_1", { unresolvedExtension: 'error' })
      ).toThrow('unknown app-string extension');
    });

    test('is kept within the arguments', () => {
      const text = "unk<<'a'_1, 1_0>>";
      expect(parseCDN(text).toCDN()).toBe(text);
    });

    test('is reported, too, if the literal is an error', () => {
      const warnings: ParseWarning[] = [];
      const node = parseCDN("dt'x'_1", {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(warnings).toMatchObject([
        { message: expect.stringContaining('invalid RFC 3339'), offset: 0 },
        { message: expect.stringContaining('is ignored'), offset: 5 },
      ]);
      expect(node.toCDN()).toBe('999(["dt","x"])');
      expect(parseCDN("dt'x'", { strict: false, silent: true }).toCDN()).toBe(
        "dt'x'"
      );
    });

    describe.each([undefined, true, 'optional'] as const)(
      'if an extension returns an unresolved one, preserveAppSeqSource: %s',
      (preserveAppSeqSource) => {
        const unresolved = () =>
          new CborUnresolvedAppExt('own', [new CborTextString('x')]);
        const own: CborExtension = {
          appStringPrefixes: ['own', 'wrap', 'wrap2'],
          preserveAppSeqSource,
          parseAppString(prefix, _content, _onError, options) {
            if (options?.encodingWidth === undefined) return new CborUint(1n);
            if (prefix === 'own') return unresolved();
            const inner = new CborAppSeqResult(unresolved(), "same<<own'x'>>");
            return prefix === 'wrap'
              ? inner
              : new CborAppSeqResult(inner, "same<<same<<own'x'>>>>");
          },
          parseAppSequence: unresolved,
        };
        test.each([
          "own'x'_1",
          "same<<own'x'_1>>",
          "same<<wrap'x'_1>>",
          "same<<wrap2'x'_1>>",
          'same<<own<<"a">>_1>>',
          'same<<[own<<"a">>,unk\'a\'_1]>>',
        ])('%s', (text) => {
          for (const strict of [true, false]) {
            const options = { extensions: [same, own], strict, silent: true };
            const node = parseCDN(text, options);
            const written = node.toCDN({ preserveAll: true });
            if (preserveAppSeqSource !== true || !text.includes('own<<'))
              expect(written).toContain('999(["own","x"])');
            expect(toHex(parseCDN(written, options).toCBOR())).toBe(
              toHex(node.toCBOR())
            );
          }
        });
      }
    );

    describe('if an extension returns what was read before', () => {
      const silent = true;
      const returns = (
        prefix: string,
        make: () => CborItem,
        preserveAppSeqSource?: true
      ): CborExtension => ({
        appStringPrefixes: [prefix],
        preserveAppSeqSource,
        parseAppString: () => new CborUint(1n),
        parseAppSequence: make,
      });
      const check = (
        text: string,
        extensions: CborExtension[],
        written: string
      ) => {
        const node = parseCDN(text, { extensions, silent });
        for (const options of [{ preserveAll: true }, undefined]) {
          const cdn = node.toCDN(options);
          if (options) expect(cdn).toBe(written);
          const again = parseCDN(cdn, { extensions, silent });
          expect(toHex(again.toCBOR())).toBe(toHex(node.toCBOR()));
        }
      };

      test.each([
        ["b32'BE'", "h'09'"],
        ["h32'14'", "h'09'"],
        ["same<<own'x'>>", '999(["own","x"])'],
        ['same<<1>>', '1'],
        ["[b32'BE', same<<[h32'14']>>]", "[h'09',[h'09']]"],
        // What can be read without them
        ["[h'09', b64'CQ==', 'a']", "[h'09',b64'CQ==','a']"],
      ])('%s', (text, written) => {
        const inner = parseCDN(text, { extensions: [b32, h32, same], silent });
        const before = inner.toCDN({ preserveAll: true });
        for (const mode of [true, undefined] as const)
          check(
            "own<<unk'a'_1>>",
            [returns('own', () => inner, mode)],
            written
          );
        expect(inner.toCDN({ preserveAll: true })).toBe(before);
      });

      test('but the sources from the input itself are kept', () => {
        const own = returns('own', () => new CborUint(1n));
        const all = {
          ...own,
          parseAppSequence: (_: string, items: CborItem[]) =>
            new CborArray(items),
        };
        check(
          "all<<b32'BE',same<<own'x'>>,float'3e00',dt`2024-01-01T00:00:00Z`,1( 2 ),unk'a'_1>>",
          [own, same, b32, { ...all, appStringPrefixes: ['all'] }],
          "[b32'BE',1,float'3e00',dt'2024-01-01T00:00:00Z',1(2),unk'a']"
        );
      });

      test('as a stand-in', () => {
        const bytes = (ednEncoding: 'base32' | 'base32hex') =>
          new CborByteString(Uint8Array.of(9), { ednEncoding });
        const old = parseCDN("mk<<unk'a'_1>>", {
          extensions: [
            returns(
              'mk',
              () => new CborArray([bytes('base32'), bytes('base32hex')])
            ),
            b32,
          ],
          silent,
        });
        expect(old.toCDN()).toBe("[b32'BE',h'09']");
        for (const mode of [true, undefined] as const) {
          check(
            "own<<unk'a'_1>>",
            [returns('own', () => old, mode)],
            "[h'09',h'09']"
          );
          check(
            "own<<unk'a'_1>>",
            [returns('own', () => new CborArray([old]), mode)],
            "[[h'09',h'09']]"
          );
        }
        expect(old.toCDN()).toBe("[b32'BE',h'09']");
      });

      test('without the extensions of the library', () => {
        const text =
          "[dt'2024-01-01T00:00:00Z', DT'2024-01-01T00:00:00Z'," +
          " ip'1.2.3.4', IP'1.2.3.0/24', cri'https://a.b/c', e'two', 1(1.5)]";
        const cddl = 'two = 2\na = { two: int }';
        const inner = parseCDN(text, {
          extensions: [createERefExtension(CDDL.compile(cddl))],
        });
        const own = { extensions: [returns('own', () => inner)], silent };
        const limited = { ...own, builtinExtensions: false as const };
        const written = parseCDN("own<<unk'a'_1>>", limited).toCDN();
        expect(written).not.toMatch(/(?:dt|ip|cri|e)'/i);
        expect(toHex(parseCDN(written, limited).toCBOR())).toBe(
          toHex(inner.toCBOR())
        );
        // Only `e` is missing here
        expect(parseCDN("own<<unk'a'_1>>", own).toCDN()).toBe(
          inner.toCDN().replace("e'two'", '2')
        );
      });

      test("as an e'...' that the schema may have another value for", () => {
        const schema = (n: number) =>
          createERefExtension(CDDL.compile(`root = any\nn = ${n}`));
        const inner = parseCDN("[e'n', {e'n': 1}]", {
          extensions: [schema(-2)],
        });
        const own = returns('own', () => inner, true);
        const custom: CborExtension = {
          appStringPrefixes: ['e'],
          parseAppString: () => new CborNint(-2n),
        };
        for (const [extension, written] of [
          [schema(-2), "[e'n',{e'n':1}]"],
          [schema(3), '[-2,{-2:1}]'],
          [custom, '[-2,{-2:1}]'],
        ] as const)
          check("own<<unk'a'_1>>", [own, extension], written);
        expect(inner.toCDN()).toBe("[e'n',{e'n':1}]");
      });

      test("as an unresolved literal, with unresolvedExtension: 'error'", () => {
        const old = parseCDN("[unk'a', unk<<1>>]", { silent });
        for (const extension of [
          { ...returns('own', () => old), parseAppString: () => old },
          { ...returns('own', () => old, true), parseAppString: () => old },
        ]) {
          const options = {
            extensions: [extension, same],
            unresolvedExtension: 'error' as const,
            silent,
          };
          const node = parseCDN("same<<[own'a', own2'b'_1]>>", {
            ...options,
            extensions: [
              ...options.extensions,
              {
                appStringPrefixes: ['own2'],
                parseAppString: () => (old as CborArray).items[0],
              },
            ],
          });
          const cdn = node.toCDN();
          expect(cdn).toBe(
            '[[999(["unk","a"]),999(["unk",[1]])],999(["unk","a"])]'
          );
          expect(toHex(parseCDN(cdn, options).toCBOR())).toBe(
            toHex(node.toCBOR())
          );
        }
        expect(old.toCDN()).toBe("[unk'a',unk<<1>>]");
      });

      test('in the chunks of a string', () => {
        const extensions = [
          same,
          {
            appStringPrefixes: ['own'],
            parseAppString: () =>
              new CborByteString(Uint8Array.of(9), { ednEncoding: 'base32' }),
          } satisfies CborExtension,
        ];
        const node = parseCDN("same<<[(_ own'x', h'01'), unk'a'_1]>>", {
          extensions,
          silent,
        });
        const cdn = node.toCDN();
        expect(cdn).toBe("[(_ h'09',h'01'),unk'a']");
        expect(toHex(parseCDN(cdn, { extensions, silent }).toCBOR())).toBe(
          toHex(node.toCBOR())
        );
      });

      test.each([true, 'optional', undefined] as const)(
        'as a wrapper whose source is not used here: %s',
        (preserveAppSeqSource) => {
          const reading = {
            extensions: [
              same,
              {
                appStringPrefixes: ['mk'],
                parseAppString: () =>
                  new CborByteString(Uint8Array.of(9), {
                    ednEncoding: 'base32',
                  }),
              } satisfies CborExtension,
            ],
          };
          const old = parseCDN("same<<mk'x'>>", reading);
          const own: CborExtension = {
            appStringPrefixes: ['own', 'outer'],
            preserveAppSeqSource,
            parseAppString: () => old,
            parseAppSequence: (_, items) => items[0],
          };
          const options = { extensions: [own, same], silent };
          for (const [text, written] of [
            ["outer<<own'x',unk'a'_1>>", "h'09'"],
            [
              "same<<[outer<<own'x',1>>,unk'a'_1]>>",
              // From this input, so it can be read
              preserveAppSeqSource === true
                ? "[outer<<own'x',1>>,unk'a']"
                : "[h'09',unk'a']",
            ],
          ]) {
            const node = parseCDN(text, options);
            expect(node.toCDN()).toBe(written);
            expect(old.toCDN()).toBe("same<<mk'x'>>");
            expect(toHex(parseCDN(old.toCDN(), reading).toCBOR())).toBe('4109');
          }
        }
      );

      test('whose class writes its public source', () => {
        class OwnTag extends CborTag {
          override _toCDN(
            ...[options, depth, path]: Parameters<CborTag['_toCDN']>
          ): string {
            return options?.preserveAppPrefix && this.appSeqSource
              ? this.appSeqSource
              : super._toCDN(options, depth, path);
          }
        }
        const reading: CborExtension = {
          tagNumbers: [100n],
          preserveAppSeqSource: 'optional',
          parseTag: (tag, content) => new OwnTag(tag, content),
        };
        const old = parseCDN('100( 1 )', { extensions: [reading] });
        const write = { preserveAppPrefix: true };
        for (const mode of [undefined, 'optional'] as const) {
          const own: CborExtension = {
            appStringPrefixes: ['own'],
            preserveAppSeqSource: mode,
            parseAppSequence: () => old,
          };
          const extensions = [own, same];
          const node = parseCDN("same<<[own<<2>>,own<<unk'a'_1>>]>>", {
            extensions,
            silent,
          });
          expect(node.toCDN(write)).toBe('[100(1),100(1)]');
          expect(old.toCDN(write)).toBe('100( 1 )');
        }
      });

      test('with a NaN, and without `float`', () => {
        const maker = returns(
          'mk',
          () =>
            new CborArray([
              new CborFloat(NaN, { rawBits: Uint8Array.of(0x7e, 1) }),
            ])
        );
        const old = parseCDN("[mk<<unk'a'_1>>, mk<<b32'BE'>>]", {
          extensions: [maker],
          silent,
        });
        const node = parseCDN("own<<unk'a'_1>>", {
          extensions: [returns('own', () => old)],
          builtinExtensions: false,
          silent,
        });
        expect(node.toCDN()).not.toContain('float');
      });
    });

    describe('callbacks get the nodes of the result', () => {
      const own: CborExtension = {
        appStringPrefixes: ['own'],
        parseAppSequence: () =>
          new CborArray([
            new CborUint(1n),
            new CborByteString(Uint8Array.of(9), { ednEncoding: 'base32' }),
          ]),
      };
      const options = { extensions: [own], silent: true };

      test('of toJS() and toCDN()', () => {
        const node = parseCDN("own<<unk'a'_1>>", options);
        const outer = parseCDN("out<<unk'a'_1>>", {
          extensions: [
            {
              appStringPrefixes: ['out'],
              parseAppSequence: () =>
                new CborArray([node, new CborUnresolvedAppExt('out', [])]),
            },
          ],
          silent: true,
        }) as CborArray;
        for (const root of [node, outer]) {
          const items: unknown[] = [];
          const parents: unknown[] = [];
          const itemOptions = (
            item: unknown,
            { parent }: { parent?: unknown }
          ) => {
            items.push(item);
            parents.push(parent);
            return undefined;
          };
          root.toJS({ itemOptions });
          root.toCDN({ itemOptions });
          for (const list of [items, parents]) {
            expect(list.filter((item) => item === root).length).toBeGreaterThan(
              1
            );
            expect(list.filter((item) => item === node).length).toBeGreaterThan(
              1
            );
          }
        }
        expect(
          node.toJS({
            itemOptions: (_, { parent }) =>
              parent === node ? { integerAs: 'bigint' } : undefined,
          })
        ).toEqual([1n, Uint8Array.of(9)]);
      });

      test('but the names of keys stay the same', () => {
        const key: CborExtension = {
          appStringPrefixes: ['key'],
          parseAppSequence: () =>
            new CborByteString(Uint8Array.of(9), { ednEncoding: 'base32' }),
        };
        const all = { extensions: [own, key], silent: true };
        const names = (text: string) =>
          Object.keys(parseCDN(text, all).toJS({ mapAs: 'object' }) as object);
        expect(names("{key<<1>>: 1, unk'a': 2}")).toEqual([
          "b32'BE'",
          "unk'a'",
        ]);
        expect(names("{key<<1>>: 1, unk'a'_1: 2}")).toEqual([
          "b32'BE'",
          "unk'a'",
        ]);
      });
    });

    test('what several results of an extension share is looked at once', () => {
      const shared = new CborMap([[new CborUint(1n), new CborUint(2n)]]);
      const flat = vi.spyOn(shared.entries, 'flat');
      const own: CborExtension = {
        appStringPrefixes: ['own'],
        parseAppSequence: () => new CborArray([shared]),
      };
      const count = (last: string) => {
        flat.mockClear();
        const text = `[${'own<<1>>,'.repeat(50)}${last}]`;
        parseCDN(text, { extensions: [own], silent: true });
        return flat.mock.calls.length;
      };
      expect(count("unk'a'_1")).toBeLessThanOrEqual(count('1') + 1);
    });

    describe('if an extension fails because of it', () => {
      const own: CborExtension = {
        appStringPrefixes: ['own'],
        parseAppString(_prefix, _content, _onError, options) {
          if (options?.encodingWidth !== undefined)
            throw new SyntaxError('no width');
          return new CborUint(1n);
        },
        parseAppSequence(_prefix, [first, second]) {
          if (second)
            ((first as CborTag).content as CborArray).items.push(second);
          if (second instanceof CborUnresolvedAppExt)
            throw new SyntaxError('unknown');
          return first!;
        },
      };
      test.each([
        ["own'x'_1", '999(["own","x"])'],
        ["same<<own'x'_1>>", '999(["own","x"])'],
        ["52([own'x'_1])", '52([999(["own","x"])])'],
        ['own<<same<<\n"a">>>>_4', '"a"'],
        // Changed before it has failed
        [
          "same<<own<<52([1]),unk'a'_1>>>>",
          "999([\"own\",[52([1,unk'a']),unk'a']])",
        ],
        [
          "52([own<<52([1]),unk'a'>>,unk'a'_1])",
          "52([999([\"own\",[52([1,unk'a']),unk'a']]),unk'a'])",
        ],
        ["own<<52([1]),unk'a'>>", "own<<52([1]), unk'a'>>"],
        ["same<<own'x'>>", "same<<own'x'>>"],
      ])('%j', (text, cdn) => {
        const options = {
          extensions: [same, own],
          strict: false,
          silent: true,
        };
        const node = parseCDN(text, options);
        expect(node.toCDN({ preserveAll: true })).toBe(cdn);
        if (cdn.startsWith('own<<')) return; // changes it again
        const again = parseCDN(cdn, options);
        expect(toHex(again.toCBOR())).toBe(toHex(node.toCBOR()));
      });
    });
  });

  test('a wrong indicator of an app-string is reported at the indicator', () => {
    expect(() => parseCDN("dt'2024-01-01T00:00:00Z'_0")).toThrow(
      expect.objectContaining({ offset: 24, endOffset: 26 })
    );
  });

  test('CborUnresolvedAppExt.toCDN() escapes single quotes in content', () => {
    // foo`it's a test` → round-trips as foo'it\'s a test'
    const n = parseCDN("foo`it's a test`");
    expect(n.toCDN()).toBe("foo'it\\'s a test'");
  });

  test('CborUnresolvedAppExt.toCDN() escapes backslash in content', () => {
    const n = parseCDN('foo`path\\to\\file`');
    expect(n.toCDN()).toBe("foo'path\\\\to\\\\file'");
  });

  test("unknown extension throws SyntaxError with unresolvedExtension: 'error'", () => {
    expect(() =>
      parseCDN("unknown'hello'", { unresolvedExtension: 'error' })
    ).toThrow(SyntaxError);
  });

  test('user extension with <<...>> form via parseAppSequence', () => {
    const result = parseCDN('myext<<42, "hello">>', {
      extensions: [
        {
          appStringPrefixes: ['myext'],
          parseAppString: (_p, s) => new CborTextString(s),
          parseAppSequence: (_p, items) => new CborArray(items),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborArray);
    expect((result as CborArray).items).toHaveLength(2);
  });

  test('extension without parseAppSequence rejects <<...>> form', () => {
    expect(() =>
      parseCDN('noSeq<<"hello">>', {
        extensions: [
          {
            appStringPrefixes: ['noSeq'],
            parseAppString: (_p, s) => new CborTextString(s),
          },
        ],
      })
    ).toThrow(SyntaxError);
  });

  test("hyphenated prefix: my-ext'hello'", () => {
    const result = parseCDN("my-ext'hello'", {
      extensions: [
        {
          appStringPrefixes: ['my-ext'],
          parseAppString: (_p, s) => new CborTextString(s),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborTextString);
    expect((result as CborTextString).value).toBe('hello');
  });

  test("uppercase prefix: MY'hello'", () => {
    const result = parseCDN("MY'hello'", {
      extensions: [
        {
          appStringPrefixes: ['MY'],
          parseAppString: (_p, s) => new CborTextString(s),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborTextString);
    expect((result as CborTextString).value).toBe('hello');
  });

  test("mixed-case prefix fOO'...' is rejected as unknown identifier", () => {
    expect(() => parseCDN("fOO'hello'")).toThrow(SyntaxError);
  });

  test("underscore prefix my_ext'...' is rejected as unknown identifier", () => {
    expect(() => parseCDN("my_ext'hello'")).toThrow(SyntaxError);
  });

  describe('lenient mode: extension parse errors fall back to CborUnresolvedAppExt', () => {
    test("strict: true — invalid dt'...' throws", () => {
      expect(() => parseCDN("dt'not-a-date'")).toThrow(SyntaxError);
    });

    test("strict: false — invalid dt'...' returns CborUnresolvedAppExt + exactly one warning", () => {
      const warnings: string[] = [];
      const result = parseCDN("dt'not-a-date'", {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
      });
      expect(result).toBeInstanceOf(CborUnresolvedAppExt);
      // toCDN() round-trips back to the original app-string form
      expect(result.toCDN()).toBe("dt'not-a-date'");
      // dt.ts calls onError() then falls through to a direct throw — only one warning expected
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/not-a-date/);
    });

    test('strict: false — extension that throws without calling onError falls back', () => {
      const warnings: string[] = [];
      const result = parseCDN("boom'hello'", {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        extensions: [
          {
            appStringPrefixes: ['boom'],
            parseAppString: () => {
              throw new SyntaxError('boom extension failed');
            },
          },
        ],
      });
      expect(result).toBeInstanceOf(CborUnresolvedAppExt);
      expect(result.toCDN()).toBe("boom'hello'");
      expect(warnings.some((w) => w.includes('boom extension failed'))).toBe(
        true
      );
    });

    test('strict: false — parseAppSequence failure falls back to CborUnresolvedAppExt', () => {
      const warnings: string[] = [];
      const result = parseCDN('boom<<1, 2>>', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        extensions: [
          {
            appStringPrefixes: ['boom'],
            parseAppString: (_p, s) => new CborTextString(s),
            parseAppSequence: () => {
              throw new SyntaxError('boom sequence failed');
            },
          },
        ],
      });
      expect(result).toBeInstanceOf(CborUnresolvedAppExt);
      expect(result.toCDN()).toBe('boom<<1, 2>>');
      expect(warnings.some((w) => w.includes('boom sequence failed'))).toBe(
        true
      );
    });
  });
});

describe('parseCDN — builtinExtensions option', () => {
  test('omitted: default bundled extensions (dt, ip, cri, t1, b1, ilbs, ilts, float) are active', () => {
    expect(parseCDN("dt'2026-01-01T00:00:00Z'")).not.toBeInstanceOf(
      CborUnresolvedAppExt
    );
    expect(parseCDN("ip'192.0.2.1'")).not.toBeInstanceOf(CborUnresolvedAppExt);
    expect(parseCDN("cri'https://example.com'")).not.toBeInstanceOf(
      CborUnresolvedAppExt
    );
    expect(parseCDN('t1<<"a">>')).not.toBeInstanceOf(CborUnresolvedAppExt);
    expect(parseCDN("float'3f800000'")).not.toBeInstanceOf(
      CborUnresolvedAppExt
    );
  });

  test('false: disables every bundled app-extension', () => {
    expect(
      parseCDN("dt'2026-01-01T00:00:00Z'", { builtinExtensions: false })
    ).toBeInstanceOf(CborUnresolvedAppExt);
    expect(
      parseCDN("ip'192.0.2.1'", { builtinExtensions: false })
    ).toBeInstanceOf(CborUnresolvedAppExt);
    expect(
      parseCDN("float'3f800000'", { builtinExtensions: false })
    ).toBeInstanceOf(CborUnresolvedAppExt);
  });

  test("false + unresolvedExtension: 'error' throws for a disabled builtin", () => {
    expect(() =>
      parseCDN("dt'2026-01-01T00:00:00Z'", {
        builtinExtensions: false,
        unresolvedExtension: 'error',
      })
    ).toThrow(SyntaxError);
  });

  test('array: replaces the default set with exactly the given extensions', () => {
    // Only dt and cri are allowed — ip falls back to the Unresolved stand-in.
    const result = parseCDN(
      "[dt'2026-01-01T00:00:00Z', ip'192.0.2.1', cri'https://example.com']",
      { builtinExtensions: [dt, cri], strict: false }
    ) as CborArray;
    expect(result.items[0]).not.toBeInstanceOf(CborUnresolvedAppExt);
    expect(result.items[1]).toBeInstanceOf(CborUnresolvedAppExt);
    expect(result.items[2]).not.toBeInstanceOf(CborUnresolvedAppExt);
  });

  test('a disabled builtin still hints, with builtinExtensions-specific guidance', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      parseCDN("dt'2026-01-01T00:00:00Z'", { builtinExtensions: false });
      expect(spy).toHaveBeenCalledTimes(1);
      const msg = spy.mock.calls[0]![0] as string;
      expect(msg).toContain("'dt'");
      expect(msg).toContain('builtinExtensions');
    } finally {
      spy.mockRestore();
    }
  });

  test('core RFC 8949 features (bignum, embedded CBOR) stay active regardless of builtinExtensions', () => {
    const big = parseCDN('18446744073709551616', { builtinExtensions: false });
    expect(big.toJS()).toBe(18446744073709551616n);

    const embedded = parseCDN('24(<<1, 2>>)', {
      builtinExtensions: false,
    }) as CborTag;
    expect(embedded).toBeInstanceOf(CborTag);
    expect(embedded.content).toBeInstanceOf(CborEmbeddedCBOR);
  });

  test('user extensions still take priority over a custom builtinExtensions array', () => {
    const result = parseCDN("dt'custom'", {
      builtinExtensions: [dt],
      extensions: [
        {
          appStringPrefixes: ['dt'],
          parseAppString: (_p, s) => new CborTextString(s),
        },
      ],
    });
    expect(result).toBeInstanceOf(CborTextString);
    expect((result as CborTextString).value).toBe('custom');
  });

  test('a custom array can reorder/reuse the same extension objects exported as BUILTIN_EXTENSIONS', () => {
    const result = parseCDN('t1<<"a", "b">>', {
      builtinExtensions: [...BUILTIN_EXTENSIONS].reverse(),
    });
    expect(result.toJS()).toBe('ab');
  });
});

describe('parseCDN — missing-extension hints', () => {
  test.each([
    ["hash'sha-256:0011'", 'hash', 'hash', '@cbortech/hash-extension'],
    [
      "uuid'550e8400-e29b-41d4-a716-446655440000'",
      'uuid',
      'uuid',
      '@cbortech/uuid-extension',
    ],
    [
      "UUID'550e8400-e29b-41d4-a716-446655440000'",
      'UUID',
      'uuid',
      '@cbortech/uuid-extension',
    ],
    ["b32'AEBAGBA'", 'b32', 'b32', '@cbortech/cbor'],
    ["h32'00P00'", 'h32', 'h32', '@cbortech/cbor'],
    ['same<<42, 42>>', 'same', 'same', '@cbortech/cbor'],
  ])('%s hints to enable the %s extension', (text, prefix, name, pkg) => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = parseCDN(text);
      expect(result).toBeInstanceOf(CborUnresolvedAppExt);
      expect(spy).toHaveBeenCalledTimes(1);
      const msg = spy.mock.calls[0]![0] as string;
      expect(msg).toContain(`'${prefix}'`);
      expect(msg).toContain(pkg);
      expect(msg).toContain(`extensions: [${name}]`);
    } finally {
      spy.mockRestore();
    }
  });

  test('silent: true suppresses the hint', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = parseCDN("hash'sha-256:0011'", { silent: true });
      expect(result).toBeInstanceOf(CborUnresolvedAppExt);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('onWarning receives the hint instead of console.warn', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const warnings: ParseWarning[] = [];
      parseCDN("uuid'550e8400-e29b-41d4-a716-446655440000'", {
        onWarning: (w) => warnings.push(w),
      });
      expect(spy).not.toHaveBeenCalled();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain('@cbortech/uuid-extension');
      expect(warnings[0]!.line).toBe(1);
      expect(warnings[0]!.column).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('no hint when the extension is registered', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      parseCDN("b32'AEBAGBA'", { extensions: [b32] });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('no hint for prefixes without a known extension', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(parseCDN("unknown'hello'")).toBeInstanceOf(CborUnresolvedAppExt);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('hint is emitted once per prefix per parse', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      parseCDN("[h32'00P00', h32'00P00', b32'AEBAGBA']");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("hint precedes the error with unresolvedExtension: 'error'", () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() =>
        parseCDN("hash'sha-256:0011'", { unresolvedExtension: 'error' })
      ).toThrow(SyntaxError);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('strict mode', () => {
  describe('float encoding indicator _0 / _i', () => {
    test('strict: true (default) throws on _0', () => {
      expect(() => parseCDN('1.0_0')).toThrow(SyntaxError);
    });

    test('strict: true (default) throws on _i', () => {
      expect(() => parseCDN('1.5_i')).toThrow(SyntaxError);
    });

    test('strict: false warns and returns float for _0', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1.0_0', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(1.0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/_0 and _i/);
    });

    test('strict: false warns and returns float for _i', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1.5_i', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(1.5);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/_0 and _i/);
    });

    test('strict: false warning carries line and column', () => {
      const warnings: ParseWarning[] = [];
      parseCDN('1.0_0', { strict: false, onWarning: (w) => warnings.push(w) });
      expect(warnings[0].line).toBe(1);
      expect(warnings[0].column).toBeGreaterThanOrEqual(1);
    });
  });

  describe('base32 non-zero trailing bits', () => {
    // b32'AB' → 10 bits (0b0000000001), first byte 0x00, trailing bit = 1 (non-zero).
    test('strict: true (default) throws', () => {
      expect(() => parseCDN("b32'AB'", { extensions: [b32] })).toThrow(
        SyntaxError
      );
    });

    test('strict: false warns and returns bytes', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN("b32'AB'", {
        strict: false,
        extensions: [b32],
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborByteString);
      expect((result as CborByteString).value).toEqual(new Uint8Array([0x00]));
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toBe(
        'non-zero trailing bits in base32 input'
      );
    });
  });

  describe('invalid UTF-8 in text concatenation', () => {
    // "a" + h'ff': 0xff is not valid UTF-8.
    test('strict: true (default) throws', () => {
      expect(() => parseCDN('"a" + h\'ff\'')).toThrow(SyntaxError);
    });

    test('strict: false warns and returns text with replacement character', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('"a" + h\'ff\'', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborTextString);
      expect((result as CborTextString).value).toBe('a�');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toBe(
        'byte string in text concatenation is not valid UTF-8'
      );
    });

    test('allowInvalidUtf8: true silently allows without warning', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('"a" + h\'ff\'', {
        strict: false,
        allowInvalidUtf8: true,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborTextString);
      expect((result as CborTextString).value).toBe('a�');
      expect(warnings).toHaveLength(0);
    });
  });

  describe('warnings stored on AST node', () => {
    test('float _0: warning attached to CborFloat node', () => {
      const result = parseCDN('1.0_0', { strict: false, silent: true });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_0 and _i/);
    });

    test('base32 trailing bits: warning attached to CborByteString node', () => {
      const result = parseCDN("b32'AB'", {
        strict: false,
        silent: true,
        extensions: [b32],
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toBe(
        'non-zero trailing bits in base32 input'
      );
    });

    test('invalid UTF-8: warning attached to CborTextString node', () => {
      const result = parseCDN('"a" + h\'ff\'', { strict: false, silent: true });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toBe(
        'byte string in text concatenation is not valid UTF-8'
      );
    });

    test('inner element warning not leaked to outer array', () => {
      const arr = parseCDN('[1.0_0]', { strict: false, silent: true });
      expect(arr).toBeInstanceOf(CborArray);
      expect(arr.warnings).toBeUndefined();
      const inner = (arr as CborArray).items[0];
      expect(inner.warnings).toHaveLength(1);
    });
  });

  describe('onWarning and silent options', () => {
    test('onWarning is called even when strict: true (before throw)', () => {
      const warnings: ParseWarning[] = [];
      expect(() =>
        parseCDN('1.0_0', { strict: true, onWarning: (w) => warnings.push(w) })
      ).toThrow(SyntaxError);
      expect(warnings).toHaveLength(1);
    });

    test('onWarning suppresses console.warn (mutually exclusive)', () => {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        parseCDN('1.0_0', {
          strict: false,
          onWarning: () => {},
        });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('silent: true suppresses console.warn', () => {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        parseCDN('1.0_0', { strict: false, silent: true });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('no onWarning and silent: false calls console.warn', () => {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        parseCDN('1.0_0', { strict: false, silent: false });
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('reserved encoding indicators _4 / _5 / _6', () => {
    test('strict: true throws on _4 for integer', () => {
      expect(() => parseCDN('1_4')).toThrow(SyntaxError);
    });

    test('strict: false warns and drops _4 for integer', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1_4', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborUint);
      expect((result as CborUint).value).toBe(1n);
      expect((result as CborUint).encodingWidth).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/_4.*AI 28/);
    });

    test('strict: false warns and drops _6 for float', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1.5_6', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(1.5);
      expect(warnings[0].message).toMatch(/_6.*AI 30/);
    });

    test('strict: false warns and drops _5 for byte string', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN("h'ff'_5", {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborByteString);
      expect((result as CborByteString).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/_5.*AI 29/);
    });

    test('strict: false warns and drops _4 for array encoding width', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('[_4 1, 2]', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborArray);
      expect((result as CborArray).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/_4.*AI 28/);
    });

    test('reserved indicator warning attached to AST node', () => {
      const result = parseCDN('42_6', { strict: false, silent: true });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_6/);
    });

    test('NaN_5: warns and returns NaN', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('NaN_5', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect(isNaN((result as CborFloat).value)).toBe(true);
      expect(warnings[0].message).toMatch(/_5/);
    });
  });

  describe('_7 as indefinite-length encoding indicator', () => {
    test('[_7 ...] strict: true throws', () => {
      expect(() => parseCDN('[_7 1, 2]')).toThrow(SyntaxError);
    });

    test('[_7 ...] strict: false warns and produces indefinite array', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('[_7 1, 2]', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborArray);
      expect((result as CborArray).indefiniteLength).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/_7.*non-standard/);
      expect(result.warnings).toHaveLength(1);
    });

    test('{_7 "k": "v"} strict: true throws', () => {
      expect(() => parseCDN('{_7 "k": "v"}')).toThrow(SyntaxError);
    });

    test('{_7 "k": "v"} strict: false warns and produces indefinite map', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('{_7 "k": "v"}', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborMap);
      expect((result as CborMap).indefiniteLength).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/_7.*non-standard/);
      expect(result.warnings).toHaveLength(1);
    });

    test('strict: true throws _7 on integer', () => {
      expect(() => parseCDN('1_7')).toThrow(SyntaxError);
    });

    test('strict: false warns and drops _7 on integer', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1_7', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborUint);
      expect((result as CborUint).value).toBe(1n);
      expect((result as CborUint).encodingWidth).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/indefinite/);
    });

    test('strict: false warns and drops _7 on float', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1.5_7', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(1.5);
      expect(warnings[0].message).toMatch(/indefinite/);
    });

    test('strict: false warns and drops _7 on byte string', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN("h'ff'_7", {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborByteString);
      expect((result as CborByteString).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/indefinite/);
    });

    test('Infinity_7: warns and returns Infinity', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('Infinity_7', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(Infinity);
      expect(warnings[0].message).toMatch(/indefinite/);
    });

    test('+Infinity_7: warns and returns Infinity (same as -Infinity_7)', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('+Infinity_7', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(Infinity);
      expect(warnings[0].message).toMatch(/indefinite/);
    });
  });

  describe('bare _ after a value (non-standard encoding indicator)', () => {
    test('1_: strict: true throws', () => {
      expect(() => parseCDN('1_')).toThrow(SyntaxError);
    });

    test('1_: strict: false warns and drops _', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1_', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborUint);
      expect((result as CborUint).value).toBe(1n);
      expect((result as CborUint).encodingWidth).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/bare _/);
    });

    test('1.0_: strict: true throws', () => {
      expect(() => parseCDN('1.0_')).toThrow(SyntaxError);
    });

    test('1.0_: strict: false warns and drops _', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('1.0_', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborFloat);
      expect((result as CborFloat).value).toBe(1.0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/bare _/);
    });

    test('"text"_: strict: false warns and drops _', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('"text"_', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborTextString);
      expect((result as CborTextString).value).toBe('text');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/bare _/);
    });
  });

  describe('warning attribution — setup warnings belong to the container node', () => {
    test('[_4 1] warning on array node, not on item 1', () => {
      const result = parseCDN('[_4 1]', { strict: false, silent: true });
      expect(result).toBeInstanceOf(CborArray);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_4/);
      // The child item must be clean
      expect((result as CborArray).items[0].warnings).toBeUndefined();
    });

    test('{_5 "k": 1} warning on map node, not on key or value', () => {
      const result = parseCDN('{_5 "k": 1}', { strict: false, silent: true });
      expect(result).toBeInstanceOf(CborMap);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_5/);
      const [key, val] = (result as CborMap).entries[0];
      expect(key.warnings).toBeUndefined();
      expect(val.warnings).toBeUndefined();
    });

    test('1_4("hello") warning on tag node, not on content', () => {
      const result = parseCDN('1_4("hello")', { strict: false, silent: true });
      expect(result).toBeInstanceOf(CborTag);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_4/);
      const content = (result as CborTag).content;
      expect(content.warnings).toBeUndefined();
    });
  });

  describe('indefinite group: non-standard indicators _0/_1/_2/_3/_i', () => {
    test('(_0 "a","b") strict: true throws', () => {
      expect(() => parseCDN('(_0 "a","b")')).toThrow(SyntaxError);
    });

    test('(_0 "a","b") strict: false warns on group, not on first chunk', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('(_0 "a","b")', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }) as CborIndefiniteTextString;
      expect(result).toBeInstanceOf(CborIndefiniteTextString);
      expect(result.chunks).toHaveLength(2);
      // Warning is on the group node, not on a chunk
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0].message).toMatch(/_0/);
      expect(result.chunks[0].warnings).toBeUndefined();
      expect(warnings).toHaveLength(1);
    });

    test("(_3 h'aa') strict: false warns and produces indefinite byte string", () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN("(_3 h'aa')", {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }) as CborIndefiniteByteString;
      expect(result).toBeInstanceOf(CborIndefiniteByteString);
      expect(result.warnings).toHaveLength(1);
      expect(result.chunks[0].warnings).toBeUndefined();
    });
  });

  describe('encoding indicator overflow (parse-time validation)', () => {
    // ── integers ──────────────────────────────────────────────────────────────
    test('strict: true throws when uint exceeds _i range', () => {
      expect(() => parseCDN('12345678_i')).toThrow(/does not fit.*_i/);
    });

    test('strict: true throws when uint exceeds _0 range', () => {
      expect(() => parseCDN('300_0')).toThrow(/does not fit.*_0/);
    });

    test('strict: true throws when nint CBOR argument exceeds _i range', () => {
      // -25 → argument = 24, which exceeds _i max of 23
      expect(() => parseCDN('-25_i')).toThrow(/does not fit.*_i/);
    });

    test('strict: false warns and falls back to natural encoding for 12345678_i', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('12345678_i', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborUint);
      expect((result as CborUint).value).toBe(12345678n);
      expect((result as CborUint).encodingWidth).toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toMatch(/12345678.*_i/);
      // toCBOR() must succeed with natural (4-byte) encoding
      expect(result.toCBOR()).toEqual(
        new Uint8Array([0x1a, 0x00, 0xbc, 0x61, 0x4e])
      );
    });

    test('strict: false warns and falls back for -25_i', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('-25_i', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborNint);
      expect((result as CborNint).value).toBe(-25n);
      expect((result as CborNint).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/24.*_i/);
    });

    test('nint within _i range is accepted: -24_i', () => {
      // -24 → argument = 23, fits in _i
      const result = parseCDN('-24_i');
      expect(result).toBeInstanceOf(CborNint);
      expect((result as CborNint).encodingWidth).toBe('i');
    });

    test('uint at _i boundary is accepted: 23_i', () => {
      const result = parseCDN('23_i');
      expect(result).toBeInstanceOf(CborUint);
      expect((result as CborUint).encodingWidth).toBe('i');
    });

    // ── text strings ──────────────────────────────────────────────────────────
    test('strict: true throws when text string byte-length exceeds _i range', () => {
      // 24-character ASCII string → 24 UTF-8 bytes > 23
      expect(() => parseCDN('"a 24-char string here!!!"_i')).toThrow(
        /does not fit.*_i/
      );
    });

    test('strict: false warns and drops _i on oversized text string', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN('"a 24-char string here!!!"_i', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborTextString);
      expect((result as CborTextString).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/24.*_i/);
    });

    test('text string within _i range is accepted', () => {
      const result = parseCDN('"hello"_i'); // 5 bytes
      expect(result).toBeInstanceOf(CborTextString);
      expect((result as CborTextString).encodingWidth).toBe('i');
    });

    // ── byte strings ──────────────────────────────────────────────────────────
    test('strict: true throws when byte string length exceeds _i range', () => {
      // 24 bytes (0x00–0x17) → does not fit in _i (max 23)
      expect(() =>
        parseCDN("h'000102030405060708090a0b0c0d0e0f1011121314151617'_i")
      ).toThrow(/does not fit.*_i/);
    });

    test('strict: false warns and drops _i on oversized byte string', () => {
      const warnings: ParseWarning[] = [];
      const result = parseCDN(
        "h'000102030405060708090a0b0c0d0e0f1011121314151617'_i",
        { strict: false, onWarning: (w) => warnings.push(w) }
      );
      expect(result).toBeInstanceOf(CborByteString);
      expect((result as CborByteString).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/24.*_i/);
    });

    // ── arrays ────────────────────────────────────────────────────────────────
    test('strict: true throws when array item count exceeds _i range', () => {
      const items = Array.from({ length: 24 }, (_, i) => i).join(', ');
      expect(() => parseCDN(`[_i ${items}]`)).toThrow(/does not fit.*_i/);
    });

    test('strict: false warns and drops _i on oversized array', () => {
      const warnings: ParseWarning[] = [];
      const items = Array.from({ length: 24 }, (_, i) => i).join(', ');
      const result = parseCDN(`[_i ${items}]`, {
        strict: false,
        onWarning: (w) => warnings.push(w),
      });
      expect(result).toBeInstanceOf(CborArray);
      expect((result as CborArray).encodingWidth).toBeUndefined();
      expect(warnings[0].message).toMatch(/24.*_i/);
    });

    test('array within _i count is accepted: [_i 1, 2, 3]', () => {
      const result = parseCDN('[_i 1, 2, 3]');
      expect(result).toBeInstanceOf(CborArray);
      expect((result as CborArray).encodingWidth).toBe('i');
    });

    // ── maps ──────────────────────────────────────────────────────────────────
    test('strict: true throws when map entry count exceeds _0 range', () => {
      // build a map with 256 entries
      const entries = Array.from({ length: 256 }, (_, i) => `${i}: ${i}`).join(
        ', '
      );
      expect(() => parseCDN(`{_0 ${entries}}`)).toThrow(/does not fit.*_0/);
    });
  });
});
