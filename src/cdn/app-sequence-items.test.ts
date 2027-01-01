/**
 * `preserveAppPrefix` for an app-sequence with any number of items, such as
 * `hash<<'foo', -44>>`. None of the built-in extensions that keep their source
 * takes more than one.
 */

import { describe, expect, test } from 'vitest';
import { CborByteString } from '../ast/CborByteString';
import type { CborItem } from '../ast/CborItem';
import type { CborExtension } from '../extensions/types';
import type { ToCDNOptions } from '../types';
import { adjustAppSeqIndicator } from './index';
import { parseCDN } from './parser';
import { renderAppLiteral } from './serializing/appSeqSource';
import { resolveEiSuffix } from './serializing/indicators';

class TestItem extends CborByteString {
  override _toCDN(options: ToCDNOptions | undefined, depth: number): string {
    return (
      renderAppLiteral(
        this,
        options,
        undefined,
        () => resolveEiSuffix(options, this.encodingWidth, () => 'i'),
        () => "x'other'"
      ) ?? super._toCDN(options, depth)
    );
  }
}

const x: CborExtension = {
  appStringPrefixes: ['x'],
  preserveAppSeqSource: 'optional',
  parseAppSequence: () => new TestItem(Uint8Array.of(1)),
};

const read = (text: string, extension = x): CborItem =>
  parseCDN(text, { extensions: [extension], preserveComments: true });

const write = (text: string, options: ToCDNOptions): string =>
  read(text).toCDN({ preserveAppPrefix: true, ...options });

describe("encodingIndicators: 'never'", () => {
  test.each([
    ["x<<'foo'_1>>_1", "x<<'foo'>>"],
    ["x<<'foo'_1, -44_1>>_1", "x<<'foo', -44>>"],
    ["x<<'foo', -44_1>>", "x<<'foo', -44>>"],
    ["x<<'foo'_1, -44>>", "x<<'foo', -44>>"],
    ["x<<'foo'_1 -44_1 ,>>", "x<<'foo' -44 ,>>"],
    ['x<<1_0, 2_i, 3_1, "_1"_2, 1.5_3>>', 'x<<1, 2, 3, "_1", 1.5>>'],
    ['x<<"a_1", `b_1`>>', 'x<<"a_1", `b_1`>>'],
    ['x<<>>_1', 'x<<>>'],
  ])('%s', (text, expected) => {
    expect(write(text, { encodingIndicators: 'never' })).toBe(expected);
    expect(write(text, {})).toBe(text);
  });

  const commented = "x<< /a/ 'foo'_1 /b/, /c/ -44_1 /d/ >>_1";
  test.each<[ToCDNOptions, string]>([
    [{}, "x<< /a/ 'foo' /b/, /c/ -44 /d/ >>"],
    [
      { comments: 'c-style', indent: 2 },
      "x<< /*a*/ 'foo' /*b*/, /*c*/ -44 /*d*/ >>",
    ],
    [{ comments: 'strip' }, "x<<  'foo' ,  -44  >>"],
  ])('with comments: %o', (options, expected) => {
    expect(write(commented, { encodingIndicators: 'never', ...options })).toBe(
      expected
    );
  });

  test('a comment that separates two items leaves a space', () => {
    expect(
      write('x<<1_1/a/2_1/b/3>>', {
        encodingIndicators: 'never',
        comments: 'strip',
      })
    ).toBe('x<<1 2 3>>');
  });

  test('within a tag that keeps its source', () => {
    const text = "54([x<<'foo'_1, -44_1>>_0])";
    const options = { preserveAppPrefix: true } as const;
    const node = read(text);
    expect(node.toCDN({ ...options, encodingIndicators: 'never' })).toBe(
      "54([x<<'foo', -44>>])"
    );
    expect(node.toCDN({ ...options, encodingIndicators: 'always' })).toBe(
      "54_0([_i x<<'foo'_1, -44_1>>_0])"
    );
  });
});

describe('a literal whose notation is not to be kept', () => {
  test.each<[string, ToCDNOptions]>([
    ["x<<b64'AQI', -44>>", { preserveByteString: false }],
    ["x<<-44, b64'AQI'>>", { preserveByteString: false }],
    ['x<<1, "a">>', { preserveTextString: false }],
    ['x<<1, [`a`]>>', { preserveRawString: false }],
    ["x<<'a' + 'b', 1>>", { preserveConcatenation: false }],
  ])('%s, %o', (text, options) => {
    expect(write(text, options)).toBe("x'other'");
    expect(write(text, {})).toBe(text);
  });

  test('others do not matter', () => {
    const text = "x<<b64'AQI', -44>>";
    expect(
      write(text, { preserveTextString: false, preserveRawString: false })
    ).toBe(text);
  });
});

test('an item that an extension returns again has the places of the last text', () => {
  const first: CborExtension = {
    appStringPrefixes: ['y'],
    preserveAppSeqSource: 'optional',
    parseAppSequence: (_prefix, items) => items[0]!,
  };
  const node = parseCDN('y<< x<<1>>_1, -44_1 >>', {
    extensions: [x, first],
  });
  expect(
    node.toCDN({ preserveAppPrefix: true, encodingIndicators: 'never' })
  ).toBe('y<< x<<1>>, -44 >>');
});

test('a great number of items', () => {
  const text = (item: string) => `x<<${`${item},`.repeat(200_000)}>>`;
  expect(write(text('1_0'), { encodingIndicators: 'never' })).toBe(text('1'));
});

test('adjustAppSeqIndicator() takes the end of one item, or of several', () => {
  const never = { encodingIndicators: 'never' } as const;
  const adjust = (ends: number | readonly number[] | undefined) =>
    adjustAppSeqIndicator('x<<1_1,2_1>>_1', '', never, ends, undefined);
  expect(adjust(undefined)).toBe('x<<1_1,2_1>>');
  expect(adjust(6)).toBe('x<<1,2_1>>');
  expect(adjust([6, 10])).toBe('x<<1,2>>');
});
