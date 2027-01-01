import { describe, test, expect } from 'vitest';
import type { CBOROptions } from '../types';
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
import { CborTaggedEpochDtExt } from '../extensions/dt';
import { CBOR } from '../cbor';

// ─── Leaf nodes ───────────────────────────────────────────────────────────────

describe('toHexDump — leaf nodes', () => {
  // Single-line output: "{hex}  -- {comment}" (2 spaces, padded to maxPrefixLen+2)

  test('uint 1', () => {
    expect(new CborUint(1n).toHexDump()).toBe('01  -- 1');
  });

  test('uint 255', () => {
    expect(new CborUint(255n).toHexDump()).toBe('18 FF  -- 255');
  });

  test('nint -1', () => {
    expect(new CborNint(-1n).toHexDump()).toBe('20  -- -1');
  });

  test('text string', () => {
    expect(new CborTextString('hi').toHexDump()).toBe('62 68 69  -- "hi"');
  });

  test('empty byte string', () => {
    expect(new CborByteString(new Uint8Array()).toHexDump()).toBe("40  -- ''");
  });

  test('byte string h"0102"', () => {
    expect(new CborByteString(new Uint8Array([0x01, 0x02])).toHexDump()).toBe(
      "42 01 02  -- h'0102'"
    );
  });

  test('true', () => {
    expect(CborSimple.TRUE.toHexDump()).toBe('F5  -- true');
  });

  test('false', () => {
    expect(CborSimple.FALSE.toHexDump()).toBe('F4  -- false');
  });

  test('null', () => {
    expect(CborSimple.NULL.toHexDump()).toBe('F6  -- null');
  });

  test('float 1.5 (half precision)', () => {
    const f = new CborFloat(1.5, { precision: 'half' });
    expect(f.toHexDump()).toBe('F9 3E 00  -- 1.5');
  });
});

// ─── Array ────────────────────────────────────────────────────────────────────

describe('toHexDump — CborArray', () => {
  test('definite [1, 2]', () => {
    const node = new CborArray([new CborUint(1n), new CborUint(2n)]);
    const lines = node.toHexDump().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^82\s+-- Array of length 2$/);
    expect(lines[1]).toMatch(/^\s+01\s+-- 1$/);
    expect(lines[2]).toMatch(/^\s+02\s+-- 2$/);
  });

  test('empty array []', () => {
    const node = new CborArray([]);
    expect(node.toHexDump()).toMatch(/^80\s+-- Array of length 0$/);
  });

  test('indefinite [_ 1, 2]', () => {
    const node = new CborArray([new CborUint(1n), new CborUint(2n)], {
      indefiniteLength: true,
    });
    const lines = node.toHexDump().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^9F\s+-- Start indefinite-length array$/);
    expect(lines[3]).toMatch(/^FF\s+-- "break"$/);
  });

  test('nested array [1, [2, 3]]', () => {
    const node = new CborArray([
      new CborUint(1n),
      new CborArray([new CborUint(2n), new CborUint(3n)]),
    ]);
    const lines = node.toHexDump().split('\n');
    // outer array header + 1 + inner array header + 2 + 3 = 5 lines
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^82\s+-- Array of length 2$/);
  });
});

// ─── Map ──────────────────────────────────────────────────────────────────────

describe('toHexDump — CborMap', () => {
  test('definite {1: 2}', () => {
    const node = new CborMap([[new CborUint(1n), new CborUint(2n)]]);
    const lines = node.toHexDump().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^A1\s+-- Map of length 1$/);
    expect(lines[1]).toMatch(/^\s+01\s+-- 1$/);
    expect(lines[2]).toMatch(/^\s+02\s+-- 2$/);
  });

  test('empty map {}', () => {
    const node = new CborMap([]);
    expect(node.toHexDump()).toMatch(/^A0\s+-- Map of length 0$/);
  });

  test('indefinite {_ "a": 1}', () => {
    const node = new CborMap([[new CborTextString('a'), new CborUint(1n)]], {
      indefiniteLength: true,
    });
    const lines = node.toHexDump().split('\n');
    expect(lines[0]).toMatch(/^BF\s+-- Start indefinite-length map$/);
    expect(lines[lines.length - 1]).toMatch(/^FF\s+-- "break"$/);
  });
});

