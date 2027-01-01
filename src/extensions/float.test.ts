/**
 * Tests for the `float'...'` app-string extension.
 *
 * Covers:
 *  - Spec §3.8 example: [float'fe00', float'fe00'_2, float'47110815']
 *  - Natural encoding (no EI): float16 / float32 / float64 stored as-is
 *  - Bit-exact widening with NaN payload preservation:
 *      float16 → float32  (_2)
 *      float16 → float64  (_3)
 *      float32 → float64  (_3)
 *  - Special values: ±Infinity, ±0
 *  - Denormal float16 → normal float32/float64
 *  - Narrowing conversions (lossy warning for finite values, silent for NaN)
 *  - Sequence form: float<<h'...'>>`
 *  - Error cases
 */

import { describe, test, expect, vi } from 'vitest';
import { CBOR } from '../cbor';
import { parseCDN } from '../cdn/parser';
import dt from './dt';
import { float } from './float';
import { same } from './same';
import type { CborExtension } from './types';
import { CborFloat, type FloatPrecision } from '../ast/CborFloat';
import { CborAppSeqResult } from '../ast/CborAppSeqResult';
import { CborArray } from '../ast/CborArray';
import { CborByteString } from '../ast/CborByteString';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborItem } from '../ast/CborItem';
import { CborMap } from '../ast/CborMap';
import { CborTextString } from '../ast/CborTextString';
import { CborUint } from '../ast/CborUint';
import { CborTag } from '../ast/CborTag';
import { CddlMismatchError } from '../cddl/errors';
import { isStandIn, NO_FLOAT_LITERAL } from '../ast/without-float';
import { Tag } from '../tag';
import type { ToCDNOptions } from '../types';

function hex(b: Uint8Array): string {
  return Array.from(b)
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}

// ─── Spec §3.8 examples ───────────────────────────────────────────────────────

