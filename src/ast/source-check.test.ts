import { describe, expect, test, vi } from 'vitest';
import { CBOR, b32, cri, dt, ip, same, b1, ilbs } from '../index';
import type { FromCDNOptions, ToCDNOptions } from '../types';
import type { CborItem } from './CborItem';
import { CborWriter } from '../cbor/encode';
import { CborArray } from './CborArray';
import { CborByteString } from './CborByteString';
import { CborEllipsis } from './CborEllipsis';
import { CborTag } from './CborTag';
import { CborAppSeqResult } from './CborAppSeqResult';

const extensions = [b32, cri, dt, ip, same, b1, ilbs];
const parse = (text: string, options?: FromCDNOptions) =>
  CBOR.fromCDN(text, { extensions, ...options });

/** All the byte strings in `item`, in order. */
function byteStrings(item: CborItem): CborByteString[] {
  const found: CborByteString[] = [];
  const stack = [item];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node instanceof CborByteString) found.push(node);
    const { inner, content, items, chunks, entries } = node as {
      inner?: CborItem;
      content?: CborItem;
      items?: CborItem[];
      chunks?: CborItem[];
      entries?: [CborItem, CborItem][];
    };
    const children = [inner, content, items, chunks, entries?.flat()].flat();
    stack.push(...children.filter((child) => child !== undefined).reverse());
  }
  return found;
}

const firstBytes = (item: CborItem) => byteStrings(item)[0]!;

const PRESERVE: Record<string, ToCDNOptions> = {
  'no options': {},
  preserveByteString: { preserveByteString: true },
  preserveAppPrefix: { preserveAppPrefix: true },
  'preserveConcatenation, indent': { preserveConcatenation: true, indent: 2 },
  'preserveAll, indent': { preserveAll: true, indent: 2 },
};