// ─── Tag ──────────────────────────────────────────────────────────────────────

describe('toHexDump — CborTag', () => {
  test('1(42)', () => {
    const node = new CborTag(1n, new CborUint(42n));
    const lines = node.toHexDump().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^C1\s+-- Tag 1/);
    expect(lines[1]).toMatch(/^\s+18 2A\s+-- 42$/);
  });

  test('DT tag content shows raw integer, not app-string notation', () => {
    // Without `appPrefix: false` for it, the content would be dt'…'
    const node = new CborTaggedEpochDtExt('2026-06-14T00:00:00Z');
    const lines = node.toHexDump().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^C1\s+-- Tag 1$/);
    expect(lines[1]).toMatch(/1781395200/);
    expect(lines[1]).not.toMatch(/dt'/);
  });

  describe('a NaN that `NaN` does not stand for', () => {
    const commentsOf = (dump: string) =>
      dump.split('\n').map((line) => line.replace(/^.*? -- /, ''));

    test.each([
      ['D8 64 F9 7E 01', "float'7e01'"],
      ['D8 64 F9 FE 00', "float'fe00'"],
      ['D8 64 FA 7F C0 00 01', "float'7fc00001'_2"],
      ['D8 64 FB 7F F8 00 00 00 00 00 01', "float'7ff8000000000001'_3"],
      ['C1 F9 7E 01', "float'7e01'"], // with a class of `dt`
      ['D8 64 D8 65 F9 7E 01', "float'7e01'"],
      ['D8 64 81 F9 7E 01', "float'7e01'"],
      ['D8 64 A1 01 F9 7E 01', "float'7e01'"],
    ])('%s', (hex, comment) => {
      const item = CBOR.fromHexDump(hex);
      const last = commentsOf(item.toHexDump()).at(-1)!;
      expect(last).toBe(comment);
      const read = CBOR.fromCDN(last).toHexDump().split('  -- ')[0]!;
      expect(hex.endsWith(read)).toBe(true);
    });

    test('in embedded CBOR', () => {
      const item = CBOR.fromCDN("24(<<100(float'7e01')>>)");
      expect(commentsOf(item.toHexDump()).at(-1)).toBe("float'7e01'");
    });

    test.each([
      [{ appPrefix: false }],
      [{ floatFormat: 'decimal' }],
      [{ builtinExtensions: false }],
    ] as CBOROptions[][])('is `NaN` with %o', (options) => {
      for (const hex of ['D8 64 F9 7E 01', 'C1 F9 7E 01']) {
        const item = new CBOR(options).fromHexDump(hex);
        expect(commentsOf(item.toHexDump()).at(-1)).toBe('NaN');
      }
    });
  });

  test.each([
    "dt'2020-01-01T00:00:00Z'",
    "ip'192.0.2.1'",
    "b64'AQID'",
    "float'3c00'",
  ])('%s has the same comment as without a tag', (text) => {
    const comment = CBOR.fromCDN(text).toHexDump().split(' -- ')[1];
    expect(comment).toBe(text);
    const dump = CBOR.fromCDN(`100(${text})`).toHexDump();
    expect(dump.endsWith(` -- ${comment}`)).toBe(true);
  });
});

// ─── Indefinite byte/text strings ────────────────────────────────────────────

describe('toHexDump — indefinite byte string', () => {
  test("(_ h'01', h'02')", () => {
    const node = new CborIndefiniteByteString([
      new CborByteString(new Uint8Array([0x01])),
      new CborByteString(new Uint8Array([0x02])),
    ]);
    const lines = node.toHexDump().split('\n');
    expect(lines[0]).toMatch(/^5F\s+-- Start indefinite-length byte string$/);
    expect(lines[lines.length - 1]).toMatch(/^FF\s+-- "break"$/);
    expect(lines).toHaveLength(4); // open + 2 chunks + break
  });
});

describe('toHexDump — indefinite text string', () => {
  test('(_ "foo", "bar")', () => {
    const node = new CborIndefiniteTextString([
      new CborTextString('foo'),
      new CborTextString('bar'),
    ]);
    const lines = node.toHexDump().split('\n');
    expect(lines[0]).toMatch(/^7F\s+-- Start indefinite-length text string$/);
    expect(lines[lines.length - 1]).toMatch(/^FF\s+-- "break"$/);
  });
});

