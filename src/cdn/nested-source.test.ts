/**
 * What a tag of `ip` or `cri` remembers of its notation (`54([...])`) is about
 * all that is in there. Tags within tags must not go through it again.
 */
import { describe, expect, test, vi } from 'vitest';
import { CborArray } from '../ast/CborArray';
import { CborByteString } from '../ast/CborByteString';
import type { CborItem } from '../ast/CborItem';
import { CborMap } from '../ast/CborMap';
import { CborTag } from '../ast/CborTag';
import { CborUint } from '../ast/CborUint';
import { CBOR } from '../cbor';
import type { CborExtension, FromCDNOptions } from '../types';
import { SourceComments } from './parsing/notation';

const read = (text: string, options?: FromCDNOptions) =>
  CBOR.fromCDN(text, { silent: true, ...options });
const nest = (content: string, depth: number, open = '54([', close = '])') =>
  open.repeat(depth) + content + close.repeat(depth);
/** What is `depth` levels in, going through the first items of arrays. */
const within = (node: CborItem, depth: number): CborItem => {
  for (; depth > 0; depth--)
    node =
      node instanceof CborTag ? node.content : (node as CborArray).items[0]!;
  return node;
};
const own = (item: CborItem): CborExtension => ({
  appStringPrefixes: ['own'],
  parseAppString: () => item,
});

/** So many that what is found in there is remembered. */
const integers = () => Array.from({ length: 20 }, () => new CborUint(1n));

describe('the kinds of literals in nested tags', () => {
  /** An item that counts how often it is looked at. */
  const makeCounter = () => {
    const item = new CborByteString(new Uint8Array(1));
    const counter = { item, count: 0 };
    Object.defineProperty(item, 'appSeqSourceFeatures', {
      get: () => void counter.count++,
    });
    return counter;
  };
  const bytes = {
    byteString: true,
    textString: false,
    rawString: false,
    concatenation: false,
  };

  test.each([
    ['54([', '])'],
    ['99([', '])'],
    ['52([<<', '>>])'],
    ['54([{1:', '}])'],
  ])('are only looked for once: %s', (open, close) => {
    const counter = makeCounter();
    const text = nest("own''", 50, open, close);
    const item = new CborArray([counter.item, ...integers()]);
    const node = read(text, { extensions: [own(item)] });
    expect(counter.count).toBe(1);
    expect(node.appSeqSourceFeatures).toEqual(bytes);
  });

  test('in a map that is in several places', () => {
    const map = new CborMap(integers().map((item) => [item, item]));
    const flat = vi.spyOn(map.entries, 'flat');
    const item = new CborArray(Array<CborItem>(100).fill(map));
    read("54([own''])", { extensions: [own(item)] });
    // Not again to see what is in there
    const calls = flat.mock.calls.length;
    flat.mockClear();
    const once = new CborArray([map]);
    read("54([own''])", { extensions: [own(once)] });
    expect(calls).toBe(flat.mock.calls.length);
  });

  test('also in an item that is in several places', () => {
    const counter = makeCounter();
    let item: CborItem = counter.item;
    for (let i = 0; i < 15; i++) item = new CborArray([item, item]);
    const node = read("54([own''])", { extensions: [own(item)] });
    // Again for a few items, but not 2 ** 15 times
    expect(counter.count).toBeLessThanOrEqual(16);
    expect(node.appSeqSourceFeatures).toEqual(bytes);
  });

  test('and an item that contains itself is an error', () => {
    const item = new CborArray([]);
    item.items.push(item);
    expect(() => read("54([own''])", { extensions: [own(item)] })).toThrow(
      'nested more than 512 levels'
    );
  });

  test('are complete for a string in a tag', () => {
    const node = read("54(h'c0000201')");
    expect(node.appSeqSourceFeatures).toStrictEqual(bytes);
  });

  test('are only looked for again in small items', () => {
    const counter = makeCounter();
    const item = new CborArray([counter.item]);
    read(nest("own''", 100), { extensions: [own(item)] });
    expect(counter.count).toBeLessThanOrEqual(16);
  });

  test('are found where they are', () => {
    const node = read(
      '54([54([54([1]), h\'00\']), "a" + "b", {`c`: (_ \'d\')}])'
    );
    const features = [0, 2, 4].map(
      (depth) => within(node, depth).appSeqSourceFeatures
    );
    const all = { textString: true, rawString: true, concatenation: true };
    expect(features).toEqual([{ ...bytes, ...all }, bytes, undefined]);
    // Each has an object of its own
    const same = read("54([54([h'00'])])");
    same.appSeqSourceFeatures!.byteString = false;
    expect(within(same, 2).appSeqSourceFeatures).toEqual(bytes);
  });

  describe('are looked for again', () => {
    const makeShared = () => {
      const shared = new CborArray(integers());
      const add = () => shared.items.push(new CborByteString(new Uint8Array()));
      return { shared, add };
    };

    test('after an extension was called', () => {
      const { shared, add } = makeShared();
      const change: CborExtension = {
        appStringPrefixes: ['change'],
        parseAppString: () => (add(), new CborUint(0n)),
      };
      const extensions = [own(shared), change];
      const node = read("54([54([own'']), change''])", { extensions });
      expect(within(node, 2).appSeqSourceFeatures).toBeUndefined();
      expect(node.appSeqSourceFeatures).toEqual(bytes);
    });

    test('after one was called that returns nothing', () => {
      const { shared, add } = makeShared();
      const change: CborExtension = {
        tagNumbers: [100n],
        parseTag: () => void add(),
      };
      const extensions = [own(shared), change];
      const node = read("54([54([own'']), 100(1)])", { extensions });
      expect(within(node, 2).appSeqSourceFeatures).toBeUndefined();
      expect(node.appSeqSourceFeatures).toEqual(bytes);
    });

    test('after `onWarning` was called', () => {
      const { shared, add } = makeShared();
      const node = read("54([54([own'']), 1 _0])", {
        extensions: [own(shared)],
        strict: false,
        onWarning: add,
      });
      expect(within(node, 2).appSeqSourceFeatures).toBeUndefined();
      expect(node.appSeqSourceFeatures).toEqual(bytes);
    });

    test('if an extension returns a part of its arguments', () => {
      const pick: CborExtension = {
        appStringPrefixes: ['pick'],
        preserveAppSeqSource: 'optional',
        parseAppSequence: (_prefix, [item]) => (item as CborArray).items[1]!,
      };
      const text = `54([pick<<[h'00', [${integers().map(() => 1)}]]>>])`;
      const node = read(text, { extensions: [pick] });
      // Of the notation, although `[1]` itself has none
      expect((within(node, 2) as CborArray).items).toHaveLength(20);
      expect(node.appSeqSourceFeatures).toEqual(bytes);
    });
  });
});

