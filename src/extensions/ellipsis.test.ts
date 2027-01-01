/**
 * Tests for the core CPA888 ellipsis decode extension:
 *  - tag 888 reconstruction to CborEllipsis during fromCBOR / integer-tag EDN,
 *  - compile → decompile round-trip of `...` notation,
 *  - appPrefix: false fallback to raw 888(…) tag notation,
 *  - malformed 888 shapes left as plain CborTag.
 */

import { describe, test, expect } from 'vitest';
import { CBOR } from '../cbor';
import { CborEllipsis } from '../ast/CborEllipsis';
import { CborTag } from '../ast/CborTag';
import { hexToBytes } from '../utils/hex';

describe('ellipsis — fromCBOR reconstruction', () => {
  test('888(null) binary decodes to CborEllipsis', () => {
    const bin = CBOR.compile('...');
    const v = CBOR.fromCBOR(bin);
    expect(v).toBeInstanceOf(CborEllipsis);
  });

  test('888([frag, 888(null), frag]) binary decodes to CborEllipsis', () => {
    const bin = CBOR.compile('"He" + ... + "ob"');
    const v = CBOR.fromCBOR(bin);
    expect(v).toBeInstanceOf(CborEllipsis);
  });

  test('integer-tag EDN 888(null) parses to CborEllipsis', () => {
    const v = CBOR.fromCDN('888(null)');
    expect(v).toBeInstanceOf(CborEllipsis);
    expect(v.toCDN()).toBe('...');
  });
});

describe('ellipsis — compile/decompile round-trip', () => {
  test('subtree elision as map key and value', () => {
    const bin = CBOR.compile('{...:...}');
    expect(CBOR.decompile(bin)).toBe('{...:...}');
  });

  test('text string elision', () => {
    const bin = CBOR.compile('"He" + ... + "ob"');
    expect(CBOR.decompile(bin)).toBe('"He" + ... + "ob"');
  });

  test("byte string elision round-trips to the compact h'xx...yy' literal", () => {
    const bin = CBOR.compile("h'4711' + ... + h'0815'");
    expect(CBOR.decompile(bin)).toBe("h'4711...0815'");
  });

  test('byte string elision decoded straight from CBOR bytes (no CDN source) stays compact even under preserveConcatenation', () => {
    // 888([h'1234', 888(null), h'abcd']) — the same bytes CBOR.compile above
    // would produce, but decoded directly, with no CDN `+`/`...` source text
    // behind it at all. preserveConcatenation only preserves boundaries that
    // were actually parsed from CDN source (see its docs); a placeholder
    // reconstructed from a raw 888(null) tag carries no such boundary, so it
    // must default to the fusable/compact form regardless of the option.
    const bin = hexToBytes('d9037883421234d90378f642abcd');
    const v = CBOR.fromCBOR(bin);
    expect(v.toCDN()).toBe("h'1234...abcd'");
    expect(v.toCDN({ preserveConcatenation: true })).toBe("h'1234...abcd'");
    expect(v.toCDN({ preserveConcatenation: true, indent: 2 })).toBe(
      "h'1234...abcd'"
    );
  });

  test("fully elided byte string h'...' (single-item 888 array)", () => {
    const bin = CBOR.compile("h'...'");
    expect(CBOR.decompile(bin)).toBe("h'...'");
  });

  test('elision inside array', () => {
    const bin = CBOR.compile('[1, ..., 3]');
    expect(CBOR.decompile(bin)).toBe('[1,...,3]');
  });
});

describe('ellipsis — appPrefix: false falls back to tag notation', () => {
  test('subtree elision → 888(null)', () => {
    const bin = CBOR.compile('{...:...}');
    expect(CBOR.decompile(bin, { appPrefix: false })).toBe(
      '{888(null):888(null)}'
    );
  });

  test('string elision → 888([...]) with nested 888(null)', () => {
    const bin = CBOR.compile('"He" + ... + "ob"');
    expect(CBOR.decompile(bin, { appPrefix: false })).toBe(
      '888(["He",888(null),"ob"])'
    );
  });

  test('parsed `...` also honours appPrefix: false', () => {
    expect(CBOR.fromCDN('...').toCDN({ appPrefix: false })).toBe('888(null)');
  });
});