// ─── indent option ────────────────────────────────────────────────────────────

describe('toHexDump — indent option', () => {
  test('default indent=3 produces 3-space child indent', () => {
    const node = new CborArray([new CborUint(1n)]);
    const lines = node.toHexDump().split('\n');
    // child line starts with 3 spaces
    expect(lines[1]).toMatch(/^ {3}/);
  });

  test('indent=2 produces 2-space child indent', () => {
    const node = new CborArray([new CborUint(1n)]);
    const lines = node.toHexDump({ indent: 2 }).split('\n');
    expect(lines[1]).toMatch(/^ {2}/);
    expect(lines[1]).not.toMatch(/^ {3}/);
  });

  test('indent=1 produces 1-space child indent', () => {
    const node = new CborArray([new CborUint(1n)]);
    const lines = node.toHexDump({ indent: 1 }).split('\n');
    expect(lines[1]).toMatch(/^ \S/);
  });
});

// ─── Large inputs ─────────────────────────────────────────────────────────────

describe('toHexDump — large inputs', () => {
  test('200k-element array does not overflow the call stack', () => {
    // Regression: the prefix-width pass used Math.max(...lines.map(...)),
    // which throws RangeError once the line count exceeds the JS engine's
    // maximum argument count.
    const node = new CborArray(
      Array.from({ length: 200_000 }, (_, i) => new CborUint(BigInt(i)))
    );
    const dump = node.toHexDump();
    const lines = dump.split('\n');
    expect(lines.length).toBe(200_001);
    expect(lines[0]).toMatch(/-- Array of length 200000$/);
    // widest prefix: depth-1 five-byte uint header, e.g. "   1A 00 03 0D 3F"
    // (3 + 14 = 17 chars) → comment column starts at 19
    expect(lines[1]).toBe('   00              -- 0');
  });

  test('a single large nested array does not overflow the call stack', () => {
    // Regression: CborArray._toHexDump() (and the same pattern in
    // CborMap/CborEmbeddedCBOR/CborIndefiniteTextString/ByteString) used
    // `lines.push(...item._toHexDump(depth + 1, options))` per child. A
    // *single* child whose own hex dump is huge (here: one inner array
    // with 200k elements, nested one level down) still spreads that whole
    // array as call arguments in one `push()` call and overflows the
    // stack — the fix above (splitting the 200k items across many
    // top-level `push()` calls) doesn't cover this case.
    const inner = new CborArray(
      Array.from({ length: 200_000 }, (_, i) => new CborUint(BigInt(i)))
    );
    const node = new CborArray([inner]);
    const dump = node.toHexDump();
    const lines = dump.split('\n');
    // outer array open + inner array open + 200k elements = 200_002
    expect(lines.length).toBe(200_002);
    expect(lines[0]).toMatch(/-- Array of length 1$/);
    expect(lines[1]).toMatch(/-- Array of length 200000$/);
  });

  test('a tag wrapping a large array does not overflow the call stack', () => {
    // Regression: CborTag._toHexDump() had the same
    // `lines.push(...content._toHexDump(...))` pattern as the container
    // classes above, but wasn't covered by that fix.
    const hugeArray = new CborArray(
      Array.from({ length: 130_000 }, (_, i) => new CborUint(BigInt(i)))
    );
    const dump = new CborTag(1n, hugeArray).toHexDump();
    const lines = dump.split('\n');
    // tag line + array open + 130k elements = 130_002
    expect(lines.length).toBe(130_002);
    expect(lines[0]).toMatch(/-- Tag 1$/);
    expect(lines[1]).toMatch(/-- Array of length 130000$/);
  });
});

// ─── RFC 9277 tag labels ─────────────────────────────────────────────────────