describe('comments in nested tags', () => {
  const comments = (count: number) =>
    Array.from({ length: count }, (_, i) => `/${i}/${i}`).join();
  const textsOf = (node: CborItem) =>
    node.appSeqComments!.map(({ start, end }) =>
      node.appSeqSource!.slice(start, end)
    );
  const expected = (count: number) =>
    Array.from({ length: count }, (_, i) => `/${i}/`);
  const isLazy = (node: CborItem) =>
    !('value' in Object.getOwnPropertyDescriptor(node, 'appSeqComments')!);

  test.each([1, 16, 17, 100])('%i of them', (count) => {
    const text = `/x/ [/y/ ${nest(comments(count), 3)} /z/, /z/ 0]`;
    const tags = [1, 3, 5].map((depth) => within(read(text), depth));
    for (const tag of tags) {
      expect(tag).toBeInstanceOf(CborTag);
      expect(isLazy(tag)).toBe(count > 16);
      expect(textsOf(tag)).toEqual(expected(count));
      expect(tag.appSeqComments).toBe(tag.appSeqComments);
      expect(Object.keys(tag)).toContain('appSeqComments');
      expect(Object.getOwnPropertySymbols({ ...tag })).toEqual([]);
    }
    // Copies, with positions in the text of the tag
    const [outer, inner] = tags.map((tag) => tag.appSeqComments![0]!);
    expect(outer).not.toBe(inner);
    expect(outer!.start - inner!.start).toBe('54(['.length);
  });

  test('none', () => {
    expect(read('54([1]) /a/').appSeqComments).toEqual([]);
  });

  test('of items of a sequence, whatever is read after these', () => {
    for (const preserveComments of [true, false]) {
      const text = Array(3)
        .fill(`/x/ 54([${comments(20)}]) /y/ /z/`)
        .join('\n');
      const nodes = [...CBOR.fromCDNSeq(text, { preserveComments })];
      expect(nodes).toHaveLength(3);
      for (const node of nodes) expect(textsOf(node)).toEqual(expected(20));
    }
  });

  test('only keep those of the text that are in there', () => {
    // As the tokenizer has them, with `count` in each of the tags
    const list = Array.from({ length: 200 }, (_, i) => ({
      kind: 'block' as const,
      marker: '/' as const,
      text: `${i}`,
      start: i * 10,
      end: i * 10 + 5,
      line: 1,
      col: 1,
    }));
    const slice = vi.spyOn(list, 'slice');
    const source = new SourceComments(list);
    const set = (
      from: number,
      to: number,
      node = new CborTag(54n, new CborUint(0n))
    ) => {
      source.setOn(node, from, from * 10, to * 10);
      return { node, from, to };
    };
    const nodes = [
      set(5, 8), // few of them
      set(20, 40),
      set(50, 70),
      set(10, 80), // with both
      set(100, 120),
      set(100, 121),
      set(150, 170),
    ];
    // An extension may return a node that has some already
    const again = new CborTag(54n, new CborUint(0n));
    set(180, 198, again);
    nodes.push(set(179, 200, again));
    source.keep();
    expect(slice.mock.calls).toEqual([
      [10, 80],
      [100, 121],
      [150, 170],
      [179, 200],
    ]);
    // Nothing else is used from now on
    list.length = 0;
    for (const { node, from, to } of nodes) {
      const own = node.appSeqComments!;
      expect(own.map(({ text }) => Number(text))).toEqual(
        Array.from({ length: to - from }, (_, i) => from + i)
      );
      expect(own[0]!.start).toBe(0);
    }
  });

  test('of an item that is not complete', () => {
    let seen: CborItem | undefined;
    const see: CborExtension = {
      tagNumbers: [100n],
      parseTag: (_tag, content) => {
        seen ??= content;
        // Also while it is still being read
        if (content !== seen) expect(textsOf(seen)).toEqual(expected(20));
        return undefined;
      },
    };
    const tag = `100(54([${comments(20)}]))`;
    const options = { extensions: [see], silent: true };
    read(`[${tag}, /a/ 100(1)]`, options);
    seen = undefined;
    const text = `[${tag}, /a/ }`;
    const items = CBOR.fromCDNSeq(text, { ...options, strict: false });
    expect([...items]).toHaveLength(0);
    expect(textsOf(seen!)).toEqual(expected(20));
  });

  test('can be replaced, also in a copy or in a frozen node', () => {
    const node = read(`54([${comments(20)}])`);
    const copy = Object.defineProperties(
      new CborTag(54n, new CborUint(0n)),
      Object.getOwnPropertyDescriptors(node)
    );
    copy.appSeqComments = [];
    expect(copy.appSeqComments).toEqual([]);
    expect(textsOf(node)).toEqual(expected(20));
    node.appSeqComments = undefined;
    expect(node.appSeqComments).toBeUndefined();

    const frozen = Object.freeze(read(`54([${comments(20)}])`));
    expect(textsOf(frozen)).toEqual(expected(20));
    expect(() => Object.assign(frozen, { appSeqComments: [] })).toThrow(
      TypeError
    );
  });

  test('are gone when they are replaced or deleted', () => {
    const key = 'appSeqComments';
    const node = read(`54([${comments(20)}])`);
    node.appSeqComments = [];
    // An ordinary property, so that nothing has the ones from before
    const property = Object.getOwnPropertyDescriptor(node, key)!;
    expect(property).toEqual({
      value: [],
      configurable: true,
      enumerable: true,
      writable: true,
    });
    expect(Object.defineProperty({}, key, property)).toEqual({ [key]: [] });

    const other = read(`54([${comments(20)}])`);
    delete other.appSeqComments;
    expect(other.appSeqComments).toBeUndefined();
    const left = Object.getOwnPropertySymbols(other)
      .filter((symbol) => symbol.description === 'replacedComments')
      .map((symbol) => Reflect.get(other, symbol));
    expect(left).toEqual([undefined]);
  });

  test('can be replaced in a node that was sealed later', () => {
    for (const change of [Object.seal, Object.preventExtensions]) {
      const node = read(`54([${comments(20)}])`);
      const copy = Object.defineProperties(
        new CborTag(54n, new CborUint(0n)),
        Object.getOwnPropertyDescriptors(node)
      );
      change(node);
      expect(textsOf(node)).toEqual(expected(20));
      node.appSeqComments = [];
      expect(node.appSeqComments).toEqual([]);
      // The copy has its own
      expect(copy.appSeqComments).toHaveLength(20);
      Object.seal(copy).appSeqComments = undefined;
      expect(copy.appSeqComments).toBeUndefined();
      expect(node.appSeqComments).toEqual([]);
    }
  });

  test('can be replaced through a `Proxy`', () => {
    for (const change of [(node: CborItem) => node, Object.seal<CborItem>]) {
      const node = change(read(`54([${comments(20)}])`));
      const proxy = new Proxy(node, {});
      expect(textsOf(proxy)).toEqual(expected(20));
      proxy.appSeqComments = [];
      expect(node.appSeqComments).toEqual([]);
      expect(proxy.appSeqComments).toEqual([]);
    }
  });

  test('can be read through a `Proxy` that looks at what is read', () => {
    const get = vi.fn(Reflect.get);
    const node = read(`54([${comments(20)}])`);
    const proxy = new Proxy<CborItem>(node, { get });
    expect(proxy.appSeqComments).toHaveLength(20);
    expect(get.mock.calls.map(([, key]) => key)).toEqual(['appSeqComments']);
  });

  test('can be copied as the only property', () => {
    const node = read(`54([${comments(20)}])`);
    const copy = Object.defineProperty(
      new CborTag(54n, new CborUint(0n)),
      'appSeqComments',
      Object.getOwnPropertyDescriptor(node, 'appSeqComments')!
    );
    expect(copy.appSeqComments).toHaveLength(20);
    for (const value of [[], undefined]) {
      copy.appSeqComments = value;
      expect(copy.appSeqComments).toEqual(value);
    }
    expect(node.appSeqComments).toHaveLength(20);
  });

  test('are assigned if an extension has made a property for these', () => {
    const own = [
      { writable: true, configurable: false, value: undefined },
      { configurable: true, get: () => undefined, set: () => {} },
    ];
    for (const attributes of own) {
      const set = attributes.set && vi.spyOn(attributes, 'set');
      const extension: CborExtension = {
        tagNumbers: [100n],
        preserveAppSeqSource: 'optional',
        parseTag: (tag, content) =>
          Object.defineProperty(
            new CborTag(tag, content),
            'appSeqComments',
            attributes
          ),
      };
      const text = `100([${comments(20)}])`;
      const node = read(text, { extensions: [extension] });
      if (set) {
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0]).toEqual([
          read(`54([${comments(20)}])`).appSeqComments!.map((comment) => ({
            ...comment,
            start: comment.start + 1,
            end: comment.end + 1,
            col: comment.col + 1,
          })),
        ]);
        expect(node.appSeqComments).toBeUndefined();
      } else expect(textsOf(node)).toEqual(expected(20));
    }
    const readOnly = [
      { configurable: true, writable: false },
      { configurable: true, get: () => [] },
    ].map((attributes): CborExtension => ({
      tagNumbers: [100n],
      preserveAppSeqSource: 'optional',
      parseTag: (tag, content) =>
        Object.defineProperty(
          new CborTag(tag, content),
          'appSeqComments',
          attributes
        ),
    }));
    for (const extension of readOnly)
      for (const count of [16, 20])
        expect(() =>
          read(`100([${comments(count)}])`, { extensions: [extension] })
        ).toThrow(/appSeqComments|read-?only/); // the message is the engine's
  });

  test('are assigned if an extension has replaced the property', () => {
    const text = `own<<54([${comments(20)}])>>`;
    const key = 'appSeqComments';
    // Also only one half of it
    for (const names of [['get', 'set'], ['set'], ['get']] as const) {
      const set = vi.fn();
      const accessor = { get: () => undefined, set };
      const extension: CborExtension = {
        appStringPrefixes: ['own'],
        preserveAppSeqSource: 'optional',
        parseAppSequence: (_prefix, [node]) => {
          const property = Object.getOwnPropertyDescriptor(node, key)!;
          for (const name of names) property[name] = accessor[name];
          return Object.defineProperty(node!, key, property);
        },
      };
      const node = read(text, { extensions: [extension] });
      if ((names as readonly string[]).includes('set')) {
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0]![0]).toHaveLength(20);
      } else expect(textsOf(node)).toEqual(expected(20));
    }
  });

  test('of an item that an extension returns again', () => {
    const same: CborExtension = {
      appStringPrefixes: ['same'],
      preserveAppSeqSource: 'optional',
      parseAppSequence: (_prefix, [item]) => item!,
    };
    const text = `same<</a/ same<<[${comments(20)}]>>>>`;
    const node = read(text, { extensions: [same] });
    expect(isLazy(node)).toBe(true);
    expect(textsOf(node)).toEqual(['/a/', ...expected(20)]);
  });

  test.each([
    ['sealed', Object.seal<CborItem>],
    ['not extensible', Object.preventExtensions<CborItem>],
  ])('of a node that is %s already', (_name, change) => {
    const extension: CborExtension = {
      tagNumbers: [100n],
      preserveAppSeqSource: 'optional',
      parseTag: (tag, content) => change(new CborTag(tag, content)),
    };
    const text = `100([${comments(20)}])`;
    const node = read(text, { extensions: [extension] });
    expect(isLazy(node)).toBe(false);
    expect(textsOf(node)).toEqual(expected(20));
    Object.seal(node).appSeqComments = [];
    expect(node.appSeqComments).toEqual([]);
  });

  test('are written, or removed', () => {
    const text = nest(`${comments(20)}, 1`, 2);
    for (const node of [read(text), within(read(text), 2)]) {
      const source = node.appSeqSource!;
      const options = { preserveAppPrefix: true } as const;
      expect(node.toCDN(options)).toBe(source);
      const style = { comments: 'c-style', indent: 2 } as const;
      expect(node.toCDN({ ...options, ...style })).toBe(
        source.replace(/\/(\d+)\//g, '/*$1*/')
      );
      expect(node.toCDN({ ...options, comments: 'strip' })).toBe(
        source.replace('/0/', ' ').replace(/\/(\d+)\//g, '')
      );
    }
  });
});