describe('float — spec §3.8 examples (draft-ietf-cbor-edn-literals)', () => {
  // 🔧 "[float'fe00', float'fe00'_2, float'47110815']" -tpretty ➔
  //    83             # array(3)
  //       F9 FE00     # primitive(65024)      ← float16 NaN, natural width
  //       FA FFC00000 # primitive(4290772992) ← float32, widened from float16 (NaN payload preserved)
  //       FA 47110815 # primitive(1192298517) ← float32, direct
  test("[float'fe00', float'fe00'_2, float'47110815'] → 83 f9fe00 faffc00000 fa47110815", () => {
    const arr = parseCDN("[float'fe00', float'fe00'_2, float'47110815']", {
      extensions: [float],
    }) as CborArray;
    expect(arr).toBeInstanceOf(CborArray);
    expect(hex(arr.toCBOR())).toBe('83f9fe00faffc00000fa47110815');
  });

  test("float'fe00' natural → F9 FE00 (float16)", () => {
    const v = parseCDN("float'fe00'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f9fe00');
    expect((v as CborFloat).precision).toBe('half');
  });

  test("float'fe00'_2 → FA FFC00000 (bit-exact NaN widening float16→float32)", () => {
    const v = parseCDN("float'fe00'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('faffc00000');
    expect((v as CborFloat).precision).toBe('single');
  });

  test("float'47110815' → FA 47110815 (float32, direct)", () => {
    const v = parseCDN("float'47110815'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa47110815');
    expect((v as CborFloat).precision).toBe('single');
  });
});

// ─── NaN payload preservation: float16 → float32 ─────────────────────────────

describe('float — bit-exact NaN payload: float16 → float32 (_2)', () => {
  // Float16 NaN layout: sign(1) | exp(5=0x1F) | mant(10)
  // Float32 expand: bits32 = (sign<<31) | 0x7F800000 | (mant16<<13)

  test("float'7e00'_2 → FA 7FC00000 (positive quiet NaN, mant=0x200→0x400000)", () => {
    // float16 0x7E00: sign=0, exp=0x1F, mant=0x200
    // float32: 0x7F800000 | (0x200<<13) = 0x7F800000 | 0x400000 = 0x7FC00000
    const v = parseCDN("float'7e00'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa7fc00000');
  });

  test("float'fe00'_2 → FA FFC00000 (negative quiet NaN, mant=0x200→0x400000)", () => {
    // float16 0xFE00: sign=1, exp=0x1F, mant=0x200
    // float32: 0x80000000|0x7F800000|(0x200<<13) = 0xFFC00000
    const v = parseCDN("float'fe00'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('faffc00000');
  });

  test("float'7c01'_2 → FA 7F802000 (minimal NaN payload mant=1→0x2000)", () => {
    // float16 0x7C01: sign=0, exp=0x1F, mant=1
    // float32: 0x7F800000 | (1<<13) = 0x7F800000 | 0x2000 = 0x7F802000
    const v = parseCDN("float'7c01'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa7f802000');
  });

  test("float'7fff'_2 → FA 7FFFE000 (max NaN payload mant=0x3FF→0x1FF800→0x7FFE000?)", () => {
    // float16 0x7FFF: sign=0, exp=0x1F, mant=0x3FF
    // float32: 0x7F800000 | (0x3FF<<13) = 0x7F800000 | 0x1FFE000 = 0x7FFFE000
    const v = parseCDN("float'7fff'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa7fffe000');
  });
});

// ─── NaN payload preservation: float16 → float64 ─────────────────────────────

describe('float — bit-exact NaN payload: float16 → float64 (_3)', () => {
  // Float64 expand: hi = (sign<<31) | 0x7FF00000 | (mant16<<10)

  test("float'7e00'_3 → FB 7FF8000000000000 (positive quiet NaN)", () => {
    // float16 0x7E00: mant=0x200
    // float64 hi = 0x7FF00000 | (0x200<<10) = 0x7FF00000 | 0x80000 = 0x7FF80000
    const v = parseCDN("float'7e00'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff8000000000000');
  });

  test("float'fe00'_3 → FB FFF8000000000000 (negative quiet NaN)", () => {
    // float64 hi = 0x80000000|0x7FF00000|0x80000 = 0xFFF80000
    const v = parseCDN("float'fe00'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fbfff8000000000000');
  });

  test("float'7c01'_3 → FB 7FF0040000000000 (minimal NaN payload mant=1→bit42)", () => {
    // float16 0x7C01: mant=1
    // float64 hi = 0x7FF00000 | (1<<10) = 0x7FF00000 | 0x400 = 0x7FF00400
    const v = parseCDN("float'7c01'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff0040000000000');
  });
});

// ─── NaN payload preservation: float32 → float64 ─────────────────────────────

describe('float — bit-exact NaN payload: float32 → float64 (_3)', () => {
  // Float64 expand: hi = (sign<<31)|0x7FF00000|(mant32>>>3), lo = (mant32&7)<<29

  test("float'7fc00000'_3 → FB 7FF8000000000000 (positive quiet NaN)", () => {
    // float32 0x7FC00000: sign=0, exp=0xFF, mant=0x400000
    // float64 hi = 0x7FF00000 | (0x400000>>>3) = 0x7FF00000 | 0x80000 = 0x7FF80000
    // float64 lo = (0x400000 & 7) << 29 = 0
    const v = parseCDN("float'7fc00000'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff8000000000000');
  });

  test("float'ffc00000'_3 → FB FFF8000000000000 (negative quiet NaN)", () => {
    const v = parseCDN("float'ffc00000'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fbfff8000000000000');
  });

  test("float'7fc01234'_3 → FB 7FF8024680000000 (NaN with non-trivial payload)", () => {
    // float32 0x7FC01234: sign=0, exp=0xFF, mant=0x401234
    // float64 hi = 0x7FF00000 | (0x401234>>>3) = 0x7FF00000 | 0x80246 = 0x7FF80246
    // float64 lo = (0x401234 & 7) << 29 = 4 << 29 = 0x80000000
    const v = parseCDN("float'7fc01234'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff8024680000000');
  });
});

// ─── Special values ───────────────────────────────────────────────────────────

describe('float — special values: ±Infinity', () => {
  test("float'7c00' → F9 7C00 (+∞ as float16, natural)", () => {
    const v = parseCDN("float'7c00'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f97c00');
  });

  test("float'fc00' → F9 FC00 (−∞ as float16, natural)", () => {
    const v = parseCDN("float'fc00'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f9fc00');
  });

  test("float'7c00'_2 → FA 7F800000 (+∞ float16→float32, bit-exact)", () => {
    const v = parseCDN("float'7c00'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa7f800000');
  });

  test("float'fc00'_2 → FA FF800000 (−∞ float16→float32, bit-exact)", () => {
    const v = parseCDN("float'fc00'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('faff800000');
  });

  test("float'7c00'_3 → FB 7FF0000000000000 (+∞ float16→float64, bit-exact)", () => {
    const v = parseCDN("float'7c00'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff0000000000000');
  });

  test("float'7f800000'_3 → FB 7FF0000000000000 (+∞ float32→float64, bit-exact)", () => {
    const v = parseCDN("float'7f800000'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb7ff0000000000000');
  });
});

describe('float — special values: signed zero', () => {
  test("float'0000' → F9 0000 (+0 as float16)", () => {
    const v = parseCDN("float'0000'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f90000');
  });

  test("float'8000' → F9 8000 (−0 as float16)", () => {
    const v = parseCDN("float'8000'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f98000');
  });

  test("float'8000'_2 → FA 80000000 (−0 float16→float32, bit-exact)", () => {
    const v = parseCDN("float'8000'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa80000000');
  });

  test("float'8000'_3 → FB 8000000000000000 (−0 float16→float64, bit-exact)", () => {
    const v = parseCDN("float'8000'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb8000000000000000');
  });

  test("float'80000000'_3 → FB 8000000000000000 (−0 float32→float64, bit-exact)", () => {
    const v = parseCDN("float'80000000'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb8000000000000000');
  });
});

// ─── Denormal float16 ────────────────────────────────────────────���────────────

describe('float — denormal float16 → normal float32/float64', () => {
  // float16 0x0001: min positive denormal = 2^(-14) × (1/1024) = 2^(-24)
  // float32 normal: exp=103 (2^(103-127)=2^(-24)), mant=0 → 0x33800000

  test("float'0001' → F9 0001 (float16 min positive denormal, natural)", () => {
    const v = parseCDN("float'0001'", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f90001');
  });

  test("float'0001'_2 → FA 33800000 (denormal float16 → normal float32, bit-exact)", () => {
    // 2^(-24) → float32 exp=103, mant=0
    const v = parseCDN("float'0001'_2", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa33800000');
  });

  test("float'0001'_3 → FB 3E70000000000000 (denormal float16 → float64, bit-exact)", () => {
    // 2^(-24) → float64 exp=999 (=1023-24), mant=0
    // hi = (999<<20) = 0x3E700000
    const v = parseCDN("float'0001'_3", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fb3e70000000000000');
  });

  test("float'03ff' → largest float16 denormal → normal float32 correct value", () => {
    // float16 0x03FF: sign=0, exp=0, mant=0x3FF (max denormal)
    // value = 2^(-14) × (1023/1024) ≈ 6.097e-5
    // After widening to float32, round-tripping the value back should be exact
    const v = parseCDN("float'03ff'_2", { extensions: [float] });
    const decoded = new DataView(v.toCBOR().buffer).getFloat32(1, false);
    expect(decoded).toBeCloseTo(2 ** -14 * (1023 / 1024), 10);
  });
});

// ─── Narrowing conversions ────────────────────────────────────────────────────

describe('float — narrowing conversions', () => {
  test("float'3f800000'_1 → F9 3C00 (float32 1.0 → float16, exact)", () => {
    // 1.0 is exactly representable as float16 (0x3C00)
    const v = parseCDN("float'3f800000'_1", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f93c00');
  });

  test("float'3fc00000'_1 → F9 3E00 (float32 1.5 → float16, exact)", () => {
    // 1.5 = 0x3FC00000 in float32; float16 = 0x3E00
    const v = parseCDN("float'3fc00000'_1", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f93e00');
  });

  test("float'7fc00000'_1 → float16 NaN (no error despite payload loss)", () => {
    // NaN narrowing: no error raised (isNaN guard), but payload may change.
    // Result must still be a float16 NaN: exp bits 0x1F, mant ≠ 0.
    const v = parseCDN("float'7fc00000'_1", { extensions: [float] });
    const cbor = v.toCBOR();
    expect(cbor[0]).toBe(0xf9); // float16 AI byte
    const bits16 = (cbor[1]! << 8) | cbor[2]!;
    expect((bits16 & 0x7c00) >>> 10).toBe(0x1f); // exponent = 31 (NaN/Inf range)
    expect(bits16 & 0x03ff).not.toBe(0); // mantissa ≠ 0 → NaN (not Infinity)
    expect((v as CborFloat).precision).toBe('half');
  });

  test.each([
    ["float'7f800001'_1", 'f97e01'],
    ["float'ffa02000'_1", 'f9ff01'],
    ["float'7ff1c0c0f8ffffff'_1", 'f97e71'],
    ["float'7ff2013c00800082'_1", 'f97e81'],
    ["float'fff0000000000001'_2", 'faffc00000'],
    ["float'7ff1c0c0f8ffffff'_2", 'fa7fce0607'],
  ])('%s is always the same quiet NaN', (text, cbor) => {
    // Again and again, as an engine may optimize the code at some point
    const node = parseCDN(text, { extensions: [float] });
    for (let i = 0; i < 2000; i++) {
      const parsed = parseCDN(text, { extensions: [float] });
      if (hex(parsed.toCBOR()) !== cbor) expect.fail(`${i}: ${text}`);
    }
    const sequence = text.replace("'", "<<h'").replace("'_", "'>>_");
    const other = parseCDN(sequence, { extensions: [float] });
    for (let i = 0; i < 2000; i++)
      if (hex(other.toCBOR()) !== cbor) expect.fail(`${i}: ${sequence}`);
    expect(hex(node.toCBOR())).toBe(cbor);
  });

  test("float'40490fdb'_1 warns (π as float32 is lossy as float16)", () => {
    // π ≈ 3.14159265 cannot be exactly represented as float16
    expect(() =>
      parseCDN("float'40490fdb'_1", { extensions: [float] })
    ).toThrow(/cannot be exactly represented as float16/);
  });

  test("float'4048f5c3'_1 warns (float32 3.14 is lossy as float16)", () => {
    expect(() =>
      parseCDN("float'4048f5c3'_1", { extensions: [float] })
    ).toThrow(/cannot be exactly represented as float16/);
  });

  test("float'400921fb54442d18'_2 warns (π as float64 is lossy as float32)", () => {
    expect(() =>
      parseCDN("float'400921fb54442d18'_2", { extensions: [float] })
    ).toThrow(/cannot be exactly represented as float32/);
  });
});

// ─── Sequence form ────────────────────────────────────────────────────────────

describe("float — sequence form float<<h'...'>>", () => {
  test("float<<h'3f800000'>> → FA 3F800000 (float32 1.0)", () => {
    const v = parseCDN("float<<h'3f800000'>>", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa3f800000');
  });

  test("float<<h'7e00'>> → F9 7E00 (float16 NaN from sequence)", () => {
    const v = parseCDN("float<<h'7e00'>>", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('f97e00');
  });

  test("float<<h'7fc00000'>> → FA 7FC00000 (float32 quiet NaN)", () => {
    const v = parseCDN("float<<h'7fc00000'>>", { extensions: [float] });
    expect(hex(v.toCBOR())).toBe('fa7fc00000');
  });

  describe('with an encoding indicator', () => {
    const extensions = [same];

    test.each([
      ['3c00', '_1', 'f93c00'],
      ['3c00', '_2', 'fa3f800000'],
      ['3c00', '_3', 'fb3ff0000000000000'],
      ['3fc00000', '_1', 'f93e00'],
      ['3fc00000', '_3', 'fb3ff8000000000000'],
      ['3ff8000000000000', '_1', 'f93e00'],
      ['3ff8000000000000', '_2', 'fa3fc00000'],
      ['8000', '_2', 'fa80000000'],
      ['7c00', '_3', 'fb7ff0000000000000'],
      ['7f82', '_2', 'fa7ff04000'],
      ['fc01', '_3', 'fbfff0040000000000'],
    ])('%s with %s is encoded like float', (bits, indicator, cbor) => {
      const sequence = `float<<h'${bits}'>>${indicator}`;
      const string = `float'${bits}'${indicator}`;
      for (const text of [
        sequence,
        string,
        `same<<float'${bits}'>>${indicator}`,
        `same<<${sequence}>>`,
        `same<<same<<float'${bits}'>>>>${indicator}`,
      ]) {
        const node = CBOR.fromCDN(text, { extensions });
        expect(hex(node.toCBOR())).toBe(cbor);
        const cdn = node.toCDN();
        expect(hex(CBOR.fromCDN(cdn, { extensions }).toCBOR())).toBe(cbor);
        expect(
          hex(CBOR.fromCDN(node.toCDN({ appPrefix: false })).toCBOR()).length
        ).toBe(cbor.length);
      }
      expect(CBOR.fromCDN(sequence).toCDN()).toBe(sequence);
      expect(CBOR.fromCDN(`[24(<<${sequence}>>)]`).toCBOR()).toEqual(
        CBOR.fromCDN(`[24(<<${string}>>)]`).toCBOR()
      );
    });

    test.each([
      ["same<<float'3c00'>>_2", "same<<float'3c00'>>_2"],
      ["same<<float'3c00'>>_1", "float'3c00'"], // Nothing is changed by it
      ["same<<float'3c00'>>", "float'3c00'"],
      ['same<<same<<1.5>>>>_3', 'same<<same<<1.5>>>>_3'],
      ['same<<same<<1.5>>_2>>', 'same<<1.5>>_2'],
    ])('%s is written as %s', (text, expected) => {
      const node = CBOR.fromCDN(text, { extensions });
      expect(node.toCDN()).toBe(expected);
      expect(node.toCDN({ preserveAll: true })).toBe(expected);
    });

    test.each([
      ['7f800001', '_1', '_2', 'fa7fc02000'],
      ['7f800001', '_1', '_3', 'fb7ff8040000000000'],
      ['7ff0000020000000', '_2', '_3', 'fb7ff8000020000000'],
      ['7ff0000000000001', '_1', '_2', 'fa7fc02000'],
      ['7f82', '_3', '_1', 'f97f82'],
      ['7c01', '_2', '_1', 'f97e01'],
      ['3f800001', '_1', '_3', 'fb3ff0000000000000'], // Not exact
      // The payload is lost, also for tag 1, which looks at the value as well
      ['7fc00100', '_1', '_2', 'fa7fc00000'],
      ['ffc00100', '_1', '_3', 'fbfff8000000000000'],
      ['7ff8000100000000', '_1', '_2', 'fa7fc00000'],
      ['7ff8000000000001', '_2', '_3', 'fb7ff8000000000000'],
    ])('%s with %s and then %s', (bits, first, second, cbor) => {
      const options = { extensions, strict: false, onWarning: () => {} };
      const [string, sequence, outer] = [
        `float'${bits}'${first}`,
        `float<<h'${bits}'>>${first}`,
        `same<<float'${bits}'>>${first}`,
      ];
      for (const inner of [
        string,
        sequence,
        outer,
        `${string}, ${sequence}`,
        `${sequence}, ${string}`,
      ]) {
        const node = CBOR.fromCDN(`same<<${inner}>>${second}`, options);
        expect(hex(node.toCBOR())).toBe(cbor);
        expect(node.toJS()).toBe(CBOR.fromCDN(string, options).toJS());
        const tagged = CBOR.fromCDN(`1(same<<${inner}>>${second})`, options);
        expect(hex(tagged.toCBOR())).toBe('c1' + cbor);
      }
    });

    test('applies to what an extension has made of the literal', () => {
      const narrow: CborExtension = {
        appStringPrefixes: ['narrow'],
        parseAppSequence: (_prefix, [item]) => {
          (item as CborFloat).precision = 'half';
          return item!;
        },
      };
      const node = CBOR.fromCDN("narrow<<float'7f800001'>>_2", {
        extensions: [narrow],
      });
      expect(hex(node.toCBOR())).toBe('fa7fc02000');
    });

    test('is not undone by a later change of the width and back', () => {
      const node = CBOR.fromCDN("float<<h'7f800001'>>_1") as CborFloat;
      node.precision = 'single';
      expect(hex(node.toCBOR())).toBe('fa7fc02000');
      node.precision = 'half';
      expect(hex(node.toCBOR())).toBe('f97e01');
      expect(node.toCDN()).toBe("float<<h'7f800001'>>_1");
    });

    test('is rounded if the value does not fit and strict is false', () => {
      const text = "float<<h'3f800001'>>_1";
      expect(() => CBOR.fromCDN(text)).toThrow(/cannot be exactly/);
      const onWarning = vi.fn();
      const node = CBOR.fromCDN(text, { strict: false, onWarning });
      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(hex(node.toCBOR())).toBe('f93c00');
    });

    test('that no float can have is ignored if strict is false', () => {
      const text = "float<<h'3c00'>>_0";
      expect(() => CBOR.fromCDN(text)).toThrow(/not valid for a float/);
      const node = CBOR.fromCDN(text, { strict: false, onWarning: () => {} });
      expect(hex(node.toCBOR())).toBe('f93c00');
    });

    // Not `Buffer` itself, which browsers don't have
    class SharedBytes extends Uint8Array {
      override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        return this.subarray(start, end) as Uint8Array<ArrayBuffer>;
      }
    }

    test.each([
      ['Uint8Array', Uint8Array],
      ['one like a Buffer, whose slice() shares its memory', SharedBytes],
    ])('a later change of the bytes has no effect: %s', (_name, Bytes) => {
      for (const [bits, indicator, cbor] of [
        [[0x7f, 0x82], '', 'f97f82'],
        [[0x7f, 0x82], '_2', 'fa7ff04000'],
        [[0x7f, 0x80, 0, 1], '', 'fa7f800001'],
        [[0x3e, 0], '', 'f93e00'],
      ] as const) {
        const bytes = new Bytes(bits);
        const capture: CborExtension = {
          appStringPrefixes: ['bits'],
          parseAppString: () => new CborByteString(bytes),
        };
        const node = CBOR.fromCDN(`float<<bits''>>${indicator}`, {
          extensions: [capture],
        });
        bytes.fill(0);
        expect(hex(node.toCBOR())).toBe(cbor);
      }
    });
  });
});

// ─── Error cases ─────────────────────────────────────────────────────────────

describe('float — error cases', () => {
  test("float'abc' (3 hex digits = 1.5 bytes) throws", () => {
    expect(() => parseCDN("float'abc'", { extensions: [float] })).toThrow(
      /odd length/
    );
  });

  test("float'abcd12' (3 bytes) throws (must be 2, 4, or 8 bytes)", () => {
    expect(() => parseCDN("float'abcd12'", { extensions: [float] })).toThrow(
      /2, 4, or 8 bytes/
    );
  });

  test("float'fe00'_0 throws (EI _0 is not valid for float)", () => {
    expect(() => parseCDN("float'fe00'_0", { extensions: [float] })).toThrow(
      /not valid/
    );
  });

  test("float'fe00'_i throws (EI _i is not valid for float)", () => {
    expect(() => parseCDN("float'fe00'_i", { extensions: [float] })).toThrow(
      /not valid/
    );
  });
});

// ─── Natural encoding (no EI) — precision field ───────────────────────────────

describe('float — natural encoding sets correct precision', () => {
  test("float'7e00' (2 bytes) → precision='half'", () => {
    const v = parseCDN("float'7e00'", { extensions: [float] }) as CborFloat;
    expect(v.precision).toBe('half');
  });

  test("float'3f800000' (4 bytes) → precision='single'", () => {
    const v = parseCDN("float'3f800000'", { extensions: [float] }) as CborFloat;
    expect(v.precision).toBe('single');
  });

  test("float'3ff0000000000000' (8 bytes) → precision='double'", () => {
    const v = parseCDN("float'3ff0000000000000'", {
      extensions: [float],
    }) as CborFloat;
    expect(v.precision).toBe('double');
  });
});

// ─── NaN payloads in CDN ──────────────────────────────────────────────────────

const bytes = (h: string) =>
  Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

describe('float — a NaN payload, when the extension is left out', () => {
  // For its prefix, but nobody knows what it makes of the bits
  const other: CborExtension = { ...float };

  const without = [
    { builtinExtensions: false as const },
    { builtinExtensions: [dt] },
    { extensions: [other] },
    { extensions: [float, other] },
    { builtinExtensions: [float], extensions: [other] },
  ];

  test.each(without)('%o: the bytes of tag 24 are kept', (extensions) => {
    for (const options of [
      extensions,
      { ...extensions, unresolvedExtension: 'error' as const },
      { ...extensions, strict: false },
    ])
      for (const [text, cdn = text] of [
        ["24(h'f97f82')"],
        ["24(h'c1f97f82')"],
        ["24_1(h'f97f82'_1)"],
        ["[1,24(h'82f97f82d81843f97f82')]"],
        // Only the innermost one that has it
        ["24(h'd81843f97f82')", "24(<<24(h'f97f82')>>)"],
        ["24(h'82f97e00f93e00')", '24(<<[NaN,1.5]>>)'],
      ]) {
        const onWarning = vi.fn();
        const node = CBOR.fromCDN(text!, { ...options, onWarning });
        expect(node.toCDN()).toBe(cdn);
        expect(CBOR.format(text!, options)).toBe(cdn);
        expect(CBOR.fromCDN(cdn!, options).toCBOR()).toEqual(node.toCBOR());
        expect(CBOR.decompile(node.toCBOR(), options)).toBe(cdn);
        expect(onWarning).not.toHaveBeenCalled();
      }
  });

  test.each(without)('%o: elsewhere, it is NaN', (options) => {
    const node = CBOR.fromCBOR(bytes('82f97f82c1f97f82'), options);
    expect(node.toCDN()).toBe('[NaN,1(NaN)]');
    expect(hex(node.toCBOR())).toBe('82f97f82c1f97f82');
    // Unless asked for
    expect(node.toCDN({ floatFormat: 'app-extension' })).toBe(
      "[float'7f82',1(float'7f82')]"
    );
  });

  test.each(without)('%o: also if the payload is set later', (options) => {
    const strict = { ...options, unresolvedExtension: 'error' as const };
    const embedded = CBOR.fromCDN("24(h'f97e00')", strict) as CborTag;
    const floats = [
      CBOR.fromCBOR(bytes('f97e00'), strict),
      CBOR.fromCDN('NaN', strict),
      CBOR.fromJS(NaN, strict),
      (embedded.content as CborEmbeddedCBOR).items[0],
    ] as CborFloat[];
    const tagged = CBOR.fromCBOR(bytes('c1f97e00'), strict) as CborTag;
    floats.push(tagged.content as CborFloat);
    for (const node of floats) {
      node.rawBits = bytes('7e01');
      expect(hex(node.toCBOR())).toBe('f97e01');
      expect(node.toCDN()).toBe('NaN');
      expect(node.toCDN({ floatFormat: 'app-extension' })).toBe("float'7e01'");
    }
    expect(embedded.toCDN()).toBe('24(<<NaN>>)');
    expect(tagged.toCDN()).toBe('1(NaN)');
    expect(new CBOR(strict).stringify([-NaN, Math.sqrt(-1)])).toBe('[NaN,NaN]');
  });

  describe('and another one returns the NaN', () => {
    const payload = () => new CborFloat(NaN, { rawBits: bytes('7e01') });
    class Payload {}
    /** Returns NaNs with a payload from every hook, `wrap`ped in something. */
    const nans = (wrap: (node: CborItem) => CborItem): CborExtension => ({
      appStringPrefixes: ['num'],
      tagNumbers: [100n],
      parseAppString: () => wrap(payload()),
      parseAppSequence: () => wrap(payload()),
      parseTag: (tag) => (tag === 100n ? wrap(payload()) : undefined),
      fromJS: (value) =>
        value instanceof Payload ? wrap(payload()) : undefined,
    });
    const wraps: [string, (node: CborItem) => CborItem, string][] = [
      ['itself', (node) => node, 'NaN'],
      ['an array', (node) => new CborArray([node]), '[NaN]'],
      ['a map', (node) => new CborMap([[node, node]]), '{NaN:NaN}'],
      [
        'the value of a map',
        (node) => new CborMap([[new CborUint(1n), node]]),
        '{1:NaN}',
      ],
      ['a tag', (node) => new CborTag(5n, node), '5(NaN)'],
      ['<<...>>', (node) => new CborEmbeddedCBOR([node]), '<<NaN>>'],
      [
        'a frozen node',
        (node) => new CborArray([Object.freeze(node)]),
        '[NaN]',
      ],
      [
        'the same array twice',
        (node) => {
          const array = new CborArray([node]);
          return new CborArray([array, array]);
        },
        '[[NaN],[NaN]]',
      ],
    ];

    test.each(wraps)('%s', (_name, wrap, cdn) => {
      const extension = nans(wrap);
      for (const options of [
        { builtinExtensions: [dt], extensions: [extension] },
        { builtinExtensions: [dt, extension] },
        { extensions: [other, extension] },
      ]) {
        const strict = { ...options, unresolvedExtension: 'error' as const };
        const js = [new Payload(), { [Tag.symbol]: 100n, a: 1 }];
        for (const node of [
          CBOR.fromCDN("[num'',num<<1>>,100(0)]", strict),
          CBOR.fromCBOR(bytes('83d86400d86400d86400'), strict),
          CBOR.fromJS([...js, js[0]], strict),
        ]) {
          const text = node.toCDN({ appPrefix: undefined });
          const plain = text.replace("num''", cdn).replace('num<<1>>', cdn);
          expect(plain).toBe(`[${cdn},${cdn},${cdn}]`);
          expect(() => CBOR.fromCDN(text, strict)).not.toThrow();
          expect(node.toCDN({ floatFormat: 'app-extension' })).toMatch(
            /float'7e01'|num/
          );
        }
        // Not if it can be read
        expect(
          CBOR.fromCBOR(bytes('d86400'), { extensions: [extension] }).toCDN()
        ).toBe(cdn.replaceAll('NaN', "float'7e01'"));
      }
    });

    test('in tag 1', () => {
      const options = {
        builtinExtensions: [dt],
        extensions: [nans((node) => node)],
        unresolvedExtension: 'error' as const,
      };
      for (const text of ["1(num'')", '1(num<<1>>)', '1(100(0))']) {
        expect(CBOR.format(text, options)).toBe('1(NaN)');
        expect(CBOR.decompile(bytes('c1d86400'), options)).toBe('1(NaN)');
      }
    });

    test('in tag 24, whose bytes are kept', () => {
      const options = {
        builtinExtensions: false as const,
        extensions: [nans((node) => new CborArray([node]))],
      };
      for (const [text, cdn = text] of [
        ["24(h'd86400')"],
        ["[24(h'8201d86400'),24(<<1>>)]"],
        ["24(h'd81843d86400')", "24(<<24(h'd86400')>>)"],
      ]) {
        expect(CBOR.format(text!, options)).toBe(cdn);
        const { extensions } = options;
        expect(CBOR.format(text!, { extensions })).toContain('float');
      }
    });

    test('in tag 24, but an ordinary one', () => {
      const ordinary: CborExtension = {
        tagNumbers: [100n],
        parseTag: () => new CborFloat(NaN),
      };
      const options = {
        builtinExtensions: false as const,
        extensions: [ordinary],
      };
      expect(CBOR.format("24(h'd86400')", options)).toBe('24(<<NaN>>)');
    });

    describe('that it also returns for other options', () => {
      const tag100 = (parse: (content: CborItem) => CborItem) => ({
        tagNumbers: [100n],
        parseTag: (tag: bigint, content: CborItem) =>
          tag === 100n ? parse(content) : undefined,
      });
      const shared: [string, () => CborItem][] = [
        ['a NaN', payload],
        ['from CBOR', () => CBOR.fromCBOR(bytes('f97e01'))],
        ['from CDN', () => CBOR.fromCDN("float'7e01'")],
        ...wraps.map(([name, wrap]): [string, () => CborItem] => [
          `in ${name}`,
          () => wrap(payload()),
        ]),
      ];

      test.each(shared)('%s', (_name, make) => {
        const node = make();
        const extensions = [tag100(() => node)];
        const without = { extensions, builtinExtensions: false as const };
        const before = node.toCDN();
        const expected = before.replaceAll("float'7e01'", 'NaN');
        expect(before).toContain('float');
        for (const read of [
          (options: object) => CBOR.fromCBOR(bytes('d86400'), options),
          (options: object) => CBOR.fromCBOR(bytes('81d86400'), options),
          (options: object) => CBOR.fromCDN('100(0)', options),
          (options: object) => CBOR.fromCDN('[100(0)]', options),
          (options: object) =>
            CBOR.fromJS({ [Tag.symbol]: 100n, a: 1 }, options),
        ]) {
          const results = [
            read({ extensions }),
            read(without),
            read({ extensions }),
            read(without),
          ];
          for (const [i, result] of results.entries())
            expect(result.toCDN()).toContain(i % 2 === 0 ? before : expected);
          for (const result of results)
            expect(result.toCBOR()).toEqual(results[0]!.toCBOR());
        }
        expect(node.toCDN()).toBe(before);
      });

      test('in tag 24', () => {
        const node = payload();
        const extensions = [tag100(() => node)];
        const format = (options: object) =>
          CBOR.format("24(h'd86400')", { ...options, extensions });
        for (let i = 0; i < 2; i++) {
          expect(format({})).toBe("24(<<float'7e01'>>)");
          expect(format({ builtinExtensions: false })).toBe("24(h'd86400')");
        }
      });

      test('stays the same one within a result', () => {
        const node = new CborArray([payload()]);
        const result = CBOR.fromCBOR(bytes('82d86400d86401'), {
          extensions: [tag100(() => node)],
          builtinExtensions: false,
        }) as CborArray;
        expect(result.items[0]).toBe(result.items[1]);
        expect(result.items[0]).not.toBe(node);
      });

      test('in a new array each time', () => {
        const node = payload();
        const result = CBOR.fromCBOR(bytes('82d86400d86401'), {
          extensions: [tag100(() => new CborArray([node]))],
          builtinExtensions: false,
        });
        expect(result.toCDN()).toBe('[[NaN],[NaN]]');
        expect(node.toCDN()).toBe("float'7e01'");
      });

      test('is frozen', () => {
        class Own extends CborFloat {}
        const { rawBits } = payload();
        for (const node of [payload(), new Own(NaN, { rawBits })]) {
          Object.freeze(node);
          const array = Object.freeze(
            Object.assign(new CborArray([]), {
              items: Object.freeze([node]),
              start: undefined,
            })
          );
          const without = { builtinExtensions: false as const };
          // The parser can't set the position of `node` itself, whatever the
          // options are
          const fromJS = (item: CborItem) => [
            { appStringPrefixes: [], fromJS: () => item },
          ];
          for (const [item, cdn] of [
            [node, 'NaN'],
            [array, '[NaN]'],
          ] as const) {
            const extensions = fromJS(item);
            const result = CBOR.fromJS(1, { ...without, extensions });
            expect(result.toCDN()).toBe(cdn);
            expect(result.toCBOR()).toEqual(item.toCBOR());
            expect(() => (result.start = 1)).toThrow(TypeError);
          }
          const extensions = [tag100(() => new CborArray([node]))];
          expect(CBOR.format('[100(0)]', { ...without, extensions })).toBe(
            '[[NaN]]'
          );
          expect(node.toCDN()).toBe("float'7e01'");
        }
      });

      test('keeps the source around it, unless it is changed', () => {
        const node = CBOR.fromCDN('same<<[NaN, 1.50]>>', {
          extensions: [same],
        });
        const result = CBOR.fromCBOR(bytes('d86400'), {
          extensions: [tag100(() => node)],
          builtinExtensions: false,
        }) as CborAppSeqResult;
        expect(result.toCDN()).toBe('same<<[NaN, 1.50]>>');
        const { items } = result.inner as CborArray;
        (items[0] as CborFloat).rawBits = bytes('7e01');
        expect(result.toCDN()).toBe('[NaN,1.5]');
        // It is the same node, but read for other options
        expect(node.toCDN()).toBe("[float'7e01',1.5]");
      });

      test('has no stand-in without a reason', () => {
        const node = new CborArray([
          new CborFloat(1.5),
          new CborTextString(''),
        ]);
        const contents: CborItem[] = [];
        const read = (parse: (content: CborItem) => CborItem) =>
          CBOR.fromCBOR(bytes('d86481f97e01'), {
            extensions: [tag100(parse)],
            builtinExtensions: false,
          });
        expect(read(() => node)).toBe(node);
        // The library has made that NaN, and marked it
        const tag = read((content) => {
          contents.push(content, new CborTag(100n, content));
          return contents[1]!;
        }) as CborTag;
        expect(tag).toBe(contents[1]);
        expect(tag.content).toBe(contents[0]);
        expect(tag.toCDN()).toBe('100([NaN])');
        // Nor for what is read without `float` as well
        for (const make of [payload, () => new CborArray([payload()])]) {
          const standIn = CBOR.fromCBOR(bytes('d86400'), {
            extensions: [tag100(make)],
            builtinExtensions: false,
          });
          const within = (standIn as CborArray).items?.[0];
          const around = new CborArray([standIn]);
          expect(read(() => around)).toBe(around);
          const extensions = [
            tag100(() => standIn),
            { tagNumbers: [101n], parseTag: payload },
          ];
          const options = { extensions, builtinExtensions: [dt] };
          const node = CBOR.fromCDN('[100(0),101(0)]', options) as CborArray;
          expect(node.items[0]).toBe(standIn);
          expect((standIn as CborArray).items?.[0]).toBe(within);
          expect(node.toCDN()).toMatch(/^\[\[?NaN]?,NaN]$/);
          expect(CBOR.format('[1(100(0)),2]', options)).toMatch(
            /^\[1\(\[?NaN]?\),2]$/
          );
        }
        // The one within has a stand-in already
        const array = new CborArray([payload()]);
        const outer: CborItem[] = [];
        const result = CBOR.fromCBOR(bytes('d86581d86400'), {
          extensions: [
            tag100(() => array),
            {
              tagNumbers: [101n],
              parseTag: (_tag, content) => (outer.push(content), content),
            },
          ],
          builtinExtensions: false,
        });
        expect(result).toBe(outer[0]);
        expect(result.toCDN()).toBe('[[NaN]]');
      });

      // Each has something that a copy would lose
      class OwnBits extends CborFloat {
        #bits: Uint8Array = bytes('7e01');
        constructor() {
          super(NaN);
          this.rawBits = this.#bits;
        }
        get bits() {
          return this.#bits;
        }
        set bits(bits: Uint8Array) {
          this.rawBits = this.#bits = bits;
        }
        override _toJS(): unknown {
          return hex(this.#bits);
        }
      }
      const special: [string, () => CborItem, unknown][] = [
        [
          'a hidden property',
          () =>
            Object.defineProperty(new CborFloat(NaN), 'rawBits', {
              value: bytes('7e01'),
              enumerable: false,
            }),
          NaN,
        ],
        [
          'an encoding from a `Proxy`',
          () =>
            new Proxy(new CborFloat(NaN), {
              get: (target, key, receiver) =>
                key === '_toCBOR'
                  ? () => bytes('f97e01')
                  : Reflect.get(target, key, receiver),
            }),
          NaN,
        ],
        ['a `#private` field', () => new OwnBits(), '7e01'],
      ];

      test.each(special)('has %s', (_name, make, js) => {
        for (const wrap of [
          (node: CborItem) => node,
          (node: CborItem) => new CborArray([node]),
        ]) {
          const node = wrap(make());
          const extensions = [tag100(() => node)];
          const options = { extensions, builtinExtensions: false as const };
          const expected = node.toCBOR();
          expect(hex(expected)).toContain('f97e01');
          for (const result of [
            CBOR.fromCBOR(bytes('d86400'), options),
            CBOR.fromCDN('100(0)', options),
            CBOR.fromJS({ [Tag.symbol]: 100n, a: 1 }, options),
          ]) {
            expect(result.toCBOR()).toEqual(expected);
            expect(result.toCDN()).toMatch(/^\[?NaN]?$/);
            expect(result.toHexDump()).toMatch(/-- NaN$/);
            expect([result.toJS()].flat()).toEqual([js]);
          }
          expect(node.toCDN()).toContain("float'7e01'");
        }
      });

      test('is what the stand-in reads and changes', () => {
        class Fluent extends OwnBits {
          self() {
            return this;
          }
        }
        const node = new Fluent();
        const other = new Fluent();
        const read = (node: CborItem) =>
          CBOR.fromCBOR(bytes('d86400'), {
            extensions: [tag100(() => node)],
            builtinExtensions: false,
          }) as Fluent;
        const result = read(node);
        expect(result).not.toBe(node);
        expect(result).toBeInstanceOf(OwnBits);
        expect(result.constructor).toBe(Fluent);
        expect(Object.keys(result)).toEqual(Object.keys(node));
        // As with a class
        expect(result.toCDN).toBe(result.toCDN);
        expect(result._toJS).toBe(read(other)._toJS);
        expect(result.self()).toBe(result);
        expect(result._toCDN(undefined, 0)).toBe('NaN');
        expect(result.toJS.call(other)).toBe('7e01');
        expect(result.bits).toBe(node.bits);
        result.bits = bytes('7e02');
        expect(hex(node.toCBOR())).toBe('f97e02');
        expect(result.toCDN()).toBe('NaN');
        expect(result.toCDN({ floatFormat: 'app-extension' })).toBe(
          "float'7e02'"
        );
      });

      test('has methods as properties', () => {
        class Type {}
        const node = Object.assign(payload(), {
          type: Type,
          self() {
            return this;
          },
          toCDN(options?: ToCDNOptions): string {
            return `own ${CborItem.prototype.toCDN.call(this, options)}`;
          },
        });
        const read = () =>
          CBOR.fromCBOR(bytes('d86400'), {
            extensions: [tag100(() => node)],
            builtinExtensions: false,
          }) as typeof node;
        const result = read();
        expect(result.type).toBe(Type);
        expect(result.self()).toBe(result);
        expect(result.toCDN()).toBe('own NaN');
        // Then a `Proxy` has to return the same function
        Object.defineProperty(node, 'toCDN', {
          writable: false,
          configurable: false,
        });
        expect(() => read().toCDN()).not.toThrow();
      });

      test('is passed back to its extension', () => {
        const node = new OwnBits();
        const contents: unknown[] = [];
        const inner = tag100(() => node);
        let isWithin = false;
        const outer: CborExtension = {
          appStringPrefixes: ['outer'],
          // For the object, and for what the tag is around
          fromJS: () => ((isWithin = !isWithin) ? undefined : node),
          tagNumbers: [101n],
          parseTag: (_tag, content) => {
            contents.push(content);
            return new CborArray([content]);
          },
          parseAppSequence: (_prefix, [content]) => {
            contents.push(content);
            return new CborArray([content!]);
          },
        };
        const options = {
          extensions: [inner, outer],
          builtinExtensions: false as const,
        };
        for (const result of [
          CBOR.fromCBOR(bytes('d865d86400'), options),
          CBOR.fromCDN('101(100(0))', options),
          CBOR.fromCDN('outer<<100(0)>>', options),
          CBOR.fromJS({ [Tag.symbol]: 101n, a: 1 }, options),
        ])
          expect(result.toCDN()).toMatch(/^\[NaN]$/);
        expect(contents.length).toBeGreaterThan(3);
        for (const content of contents) expect(content).toBe(node);
      });

      describe('and extensions get only their own nodes', () => {
        // Neither a private field nor a `WeakMap` can be used with a `Proxy`
        const known = new WeakMap<CborItem, number>();
        // With a payload, the bytes of tag 24 are kept
        let ownBits = '7e01';
        class Own extends CborFloat {
          #data = 42;
          constructor() {
            super(NaN, { rawBits: bytes(ownBits) });
            known.set(this, 42);
          }
          static dataOf(item: CborItem | undefined): bigint {
            const { inner = item } = item as CborAppSeqResult;
            expect(known.get(inner!)).toBe(42);
            return BigInt((inner as Own).#data);
          }
        }
        const find = (item: CborItem): CborItem => {
          if (item instanceof Own) return item;
          if (item instanceof CborArray) return find(item.items[0]!);
          if (item instanceof CborEmbeddedCBOR) return find(item.items[0]!);
          if (item instanceof CborMap) return find(item.entries[0]![1]);
          if (item instanceof CborAppSeqResult) return find(item.inner);
          return find((item as CborTag).content);
        };
        const read = (item: CborItem) => new CborUint(Own.dataOf(find(item)));
        const makes: CborExtension = {
          appStringPrefixes: ['own', 'kept'],
          tagNumbers: [100n],
          parseAppString: () => new Own(),
          parseAppSequence: () => new Own(),
          parseTag: (tag) => (tag === 100n ? new Own() : undefined),
          fromJS: (value) => (value === 'own' ? new Own() : undefined),
        };
        const reads: CborExtension = {
          appStringPrefixes: ['read'],
          tagNumbers: [101n],
          parseTag: (tag, content) =>
            tag === 101n ? read(content) : undefined,
          parseAppSequence: (_prefix, items) => read(items[items.length - 1]!),
        };
        const options = {
          builtinExtensions: false as const,
          extensions: [makes, reads],
        };

        test.each([
          '101(100(0))',
          '101([100(0)])',
          "101([own''])",
          '101([own<<1>>])',
          '101({1:[100(0)]})',
          '101(5([100(0)]))',
          '101(<<100(0)>>)',
          '101(24(<<100(0)>>))',
          "101(24(h'd86400'))",
          "101([24(h'81d86400')])",
          "101(24(h'd8184481d86400'))",
          'read<<100(0)>>',
          'read<<1,[100(0)]>>',
          "read<<[24(h'81d86400')]>>",
        ])('CDN: %s', (text) => {
          ownBits = text.includes('24(h') ? '7e00' : '7e01';
          expect(CBOR.fromCDN(text, options).toJS()).toBe(42);
          const { extensions } = options;
          expect(CBOR.fromCDN(text, { extensions }).toJS()).toBe(42);
        });

        test.each([
          'd865d86400',
          'd86581d86400',
          'd865a101d86400',
          'd865d81843d86400',
          'd86581d8184481d86400',
        ])('CBOR: %s', (encoding) => {
          ownBits = encoding.includes('d818') ? '7e00' : '7e01';
          expect(CBOR.fromCBOR(bytes(encoding), options).toJS()).toBe(42);
        });

        test('JS', () => {
          ownBits = '7e01';
          for (const a of [['own'], { b: 'own' }]) {
            const value = { [Tag.symbol]: 101n, a };
            expect(CBOR.fromJS(value, options).toJS()).toBe(42);
          }
          // Also for the tags that a schema implies
          for (const [value, cddl] of [
            ['own', 'a = #6.101(any)'],
            [['own'], 'a = #6.101([any])'],
            [[['own']], 'a = [#6.101([any])]'],
          ] as const)
            for (const replacer of [
              undefined,
              (_key: unknown, value: unknown) => value,
            ]) {
              // What is in the tag is replaced, so it doesn't match
              const check = () =>
                CBOR.fromJS(value, { ...options, cddl, replacer });
              expect(check).toThrow(CddlMismatchError);
              const seen: bigint[] = [];
              const keeps: CborExtension = {
                tagNumbers: [101n],
                parseTag: (tag, content) => {
                  if (tag !== 101n) return undefined;
                  seen.push(Own.dataOf(find(content)));
                  return new CborTag(tag, content);
                },
              };
              const node = CBOR.fromJS(value, {
                ...options,
                extensions: [makes, keeps],
                cddl,
                replacer,
              });
              expect(seen).toEqual([42n]);
              expect(node.toCDN()).toContain('NaN');
            }
        });

        test('JS: in tag 24', () => {
          ownBits = '7e00';
          const a = [Tag.set(bytes('d86400'), 24n)];
          const value = { [Tag.symbol]: 101n, a };
          expect(CBOR.fromJS(value, options).toJS()).toBe(42);
        });

        test('JS: a tag that a schema implies in what they have made', () => {
          ownBits = '7e01';
          const own = new Own();
          const shared = new CborArray([own]);
          const tags: CborExtension = {
            tagNumbers: [100n],
            parseTag: (tag) => (tag === 100n ? own : undefined),
            fromJS: (value) =>
              value === 'shared'
                ? shared
                : value === 'one'
                  ? new CborArray([new CborUint(1n)])
                  : undefined,
          };
          const extensions = [tags];
          const both = { ...options, extensions };
          // It is replaced within the array, and doesn't match any more
          const check = () =>
            CBOR.fromJS(['one'], { ...both, cddl: 'a = [[#6.100(any)]]' });
          expect(check).toThrow(CddlMismatchError);
          const keeps = {
            ...tags,
            parseTag: (tag: bigint) =>
              tag === 100n ? new CborTag(tag, own) : undefined,
          };
          const node = CBOR.fromJS(['one', 'shared'], {
            ...both,
            extensions: [keeps],
            cddl: 'a = [[#6.100(any)], any]',
          });
          expect(node.toCDN()).toBe('[[100(NaN)],[NaN]]');
          expect(shared.items[0]).toBe(own);
          expect(own.toCDN()).toBe("float'7e01'");
        });

        test('toJS()', () => {
          const toJS = (item: CborItem) =>
            item instanceof Own ? { value: Own.dataOf(item) } : undefined;
          const extensions = [{ ...makes, toJS }];
          const both = { ...options, extensions };
          for (const text of ['100(0)', '[100(0)]', '{"a":100(0)}', "own''"]) {
            const js = CBOR.fromCDN(text, both).toJS(both);
            expect([js].flat()[0]).toEqual(
              text.startsWith('{') ? { a: 42n } : 42n
            );
          }
        });

        test('and an argument that is returned stays what it is', () => {
          const contents: CborItem[] = [];
          const returns: CborExtension = {
            appStringPrefixes: ['same'],
            tagNumbers: [101n],
            parseTag: (_tag, content) => (contents.push(content), content),
            parseAppSequence: (_prefix, items) => (
              contents.push(items[1]!),
              items[1]!
            ),
          };
          const both = { ...options, extensions: [makes, returns] };
          for (const text of ['101([100(0)])', 'same<<1,[100(0)]>>']) {
            const node = CBOR.fromCDN(text, both) as CborArray;
            expect(node).toBe(contents.pop());
            expect(node.items[0]!.toCDN()).toBe('NaN');
          }
          // Unless that can't be changed
          for (const [text, freeze] of [
            ['[100(0)]', (item) => Object.freeze((item as CborArray).items)],
            [
              '{1:100(0)}',
              (item) => (item as CborMap).entries.forEach(Object.freeze),
            ],
            [
              '[5(100(0))]',
              (item) => Object.freeze((item as CborArray).items[0]),
            ],
          ] as [string, (item: CborItem) => void][]) {
            const freezes: CborExtension = {
              tagNumbers: [101n],
              parseTag: (_tag, content) => (freeze(content), content),
            };
            const node = CBOR.fromCDN(`101(${text})`, {
              ...options,
              extensions: [makes, freezes],
            });
            expect(node.toCDN()).toBe(text.replace('100(0)', 'NaN'));
          }
          // And with something that the extension adds
          const adds: CborExtension = {
            tagNumbers: [101n],
            parseTag: (_tag, content) => {
              (content as CborArray).items.push(new Own());
              return content;
            },
          };
          const node = CBOR.fromCDN('101([1])', {
            ...options,
            extensions: [adds],
          });
          expect(node.toCDN()).toBe('[1,NaN]');
        });

        test('and what the library makes from them is replaced', () => {
          const others = { ...options, builtinExtensions: [dt] };
          for (const [text, cdn] of [
            ['1(100(0))', '1(NaN)'],
            ['[1(100(0)),2]', '[1(NaN),2]'],
            ['unknown<<100(0)>>', 'unknown<<NaN>>'],
            ['{100(0):1}', '{NaN:1}'],
            ['{1:100(0)}', '{1:NaN}'],
            ['<<[100(0)]>>', '<<[NaN]>>'],
          ])
            expect(CBOR.format(text!, others)).toBe(cdn);
        });
      });

      describe('and only what it is needed for has a stand-in', () => {
        class Item extends CborArray {
          #data = 42;
          static dataOf(item: CborItem): number {
            return (item as Item).#data;
          }
        }
        /** `made` is for tag 100, and `change` gets the content of tag 101. */
        const reads = (
          made: (tag: bigint) => CborItem | undefined,
          change?: (content: CborItem) => CborItem | void
        ) => {
          const extension: CborExtension = {
            tagNumbers: [100n, 101n, 102n],
            parseTag: (tag, content) =>
              tag === 101n && change
                ? (change(content) ?? undefined)
                : made(tag),
          };
          const options = {
            builtinExtensions: false as const,
            extensions: [extension],
          };
          return [
            (text: string, _encoding: string) => CBOR.fromCDN(text, options),
            (_text: string, encoding: string) =>
              CBOR.fromCBOR(bytes(encoding), options),
          ];
        };
        const tag100 = (made: () => CborItem) => (tag: bigint) =>
          tag === 100n ? made() : undefined;

        test('after an extension has added a NaN', () => {
          const adds = (content: CborItem) => {
            (content as CborArray).items.push(payload());
            return content;
          };
          for (const read of reads(
            tag100(() => new CborArray([])),
            adds
          )) {
            const node = read('101(100(0))', 'd865d86400');
            expect(node.toCDN()).toBe('[NaN]');
            expect(hex(node.toCBOR())).toBe('81f97e01');
          }
          // Whatever it returns
          for (const read of reads(
            () => undefined,
            (content) => void adds(content)
          ))
            expect(read('101([1])', 'd8658101').toCDN()).toBe('101([1,NaN])');
          // Also below what was looked at before
          for (const read of reads(
            tag100(() => new CborArray([new CborArray([])])),
            (content) => {
              adds((content as CborArray).items[0]!);
              return new CborArray([content]);
            }
          ))
            expect(read('[101(100(0))]', '81d865d86400').toCDN()).toBe(
              '[[[[NaN]]]]'
            );
        });

        test('JS: after an extension has added a NaN', () => {
          const extension: CborExtension = {
            tagNumbers: [101n],
            parseTag: (_tag, content) =>
              void (content as CborArray).items.push(payload()),
          };
          const options = {
            builtinExtensions: false as const,
            extensions: [extension],
          };
          const value = Object.assign([1], { [Tag.symbol]: 101n });
          expect(CBOR.fromJS(value, options).toCDN()).toBe('101([1,NaN])');
          const cddl = 'a = #6.101([* any])';
          const node = CBOR.fromJS([1], { ...options, cddl });
          expect(node.toCDN()).toBe('101([1,NaN])');
        });

        test.each([[false], [true]])('in any order: %s', (isFirst) => {
          for (const i of [0, 1]) {
            const shared = new Item([]);
            const nan = new CborFloat(NaN);
            const read = reads((tag) => {
              if (tag !== 100n) return tag === 102n ? shared : undefined;
              return new CborArray(isFirst ? [shared, nan] : [nan, shared]);
            })[i]!;
            const text = '[100(0),102(0),[102(0)]]';
            const { items } = read(text, '83d86400d8660081d86600') as CborArray;
            const found = [items[1]!, (items[2] as CborArray).items[0]!];
            for (const item of found) {
              expect(item).toBe(shared);
              expect(Item.dataOf(item)).toBe(42);
            }
            expect(items[0]!.toCDN()).toBe(isFirst ? '[[],NaN]' : '[NaN,[]]');
          }
        });

        test.each<[string, string, string, (item: CborItem) => object]>([
          [
            '101([100(0)])',
            'd86581d86400',
            '[NaN]',
            (item) => (item as CborArray).items,
          ],
          [
            '101({1:100(0)})',
            'd865a101d86400',
            '{1:NaN}',
            (item) => (item as CborMap).entries,
          ],
          [
            '101({1:100(0)})',
            'd865a101d86400',
            '{1:NaN}',
            (item) => (item as CborMap).entries[0]!,
          ],
        ])('and %s is not writable', (text, encoding, cdn, find) => {
          for (const read of reads(tag100(payload), (content) => {
            const array = find(content);
            for (const key of Object.keys(array))
              Object.defineProperty(array, key, { writable: false });
            return content;
          })) {
            const node = read(text, encoding);
            expect(node.toCDN()).toBe(cdn);
            expect(hex(node.toCBOR())).toContain('f97e01');
          }
          // Or the array itself can't be replaced
          const key = text.includes('{') ? 'entries' : 'items';
          for (const read of reads(tag100(payload), (content) =>
            Object.defineProperty(content, key, { writable: false })
          ))
            expect(read(text, encoding).toCDN()).toBe(cdn);
        });

        test('and what an extension has is not changed', () => {
          const nan = payload();
          const mine = new CborArray([nan]);
          const pair: [CborItem, CborItem] = [new CborUint(2n), nan];
          const items: CborItem[] = [nan];
          for (const read of reads(
            tag100(() => new CborUint(0n)),
            (content) => {
              const [array, map, other] = (content as CborArray).items;
              (array as CborArray).items.push(mine);
              (map as CborMap).entries.push(pair);
              Object.assign(other!, { items });
            }
          )) {
            const node = read('101([[],{},[]])', 'd8658380a080');
            expect(node.toCDN()).toBe('101([[[NaN]],{2:NaN},[NaN]])');
          }
          expect(mine.items[0]).toBe(nan);
          expect(pair[1]).toBe(nan);
          expect(items).toEqual([nan]);
          expect(items[0]).toBe(nan);
        });

        test('and what an extension returns is not changed', () => {
          const nan = payload();
          const items: CborItem[] = [nan];
          const mine = new CborArray(items);
          const extension: CborExtension = {
            appStringPrefixes: ['own', 'opt'],
            preserveAppSeqSource: 'optional',
            tagNumbers: [100n],
            parseAppString: () => mine,
            parseAppSequence: () => mine,
            parseTag: (tag) => (tag === 100n ? mine : undefined),
            fromJS: (value) => (value === 'own' ? mine : undefined),
          };
          const always = { ...extension, preserveAppSeqSource: true as const };
          const never = { ...extension, preserveAppSeqSource: undefined };
          for (const ext of [extension, always, never]) {
            const options = {
              builtinExtensions: false as const,
              extensions: [ext],
            };
            const results = [
              CBOR.fromCDN("[own'']", options),
              CBOR.fromCDN('[own<<1>>]', options),
              CBOR.fromCDN('[100(0)]', options),
              CBOR.fromCBOR(bytes('81d86400'), options),
              CBOR.fromJS(['own'], options),
              CBOR.fromJS([{ [Tag.symbol]: 100n }], options),
            ];
            for (const node of results) {
              expect(node.toCDN()).toMatch(/^\[(\[NaN\]|own<<1>>)\]$/);
              expect(isStandIn(node)).toBe(false);
            }
            expect(mine.items).toBe(items);
            expect(items[0]).toBe(nan);
          }
        });

        test('JS: and not what a schema implies a tag for', () => {
          const node = CBOR.fromJS(['own'], {
            builtinExtensions: false,
            extensions: [
              {
                fromJS: (value) => (value === 'own' ? payload() : undefined),
              },
            ],
            cddl: 'a = #6.100([any])',
          });
          expect(node.toCDN()).toBe('100([NaN])');
          expect(isStandIn(node)).toBe(false);
          expect(isStandIn((node as CborTag).content)).toBe(false);
        });

        test('after `<<...>>` whose items an extension has changed', () => {
          const extension: CborExtension = {
            appStringPrefixes: ['add'],
            parseAppSequence: (_prefix, [array]) => {
              (array as CborArray).items.push(payload());
              throw new Error('not today');
            },
          };
          const node = CBOR.fromCDN('add<<[1]>>', {
            builtinExtensions: false,
            extensions: [extension],
            strict: false,
            onWarning: () => {},
          });
          expect(node.toCDN()).toBe('add<<[1,NaN]>>');
        });

        test('or a source that an extension has changed', () => {
          const extension: CborExtension = {
            tagNumbers: [101n],
            parseTag: (tag, content) => {
              if (tag !== 101n) return undefined;
              expect(content.appSeqSource).toBe("DT'1970-01-01T00:00:00Z'");
              content.appSeqSource = "float'7e01'";
              return content;
            },
          };
          const node = CBOR.fromCDN("[101(DT'1970-01-01T00:00:00Z')]", {
            builtinExtensions: [dt],
            extensions: [extension],
          });
          const cdn = node.toCDN({ preserveAppPrefix: true });
          expect(cdn).toBe('[1(0)]');
        });

        test('and a stand-in of another item has none', () => {
          const own = new CborArray([payload()]);
          own.appSeqSource = "float'7e01'";
          const [read] = reads(tag100(() => own));
          const standIn = read!('100(0)', '');
          expect(isStandIn(standIn)).toBe(true);
          for (const again of reads(tag100(() => standIn)))
            expect(again('100(0)', 'd86400')).toBe(standIn);
          // Nor does it lose what it is for
          const [one] = reads(tag100(payload));
          const epoch = dt.parseTag!(1n, one!('100(0)', ''))!;
          expect(epoch.toCDN()).toBe('1(NaN)');
        });

        test('also if a child is missing', () => {
          const items = [, payload()] as CborItem[];
          for (const read of reads(tag100(() => new CborArray(items)))) {
            const { items } = read('100(0)', 'd86400') as CborArray;
            expect(items).toHaveLength(2);
            expect(0 in items).toBe(false);
          }
          for (const read of reads(tag100(payload), (content) => {
            (content as CborArray).items.length = 3;
          })) {
            const node = read('101([100(0),1])', 'd86582d8640001') as CborTag;
            const { items } = node.content as CborArray;
            expect(items[0]!.toCDN()).toBe('NaN');
            expect(items).toHaveLength(3);
            expect(2 in items).toBe(false);
          }
        });

        test('and a setter that does nothing', () => {
          const fixed = (item: CborItem | undefined, key: string) => {
            const value: unknown = Reflect.get(item!, key);
            Object.defineProperty(item, key, { get: () => value, set() {} });
          };
          for (const [text, encoding, cdn, key] of [
            ['101(9(100(0)))', 'd865c9d86400', '9(NaN)', 'content'],
            ['101([100(0)])', 'd86581d86400', '[NaN]', 'items'],
            ['101({1:100(0)})', 'd865a101d86400', '{1:NaN}', 'entries'],
          ] as const) {
            const change = (content: CborItem) => (
              fixed(content, key),
              content
            );
            for (const read of reads(tag100(payload), change)) {
              const node = read(text, encoding);
              expect(node.toCDN()).toBe(cdn);
              expect(hex(node.toCBOR())).toContain('f97e01');
            }
          }
          const wraps: CborExtension = {
            appStringPrefixes: ['own'],
            preserveAppSeqSource: true,
            tagNumbers: [101n],
            parseAppSequence: () => new CborArray([payload()]),
            parseTag: (_tag, content) => (fixed(content, 'inner'), content),
          };
          const node = CBOR.fromCDN('101(own<<1>>)', {
            builtinExtensions: false,
            extensions: [wraps],
          });
          expect(node.toCDN()).toBe('own<<1>>');
          const { inner } = node as CborAppSeqResult;
          (inner as CborArray).items.push(new CborUint(1n));
          expect(node.toCDN()).toBe('[NaN,1]');
        });

        test('and an array of a class that makes other ones', () => {
          class Fixed<T> extends Array<T> {
            constructor(...items: T[]) {
              super(...items);
              Object.freeze(this);
            }
          }
          const change = (content: CborItem) => {
            const items = new Fixed(...(content as CborArray).items);
            return Object.assign(content, { items });
          };
          for (const read of reads(tag100(payload), change)) {
            const node = read('101([100(0),1])', 'd86582d8640001');
            expect(node.toCDN()).toBe('[NaN,1]');
          }
        });

        test('and all that the library made is its own', () => {
          const node = new Item([]);
          for (const [text, encoding, find] of [
            [
              '24(<<[100(0),102(0)]>>)',
              undefined,
              (item) =>
                ((item as CborTag).content as CborEmbeddedCBOR).items[0],
            ],
            [
              "24(h'82d86400d86600')",
              'd8184782d86400d86600',
              (item) =>
                ((item as CborTag).content as CborEmbeddedCBOR).items?.[0],
            ],
            [
              'unknown<<100(0),102(0)>>',
              undefined,
              (item) => ((item as CborTag).content as CborArray).items[1],
            ],
          ] as [
            string,
            string | undefined,
            (item: CborItem) => CborItem | undefined,
          ][]) {
            const [fromCDN, fromCBOR] = reads((tag) =>
              tag === 100n
                ? new CborFloat(NaN)
                : tag === 102n
                  ? node
                  : undefined
            );
            const results = [fromCDN!(text, '')];
            if (encoding) results.push(fromCBOR!('', encoding));
            for (const result of results) {
              const array = find(result) as CborArray;
              expect(array.items[0]!.toCDN()).toBe('NaN');
              expect(array.items[1]).toBe(node);
              expect(isStandIn(array)).toBe(false);
              expect(isStandIn(array.items[0]!)).toBe(true);
            }
          }
        });
      });

      describe('and the stand-in is in a `Proxy` of somebody else', () => {
        const result = () => {
          const node = new CborArray([payload()]);
          return CBOR.fromCDN('100(0)', {
            extensions: [tag100(() => node)],
            builtinExtensions: false,
          });
        };
        const membrane = <T extends object>(object: T): T =>
          new Proxy(object, {
            get(target, key) {
              const value: unknown = Reflect.get(target, key);
              return typeof value === 'function'
                ? membrane((...args: unknown[]) => value.apply(target, args))
                : typeof value === 'object' && value !== null
                  ? membrane(value)
                  : value;
            },
          });
        const proxies: [string, (node: CborItem) => CborItem][] = [
          ['a plain one', (node) => new Proxy(node, {})],
          ['two', (node) => new Proxy(new Proxy(node, {}), {})],
          [
            'one that calls the methods for itself',
            (node) =>
              new Proxy(node, {
                get(target, key, receiver) {
                  const value: unknown = Reflect.get(target, key, receiver);
                  return typeof value === 'function'
                    ? function (this: unknown, ...args: unknown[]) {
                        return value.apply(this, args);
                      }
                    : value;
                },
              }),
          ],
          [
            'one that calls them for the node',
            (node) =>
              new Proxy(node, {
                get(target, key) {
                  const value: unknown = Reflect.get(target, key);
                  return typeof value === 'function'
                    ? value.bind(target)
                    : value;
                },
              }),
          ],
          ['one that wraps all it returns', membrane],
          [
            'one that uses the node meanwhile',
            (node) =>
              new Proxy(node, {
                get(target, key, receiver) {
                  const value: unknown = Reflect.get(target, key, receiver);
                  new Proxy(target, {}).toCDN();
                  return value;
                },
              }),
          ],
          [
            'an object that inherits from it',
            (node) => Object.create(node) as CborItem,
          ],
        ];

        test.each(proxies)('%s', (_name, wrap) => {
          const node = wrap(result());
          expect(node.toCDN()).toBe('[NaN]');
          expect(node.toCDN({ indent: 1 })).toBe('[\n NaN\n]');
          expect(node.toCDN({ floatFormat: 'app-extension' })).toBe(
            "[float'7e01']"
          );
          expect(node.toHexDump()).toMatch(/-- NaN$/);
          expect(hex(node.toCBOR())).toBe('81f97e01');
          expect(new CborArray([node, node]).toCDN()).toBe('[[NaN],[NaN]]');
        });

        test('that has methods of its own', () => {
          const node = new Proxy(result(), {
            get(target, key, receiver) {
              if (key === '_toCDN') return () => 'own';
              if (key === '_toCBOR') return () => bytes('01');
              return Reflect.get(target, key, receiver);
            },
          });
          expect(node.toCDN()).toBe('own');
          expect(hex(node.toCBOR())).toBe('01');
        });

        test('that has a source of its own', () => {
          const other: CborExtension = {
            appStringPrefixes: ['float'],
            parseAppString: () => payload(),
          };
          const node = CBOR.fromCDN("float'x'", { extensions: [other] });
          expect(node.toCDN()).toBe("float'x'");
          for (const [, wrap] of proxies)
            expect(wrap(node).toCDN()).toBe("float'x'");
        });

        test('that throws for an unknown key', () => {
          const node = new Proxy(result(), {
            get(target, key, receiver) {
              if (!(key in target)) throw new Error('unknown');
              return Reflect.get(target, key, receiver);
            },
          });
          // There is no way to know
          expect(node.toCDN()).toBe("[float'7e01']");
        });

        test('that is for another node', () => {
          const node = new Proxy(new CborArray([payload()]), {});
          expect(result().toCDN.call(node)).toBe("[float'7e01']");
          // Also while it is found out for one
          const texts: string[] = [];
          const other = new Proxy(result(), {
            get(target, key, receiver) {
              const value: unknown = Reflect.get(target, key, receiver);
              texts.push(target.toCDN.call(node));
              return value;
            },
          });
          expect(other.toCDN()).toBe('[NaN]');
          expect(new Set(texts)).toEqual(new Set(["[float'7e01']"]));
        });
      });

      test('and the options are those of the caller', () => {
        const node = new CborArray([payload(), new CborMap([])]);
        const result = CBOR.fromCBOR(bytes('82d8640001'), {
          extensions: [tag100(() => node)],
          builtinExtensions: false,
        }) as CborArray;
        const seen: unknown[] = [];
        const isInternal = (options: object) => NO_FLOAT_LITERAL in options;
        const itemOptions = (item: CborItem, { parent, options }: any) => {
          expect(isInternal(options)).toBe(false);
          seen.push(item, parent);
          return undefined;
        };
        const standIn = result.items[0] as CborArray;
        const expected = [
          [result, undefined],
          [standIn, result],
          [node.items[0], standIn],
          [node.items[1], standIn],
          [result.items[1], result],
        ].flat();
        expect(result.toCDN({ itemOptions })).toBe('[[NaN,{}],1]');
        expect(seen.length).toBe(expected.length);
        seen.forEach((item, i) => expect(item).toBe(expected[i]));
        seen.length = 0;
        const toJS = vi.fn();
        result.toJS({ itemOptions, extensions: [{ toJS } as CborExtension] });
        expect(seen.length).toBe(expected.length);
        seen.forEach((item, i) => expect(item).toBe(expected[i]));
        // An extension gets its own nodes
        const items = [result, node, ...node.items, result.items[1]];
        expect(toJS).toHaveBeenCalledTimes(items.length);
        toJS.mock.calls.forEach(([item, options], i) => {
          expect(item).toBe(items[i]);
          expect(isInternal(options)).toBe(false);
        });

        class Options {
          get indent() {
            return 1;
          }
          get appPrefix() {
            return undefined;
          }
        }
        const options = new Options();
        expect(standIn.toCDN(options)).toBe('[\n NaN,\n {}\n]');
        expect(standIn.toEDN(options)).toBe('[\n NaN,\n {}\n]');
        const plain = Object.freeze({ indent: 1 });
        expect(standIn.toCDN(plain)).toBe('[\n NaN,\n {}\n]');
        const dump = { commentStyle: '#' as const };
        expect(standIn.toHexDump(dump)).toContain('# NaN\n');
        expect(result.toHexDump(dump)).toContain('# NaN\n');
      });

      test('is the key of a map', () => {
        const node = new CborMap([[payload(), new CborUint(1n)]]);
        const result = CBOR.fromCBOR(bytes('82d8640001'), {
          extensions: [tag100(() => node)],
          builtinExtensions: false,
        });
        const paths: unknown[] = [];
        const itemOptions = (_item: CborItem, ctx: { path: unknown }) => {
          paths.push(ctx.path);
          return undefined;
        };
        result.toCDN({ itemOptions });
        expect(paths).toContainEqual([0, 'NaN']);
        const reviver = (_key: unknown, value: unknown) => value;
        for (const options of [{}, { itemOptions }, { reviver }])
          expect(result.toJS({ mapAs: 'object', ...options })).toEqual([
            { NaN: 1 },
            1,
          ]);
        const standIn = (result as CborArray).items[0]!;
        expect(standIn.toJS({ mapAs: 'object' })).toEqual({ NaN: 1 });
        expect(node.toJS({ mapAs: 'object' })).toEqual({ "float'7e01'": 1 });
      });

      test('has comments around it', () => {
        const options = {
          extensions: [
            tag100((content) => content),
            {
              appStringPrefixes: ['nan', 'list'],
              preserveAppSeqSource: 'optional',
              parseAppSequence: (prefix: string, items: CborItem[]) =>
                prefix === 'nan' ? payload() : new CborArray(items),
            } as CborExtension,
          ],
          builtinExtensions: false as const,
          preserveComments: true,
          indent: 2,
        };
        const text = '[\n  # a\n  nan<<1>>, # b\n  2\n]';
        const { builtinExtensions: _, ...others } = options;
        const expected = CBOR.format(text, others);
        expect(CBOR.format(text, options)).toBe(
          expected.replace("float'7e01'", 'NaN')
        );
        expect(CBOR.format(text, options)).toContain('# a');
        expect(CBOR.format(text, options)).toContain('# b');
      });

      test('stands behind notation of any kind', () => {
        for (const mode of [undefined, true, 'optional'] as const) {
          const num: CborExtension = {
            appStringPrefixes: ['num'],
            preserveAppSeqSource: mode,
            parseAppString: () => new CborArray([payload()]),
            parseAppSequence: () => new CborArray([payload()]),
          };
          const options = {
            extensions: [num],
            builtinExtensions: false as const,
          };
          for (const text of ["num''", 'num<<1>>'])
            for (const item of [
              CBOR.fromCDN(text, options),
              (CBOR.fromCDN(`[${text}]`, options) as CborArray).items[0]!,
            ])
              expect(item.toCDN({ encodingIndicators: 'never' })).toBe('[NaN]');
        }
      });

      test('is what another extension returns as well', () => {
        const without = { builtinExtensions: false as const };
        const standIn = () =>
          CBOR.fromCBOR(bytes('d86400'), {
            ...without,
            extensions: [tag100(payload)],
          });
        const nums = [payload, standIn].map((make): CborExtension => ({
          ...tag100(make),
          appStringPrefixes: ['num'],
          parseAppSequence: make,
        }));
        for (const text of [
          'same<<100(0)>>',
          '[same<<100(0)>>,2]',
          '[\n  # a\n  same<< /b/ 100(0) /c/ >> /d/, # e\n  2\n]',
          '[\n  # a\n  same<< /b/ num<<0>> /c/ >> /d/, # e\n  2\n]',
        ])
          for (const options of [
            {},
            { preserveAll: true },
            { preserveComments: true, indent: 2 },
          ]) {
            const expected = CBOR.format(text, {
              extensions: [same, nums[0]!],
              ...options,
            });
            expect(expected).toContain('<<');
            for (const num of nums)
              for (const others of [{}, without])
                expect(
                  CBOR.format(text, {
                    extensions: [same, num],
                    ...options,
                    ...others,
                  })
                ).toBe(expected);
          }
      });

      test('has comments in its source', () => {
        const node = CBOR.fromCDN("same<</a/ 5(float'7e01')>>", {
          extensions: [same],
          preserveComments: true,
        });
        const result = CBOR.fromCBOR(bytes('d86400'), {
          extensions: [tag100(() => node)],
          builtinExtensions: false,
        });
        const texts = (item: CborItem) =>
          item._unwrittenComments({ indent: 2 }).map(({ text }) => text);
        expect(texts(node)).toEqual([]);
        expect(texts(result)).toEqual(['/a/']);
        const options = { preserveComments: true, indent: 2 };
        expect(result.toCDN(options)).toMatch(/^5\(NaN\)\s+\/a\/$/);
      });

      test('is within what a schema implies a tag for', () => {
        const options = {
          extensions: [tag100(() => new CborTag(100n, payload()))],
          cddl: 'a = [#6.100(any)]',
        };
        for (const builtinExtensions of [undefined, false] as const) {
          const node = CBOR.fromCBOR(bytes('81d86400'), {
            ...options,
            builtinExtensions,
          });
          expect(node.toJS()).toEqual([NaN]);
        }
      });

      test('is not encoded or written by reading it', () => {
        let calls = 0;
        class OwnArray extends CborArray {
          override _toCBOR(): Uint8Array {
            calls++;
            return super._toCBOR();
          }
          override _toCDN(options: undefined, depth: number): string {
            calls++;
            return super._toCDN(options, depth);
          }
        }
        class OwnFloat extends CborFloat {
          override _toCBOR(): Uint8Array {
            calls++;
            return bytes('f97e01');
          }
          override _toCDN(options: undefined, depth: number): string {
            calls++;
            return super._toCDN(options, depth);
          }
        }
        // 2 ** 40 items, but only 41 arrays
        let node: CborItem = new OwnFloat(NaN);
        for (let i = 0; i < 40; i++) node = new OwnArray([node, node]);
        const options = {
          extensions: [tag100(() => node)],
          builtinExtensions: false as const,
        };
        CBOR.fromCBOR(bytes('d86400'), options);
        CBOR.fromCDN('100(0)', options);
        CBOR.fromJS({ [Tag.symbol]: 100n, a: 1 }, options);
        expect(calls).toBe(0);
        // Nor is an array looked at again
        const twice: CborExtension = {
          tagNumbers: [101n],
          parseTag: (_tag, content) => {
            const { items } = content as CborArray;
            items.push(items[0]!);
            return content;
          },
        };
        const text = '101(['.repeat(40) + '100(0)' + '])'.repeat(40);
        CBOR.fromCDN(text, {
          extensions: [...options.extensions, twice],
          builtinExtensions: false,
        });
        expect(calls).toBe(0);
        // Only here, the payload matters
        CBOR.fromCBOR(bytes('d81843d86400'), options);
        expect(calls).toBe(1);
        node = new CborFloat(NaN);
        for (let i = 0; i < 40; i++) node = new CborArray([node, node]);
        CBOR.fromCBOR(bytes('d81843d86400'), options);
      });

      test('contains itself', () => {
        const items: CborItem[] = [payload()];
        items.push(new CborArray(items));
        const read = () =>
          CBOR.fromCBOR(bytes('d86400'), {
            extensions: [tag100(() => items[1]!)],
            builtinExtensions: false,
          });
        expect(read).toThrow('maxDepth');
      });
    });

    test('with a source that has `float` in it', () => {
      const strict = {
        builtinExtensions: false as const,
        unresolvedExtension: 'error' as const,
      };
      for (const [source, expected, all = expected] of [
        ["float'7e01'", 'NaN'],
        ["float'7E 01'_1", 'NaN'],
        ["float<<h'7e01'>>", 'NaN'],
        ['float`7e01`', 'NaN'],
        // Not only of a NaN
        ["float'3e00'", '1.5'],
        ["[float'7e01',1.50]", '[NaN,1.5]', '[NaN,1.50]'],
        ["1(float'7e01')", '1(NaN)'],
        ["same<<[float'7e01']>>", '[NaN]'],
        ["same<<float'7e01'>>", 'NaN'],
        ['same<<1.50>>', 'same<<1.50>>'],
      ]) {
        const node = CBOR.fromCDN(source!, { extensions: [same] });
        const before = node.toCDN({ preserveAll: true });
        const options = {
          ...strict,
          extensions: [
            same,
            { tagNumbers: [100n], parseTag: () => node } as CborExtension,
          ],
        };
        for (const [option, cdn] of [
          [{}, expected],
          [{ preserveAll: true }, all],
        ] as const) {
          const text = CBOR.format('100(0)', { ...options, ...option });
          expect(text).toBe(cdn);
          expect(CBOR.fromCDN(text, options).toJS()).toEqual(node.toJS());
        }
        // Unless asked for
        const asked = { ...options, floatFormat: 'app-extension' as const };
        expect(CBOR.format('100(0)', asked)).toBe(
          node.toCDN({ floatFormat: 'app-extension' })
        );
        // As it was
        expect(node.toCDN({ preserveAll: true })).toBe(before);
      }
    });

    test('the source of what is read itself is kept', () => {
      const wrap: CborExtension = {
        appStringPrefixes: ['wrap', 'float'],
        parseAppString: () => payload(),
        parseAppSequence: (_prefix, items) => new CborArray(items),
      };
      for (const [text, options] of [
        ["wrap''", { extensions: [wrap], builtinExtensions: false as const }],
        ["float'x'", { extensions: [wrap] }],
        // The one for `float` is unknown, which is allowed by default
        [
          "[same<<float'00'>>]",
          { extensions: [same], builtinExtensions: false as const },
        ],
      ] as const)
        for (const option of [{}, { preserveAll: true }])
          expect(
            CBOR.format(text, {
              ...options,
              extensions: [...options.extensions],
              ...option,
            })
          ).toBe(text);
      expect(
        CBOR.format("wrap<<same<<float'00'>>>>", {
          extensions: [wrap, same].map((ext) => ({
            ...ext,
            appStringPrefixes: [ext === same ? 'same' : 'wrap'],
          })),
          builtinExtensions: false,
        })
      ).toBe("[same<<float'00'>>]");
    });

    describe('that is added to embedded CBOR, whose bytes are kept', () => {
      const add = (content: CborItem | undefined, item = payload()) =>
        void (content as CborArray).items.push(item);
      const read = (
        encoding: string,
        parseTag: (tag: bigint, content: CborItem) => CborItem | undefined
      ) => {
        const extension: CborExtension = {
          tagNumbers: [100n, 101n, 102n],
          parseTag: (tag, content) =>
            tag >= 100n ? parseTag(tag, content) : undefined,
        };
        const options = {
          builtinExtensions: false as const,
          extensions: [extension],
        };
        const text = `24(h'${encoding}')`;
        const head = (0x40 + encoding.length / 2).toString(16);
        const results = [
          () => CBOR.fromCDN(text, options),
          () => CBOR.fromCBOR(bytes(`d818${head}${encoding}`), options),
        ].map((read) => read());
        for (const node of results) {
          const again = CBOR.fromCDN(node.toCDN(), {
            builtinExtensions: false,
          });
          expect(hex(again.toCBOR()).slice(-encoding.length)).toBe(
            hex(node.toCBOR()).slice(-encoding.length)
          );
        }
        const [first, second] = results.map((node) => node.toCDN());
        expect(second).toBe(first);
        return first;
      };

      test('to the content of a tag', () => {
        expect(read('d86580', (_tag, content) => add(content))).toBe(
          "24(h'd86580')"
        );
        expect(read('d86580', (_tag, content) => (add(content), content))).toBe(
          "24(h'd86580')"
        );
      });

      test('to what it got before', () => {
        let before: CborItem;
        const cdn = read('82d86580d86600', (tag, content) => {
          if (tag === 101n) before = content;
          else add(before);
          return undefined;
        });
        expect(cdn).toBe("24(h'82d86580d86600')");
      });

      test('within other embedded CBOR', () => {
        expect(read('d81843d86580', (_tag, content) => add(content))).toBe(
          "24(<<24(h'd86580')>>)"
        );
        // After that was looked at
        const cdn = read('d865d81843d86680', (tag, content) => {
          if (tag !== 101n) return undefined;
          const embedded = (content as CborTag).content as CborEmbeddedCBOR;
          add((embedded.items[0] as CborTag).content);
          return undefined;
        });
        expect(cdn).toBe("24(h'd865d81843d86680')");
        // Something in there that was returned after that
        const made = new CborArray([]);
        const later = read('82d81843d86480d86580', (tag) => {
          if (tag === 100n)
            return (((made.items as CborItem[]).length = 0), made);
          add(made);
          return undefined;
        });
        expect(later).toBe("24(h'82d81843d86480d86580')");
      });

      test('in more than one place', () => {
        const nan = payload();
        const cdn = read('82d86400d81843d86400', (tag) =>
          tag === 100n ? nan : undefined
        );
        expect(cdn).toBe("24(h'82d86400d81843d86400')");
      });

      test('next to where a child is missing', () => {
        const items = [payload()];
        items.length = 2;
        const extension: CborExtension = {
          tagNumbers: [100n],
          parseTag: (tag) => (tag === 100n ? new CborArray(items) : undefined),
        };
        const text = "24(h'd86400')";
        const node = CBOR.fromCDN(text, {
          builtinExtensions: false,
          extensions: [extension],
        });
        expect(node.toCDN()).toBe(text);
      });

      test('unless it is an ordinary one, or is not there in the end', () => {
        const nan = new CborFloat(NaN);
        expect(read('d86580', (_tag, content) => add(content, nan))).toBe(
          '24(<<101([NaN])>>)'
        );
        const cdn = read('d865d86400', (tag) =>
          tag === 100n ? payload() : new CborUint(1n)
        );
        expect(cdn).toBe('24(<<1>>)');
        // Or in the bytes
        for (const nan of ['f97e00', 'f97e01', 'f9fe00', 'fa7fc00001'])
          for (const content of [nan, `81${nan}`, `a1${nan}00`, `c9${nan}`]) {
            const one = () => new CborUint(1n);
            expect(read(`d865${content}`, one)).toBe('24(<<1>>)');
            const isKept = nan !== 'f97e00';
            const seen = read(`d865${content}`, () => undefined)!;
            expect(seen.startsWith("24(h'")).toBe(isKept);
            // Another one is still there
            const both = read(`82d865${content}${nan}`, one)!;
            expect(both.startsWith("24(h'")).toBe(isKept);
          }
      });
    });

    test('in many places is only looked at once', () => {
      const entries: [CborItem, CborItem][] = Array.from(
        { length: 100 },
        (_, i) => [new CborUint(BigInt(i)), new CborUint(0n)]
      );
      let reads = 0;
      let calls = 0;
      class Own extends CborFloat {
        override _toCBOR(): Uint8Array {
          calls++;
          return bytes('f97e01');
        }
      }
      const map = Object.defineProperty(new CborMap([]), 'entries', {
        get: () => (reads++, entries),
      });
      const nan = new Own(NaN);
      const many = (item: CborItem) => new CborArray(Array(1000).fill(item));
      const read = (item: CborItem) => {
        [reads, calls] = [0, 0];
        const ext: CborExtension = { tagNumbers: [100n], parseTag: () => item };
        const options = {
          extensions: [ext],
          builtinExtensions: false as const,
        };
        CBOR.fromCDN('[100(0),100(1)]', options);
        CBOR.fromCBOR(bytes('82d86400d86401'), options);
      };
      // For each of the two, to look for a NaN, and at the depth
      read(many(map));
      expect(reads).toBe(4);
      read(many(nan));
      expect(calls).toBe(0);
      // To look for a payload in tag 24
      const ext: CborExtension = {
        tagNumbers: [100n],
        parseTag: () => many(nan),
      };
      const options = { extensions: [ext], builtinExtensions: false as const };
      const text = "24(h'82d86400d86401')";
      expect(CBOR.fromCDN(text, options).toCDN()).toBe(text);
      expect(calls).toBe(1);
      // Also if there is none
      const usual = new (class extends Own {
        override _toCBOR(): Uint8Array {
          calls++;
          return bytes('f97e00');
        }
      })(NaN);
      ext.parseTag = () => many(usual);
      for (const nested of [text, "24(h'd8184782d86400d86401')"]) {
        calls = 0;
        CBOR.fromCDN(nested, options);
        expect(calls).toBe(1);
      }
    });

    test('for a tag that a schema implies', () => {
      const options = {
        builtinExtensions: false as const,
        extensions: [nans((node) => new CborTag(100n, node))],
        cddl: 'a = #6.100(any)',
      };
      expect(CBOR.fromJS(1, options).toCDN()).toBe('100(NaN)');
    });
  });

  test.each([
    { builtinExtensions: [float] },
    { builtinExtensions: false as const, extensions: [float] },
    { extensions: [other, float] },
    { builtinExtensions: [other], extensions: [float] },
    { extensions: [dt] },
  ])('%o: it is still active', (options) => {
    expect(CBOR.format("24(h'f97f82')", options)).toBe("24(<<float'7f82'>>)");
  });

  test('the kept bytes are still embedded CBOR for a schema', () => {
    const options = {
      builtinExtensions: false as const,
      cddl: 'a = #6.24(bytes .cbor [float])',
    };
    expect(CBOR.format("24(h'81f97f82')", options)).toBe("24(h'81f97f82')");
    expect(() => CBOR.format("24(h'82f97f82f97f82')", options)).toThrow();
  });
});

describe('float — NaN with an encoding of its own', () => {
  class Own extends CborFloat {
    calls = 0;
    constructor(readonly encoding: string) {
      super(NaN);
    }
    override _toCBOR(): Uint8Array {
      this.calls++;
      return bytes(this.encoding);
    }
  }

  test.each([
    ['f97e00', 'NaN'],
    ['f97f82', "float'7f82'"],
    // As for one that is decoded from this
    ['fa7f800001', "float'7f800001'_2"],
    ['fa7fc00000', 'NaN_2'],
    // Not a float
    ['01', 'NaN'],
    ['197f82', 'NaN'],
    ['c1f97f82', 'NaN'],
    ['', 'NaN'],
    ['f9', 'NaN'],
  ])('%s → %s', (encoding, cdn) => {
    const node = new Own(encoding);
    expect(node.toCDN()).toBe(cdn);
    expect(node.calls).toBe(1);
  });

  test('has a width of its own', () => {
    const encodings = ['f97e00', 'f97f82', 'fa7fc00000', 'fa7f800001'];
    for (const encoding of [...encodings, 'fb7ff8000000000001'])
      for (const precision of [undefined, 'half', 'single', 'double'] as const)
        for (const options of [
          undefined,
          { encodingIndicators: 'always' },
          { floatFormat: 'app-extension' },
          { floatFormat: 'app-extension', encodingIndicators: 'always' },
        ] satisfies (ToCDNOptions | undefined)[]) {
          const node = new Own(encoding);
          node.precision = precision;
          const cdn = node.toCDN(options);
          expect(node.calls).toBe(1);
          expect(hex(CBOR.fromCDN(cdn).toCBOR())).toBe(encoding);
          expect(cdn).toBe(CBOR.fromCBOR(bytes(encoding)).toCDN(options));
        }
  });

  test('is not written as `float` if it is none', () => {
    for (const encoding of ['c1f97f82', '']) {
      const node = new Own(encoding);
      expect(node.toCDN({ floatFormat: 'app-extension' })).toBe('NaN');
    }
  });

  test('is only asked for if it matters', () => {
    const formats: [ToCDNOptions, string, number][] = [
      [{ appPrefix: false }, 'NaN', 0],
      [{ appPrefix: false, floatFormat: 'app-extension' }, 'NaN', 0],
      [{ floatFormat: 'decimal' }, 'NaN', 0],
      [{ floatFormat: 'hex' }, 'NaN', 0],
      [{ floatFormat: 'app-extension' }, "float'7f82'", 1],
    ];
    for (const [options, cdn, calls] of formats) {
      const node = new Own('f97f82');
      expect(node.toCDN(options)).toBe(cdn);
      expect(node.calls).toBe(calls);
    }
  });

  test('may fail', () => {
    class Failing extends CborFloat {
      override _toCBOR(): Uint8Array {
        throw new Error('no encoding');
      }
    }
    const node = new Failing(NaN);
    expect(node.toCDN()).toBe('NaN');
    expect(node.toCDN({ floatFormat: 'decimal' })).toBe('NaN');
    expect(() => node.toCDN({ floatFormat: 'app-extension' })).toThrow(
      'no encoding'
    );
  });

  test('others are written without encoding them', () => {
    const toCBOR = vi.spyOn(CborItem.prototype, 'toCBOR');
    const encodeTo = vi.spyOn(CborFloat.prototype, '_encodeTo');
    try {
      for (const [h, cdn] of [
        ['f97e00', 'NaN'],
        ['f97f82', "float'7f82'"],
        ['c1f97f82', "1(float'7f82')"],
      ])
        expect(CBOR.fromCBOR(bytes(h!)).toCDN()).toBe(cdn);
      CBOR.fromJS([NaN, -NaN]).toCDN();
      CBOR.fromCDN('[NaN,NaN_3]').toCDN();
      expect(toCBOR).not.toHaveBeenCalled();
      expect(encodeTo).not.toHaveBeenCalled();
    } finally {
      toCBOR.mockRestore();
      encodeTo.mockRestore();
    }
  });

  test('a NaN of JavaScript can have a sign or a payload', () => {
    // Whether it keeps them is up to the engine: `toCBOR()` tells
    const some = (b: string) =>
      new DataView(bytes(b).buffer).getFloat64(0) as number;
    const values = [
      NaN,
      -NaN,
      Math.sqrt(-1),
      some('fff8000000000000'),
      some('7ffbf00000000000'),
      some('fff8000000000001'),
      // Signaling ones
      some('7ff0000000000001'),
      some('fff4000000000000'),
    ];
    const wrap = (node: CborItem) =>
      new Proxy(node, {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          return typeof value === 'function'
            ? (...args: unknown[]) => Reflect.apply(value, receiver, args)
            : value;
        },
      });
    const isDefault = (cbor: string) =>
      /^(f97e00|fa7fc00000|fb7ff80{12})$/.test(cbor);
    // JavaScriptCore (Safari, Bun) drops the sign and the payload until it has
    // optimized the code, so the same NaN can be a different one in the next
    // call. Only its errors have a `line`.
    const canChange = 'line' in new Error();
    for (const value of values)
      for (const precision of [undefined, 'half', 'single', 'double'] as const)
        for (const rawBits of [undefined, bytes('7e0001')]) {
          const node = CBOR.fromJS(value) as CborFloat;
          node.precision = precision;
          node.rawBits = rawBits;
          const cbor = hex(node.toCBOR());
          for (const cdn of [node.toCDN(), wrap(node).toCDN()]) {
            const parsed = CBOR.fromCDN(cdn);
            expect(parsed.toJS()).toBeNaN();
            const read = hex(parsed.toCBOR());
            expect(cdn).toMatch(
              isDefault(read) ? /^NaN/ : `float'${read.slice(2)}'`
            );
            if (canChange && isDefault(read) !== isDefault(cbor))
              expect(read.slice(0, 2)).toBe(cbor.slice(0, 2));
            else expect(read).toBe(cbor);
          }
        }
  });

  test('the sign and the payload of a NaN of JavaScript are encoded', () => {
    const cases = {
      '7ff8000000000000': ['7e00', '7fc00000'],
      fff8000000000000: ['fe00', 'ffc00000'],
      // `setFloat16()` may drop a payload, but not the sign
      '7ffbf00000000000': ['7e(00|fc)', '7fdf8000'],
      fffbf00000000000: ['fe(00|fc)', 'ffdf8000'],
    };
    for (const [double, [half, single]] of Object.entries(cases)) {
      const value = new DataView(bytes(double).buffer).getFloat64(0);
      const kept = new DataView(new ArrayBuffer(8));
      kept.setFloat64(0, value);
      // Not every engine keeps them
      if (hex(new Uint8Array(kept.buffer)) !== double) continue;
      const encoded = (precision?: FloatPrecision) =>
        hex(new CborFloat(value, { precision }).toCBOR());
      expect(encoded()).toMatch(new RegExp(`^f9${half}$`));
      expect(encoded('half')).toBe(encoded());
      expect(encoded('single')).toBe('fa' + single);
      expect(encoded('double')).toBe('fb' + double);
    }
  });

  test('a signaling NaN is always encoded as a quiet one', () => {
    // Without that, it changes when the engine has optimized the code
    const signaling = new DataView(bytes('7ff100ec00f6fa00').buffer);
    const found = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const node = new CborFloat(signaling.getFloat64(0), {
        precision: 'double',
      });
      found.add(hex(node.toCBOR())).add(node.toCDN());
    }
    const [cbor, cdn, ...others] = found;
    expect(others).toEqual([]);
    // An engine may drop the payload of any NaN
    expect(cbor).toMatch(/^fb7ff[89]/);
    if (cbor !== 'fb7ff8000000000000')
      expect(cdn).toBe(`float'${cbor!.slice(2)}'_3`);
  });

  test('bits that the encoder ignores do not count', () => {
    for (const [value, precision] of [
      [NaN, 'double'],
      [NaN, undefined],
      [1.5, 'single'],
    ] as const) {
      const rawBits = bytes('7f800001');
      const node = new CborFloat(value, { precision, rawBits });
      expect(CBOR.fromCDN(node.toCDN()).toCBOR()).toEqual(node.toCBOR());
      expect(node.toCDN()).not.toContain('float');
    }
  });
});

describe('float — changed after parsing', () => {
  /** Only makes a float of its content, like `same<<...>>` of an item. */
  const num: CborExtension = {
    appStringPrefixes: ['num'],
    parseAppString: (_prefix, content) => new CborFloat(Number(content)),
  };
  const extensions = [same, num];
  const all: ToCDNOptions = { preserveAll: true };
  const always: ToCDNOptions = { ...all, encodingIndicators: 'always' };
  const never: ToCDNOptions = { ...all, encodingIndicators: 'never' };
  const literal: ToCDNOptions = { ...all, floatFormat: 'app-extension' };

  const floatIn = (node: CborItem): CborFloat =>
    node instanceof CborFloat
      ? node
      : floatIn((node as CborTag).content ?? (node as CborArray).items[0]);

  test.each<[string, ToCDNOptions | undefined, string]>([
    ['NaN', undefined, "float'7e01'"],
    ['NaN', all, "float'7e01'"],
    ['NaN', always, "float'7e01'_1"],
    ['NaN', literal, "float'7e01'"],
    ['NaN_1', all, "float'7e01'"],
    ['1(NaN)', undefined, "1(float'7e01')"],
    ['1(NaN)', all, "1(float'7e01')"],
    ['[NaN]', all, "[float'7e01']"],
    ['same<<NaN>>', undefined, "float'7e01'"],
    ['same<<NaN>>', all, "float'7e01'"],
    ['same<<NaN>>', always, "float'7e01'_1"],
    ["num'NaN'", undefined, "float'7e01'"],
    // Not one of which `rawBits` are used
    ['1.50', all, '1.50'],
    ['same<<1.50>>', all, 'same<<1.50>>'],
  ])('the payload in %s (%j) → %s', (text, options, cdn) => {
    const node = CBOR.fromCDN(text, { extensions });
    floatIn(node).rawBits = bytes('7e01');
    expect(node.toCDN(options)).toBe(cdn);
    expect(CBOR.fromCDN(cdn, { extensions }).toCBOR()).toEqual(node.toCBOR());
  });

  test.each<[string, ToCDNOptions | undefined, string]>([
    ['NaN', all, 'NaN_3'],
    ['NaN_1', all, 'NaN_3'],
    ['NaN_1', always, 'NaN_3'],
    ['1.50', all, '1.50_3'],
    ['1.50_1', all, '1.50_3'],
    ['1.50_1', always, '1.50_3'],
    ['0x1.8p+0_2', all, '0x1.8p+0_3'],
    ['1(1.50)', all, '1(1.50_3)'],
    ['same<<1.50>>', undefined, '1.5_3'],
    ['same<<1.50>>', all, '1.50_3'],
    ["num'1.5'", undefined, '1.5_3'],
  ])('the width of %s (%j) → %s', (text, options, cdn) => {
    const node = CBOR.fromCDN(text, { extensions });
    floatIn(node).precision = 'double';
    expect(node.toCDN(options)).toBe(cdn);
    expect(CBOR.fromCDN(cdn, { extensions }).toCBOR()).toEqual(node.toCBOR());
  });

  describe('to a precision that the value does not fit in', () => {
    const [MIN16, MIN32] = [2 ** -24, 2 ** -149];
    const cases: [string, FloatPrecision, string, string][] = [
      ['1.10', 'half', 'f93c66', '1.099609375'],
      ['1.10', 'single', 'fa3f8ccccd', '1.100000023841858'],
      ['1.10_3', 'half', 'f93c66', '1.099609375'],
      ['0x1.19999ap+0', 'half', 'f93c66', '1.099609375'],
      ['-1.10', 'half', 'f9bc66', '-1.099609375'],
      // Rounded to one that is even shorter
      ['1.0000000001', 'single', 'fa3f800000', '1.0_2'],
      // Overflow, and the largest ones that are not
      ['1e300', 'half', 'f97c00', 'Infinity'],
      ['1e300', 'single', 'fa7f800000', 'Infinity_2'],
      ['-1e300', 'single', 'faff800000', '-Infinity_2'],
      ['65520.0', 'half', 'f97c00', 'Infinity'],
      ['65519.0', 'half', 'f97bff', '65504.0'],
      // Underflow, and the smallest one
      ['1e-300', 'half', 'f90000', '0.0'],
      ['1e-300', 'single', 'fa00000000', '0.0_2'],
      ['-1e-300', 'half', 'f98000', '-0.0'],
      ['5e-8', 'half', 'f90001', `${MIN16}`],
      ['1.1e-45', 'single', 'fa00000001', `${MIN32}`],
      // Denormal
      ['1e-5', 'half', 'f900a8', `${168 * MIN16}`],
    ];

    test.each(cases)('%s, %s → %s %s', (text, precision, cbor, cdn) => {
      const value = CBOR.fromCDN(text).toJS();
      const wraps: [string, string, string][] = [
        [text, cbor, cdn],
        [`1(${text})`, 'c1' + cbor, `1(${cdn})`],
        [`same<<${text}>>`, cbor, cdn],
        [`[${text}]`, '81' + cbor, `[${cdn}]`],
      ];
      for (const [wrapped, encoded, output] of wraps)
        for (const options of [undefined, all, always, literal, never]) {
          const node = CBOR.fromCDN(wrapped, { extensions });
          floatIn(node).precision = precision;
          expect(hex(node.toCBOR())).toBe(encoded);
          const written = node.toCDN(options);
          if (options === undefined || options === all)
            expect(written).toBe(output);
          const read = CBOR.fromCDN(written, { extensions });
          if (options !== never) expect(hex(read.toCBOR())).toBe(encoded);
          else expect(CBOR.fromCDN(cdn).toJS()).toBe(floatIn(read).value);
          // Only the output is rounded
          expect(floatIn(node).value).toBe(value);
        }
    });

    test('as a hex float, and without parsing', () => {
      const node = new CborFloat(1.1, { precision: 'half' });
      expect(node.toCDN()).toBe('1.099609375');
      expect(node.toCDN({ encodingIndicators: 'always' })).toBe(
        '1.099609375_1'
      );
      expect(node.toCDN({ floatFormat: 'hex' })).toBe('0x1.198p+0');
      expect(node.toCDN({ floatFormat: 'app-extension' })).toBe(
        "float'3c66'_1"
      );
    });

    test('that was given in the text', () => {
      const lenient = { strict: false, onWarning() {} };
      const node = CBOR.fromCDN('1.10_1', lenient) as CborFloat;
      expect(node.toCDN(all)).toBe('1.10_1');
      expect(node.toCDN()).toBe('1.099609375');
      node.precision = undefined;
      expect(node.toCDN(all)).toBe('1.10');
    });
  });

  test.each([
    ["float'3e00'", 'fb3ff8000000000000', '1.5_3'],
    ["float'3e00'_1", 'fb3ff8000000000000', '1.5_3'],
    ["float<<h'3e00'>>", 'fb3ff8000000000000', '1.5_3'],
    ["float'7e01'", 'fb7ff8040000000000', "float'7ff8040000000000'_3"],
    ["float'fc01'", 'fbfff0040000000000', "float'fff0040000000000'_3"],
    ["float'7f800001'", 'fb7ff0000020000000', "float'7ff0000020000000'_3"],
  ])('the width of %s', (text, cbor, cdn) => {
    const node = CBOR.fromCDN(text) as CborFloat;
    const { precision } = node;
    node.precision = 'double';
    expect(hex(node.toCBOR())).toBe(cbor);
    expect(node.toCDN()).toBe(cdn);
    expect(node.toCDN(all)).toBe(cdn);
    expect(hex(CBOR.fromCDN(node.toCDN()).toCBOR())).toBe(cbor);
    // And back again
    node.precision = precision;
    expect(node.toCDN()).toBe(text);
    expect(node.toCBOR()).toEqual(CBOR.fromCDN(text).toCBOR());
  });

  test("the width of float'...' is removed", () => {
    const node = CBOR.fromCDN("float'3e00'") as CborFloat;
    node.precision = undefined;
    expect(hex(node.toCBOR())).toBe('f93e00');
    expect(node.toCDN()).toBe("float'3e00'"); // It means the same
    const wide = CBOR.fromCDN("float'3fc00000'") as CborFloat;
    wide.precision = undefined;
    expect(hex(wide.toCBOR())).toBe('f93e00');
    expect(wide.toCDN()).toBe('1.5');
  });

  test.each([
    ["float'7f82'", 'f97f82', 'fb7ffe080000000000'],
    ["float'7f800001'", 'fa7f800001', 'fb7ff0000020000000'],
    ["float'7ff0000000000001'", 'fb7ff0000000000001', 'fb7ff0000000000001'],
  ])(
    '%s behind a `Proxy` that wraps all objects, or inherited',
    (text, cbor, wide) => {
      const wrapping: ProxyHandler<CborFloat> = {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          return value && typeof value === 'object'
            ? new Proxy(value, {})
            : value;
        },
      };
      const node = CBOR.fromCDN(text) as CborFloat;
      const { precision } = node;
      const inherit = (from: CborFloat) => Object.create(from) as CborFloat;
      const wrap = (inner: CborFloat) => new Proxy(inner, wrapping);
      for (const make of [
        wrap,
        inherit,
        () => wrap(inherit(node)),
        () => inherit(wrap(node)),
        () => wrap(inherit(wrap(inherit(node)))),
      ]) {
        const other = make(node);
        expect(hex(other.toCBOR())).toBe(cbor);
        expect(other.toCDN()).toBe(text);
        expect(other.toCDN({ floatFormat: 'app-extension' })).toBe(text);
        other.precision = 'double';
        expect(hex(other.toCBOR())).toBe(wide);
        node.precision = precision;
      }
    }
  );

  test("the read-only value of float'...', if it is changed anyway", () => {
    const node = CBOR.fromCDN("float'3e00'") as CborFloat;
    Reflect.set(node, 'value', 2);
    expect(hex(node.toCBOR())).toBe('f94000');
    expect(node.toCDN()).toBe('2.0');
  });

  test('a width that is removed', () => {
    const node = CBOR.fromCDN('1.50_3') as CborFloat;
    node.precision = undefined;
    expect(node.toCDN(all)).toBe('1.50');
    expect(node.toCDN(always)).toBe('1.50_1');
  });

  test('the width from an indicator after `same<<...>>`', () => {
    const node = CBOR.fromCDN('same<<1.50>>_3', { extensions });
    expect(node.toCDN()).toBe('same<<1.50>>_3');
    expect(node.toCDN({ ...all, appPrefix: false })).toBe('1.50_3');
  });

  test('comments in a source that is not used any more', () => {
    const node = CBOR.fromCDN('same<<NaN /c/>>', {
      extensions,
      preserveAll: true,
    });
    const options = { ...all, indent: 2 };
    expect(node.toCDN(options)).toBe('same<<NaN /c/>>');
    floatIn(node).rawBits = bytes('7e01');
    expect(node.toCDN(options)).toBe("float'7e01' /c/");
  });

  test('nothing: the notation stays', () => {
    for (const [text, withAlways, withNever] of [
      ['NaN', 'NaN_1', 'NaN'],
      ['NaN_1', 'NaN_1', 'NaN'],
      ['NaN_3', 'NaN_3', 'NaN'],
      ['1.50', '1.50_1', '1.50'],
      ['1.50_1', '1.50_1', '1.50'],
      ['+1.50_2', '+1.50_2', '+1.50'],
      ['1.1', '1.1_3', '1.1'],
      ['same<<NaN>>', 'same<<NaN>>_1', 'same<<NaN>>'],
      ["num'1.50'", "num'1.50'_1", "num'1.50'"],
      ["float'7E 01'", "float'7E 01'_1", "float'7E 01'"],
    ]) {
      const node = CBOR.fromCDN(text!, { extensions });
      expect(node.toCDN(all)).toBe(text);
      expect(node.toCDN(literal)).toBe(text);
      expect(node.toCDN(always)).toBe(withAlways);
      expect(node.toCDN(never)).toBe(withNever);
    }
    // An indicator that no float can have
    const node = CBOR.fromCDN('1.50_7', { strict: false, onWarning() {} });
    expect(node.toCDN(all)).toBe('1.50_7');
    expect(node.toCDN(never)).toBe('1.50');
  });
});
