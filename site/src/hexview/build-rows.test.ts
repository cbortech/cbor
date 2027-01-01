import { describe, expect, test } from 'vitest';
import { CBOR, type FromCBOROptions } from '../../../src/index';
import { buildRows } from './build-rows';

// The types of `@cbortech/cbor/ast` in `build-rows.ts` are those of the built
// dist, which are nominally distinct from the local `src` classes.
type Item = Parameters<typeof buildRows>[0];

const commentsOf = (cdn: string, options?: FromCBOROptions): string[] => {
  const bytes = CBOR.fromCDN(cdn).toCBOR();
  const item = CBOR.fromCBOR(bytes, options) as unknown as Item;
  return buildRows(item, bytes).map((row) => row.comment);
};

describe('comments of the hex view', () => {
  test.each([
    ["float'7e01'", ["float'7e01'"]],
    ["float'fe00'", ["float'fe00'"]],
    ["[float'7fc00001']", ['Array of length 1', "float'7fc00001'_2"]],
    ["100(float'7e01')", ['Tag 100', "float'7e01'"]],
  ])('the payload and sign of a NaN are shown: %s', (cdn, comments) => {
    expect(commentsOf(cdn)).toEqual(comments);
  });

  test.each([
    ["1(float'7e01')", "float'7e01'"],
    ["24(<<[float'7e01']>>)", "float'7e01'"],
  ])('also where an extension reads the tag: %s', (cdn, comment) => {
    expect(commentsOf(cdn).join()).toContain(comment);
  });

  test('a usual NaN is NaN', () => {
    expect(commentsOf('[NaN, NaN_2, NaN_3]').slice(1)).toEqual([
      'NaN',
      'NaN_2',
      'NaN_3',
    ]);
  });

  test('so is any without the extension that reads float', () => {
    expect(commentsOf("float'7e01'", { builtinExtensions: false })).toEqual([
      'NaN',
    ]);
  });

  test('other values stay raw', () => {
    for (const [cdn, raw] of [
      ["DT'2020-01-01T00:00:00Z'", '1577836800'],
      ["IP'192.0.2.1'", "h'c0000201'"],
      ['1.5', '1.5'],
    ] as const) {
      const comments = commentsOf(cdn).join();
      expect(comments).toContain(raw);
      expect(comments).not.toMatch(/dt'|ip'|float'/i);
    }
  });
});