describe('ellipsis — an array with another encoding', () => {
  const cases = [
    ['888([_ "a", ...])', 'd903789f6161d90378f6ff'],
    ['888([_ ...])', 'd903789fd90378f6ff'],
    ['888([_i "a", ...])', 'd90378826161d90378f6'],
    ['888([_1 "a", ...])', 'd903789900026161d90378f6'],
    ["888([_ h'01', ...])", 'd903789f4101d90378f6ff'],
  ] as const;
  const bytesOf = (hex: string) =>
    Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));

  test.each(cases)('%s is an elision that keeps its bytes', (cdn, hex) => {
    const bytes = bytesOf(hex);
    const nodes = [CBOR.fromCBOR(bytes), CBOR.fromCDN(cdn)];
    for (const node of nodes) {
      expect(node).toBeInstanceOf(CborEllipsis);
      expect(node.toCBOR()).toEqual(bytes);
      for (const options of [{}, { modernConcat: true }, { indent: 2 }])
        expect(CBOR.fromCDN(node.toCDN(options)).toCBOR()).toEqual(bytes);
    }
    expect(nodes[1]!.toCDN()).toBe(cdn.replace(', ', ','));
  });

  test('is only shown if encoding indicators are', () => {
    for (const [cdn] of cases.filter(([cdn]) => cdn.includes('"a"')))
      expect(CBOR.fromCDN(cdn).toCDN({ encodingIndicators: 'never' })).toBe(
        '"a" + ...'
      );
  });

  test.each(cases.filter(([cdn]) => cdn.includes('"a"')))(
    '%s matches the same types as with the usual encoding',
    (cdn, hex) => {
      const read = (cddl: string) => [
        () => CBOR.fromCDN(cdn, { cddl }),
        () => CBOR.fromCBOR(bytesOf(hex), { cddl }),
        () => CBOR.fromCDN('888(["a", ...])', { cddl }),
      ];
      for (const f of read('root = tstr')) expect(f).not.toThrow();
      const nested = { cddl: 'root = [tstr, { * tstr => tstr }]' };
      expect(() =>
        CBOR.fromCDN(`[${cdn}, {${cdn}: ${cdn}}]`, nested)
      ).not.toThrow();
    }
  );

  test.each(cases)('%s can be concatenated', (cdn) => {
    const usual = cdn.replace(/\[_\w? /, '[');
    for (const prefix of ['t1', 'b1'])
      expect(CBOR.fromCDN(`${prefix}<<${cdn}, "b">>`).toCBOR()).toEqual(
        CBOR.fromCDN(`${prefix}<<${usual}, "b">>`).toCBOR()
      );
  });

  test('comments are kept', () => {
    const cdn = `/1/ 888(/2/ [_ /3/ "a" /4/, /5/ ... /6/] /7/) /8/`;
    const out = CBOR.format(cdn, { indent: 2, preserveComments: true });
    expect(out.match(/\/\d\//g)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `/${n}/`)
    );
    expect(CBOR.fromCDN(out).toCBOR()).toEqual(CBOR.fromCDN(cdn).toCBOR());
  });

  test('itemOptions gets the paths of the items', () => {
    const paths: string[] = [];
    CBOR.fromCDN('[888([_ "a", ...])]').toCDN({
      itemOptions: (_node, { path }) => {
        paths.push(path.join('/'));
        return undefined;
      },
    });
    expect(new Set(paths)).toEqual(new Set(['', '0', '0/0', '0/1']));
  });
});

describe('ellipsis — invalid 888 shapes stay plain CborTag', () => {
  test.each([
    ['non-elision content', '888(42)'],
    ['empty array', '888([])'],
    ['fragments without ellipsis', '888(["a", "b"])'],
    ['adjacent ellipses', '888([888(null), 888(null)])'],
    ['adjacent fragments', '888(["a", "b", 888(null)])'],
    ['mixed text and byte fragments', `888(["a", 888(null), h'ff'])`],
    ['non-string fragment', '888([1, 888(null)])'],
  ])('%s: %s', (_name, edn) => {
    const bin = CBOR.compile(edn);
    const v = CBOR.fromCBOR(bin);
    expect(v).toBeInstanceOf(CborTag);
    expect(v).not.toBeInstanceOf(CborEllipsis);
    expect((v as CborTag).tag).toBe(888n);
  });
});