describe('encoding indicators in one tag', () => {
  const write = (
    node: CborItem,
    encodingIndicators: 'always' | 'never' | 'auto'
  ) => node.toCDN({ preserveAppPrefix: true, encodingIndicators });

  test('at all levels, in order', () => {
    const text = '54([_0 1,[2_0,[[3],"a"_1],-4],5.5])';
    const node = read(text);
    expect(node.appSeqEncodingEditsComplete).toBeUndefined();
    expect(write(node, 'always')).toBe(
      '54_0([_0 1_i,[_i 2_0,[_i [_i 3_i],"a"_1],-4_i],5.5_1])'
    );
    expect(write(node, 'never')).toBe('54([ 1,[2,[[3],"a"],-4],5.5])');
  });

  test('unless there is something else at any level', () => {
    for (const item of ['[_ 1]', '{1:2}', '54([1])', 'null']) {
      const node = read(`54([1,[[2],[${item}]],3])`);
      expect(node.appSeqEncodingEditsComplete, item).toBe(false);
      expect(node.appSeqEncodingEdits, item).toHaveLength(1);
    }
  });

  test('unless an extension without a source made the array', () => {
    const extensions = [own(new CborArray([new CborUint(1n)]))];
    const node = read("54([own''])", { extensions });
    expect(node.appSeqEncodingEditsComplete).toBe(false);
    expect(node.appSeqEncodingEdits).toHaveLength(1);
  });

  test('within an app-sequence', () => {
    const node = read("54([[ip<<'192.0.2.1'_0>>_0]])");
    expect(node.appSeqEncodingEditsComplete).toBeUndefined();
    expect(write(node, 'never')).toBe("54([[ip<<'192.0.2.1'>>]])");
    expect(write(node, 'always')).toBe("54_0([_i [_i ip<<'192.0.2.1'_0>>_0]])");
  });

  test('of an array that is in several places', () => {
    let count = 0;
    const shared = new CborArray([new CborUint(1n)]);
    Object.defineProperty(shared, 'start', { get: () => void count++ });
    let item: CborItem = shared;
    for (let i = 0; i < 10; i++) item = new CborArray([item, item]);
    const extension: CborExtension = {
      tagNumbers: [100n],
      preserveAppSeqSource: 'optional',
      parseTag: (tag, content) => {
        (content as CborArray).items.push(item);
        return new CborTag(tag, content);
      },
    };
    const node = read('100([2])', { extensions: [extension] });
    expect(count).toBe(1);
    // The tag, the array and the `2`; what is not in the text has none
    expect(node.appSeqEncodingEdits).toHaveLength(3);
  });
});
