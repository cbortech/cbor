import { afterEach, describe, expect, test, vi } from 'vitest';
import { CBOR } from '../cbor';
import { Tokenizer } from '../cdn/tokenizer';
import type { CborExtension, ToCDNOptions } from '../types';
import { CborAppSeqResult } from './CborAppSeqResult';
import { CborUint } from './CborUint';

// The time it takes to write nested items. If each level rendered what is in
// it twice, that would double with every level.

const nest = (open: string, count: number, close: string, inner = '1000') =>
  open.repeat(count) + inner + close.repeat(count);

const same: CborExtension = {
  appStringPrefixes: ['id'],
  parseAppSequence: (_, [item]) => item!,
};
/** The same, but the result is a `CborAppSeqResult` around the item. */
const kept: CborExtension = {
  ...same,
  appStringPrefixes: ['kept'],
  preserveAppSeqSource: true,
};
const read = (text: string) =>
  CBOR.fromCDN(text, { extensions: [same, kept], preserveComments: true });

const LAYOUTS: ToCDNOptions[] = [
  {},
  { inlineLeafContainers: true },
  { inlineLeafContainers: true, appPrefix: false },
  { preserveComments: true },
  { preserveAll: true, inlineLeafContainers: true },
  { itemOptions: () => undefined },
  { itemOptions: () => ({ inlineLeafContainers: true }) },
];

describe('nested items are only rendered once', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['24(<<', '>>)'],
    ['24(<</c/ ', '>>)'],
    ['24(<<1, ', '>>)'],
    ['24(<<[', ']>>)'],
    ['24(<<{1: ', '}>>)'],
    ['24(<<{', ': 1}>>)'],
    ['<<100(200(', '))>>'],
    ['<<zz<<', '>>>>'],
    ['<<zz<<1, ', '>>>>'],
    ['<<id<<', '>>>>'],
    ['<<100(id<<', '>>)>>'],
    ['<<kept<<', '>>>>'],
    ['<<100(kept<<', '>>)>>'],
    ['[100(<<', '>>)]'],
  ])('%s…%s', (open, close) => {
    const levels = 8;
    const item = read(nest(open, levels, close));
    const render = vi.spyOn(CborUint.prototype, '_toCDN');
    const leaves = () =>
      render.mock.contexts.filter((node) => (node as CborUint).value === 1000n);
    for (const layout of LAYOUTS) {
      render.mockClear();
      const text = item.toCDN({ indent: 2, ...layout });
      // Not at all if the source of an app-sequence is kept. The `path` for
      // `itemOptions` has the text of a map key, which is made separately.
      const isInLabels = layout.itemOptions && open.endsWith('{');
      expect(leaves().length).toBeLessThanOrEqual(isInLabels ? levels + 1 : 1);
      expect(text).toContain('1000');
    }
  });

  test('itemOptions is called a few times for each item', () => {
    const item = read(nest('24(<<', 8, '>>)'));
    const itemOptions = vi.fn((_item: unknown) => undefined);
    item.toCDN({ indent: 2, inlineLeafContainers: true, itemOptions });
    const calls = itemOptions.mock.calls.filter(
      ([node]) => node instanceof CborUint
    );
    expect(calls.length).toBeLessThan(5);
  });

  test('the text of what is in nested tags is not read at each level', () => {
    const wide = `[${Array(1000).fill('1').join(',')}]`;
    const levels = 50;
    const item = read(nest('24(<<', levels, '>>)', wide));
    const consume = vi.spyOn(Tokenizer.prototype, 'consume');
    const text = item.toCDN({ indent: 2, inlineLeafContainers: true });
    expect(consume.mock.calls.length).toBeLessThan(levels * 10);
    expect(text).not.toContain('\n');
  });
});

test('an extension that keeps its source has a node of its own', () => {
  expect(read('kept<<1>>')).toBeInstanceOf(CborAppSeqResult);
  expect(read('id<<1>>')).not.toBeInstanceOf(CborAppSeqResult);
});

describe('the layout still depends on what is in a tag', () => {
  test.each([
    ['<<100("a b")>>', '<<\n  100("a b")\n>>'],
    ['<<100("a")>>', '<<100("a")>>'],
    ["<<100(h'00')>>", "<<100(h'00')>>"],
    ["[100(h'00')]", "[\n  100(h'00')\n]"],
    ['[24(<<"a b">>)]', '[\n  24(<<\n    "a b"\n  >>)\n]'],
    ['[24(<<"a", 1>>)]', '[24(<<"a", 1>>)]'],
    ['{1: 100("a b")}', '{\n  1: 100("a b")\n}'],
    ['{100("a b"): 1}', '{\n  100("a b"): 1\n}'],
    ['{100("a"): 100("b")}', '{100("a"): 100("b")}'],
    ['<<zz<<"a b", 1>>>>', '<<\n  zz<<"a b", 1>>\n>>'],
  ])('%s', (text, expected) => {
    const options = { indent: 2, inlineLeafContainers: true };
    expect(read(text).toCDN(options)).toBe(expected);
  });
});
