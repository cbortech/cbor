/**
 * What indefinite-length byte strings and text strings have in common, checked
 * for both.
 */

import { describe, test, expect, vi } from 'vitest';
import { CBOR } from '../cbor';
import type { CborComment, ToCDNOptions } from '../types';
import type { CborArray } from './CborArray';
import type { CborIndefiniteByteString } from './CborIndefiniteByteString';
import type { CborIndefiniteTextString } from './CborIndefiniteTextString';

type IndefiniteString = CborIndefiniteByteString | CborIndefiniteTextString;

const block = (text: string): CborComment => ({
  kind: 'block',
  marker: '/',
  text,
  start: 0,
  end: 0,
  line: 1,
  col: 1,
});

describe.each([
  {
    name: 'byte string',
    q: "'",
    prefix: 'ilbs',
    concat: 'b1',
    start: '5F',
    major: 0x40,
  },
  {
    name: 'text string',
    q: '"',
    prefix: 'ilts',
    concat: 't1',
    start: '7F',
    major: 0x60,
  },
])('indefinite-length $name', ({ name, q, prefix, concat, start, major }) => {
  const [a, b, c, ab] = ['a', 'b', 'c', 'ab'].map((s) => q + s + q);
  const format = (cdn: string, options: ToCDNOptions): string =>
    CBOR.fromCDN(cdn, { preserveComments: true }).toCDN(options);

  test('chunks are indented in the hex dump', () => {
    const size = (major + 1).toString(16);
    expect(CBOR.fromCDN(`[(_ ${a}, ${b})]`).toHexDump().split('\n')).toEqual([
      '81           -- Array of length 1',
      `   ${start}        -- Start indefinite-length ${name}`,
      `      ${size} 61  -- ${a}`,
      `      ${size} 62  -- ${b}`,
      '   FF        -- "break"',
    ]);
  });

  test('itemOptions is called for the chunks with their path and parent', () => {
    const root = CBOR.fromCDN(`[0, (_ ${a}, ${b})]`) as CborArray;
    const string = root.items[1] as IndefiniteString;
    const seen: unknown[] = [];
    root.toCDN({
      itemOptions: (node, { path, parent }) => {
        const i = (string.chunks as unknown[]).indexOf(node);
        if (i >= 0) seen.push([i, path, parent === string]);
        return undefined;
      },
    });
    expect(seen).toEqual([
      [0, [1, 0], true],
      [1, [1, 1], true],
    ]);
  });

  test('modernConcat applies to chunks only in the modern notation', () => {
    const cdn = `(_ ${a} + ${b}, ${c})`;
    const options = {
      indent: 2,
      preserveConcatenation: true,
      modernConcat: true,
    };
    expect(format(cdn, options)).toBe(`(_ \n  ${a} +\n    ${b},\n  ${c}\n)`);
    expect(format(cdn, { ...options, modernStreamSyntax: true })).toBe(
      `${prefix}<<${concat}<<${a}, ${b}>>, ${c}>>`
    );
  });

  test('comments on chunks are kept', () => {
    const options = {
      indent: 2,
      preserveComments: true,
      inlineLeafContainers: true,
    };
    expect(format(`(_ ${a}, /x/ ${b})`, options)).toBe(
      `(_ \n  ${a}, /x/\n  ${b}\n)`
    );
    expect(format(`(_ ${a}, ${b} /x/)`, options)).toBe(
      `(_ \n  ${a},\n  ${b} /x/\n)`
    );
  });

  test('comments are kept when the chunks are written as one string', () => {
    const options = {
      indent: 2,
      preserveComments: true,
      encodingIndicators: 'never',
    } as const;
    expect(format(`(_ ${a} /x/, ${b} /y/)`, options)).toBe(`${ab} /x/ /y/`);
    const node = CBOR.fromCDN(`(_ ${a}, ${b})`);
    node.comments = { dangling: [block('/z/')] };
    expect(node.toCDN(options)).toBe(`${ab} /z/`);
  });

  test('stays in 888([...]) when it would be joined to the next string', () => {
    const cdn = `888([..., (_ ${a}, ${b}), ${c}])`;
    expect(format(cdn, { encodingIndicators: 'never' })).toBe(
      `888([...,${ab},${c}])`
    );
  });

  test('is compared by value inside map keys', () => {
    const duplicates = (cdn: string): number => {
      let count = 0;
      CBOR.fromCBOR(CBOR.fromCDN(cdn).toCBOR(), {
        strict: false,
        onWarning: ({ message }) => {
          if (message.includes('duplicate map key')) count++;
        },
      });
      return count;
    };
    expect(duplicates(`{[(_ ${a}, ${b})]: 1, [${ab}]: 2}`)).toBe(1);
    expect(duplicates(`{[(_ ${a}, ${b})]: 1, [(_ ${a}, ${c})]: 2}`)).toBe(0);
  });

  test('the bytes of map keys are not copied to compare them', () => {
    const key = `(_ ${a}, ${b})`;
    for (const cdn of [`{${key}: {${key}: 1}}`, `{[${key}]: 1}`]) {
      const cbor = CBOR.fromCDN(cdn).toCBOR();
      const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
      const set = vi.spyOn(typedArray, 'set');
      try {
        CBOR.fromCBOR(cbor);
        expect(set).not.toHaveBeenCalled();
      } finally {
        set.mockRestore();
      }
    }
  });

  test('what all strings of a type share cannot be changed', () => {
    const cdn = `(_ ${a})`;
    const { _kind } = CBOR.fromCDN(cdn) as IndefiniteString;
    expect(Object.isFrozen(_kind)).toBe(true);
    expect(Reflect.set(_kind, 'majorType', 0)).toBe(false);
    expect(CBOR.fromCDN(cdn).toCBOR()[0]).toBe(major + 0x1f);
  });
});

test('missing chunks of a text string are left out', () => {
  const node = CBOR.fromCDN('(_ "a", "b", "c")') as CborIndefiniteTextString;
  delete node.chunks[1];
  expect(node.toJS()).toBe('ac');
  expect(node.toCDN({ encodingIndicators: 'never' })).toBe('"ac"');
});