describe('output after changing the contents of a parsed node', () => {
  const texts = [
    "h'01 /c/ 02'",
    "b64'AQI='",
    "'ab'",
    "b32'AEBA'",
    "h'01' + h'02'",
    "(_ h'01', h'02')",
    "h'01...02'",
    "h'01' + ... + h'02'",
    "h'01...02' + h'03'",
    "h'01' + h'02' + ...",
    "b1<<h'01', h'02'>>",
    "ilbs<<h'01', h'02'>>",
    "same<<h'01', h'01'>>",
    "ip<<'1.2.3.4'>>",
    "IP<<'1.2.3.0/24'>>",
    "52(h'01020304')",
    "52([24, h'010203'])",
    "99([-1, h'01020304'])",
    "2_1(h'010000000000000000')",
    "same<<[ip<<'1.2.3.4'>>], [ip'1.2.3.4']>>",
  ];
  for (const [name, options] of Object.entries(PRESERVE))
    test.each(texts)(`%s (${name})`, (text) => {
      const node = parse(text);
      expect(parse(node.toCDN(options)).toCBOR()).toEqual(node.toCBOR());
      firstBytes(node).value[0]! ^= 0x40;
      expect(parse(node.toCDN(options)).toCBOR()).toEqual(node.toCBOR());
      // Changed back, the original spelling applies again
      firstBytes(node).value[0]! ^= 0x40;
      expect(node.toCDN(options)).toBe(parse(text).toCDN(options));
    });

  test('items added to an array', () => {
    const node = parse("52([ 24, h'010203' ])") as CborTag;
    expect(node.toCDN({ preserveAppPrefix: true })).toBe(
      "52([ 24, h'010203' ])"
    );
    (node.content as CborArray).items.push(parse('1'));
    expect(node.toCDN({ preserveAppPrefix: true })).toBe(
      "52([24,h'010203',1])"
    );
  });

  test('only what was changed loses its spelling', () => {
    const node = parse("[b64'AQI=', b64'AQI=', ip<<'1.2.3.4'>>]") as CborArray;
    (node.items[0] as CborByteString).value[0] = 0x41;
    expect(node.toCDN({ preserveAll: true })).toBe(
      "[b64'QQI',b64'AQI=',ip<<'1.2.3.4'>>]"
    );
  });

  test('parts of a concatenation', () => {
    const node = parse("h'01' + h'02'") as CborByteString;
    node.ednParts![0]!.bytes[0] = 0x41;
    // The bytes of the whole count
    expect(node.toCDN({ preserveConcatenation: true, indent: 2 })).toBe(
      parse("h'01' + h'02'").toCDN({ preserveConcatenation: true, indent: 2 })
    );
  });

  const ALL: ToCDNOptions = { preserveAll: true, indent: 2, sqstr: 'none' };

  test.each<[string, number, string]>([
    [
      "h'01...02' + ... + h'AB /memo/ ...CD'",
      0,
      "h'41...02' + ... + h'AB /memo/ ...CD'",
    ],
    [
      "h'AB /memo/ ...CD' + h'0A' + h'0B...0C'",
      2,
      "h'AB /memo/ ...CD' + h'0A' + h'0b...4c'",
    ],
    ["h'0A' + h'0B...0C' + h'0D'", 0, "h'4a' + h'0B...0C' + h'0D'"],
    ["h'0A' /memo/ + h'0B'", 0, "h'4a' + /memo/ h'0B'"],
    ["h'...0A' + h'0B...'", 0, "h'...4a' + h'0B...'"],
  ])('only the changed part of %s', (text, index, expected) => {
    const node = parse(text, { preserveComments: true });
    const before = node.toCDN(ALL);
    const value = byteStrings(node)[index]!.value;
    value[0]! ^= 0x40;
    expect(node.toCDN(ALL).replace(/\s+/g, ' ')).toBe(
      expected.replace(/\s+/g, ' ')
    );
    value[0]! ^= 0x40;
    expect(node.toCDN(ALL)).toBe(before);
  });

  test('an ellipsis from another literal', () => {
    const a = parse("h'01...02'") as CborTag;
    const b = parse("h'ff...ee'") as CborTag;
    const [itemsA, itemsB] = [a, b].map((n) => (n.content as CborArray).items);
    itemsA![1] = itemsB![1]!;
    expect(a.toCDN(ALL)).toBe("h'01...02'");
    itemsA!.push(itemsB![1]!, itemsB![2]!);
    expect(a.toCDN(ALL)).toBe("h'01' + ... + h'02' + ... + h'ee'");
  });

  test('nothing about other nodes shows in a node', () => {
    const count = 200;
    const node = parse(
      `[${"ip'1.2.3.4', b1<<'secret'>>, h'01' + h'02', h'01...02', ".repeat(count)}]`
    ) as CborArray;
    const json = (value: unknown) =>
      JSON.stringify(value, (_key, v) =>
        typeof v === 'bigint' ? String(v) : (v as unknown)
      );
    expect(json(node.items[0])).toBe(
      '{"start":1,"end":12,"appSeqSource":"ip\'1.2.3.4\'",' +
        '"indefiniteLength":false,"value":{"0":1,"1":2,"2":3,"3":4},' +
        '"ednEncoding":"hex"}'
    );
    const { items } = node;
    expect(json(items).length).toBeLessThan(
      2.1 * json(items.slice(0, items.length / 2)).length
    );
  });

  test.each([1, 1023, 1024, 100_000])('the last of %i bytes', (length) => {
    const text = `h'${'01'.repeat(length)} '`;
    const node = parse(text) as CborByteString;
    expect(node.toCDN({ preserveByteString: true })).toBe(text);
    node.value[length - 1] = 2;
    expect(node.toCDN({ preserveByteString: true, sqstr: 'none' })).toBe(
      `h'${'01'.repeat(length - 1)}02'`
    );
  });

  // Its `slice()` doesn't copy. Only Node.js has it, but these tests also run
  // in browsers.
  const hasBuffer = typeof Buffer !== 'undefined';
  test.runIf(hasBuffer).each([1, 2000])('a Buffer of %i bytes', (length) => {
    const value = Buffer.alloc(length);
    const node = new CborByteString(value, { ednSource: 'source' });
    expect(node.toCDN({ preserveByteString: true })).toBe('source');
    value[0] = 1;
    expect(node.toCDN({ preserveByteString: true })).not.toBe('source');
  });

  describe('bytes that become a byte order mark', () => {
    test.each([
      ["h'efbbbe41'", "'\\ufeffA'"],
      ["h'efbbbe'", "'\\ufeff'"],
      ["h'01' + h'efbbbe41'", "h'01' +\n  '\\ufeffA'"],
      ["b1<<h'efbbbe41'>>", "'\\ufeffA'"],
      ["h'01' + ... + h'efbbbe41'", "h'01' + ... + '\\ufeffA'"],
    ])('%s', (text, expected) => {
      const node = parse(text);
      const { value } = byteStrings(node).at(-1)!;
      value[value.indexOf(0xbe)] = 0xbf;
      const cdn = node.toCDN({ preserveAll: true, indent: 2 });
      expect(cdn).toBe(expected);
      expect(parse(cdn).toCBOR()).toEqual(node.toCBOR());
    });
  });

  describe('bytes whose length changes', () => {
    /** A byte string whose length follows that of its `ArrayBuffer`. */
    function resizable(source: CborByteString) {
      const { length } = source.value;
      const buffer = new (
        ArrayBuffer as unknown as new (
          length: number,
          options: { maxByteLength: number }
        ) => ArrayBuffer & { resize(length: number): void }
      )(length, {
        maxByteLength: length + 1,
      });
      const value = new Uint8Array(buffer);
      value.set(source.value);
      return { node: new CborByteString(value, source), buffer };
    }
    const all = { preserveAll: true, indent: 2 };

    test.each(["h'0102'", "h'01' + h'02'", "h'01' + h'0203'"])('%s', (text) => {
      const { node, buffer } = resizable(parse(text) as CborByteString);
      const { byteLength } = buffer;
      const before = node.toCDN(all);
      for (const length of [byteLength - 1, 0, byteLength + 1]) {
        buffer.resize(length);
        for (const options of Object.values(PRESERVE))
          expect(parse(node.toCDN(options)).toCBOR()).toEqual(node.toCBOR());
      }
      buffer.resize(byteLength);
      node.value.set((parse(text) as CborByteString).value);
      expect(node.toCDN(all)).toBe(before);
    });

    test.each(["h'0102 /c/...03'", "h'01' + h'02 /c/...03'"])('%s', (text) => {
      const parsed = parse(text) as CborEllipsis;
      const [first, ...rest] = (parsed.content as CborArray).items;
      const { node: bytes, buffer } = resizable(first as CborByteString);
      const node = new CborEllipsis([bytes, ...rest], parsed.realBoundary);
      const before = node.toCDN(all);
      expect(before).toBe(parsed.toCDN(all));
      for (const length of [1, 0]) {
        buffer.resize(length);
        for (const options of Object.values(PRESERVE))
          expect(parse(node.toCDN(options)).toCBOR()).toEqual(node.toCBOR());
      }
      buffer.resize(2);
      bytes.value.set((first as CborByteString).value);
      expect(node.toCDN(all)).toBe(before);
    });
  });

  test('a changed width keeps the notation', () => {
    const node = parse("ip<<'1.2.3.4'>>") as CborByteString;
    node.encodingWidth = 1;
    expect(node.toCDN({ preserveAppPrefix: true })).toBe("ip<<'1.2.3.4'>>_1");
    const tag = parse('1(5)') as CborTag;
    tag.encodingWidth = 1;
    expect(tag.toCDN({ preserveAppPrefix: true })).toBe('1_1(5)');
  });

  test('a node in a sequence', () => {
    const [first, second] = [
      ...CBOR.fromCDNSeq("b1<<h'01', h'02'>> b1<<h'01', h'02'>>", {
        extensions,
      }),
    ];
    firstBytes(first!).value[0] = 0x41;
    expect(first!.toCDN()).toBe("h'4102'");
    expect(second!.toCDN()).toBe("b1<<h'01', h'02'>>");
  });

  test.each([
    ['52([', '])'],
    ['52([<<', '>>])'],
    ["b1<<h''>>, 52([{1: <<0, <<", '>>>>}])'],
  ])('nested %s...%s take linear time and memory', (open, close) => {
    const depth = 200;
    const text = `[${open.repeat(depth)}h'${'01'.repeat(500_000)}'${close.repeat(depth)}]`;
    const written = vi.spyOn(CborWriter.prototype, 'finish');
    const node = parse(text, { maxDepth: 2000 });
    const total = written.mock.results.reduce(
      (n, { value }) => n + (value as Uint8Array).length,
      0
    );
    written.mockRestore();
    expect(total).toBeLessThan(600_000);
    for (const byte of ['01', '02']) {
      byteStrings(node).at(-1)!.value[0] = Number(byte);
      const cdn = node.toCDN({ preserveAll: true });
      expect(cdn.includes(`h'${byte}01`)).toBe(true);
    }
  });

  test('a wrapper not made by the parser', () => {
    const inner = new CborByteString(Uint8Array.of(1));
    expect(new CborAppSeqResult(inner, "x<<h'01'>>").toCDN()).toBe(
      "x<<h'01'>>"
    );
  });
});
