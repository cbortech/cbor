import { describe, expect, test, vi } from 'vitest';
import { CBOR, b32, cri, dt, ip, same, b1, ilbs } from '../index';
import type { CborExtension } from '../extensions/types';
import type { FromCDNOptions, ToCDNOptions } from '../types';
import type { CborItem } from './CborItem';
import { CborWriter } from '../cbor/encode';
import { CborArray } from './CborArray';
import { CborByteString } from './CborByteString';
import { CborEllipsis } from './CborEllipsis';
import { CborTag } from './CborTag';
import { CborAppSeqResult } from './CborAppSeqResult';
import { isAsParsed, rememberEncodings } from './source-check';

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

type Wrap = <T extends object>(target: T) => T;

/** Makes a `Proxy` that changes what properties contain with `wrapValue()`. */
const wrapWith =
  (wrapValue: (value: unknown, receiver: unknown) => unknown): Wrap =>
  (target) =>
    new Proxy(target, {
      get: (object, key, receiver): unknown =>
        wrapValue(Reflect.get(object, key, receiver), receiver),
    });
const wrapFunction = (value: unknown, receiver: unknown): unknown =>
  typeof value === 'function'
    ? (...args: unknown[]): unknown => Reflect.apply(value, receiver, args)
    : value;
const isWrappable = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !(value instanceof Uint8Array);
const wrapContents: Wrap = wrapWith((value) =>
  isWrappable(value) ? wrapContents(value) : value
);
const wrapEverything: Wrap = wrapWith((value, receiver) =>
  // A wrapped method of e.g. an array would be called for the wrong object
  isWrappable(value) && !Array.isArray(value)
    ? wrapEverything(value)
    : wrapFunction(value, receiver)
);
const WRAPS: Record<string, Wrap> = {
  'a plain one': (node) => new Proxy(node, {}),
  'one that wraps the contents too': wrapContents,
  'one that wraps functions': wrapWith(wrapFunction),
  'one that wraps functions and contents': wrapEverything,
};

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

  describe('through a Proxy', () => {
    for (const [name, wrap] of Object.entries(WRAPS))
      test.each(texts)(`%s (${name})`, (text) => {
        for (const options of Object.values(PRESERVE)) {
          const node = parse(text);
          const proxy = wrap(node);
          expect(proxy.toCDN(options)).toBe(node.toCDN(options));
          firstBytes(node).value[0]! ^= 0x40;
          expect(proxy.toCDN(options)).toBe(node.toCDN(options));
          expect(parse(proxy.toCDN(options)).toCBOR()).toEqual(node.toCBOR());
        }
      });

    test.each([
      '1( 2_i )',
      '1( 1000_1 )',
      '99( [true, [<<2_i, [3]>>]] )',
      '99( [true, [<<1( <<2>> )>>_0]] )',
      "same<<<<1( <<2>> )>>, h'c14102'>>",
      "1( float'7e01' )",
    ])('what was not changed: %s', (text) => {
      for (const [name, wrap] of Object.entries(WRAPS))
        expect(wrap(parse(text)).toCDN({ preserveAppPrefix: true }), name).toBe(
          text
        );
    });

    test('a _toCBOR() that only the Proxy has', () => {
      const withBytes = (node: CborItem, bytes: () => Uint8Array) =>
        new Proxy(node, {
          get: (object, key, receiver): unknown =>
            key === '_toCBOR' ? bytes : Reflect.get(object, key, receiver),
        });
      const node = parse('1( 2 )') as CborTag;
      const options = { preserveAppPrefix: true };
      const same = withBytes(node, () => Uint8Array.of(0xc1, 2));
      expect(same.toCDN(options)).toBe('1( 2 )');
      const other = withBytes(node, () => Uint8Array.of(0xc1, 3));
      expect(other.toCDN(options)).toBe('1(2)');
      const changed = withBytes(node, () => {
        const bytes = node._toCBOR();
        bytes[1]!++;
        return bytes;
      });
      expect(changed.toCDN(options)).toBe('1(2)');
      // None of these have an effect on what is encoded next
      expect(same.toCDN(options)).toBe('1( 2 )');
      expect(parse('<<2>>')._toCBOR()).toEqual(Uint8Array.of(0x41, 2));
    });

    test('a value that only the Proxy has', () => {
      const node = parse('1(2)') as CborTag;
      const content = new Proxy(node.content, {
        get: (object, key, receiver): unknown =>
          key === 'value' ? 7n : Reflect.get(object, key, receiver),
      });
      const proxy = new Proxy(node, {
        get: (object, key, receiver): unknown =>
          key === 'content' ? content : Reflect.get(object, key, receiver),
      });
      expect(proxy.toCDN({ preserveAppPrefix: true })).toBe('1(7)');
      expect(node.toCDN({ preserveAppPrefix: true })).toBe('1(2)');
    });
  });

  describe('widths that make no difference for the bytes', () => {
    type Width = CborArray['encodingWidth'];
    type Sized = CborItem & { encodingWidth?: Width };
    const content = (node: CborItem) => (node as CborTag).content as CborArray;
    test.each<[string, (node: CborItem) => Sized, Width, string]>([
      ['1(2)', (n) => n, 'i', '1_i(2)'],
      ['1( 2 )', content, 'i', '1(2_i)'],
      ['1(2_i)', content, undefined, '1(2)'],
      ['1_i(2)', (n) => n, undefined, '1(2)'],
      ['1(1000)', content, 1, '1(1000_1)'],
      ['1(1000_1)', content, undefined, '1(1000)'],
      ["DT<<'1970-01-01T00:00:02Z'>>", content, 'i', '1(2_i)'],
      ["IP<<'1.2.3.4'>>", content, 'i', "52(h'01020304'_i)"],
      ["52([24, h'010203'])", content, 'i', "52([_i 24,h'010203'])"],
      [
        "52([24, h'010203'])",
        (n) => content(n).items[1]!,
        'i',
        "52([24,h'010203'_i])",
      ],
      ["CRI<<'/a'>>", (n) => content(n).items[1]!, 'i', '99([true,[_i "a"]])'],
      [
        '99([true, [<<2>>]])',
        (n) => (content(n).items[1] as CborArray).items[0]!,
        'i',
        '99([true,[<<2>>_i]])',
      ],
      [
        "same<<h'01', h'01'>>",
        (n) => (n as CborAppSeqResult).inner,
        'i',
        "h'01'_i",
      ],
    ])('%s', (text, find, width, expected) => {
      const options = { preserveAppPrefix: true };
      for (const wrap of [(n: CborItem) => n, ...Object.values(WRAPS)]) {
        const node = parse(text);
        const sized = find(node);
        const before = sized.encodingWidth;
        expect(wrap(node).toCDN(options)).toBe(text);
        sized.encodingWidth = width;
        expect(wrap(node).toCDN(options)).toBe(expected);
        sized.encodingWidth = before;
        expect(wrap(node).toCDN(options)).toBe(text);
      }
    });

    test('that of the node itself is written behind its notation', () => {
      // Not a reason to give up the spelling, also if the head's length changes
      for (const width of ['i', 0, 3] as const) {
        const node = parse("ip<<'1.2.3.4' /c/>>") as CborByteString;
        node.encodingWidth = width;
        expect(node.toCDN({ preserveAppPrefix: true })).toBe(
          `ip<<'1.2.3.4' /c/>>_${width}`
        );
      }
      const node = parse("ip<<'1.2.0.0/16'>>_1") as CborArray;
      const options = { preserveAppPrefix: true };
      node.encodingWidth = undefined;
      expect(node.toCDN(options)).toBe("ip<<'1.2.0.0/16'>>");
      (node.items[0] as Sized).encodingWidth = 0;
      expect(node.toCDN(options)).toBe("[16_0,h'0102']");
    });

    test.each([
      ["same<<24(h'f97f82')>>", "24_0(<<float'7f82'>>)"],
      ["same<<24(h'fa7f800001')>>", "24_0(<<float'7f800001'_2>>)"],
      ["same<<24(h'f97e00')>>", '24_0(<<NaN>>)'],
      ["same<<24(h'c1f97f82')>>", "24_0(<<1(float'7f82')>>)"],
      [
        "same<<24(h'82c1fa7f800001d81845c1c1f9fe00')>>",
        "24_0(<<[1(float'7f800001'_2),24(<<1(1(float'fe00'))>>)]>>)",
      ],
      ["same<<24(h'1801')>>", '24_0(<<1_0>>)'],
      ["same<<24(h'5f41ff')>>", "24_0(h'5f41ff')"],
      ["same<<24(h'63ffffff')>>", "24_0(h'63ffffff')"],
    ])('that of tag 24 keeps the bytes in it: %s', (text, expected) => {
      const lenient: FromCDNOptions = { strict: false, silent: true };
      for (const options of [{}, { preserveAll: true }]) {
        const node = parse(text, lenient);
        expect(node.toCDN(options)).toBe(text);
        ((node as CborAppSeqResult).inner as Sized).encodingWidth = 0;
        expect(node.toCDN(options)).toBe(expected);
        expect(parse(expected, lenient).toCBOR()).toEqual(node.toCBOR());
      }
    });

    test('that of nodes after another', () => {
      const text = "[ip<<'1.2.3.4'>>_1,ip<<'5.6.7.8'>>_2,ip<<'9.0.1.2'>>]";
      const node = parse(text) as CborArray;
      const options = { preserveAppPrefix: true };
      expect(node.toCDN(options)).toBe(text);
      for (const item of node.items as Sized[]) item.encodingWidth = 3;
      expect(node.toCDN(options)).toBe(
        "[ip<<'1.2.3.4'>>_3,ip<<'5.6.7.8'>>_3,ip<<'9.0.1.2'>>_3]"
      );
    });

    test('one within the notation, when the head of the node changes', () => {
      const tagged: CborExtension = {
        appStringPrefixes: ['x'],
        preserveAppSeqSource: 'optional',
        parseAppSequence: (_prefix, items) => cri.parseTag!(99n, items[0]!)!,
      };
      const options = { preserveAppPrefix: true };
      const node = parse("x<<[-1_0, 'a']>>", { extensions: [tagged] });
      (node as Sized).encodingWidth = 3;
      expect(node.toCDN(options)).toBe("x<<[-1_0, 'a']>>_3");
      (content(node).items[0] as Sized).encodingWidth = undefined;
      expect(node.toCDN(options)).toBe("99_3([-1,'a'])");
    });

    test('in a class that has its own _toCBOR()', () => {
      const seen: string[] = [];
      class Prefixed extends CborTag {
        override _toCBOR(): Uint8Array {
          const bytes = super._toCBOR();
          seen.push(String(bytes));
          return Uint8Array.of(0xc2, ...bytes);
        }
      }
      const extension: CborExtension = {
        appStringPrefixes: ['x'],
        preserveAppSeqSource: true,
        parseAppSequence: (_prefix, items) => new Prefixed(1n, items[0]!),
      };
      const options = { preserveAppPrefix: true };
      for (const wrap of [(n: CborItem) => n, ...Object.values(WRAPS)]) {
        const node = parse('x<<[2, <<3>>]>>', { extensions: [extension] });
        expect(wrap(node).toCDN(options)).toBe('x<<[2, <<3>>]>>');
        const { inner } = node as CborAppSeqResult;
        (content(inner).items[0] as Sized).encodingWidth = 'i';
        expect(wrap(node).toCDN(options)).toBe('1([2_i,<<3>>])');
      }
      // Always the actual CBOR, not something to compare
      expect(new Set(seen)).toEqual(new Set(['193,130,2,65,3']));
    });

    test('in a class that leaves out bytes, or encodes twice', () => {
      const lengths = new Set<number>();
      class Short extends CborTag {
        override _toCBOR(): Uint8Array {
          const bytes = super._toCBOR();
          lengths.add(bytes.length).add(super._toCBOR().length);
          return bytes.slice(0, 1);
        }
      }
      const extension: CborExtension = {
        appStringPrefixes: ['x'],
        parseAppSequence: (_prefix, items) => new Short(1n, items[0]!),
      };
      // The widths that are left out aren't those of what comes after it
      const text = `[x<<[${'2_i, '.repeat(20)}2]>>, 1( 2_i ), 1( 2 )]`;
      const node = parse(text, { extensions: [extension] }) as CborArray;
      rememberEncodings([...node.items, node]);
      expect([...lengths]).toEqual([23]);
      const options = { preserveAppPrefix: true };
      expect(node.items[1]!.toCDN(options)).toBe('1( 2_i )');
      expect(node.items[2]!.toCDN(options)).toBe('1( 2 )');
      content(node.items[1]!).encodingWidth = undefined;
      expect(node.items[1]!.toCDN(options)).toBe('1(2)');
    });

    describe('while other CBOR is encoded', () => {
      /** Calls `hook()` before and after `_toCBOR()`, on the `Proxy` or the node itself. */
      const withHook =
        (hook: () => void, onNode: boolean): Wrap =>
        (node) =>
          new Proxy(node, {
            get: (object, key, receiver): unknown => {
              const value: unknown = Reflect.get(object, key, receiver);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]): unknown => {
                if (key !== '_toCBOR')
                  return Reflect.apply(value, receiver, args);
                hook();
                const self = onNode ? object : receiver;
                const result: unknown = Reflect.apply(value, self, args);
                hook();
                return result;
              };
            },
          });
      const options = { preserveAppPrefix: true };

      test.each([false, true])('called on the node itself: %s', (onNode) => {
        const seen = new Set<string>();
        const others = ['<<2>>', '1(<<2>>)', '1(2_i)', '[<<<<2_i>>>>]'].flatMap(
          (text) => [
            parse(text),
            ...Object.values(WRAPS).map((w) => w(parse(text))),
          ]
        );
        const expected = others.map((other) => String(other.toCBOR()));
        const encodeOthers = () =>
          others.forEach((other, i) => {
            for (const bytes of [other.toCBOR(), other._toCBOR()])
              seen.add(String(bytes) === expected[i] ? 'same' : 'other');
          });
        for (const text of ['1( 2 )', '1( 2_i )', '1( 1000_1 )']) {
          const node = parse(text) as CborTag;
          const wrap = withHook(encodeOthers, onNode);
          expect(wrap(node).toCDN(options)).toBe(text);
          (node.content as Sized).encodingWidth = text === '1( 2 )' ? 'i' : 3;
          expect(wrap(node).toCDN(options)).toBe(
            { '1( 2 )': '1(2_i)', '1( 2_i )': '1(2_3)' }[text] ?? '1(1000_3)'
          );
        }
        expect([...seen]).toEqual(['same']);
      });

      test.each([false, true])('in its own class, on it: %s', (onNode) => {
        let hook = () => {};
        class Own extends CborTag {
          override _toCBOR(): Uint8Array {
            hook();
            const bytes = super._toCBOR();
            hook();
            return Uint8Array.of(0xc2, ...bytes);
          }
        }
        const extension: CborExtension = {
          appStringPrefixes: ['x'],
          preserveAppSeqSource: true,
          parseAppSequence: (_prefix, items) => new Own(1n, items[0]!),
        };
        const parsed = () =>
          (
            parse('x<<[2, 1( 2 )]>>', {
              extensions: [extension],
            }) as CborAppSeqResult
          ).inner as CborTag;
        const other = WRAPS['one that wraps functions']!(parse('3(<<4_i>>)'));
        const sameClass = parsed();
        (content(sameClass).items[0] as Sized).encodingWidth = 'i';
        const node = parsed();
        const proxy = withHook(() => {}, onNode)(node);
        const wrapper = new CborAppSeqResult(proxy, 'x<< [2, 1( 2 )] >>');
        let isBusy = false;
        hook = () => {
          if (isBusy) return;
          isBusy = true;
          other._toCBOR();
          // Not to be told from it when that isn't called on the `Proxy`
          if (!onNode) sameClass._toCBOR();
          isBusy = false;
        };
        rememberEncodings([wrapper]);
        expect(wrapper.toCDN(options)).toBe('x<< [2, 1( 2 )] >>');
        (content(node).items[0] as Sized).encodingWidth = 'i';
        expect(wrapper.toCDN(options)).toBe('1([2_i,1( 2 )])');
      });

      test('also that of the same node', () => {
        const node = parse('same<<<<1( <<2_i>> )>>>>');
        const expected = node.toCBOR();
        const seen: Uint8Array[] = [];
        let isBusy = false;
        const proxy: CborItem = withHook(() => {
          if (isBusy) return;
          isBusy = true;
          seen.push(proxy.toCBOR(), proxy._toCBOR());
          isBusy = false;
        }, false)(node);
        expect(proxy.toCDN(options)).toBe('same<<<<1( <<2_i>> )>>>>');
        expect(seen.length).toBeGreaterThan(0);
        for (const bytes of seen) expect(bytes).toEqual(expected);
      });
    });

    test('one that does not fit has no effect on another node', () => {
      const node = parse('[24, 1( 2 )]') as CborArray;
      (node.items[0] as Sized).encodingWidth = 'i';
      rememberEncodings([node.items[1]!, node]);
      expect(node.items[1]!.toCDN({ preserveAppPrefix: true })).toBe('1( 2 )');
    });

    test('only next to the change', () => {
      const text = '[1( 2_i ),1( 2 ),1( 1000_1 ),1( 1000 )]';
      const node = parse(text) as CborArray;
      expect(node.toCDN({ preserveAppPrefix: true })).toBe(text);
      content(node.items[1]!).encodingWidth = 'i';
      content(node.items[2]!).encodingWidth = undefined;
      expect(node.toCDN({ preserveAppPrefix: true })).toBe(
        '[1( 2_i ),1(2_i),1(1000),1( 1000 )]'
      );
    });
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

  test.each([
    ['52([', '])'],
    ['52([<<', '>>])'],
  ])('the bytes in nested %s...%s are moved only once', (open, close) => {
    const typedArray = Object.getPrototypeOf(
      Uint8Array.prototype
    ) as Uint8Array;
    let moved = 0;
    const { set, copyWithin } = typedArray;
    const spies = [
      vi.spyOn(typedArray, 'set').mockImplementation(function (
        this: Uint8Array,
        ...args
      ) {
        moved += args[0].length;
        set.apply(this, args);
      }),
      vi.spyOn(typedArray, 'copyWithin').mockImplementation(function (
        this: Uint8Array,
        ...args
      ) {
        moved += (args[2] ?? this.length) - args[1]!;
        return copyWithin.apply(this, args);
      }),
    ];
    const text = `${open.repeat(200)}h'${'01'.repeat(100_000)}'${close.repeat(200)}`;
    try {
      const node = parse(text, { maxDepth: 2000 });
      expect(moved).toBeGreaterThanOrEqual(100_000);
      expect(moved).toBeLessThan(1_000_000);
      moved = 0;
      expect(node.toCDN({ preserveAppPrefix: true })).toBe(text);
      expect(moved).toBeGreaterThanOrEqual(100_000);
      expect(moved).toBeLessThan(1_000_000);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  describe('nodes that can not be encoded', () => {
    const options = { preserveAppPrefix: true };
    const text = "52( [<<'abcdefghijklmnopqrstuvw'>>_1, 2] )";
    type Embedded = CborItem & {
      items: CborByteString[];
      encodingWidth?: 'i' | 0;
    };
    const embeddedOf = (node: CborItem) =>
      ((node as CborTag).content as CborArray).items[0] as Embedded;

    /** The parser only accepts a width that is large enough. */
    const parseUnencodable = (source = text) => {
      const node = parse(source);
      embeddedOf(node).encodingWidth = 'i';
      rememberEncodings([node]);
      return node;
    };

    test.each(Object.entries(WRAPS))('%s', (_name, wrap) => {
      const node = parseUnencodable();
      const embedded = embeddedOf(node);
      expect(() => node.toCBOR()).toThrow(RangeError);
      for (const current of [node, wrap(node)]) {
        expect(current.toCDN(options)).toBe(text);
        embedded.items[0]!.value[0] = 90;
        expect(current.toCDN(options)).toBe(
          "52([<<'Zbcdefghijklmnopqrstuvw'>>_i,2])"
        );
        embedded.items[0]!.value[0] = 97;
        expect(current.toCDN(options)).toBe(text);
        embedded.encodingWidth = 0;
        expect(current.toCDN(options)).toBe(
          "52([<<'abcdefghijklmnopqrstuvw'>>_0,2])"
        );
        embedded.encodingWidth = 'i';
        expect(current.toCDN(options)).toBe(text);
      }
    });

    test.each(['"a"', "'a'", '1', '-1', '[1]', '{1: 1}'])(
      'a width that is too small for %s',
      (item) => {
        const large = 'a'.repeat(300);
        const node = parse(`52( [${item}, 3] )`) as CborTag;
        const [sized, last] = (node.content as CborArray).items as [
          CborItem & Record<string, unknown>,
          { value: bigint },
        ];
        sized.encodingWidth = 'i';
        const set = (n: number) => {
          const list = Array.from({ length: 300 }, () => parse(String(n)));
          if (item === '"a"') sized.value = `${n}${large}`;
          else if (item === "'a'") sized.value = new Uint8Array(300).fill(n);
          else if (item === '[1]') Object.assign(sized, { items: list });
          else if (item === '{1: 1}')
            Object.assign(sized, { entries: list.map((x) => [x, x]) });
          else if (item === '1') sized.value = BigInt(300 + n);
          else sized.argument = BigInt(300 + n);
        };
        set(1);
        rememberEncodings([node]);
        expect(() => node.toCBOR()).toThrow(RangeError);
        expect(node.toCDN(options)).toBe(`52( [${item}, 3] )`);
        set(2);
        expect(node.toCDN(options)).toMatch(/^52\(\[/);
        set(1);
        last.value = 4n;
        expect(node.toCDN(options)).toMatch(/^52\(\[.*,4\]\)$/);
        last.value = 3n;
        expect(node.toCDN(options)).toBe(`52( [${item}, 3] )`);
      }
    );

    test('others still throw while comparing', () => {
      const other = wrapEverything(embeddedOf(parseUnencodable()));
      const errors: unknown[] = [];
      const catchError = (encode: () => unknown) => {
        try {
          errors.push(encode());
        } catch (error) {
          errors.push(String(error));
        }
      };
      const node = new Proxy(parse('1( 2 )'), {
        get: (object, key, receiver): unknown => {
          const value: unknown = Reflect.get(object, key, receiver);
          if (key !== '_toCBOR') return value;
          return () => {
            catchError(() => other.toCBOR());
            catchError(() => other._toCBOR());
            return (value as CborItem['_toCBOR']).call(receiver);
          };
        },
      });
      expect(node.toCDN(options)).toBe('1( 2 )');
      expect(new Set(errors)).toEqual(
        new Set([
          'RangeError: value 24 does not fit in immediate encoding _i (max 23)',
        ])
      );
      expect(errors).toHaveLength(2);
    });

    test('told from another one of the same class', () => {
      const node = parseUnencodable();
      const other = wrapEverything(parseUnencodable(text.replace('a', 'b')));
      const proxy = new Proxy(node, {
        get: (object, key, receiver): unknown => {
          const value: unknown = Reflect.get(object, key, receiver);
          if (key !== '_toCBOR') return value;
          return () => {
            expect(() => other._toCBOR()).toThrow(RangeError);
            return (value as CborItem['_toCBOR']).call(object);
          };
        },
      });
      expect(proxy.toCDN(options)).toBe(text);
      embeddedOf(node).items[0]!.value[0] = 98;
      expect(proxy.toCDN(options)).toBe(
        "52([<<'bbcdefghijklmnopqrstuvw'>>_i,2])"
      );
    });

    test('of an extension, next to one that changes', () => {
      class Failing extends CborTag {
        override _toCBOR(): Uint8Array {
          throw new TypeError('no CBOR');
        }
      }
      const extension: CborExtension = {
        appStringPrefixes: ['x'],
        preserveAppSeqSource: true,
        parseAppSequence: (_prefix, items) =>
          new CborArray([new Failing(1n, items[0]!), items[1]!]),
      };
      const source = 'x<<1 , 2>>';
      const node = parse(source, { extensions: [extension] });
      const { inner } = node as CborAppSeqResult;
      expect(() => node.toCBOR()).toThrow('no CBOR');
      for (const current of [
        node,
        ...Object.values(WRAPS).map((w) => w(node)),
      ]) {
        const last = (inner as CborArray).items[1] as unknown as {
          value: bigint;
        };
        expect(current.toCDN(options)).toBe(source);
        last.value = 3n;
        expect(current.toCDN(options)).toBe('[1(1),3]');
        last.value = 2n;
        (inner as CborArray).items.reverse();
        expect(current.toCDN(options)).toBe('[2,1(1)]');
        (inner as CborArray).items.reverse();
      }
    });
  });

  test('a node that could not be encoded', () => {
    const node = parse('1( 2 )') as CborTag;
    const content = node.content as CborItem & { encodingWidth?: unknown };
    vi.spyOn(content, '_encode').mockImplementation(() => {
      throw new RangeError();
    });
    // Parsed when it could be, so now it is another one
    expect(node.toCDN({ preserveAppPrefix: true })).toBe('1(2)');
    rememberEncodings([node]);
    expect(node.toCDN({ preserveAppPrefix: true })).toBe('1( 2 )');
    vi.restoreAllMocks();
    expect(node.toCDN({ preserveAppPrefix: true })).toBe('1(2)');
    // The same if that is not noticed further inside
    vi.spyOn(node, '_encode').mockImplementation(() => {
      throw new RangeError();
    });
    rememberEncodings([node]);
    expect(node.toCDN({ preserveAppPrefix: true })).toBe('1( 2 )');
    vi.restoreAllMocks();
    expect(node.toCDN({ preserveAppPrefix: true })).toBe('1(2)');
  });

  test('nodes of an extension that take no new properties', () => {
    const sealed: CborExtension = {
      appStringPrefixes: ['sealed'],
      preserveAppSeqSource: 'optional',
      parseAppString: (_prefix, text) =>
        Object.seal(
          Object.assign(ip.parseAppString!('ip', text), {
            appSeqSource: undefined,
            appSeqComments: undefined,
            start: undefined,
            end: undefined,
          })
        ),
    };
    const text = "sealed'1.2.3.4'";
    const node = parse(text, { extensions: [sealed] }) as CborByteString;
    const options = { preserveAppPrefix: true };
    expect(node.toCDN(options)).toBe(text);
    node.value[0] = 5;
    expect(node.toCDN(options)).toBe("ip'5.2.3.4'");
    node.value[0] = 1;
    expect(node.toCDN(options)).toBe(text);
  });

  test('embedded CBOR and the same bytes in another notation', () => {
    const extension: CborExtension = {
      appStringPrefixes: ['x'],
      preserveAppSeqSource: true,
      parseAppSequence: (_prefix, items) => items[0]!,
    };
    const texts = ['[<<1, 2>>]', '[<<<<1>>, <<2_0>>, 3>>_1, 2]'];
    for (const text of texts) {
      const source = `x<<${text.replaceAll(',', ' ,')}>>`;
      const node = parse(source, { extensions: [extension] });
      const items = ((node as CborAppSeqResult).inner as CborArray).items;
      const options = { preserveAppPrefix: true };
      expect(node.toCDN(options)).toBe(source);
      const [embedded] = items;
      const width = (embedded as { encodingWidth?: 1 }).encodingWidth;
      const { value } = CBOR.fromCBOR(embedded!.toCBOR()) as CborByteString;
      const before = node.toCBOR();
      items[0] = new CborByteString(value, { encodingWidth: width });
      expect(node.toCBOR()).toEqual(before);
      expect(node.toCDN(options)).toContain("[h'");
      items[0] = embedded!;
      expect(node.toCDN(options)).toBe(source);
    }
  });

  test('spans of nodes in embedded CBOR', () => {
    const text =
      '[<<1( 2 ), <<1( 3_i ), 7>>, 1( 1000_1 )>>_2, 1( 4 ), <<1( 5 )>>]';
    const node = parse(text) as CborArray;
    const tags: CborTag[] = [];
    const stack: CborItem[] = [node];
    for (let item = stack.pop(); item; item = stack.pop()) {
      if (item instanceof CborTag) tags.push(item);
      stack.push(...((item as { items?: CborItem[] }).items ?? []));
    }
    expect(tags).toHaveLength(5);
    // The containers are remembered too, so all of them are encoded at once
    rememberEncodings([...tags, node]);
    const options = { preserveAppPrefix: true };
    for (const tag of tags) {
      const before = tag.toCDN(options);
      expect(before).toMatch(/^1\( .* \)$/);
      const content = tag.content as unknown as { value: bigint };
      const { value } = content;
      content.value = 9n;
      expect(tag.toCDN(options)).toMatch(/^1\(9/);
      content.value = value;
      expect(tag.toCDN(options)).toBe(before);
    }
  });

  describe('nodes frozen after parsing', () => {
    // Only what a Proxy may not wrap in a frozen object: a property
    const wraps = Object.entries(WRAPS).filter(([name]) =>
      ['a plain one', 'one that wraps functions'].includes(name)
    );
    test.each(wraps)('%s', (_name, wrap) => {
      for (const text of ['1( 2 )', "h'01...02'", "ip<<'1.2.3.4' /c/>>"]) {
        const node = Object.freeze(parse(text));
        const options = { preserveAppPrefix: true, preserveByteString: true };
        expect(wrap(node).toCDN(options)).toBe(text);
        firstOrContent(node);
        const changed = wrap(node).toCDN(options);
        expect(changed).not.toBe(text);
        expect(parse(changed).toCBOR()).toEqual(node.toCBOR());
      }
    });

    test('a Proxy that wraps what the class does not declare', () => {
      const isOwn = (key: string | symbol) =>
        typeof key === 'symbol' || key === '_original';
      for (const text of ["h'01 ... 02'", '1( 2 )']) {
        const node = Object.freeze(parse(text));
        const proxy = new Proxy(node, {
          get: (object, key, receiver): unknown => {
            const value: unknown = Reflect.get(object, key, receiver);
            return isOwn(key) && isWrappable(value) ? { ...value } : value;
          },
        });
        const options = { preserveByteString: true, preserveAppPrefix: true };
        expect(proxy.toCDN(options)).toBe(text);
      }
    });

    /** Changes something in a node of which no property can be set. */
    function firstOrContent(node: CborItem) {
      const [bytes] = byteStrings(node);
      if (bytes) bytes.value[0]! ^= 0x40;
      else
        (node as CborTag & { content: { value: bigint } }).content.value = 7n;
    }
  });

  test('a node that an extension returns twice', () => {
    const shared = new CborByteString(Uint8Array.of(1));
    const extension: CborExtension = {
      appStringPrefixes: ['x'],
      preserveAppSeqSource: true,
      parseAppString: () => shared,
    };
    const parsed = () => parse("x'a'", { extensions: [extension] });
    for (let i = 0; i < 2; i++) {
      parsed();
      shared.value[0] = 2;
      rememberEncodings([shared]);
      expect(isAsParsed(shared)).toBe(true);
      shared.value[0] = 3;
      expect(isAsParsed(shared)).toBe(false);
      Object.seal(shared);
    }
  });

  test('what was parsed does not show as a property', () => {
    const [a, b] = [parse('1(2)'), parse('1(2)')];
    expect(a).toStrictEqual(b);
    expect(Object.getOwnPropertySymbols({ ...a })).toEqual([]);
  });

  test('a wrapper not made by the parser', () => {
    const inner = new CborByteString(Uint8Array.of(1));
    expect(new CborAppSeqResult(inner, "x<<h'01'>>").toCDN()).toBe(
      "x<<h'01'>>"
    );
  });
});
