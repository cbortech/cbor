import { describe, test, expect, vi } from 'vitest';
import type { DecodeWarning } from '../types';
import { CBOR } from '../cbor';
import { decodeCBOR } from '../cbor/decoder';
import { Tag } from '../tag';
import { CborItem } from '../ast/CborItem';
import { CborTag } from '../ast/CborTag';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborTextString } from '../ast/CborTextString';
import { CborByteString } from '../ast/CborByteString';

/** Convert a hex string (spaces allowed) to Uint8Array. */
function hex(s: string): Uint8Array {
  s = s.replace(/\s+/g, '');
  const result = new Uint8Array(s.length / 2);
  for (let i = 0; i < s.length; i += 2) {
    result[i / 2] = parseInt(s.slice(i, i + 2), 16);
  }
  return result;
}

describe('tag 24: embedded CBOR (RFC 8949 §3.4.5.1)', () => {
  test('d818456449455446 → CborTag(24, <<"IETF">>)', () => {
    // Tag 24: byte string h'6449455446' is valid CBOR for text string "IETF"
    const r = decodeCBOR(hex('d818456449455446')) as CborTag;
    expect(r.tag).toBe(24n);
    expect(r.content).toBeInstanceOf(CborEmbeddedCBOR);
    expect((r.content as CborEmbeddedCBOR).items[0]).toBeInstanceOf(
      CborTextString
    );
    expect(
      ((r.content as CborEmbeddedCBOR).items[0] as CborTextString).value
    ).toBe('IETF');
    expect(r.toCDN()).toBe('24(<<"IETF">>)');
  });

  test('round-trip: 24(<<{"key":"value"}>>) via toCBOR/fromCBOR', () => {
    // Encode the map {"key":"value"} as CBOR bytes: a1 63 6b 65 79 65 76 61 6c 75 65
    // Tag 24 wrapping those bytes: d8 18 4b a1 63 6b 65 79 65 76 61 6c 75 65
    const encoded = hex('d8184ba1636b65796576616c7565');
    const r = decodeCBOR(encoded) as CborTag;
    expect(r.tag).toBe(24n);
    expect(r.content).toBeInstanceOf(CborEmbeddedCBOR);
    expect(r.toCDN()).toBe('24(<<{"key":"value"}>>)');
  });

  test('strict mode (default): invalid inner CBOR throws', () => {
    // Tag 24 wrapping h'ff' — 0xff is a break code, not a valid CBOR item start.
    // In strict mode the extension re-throws so the outer decode also throws.
    expect(() => decodeCBOR(hex('d81841ff'))).toThrow();
  });

  test('strict: false: invalid inner CBOR falls back to CborByteString', () => {
    // d8 18 41 ff: tag(24, byte-string len 1) with payload 0xff at outer
    // offset 3 — a break code, not a valid CBOR item start. In non-strict
    // mode the extension catches the inner error and returns a plain CborTag
    // wrapping the raw bytes, but still reports the violation via onWarning
    // so it isn't silently lost. The offset must point at the payload's
    // position in the *outer* input (3), not the byte-string header (2) or
    // the inner-buffer-relative position (0).
    const warnings: { message: string; offset: number }[] = [];
    const r = decodeCBOR(hex('d81841ff'), {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborTag;
    expect(r.tag).toBe(24n);
    expect(r.content).toBeInstanceOf(CborByteString);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('tag 24');
    expect(warnings[0]!.offset).toBe(3);
  });

  test('strict: false: an inner recoverable warning is forwarded with its outer offset', () => {
    // d8 18 42 61 ff: tag(24, byte-string len 2) with payload [0x61, 0xff].
    // The payload byte 0xff is invalid UTF-8 at outer offset 4 (inner offset
    // 1, plus the payload's outer start at 3). The extension must translate
    // that inner offset back to the outer position before forwarding to
    // onWarning. U+FFFD would replace the byte, so the content is kept.
    const warnings: { message: string; offset: number }[] = [];
    const r = decodeCBOR(hex('d8184261ff'), {
      strict: false,
      onWarning: (w) => warnings.push(w),
    }) as CborTag;
    expect(r.tag).toBe(24n);
    expect(r.content).toBeInstanceOf(CborByteString);
    expect(r.warnings).toEqual(warnings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toBe('invalid UTF-8 sequence in text string');
    expect(warnings[0]!.offset).toBe(4);
  });

  test('tag(24, byte-string with 2-byte length for 1-byte content) → 24(<<1>>_1)', () => {
    // d8 18 = tag(24, 1-byte number)
    // 59 0001 = byte-string with 2-byte length=1 (non-canonical; canonical is 41)
    // 01 = inner CBOR: uint(1)
    // The CborEmbeddedCBOR must carry the outer byte-string's encodingWidth.
    const r = decodeCBOR(hex('d8 18 59 0001 01')) as CborTag;
    expect(r.tag).toBe(24n);
    expect(r.content).toBeInstanceOf(CborEmbeddedCBOR);
    expect((r.content as CborEmbeddedCBOR).encodingWidth).toBe(1);
    expect(r.toCDN()).toBe('24(<<1>>_1)');
  });

  test('invalid content is the same kind of error with and without options', () => {
    const errors = [
      () => CBOR.fromCBOR(hex('d81841ff')),
      () => CBOR.fromCBOR(hex('d81841ff'), {}),
      () => CBOR.fromJS(Tag.set(hex('ff'), 24n)),
      () => CBOR.fromJS(Tag.set(hex('ff'), 24n), {}),
    ].map((f) => {
      try {
        f();
      } catch (e) {
        return e as Error;
      }
    });
    for (const error of errors) {
      expect(error?.message).toMatch(/^CBOR decode error: unexpected break/);
      expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    }
  });

  test('fromJS() decodes the content with the enabled extensions', () => {
    const value = Tag.set(hex('c100'), 24n);
    expect(CBOR.fromJS(value).toCDN()).toBe("24(<<DT'1970-01-01T00:00:00Z'>>)");
    expect(CBOR.fromJS(value, { builtinExtensions: false }).toCDN()).toBe(
      '24(<<1(0)>>)'
    );
  });

  test('strict: false: what an extension or onWarning throws is not changed', () => {
    const error = new Error('mine');
    const fail = () => {
      throw error;
    };
    const extension = {
      tagNumbers: [100n],
      parseTag: (tag: bigint) => (tag === 100n ? fail() : undefined),
    };
    const warnings: unknown[] = [];
    expect(() =>
      CBOR.fromCBOR(hex('d81843d86400'), {
        strict: false,
        extensions: [extension],
        onWarning: (w) => warnings.push(w),
      })
    ).toThrow(error);
    expect(warnings).toEqual([]);

    const onWarning = vi.fn(fail);
    expect(() =>
      CBOR.fromCBOR(hex('d818420101'), { strict: false, onWarning })
    ).toThrow(error);
    expect(onWarning).toHaveBeenCalledTimes(1);
  });

  // d8 18 41 ff: reported by tag 24 itself; the others by the decoder
  test.each(['d818420101', 'd81841ff', 'd81845d818420101', 'd81844d81841ff'])(
    'strict: false: onWarning may use a decoder that fails: %s',
    (input) => {
      let thrown: unknown;
      const onWarning = vi.fn(() => {
        try {
          CBOR.fromCBOR(hex('ff'));
        } catch (e) {
          thrown = e;
          throw e;
        }
      });
      let caught: unknown;
      try {
        CBOR.fromCBOR(hex(input), { strict: false, onWarning });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toBe(thrown);
      expect(onWarning).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    // [input, output, offsets of the warnings]
    ['d818420101', "24(h'0101')", [4]],
    ['d8184261ff', "24(h'61ff')", [4]],
    ['d818438161ff', "24(h'8161ff')", [5]],
    ['d818447f61ffff', "24(h'7f61ffff')", [5]],
    ['d81842f805', "24(h'f805')", [3]],
    ['d81841ff', "24(h'ff')", [3]],
    // Only the inner content would lose bytes
    ['d81845d818420102', "24(<<24(h'0102')>>)", [7]],
    ['d81848d81845d818420102', "24(<<24(<<24(h'0102')>>)>>)", [10]],
    ['d81846d81842010203', "24(h'd81842010203')", [7, 8]],
    // Nothing would be lost
    ['d81845a201010102', '24(<<{1:1,1:2}>>)', [6]],
    ['d81842f818', '24(<<simple(24)>>)', [3]],
  ])('strict: false keeps all bytes: %s', (input, output, offsets) => {
    const warnings: DecodeWarning[] = [];
    const node = CBOR.fromCBOR(hex(input), {
      strict: false,
      onWarning: (w) => warnings.push(w),
    });
    expect(node.toCDN()).toBe(output);
    expect(node.toCBOR()).toEqual(hex(input));
    expect(warnings.map((w) => w.offset)).toEqual(offsets);
  });

  test('strict: false: warnings are printed with the offset in the input', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      CBOR.fromCBOR(hex('d81845d818420102'), { strict: false, silent: true });
      expect(spy).not.toHaveBeenCalled();
      CBOR.fromCBOR(hex('d81845d818420102'), { strict: false });
      expect(spy.mock.calls).toEqual([
        [
          'CBOR strict violation at offset 7: 1 trailing byte(s) after end of CBOR item',
        ],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('strict: false: an elision in the content keeps its encoding', () => {
    // {1: 1, 1: 888([_ h'01', 888(null)])}
    const input = 'd8184fa2010101d903789f4101d90378f6ff';
    const options = { strict: false, silent: true };
    expect(CBOR.fromCBOR(hex(input), options).toCBOR()).toEqual(hex(input));
    expect(CBOR.fromCDN(`24(h'${input.slice(6)}')`, options).toCBOR()).toEqual(
      hex(input)
    );
  });

  test('strict: false: no level of nested content is encoded again', () => {
    // That would take seconds for this input
    const levels = 300;
    let bytes = new Uint8Array(5 + 50000);
    bytes.set([0x5a, 0, 0, 50000 >> 8, 50000 & 0xff]);
    for (let i = 0; i < levels; i++) {
      // 24(<<{1: 1, 1: bytes}>>)
      const tag = new Uint8Array(7 + 4 + bytes.length);
      tag.set([0xd8, 24, 0x5a, 0, 0, 0, 0, 0xa2, 1, 1, 1]);
      new DataView(tag.buffer).setUint32(3, 4 + bytes.length);
      tag.set(bytes, 11);
      bytes = tag;
    }
    const toCBOR = vi.spyOn(CborItem.prototype, 'toCBOR');
    try {
      const onWarning = vi.fn();
      CBOR.fromCBOR(bytes, { strict: false, onWarning, maxDepth: 1000 });
      expect(onWarning).toHaveBeenCalledTimes(levels);
      expect(toCBOR).not.toHaveBeenCalled();
    } finally {
      toCBOR.mockRestore();
    }
  });
});