describe('toHexDump — RFC 9277 tag labels', () => {
  const firstLines = (hex: string, n: number) =>
    CBOR.fromHexDumpSeq(hex).next().value!.toHexDump().split('\n').slice(0, n);

  test('protocol-specific tag with printable ASCII mnemonic', () => {
    const node = new CborTag(1330664270n, new CborUint(0n));
    const lines = node.toHexDump().split('\n');
    expect(lines[0]).toMatch(/^DA 4F 50 53 4E\s+-- Tag 1330664270 \("OPSN"\)$/);
  });

  test('self-described CBOR + CoAP Content-Format tag (RFC 9277 §2.2.1 SenML example)', () => {
    const lines = firstLines('d9d9f7 da63740171 80', 2);
    expect(lines[0]).toMatch(/-- Tag 55799 \(self-described CBOR\)$/);
    expect(lines[1]).toMatch(/-- Tag 1668546929 \(CoAP Content-Format 112\)$/);
  });

  test('labeled CBOR Sequence (RFC 9277 §2.3.1 example)', () => {
    const lines = firstLines('d9d9f8 da63740212 43424f52', 2);
    expect(lines[0]).toMatch(/-- Tag 55800 \(self-described CBOR Sequence\)$/);
    expect(lines[1]).toMatch(/-- Tag 1668547090 \(CoAP Content-Format 272\)$/);
  });

  test('CBOR-labeled non-CBOR data tag', () => {
    const node = new CborTag(55801n, new CborUint(0n));
    expect(node.toHexDump()).toMatch(
      /-- Tag 55801 \(CBOR-labeled non-CBOR data\)\n/
    );
  });

  test('escapes " and \\ in the mnemonic', () => {
    // 0x41225C42 = A " \ B
    const node = new CborTag(0x41225c42n, new CborUint(0n));
    expect(node.toHexDump().split('\n')[0]).toMatch(
      /-- Tag 1092770882 \("A\\"\\\\B"\)$/
    );
  });

  test('no label outside the range or with non-printable bytes', () => {
    for (const tag of [0x4f5053n, 0x4f50530an, 0x100000000n, 0x6374ff00n]) {
      const node = new CborTag(tag, new CborUint(0n));
      expect(node.toHexDump().split('\n')[0]).toMatch(
        new RegExp(`-- Tag ${tag}$`)
      );
    }
  });

  test('labelled dump still round-trips through fromHexDump', () => {
    const bytes = CBOR.fromHexDumpSeq('d9d9f7 da4f50534e 80').next().value!;
    const dump = bytes.toHexDump({ commentStyle: '#' });
    expect(CBOR.fromHexDump(dump).toCBOR()).toEqual(bytes.toCBOR());
  });
});

describe('toHexDump() with options for toCDN()', () => {
  // As defaults of a `CBOR` instance, or passed on by `toHex()`
  test.each([
    ['"a\\nb"', { splitNewline: true }],
    ['"[1, [2, 3], 4]"', { splitCdn: true }],
    ['"a" + "b"', { preserveConcatenation: true }],
    ["h'01' + h'02'", { preserveConcatenation: true, modernConcat: true }],
    ['`a\nb`', { preserveAll: true }],
    ["h'01 # c\n 02'", { preserveAll: true, comments: true }],
  ] as const)('every line is one of the dump: %s', (text, options) => {
    const item = CBOR.fromCDN(`{"k": [${text}]}`, { preserveComments: true });
    const cbor = new CBOR({ ...options, indent: 2 } as CBOROptions);
    const dump = cbor.fromCDN(item.toCDN()).toHexDump();
    const direct = item.toHexDump({ ...options, indent: 2 } as object);
    for (const lines of [dump.split('\n'), direct.split('\n')]) {
      expect(lines).toHaveLength(4);
      for (const line of lines)
        expect(line).toMatch(/^ *([0-9A-F]{2} ?)+ +-- /);
    }
    expect(CBOR.fromHexDump(direct).toCBOR()).toEqual(item.toCBOR());
  });

  test('many spaces next to a line break', () => {
    // Took quadratic time when the pattern was tried at each space
    const n = 200_000;
    const cbor = new CBOR({
      encodingIndicators: 'always',
      itemOptions: () => ({ indent: 2, splitNewline: true }),
    });
    const item = cbor.fromCDN(`ilts<<"${' '.repeat(n)}a\\nb">>`);
    const dump = item.toHexDump();
    expect(dump).not.toContain('\n');
    expect(dump).toContain(`"${' '.repeat(n)}a\\n`);
  });

  test('a line break written by an extension', () => {
    class Lines extends CborUint {
      override _toCDN() {
        return '1 #\n  2';
      }
    }
    expect(new Lines(1n).toHexDump()).toBe('01  -- 1 # 2');
  });
});
