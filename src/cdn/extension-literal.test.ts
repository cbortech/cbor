import { describe, expect, test } from 'vitest';
import {
  CBOR,
  ip,
  dt,
  same,
  type CborExtension,
  type FromCDNOptions,
  type ToCDNOptions,
} from '../index';
import { CborByteString, CborTag, type CborItem } from '../ast/index';
import { bytesToHex, hexToBytes } from '../utils/hex';
import {
  canonicalEncodingWidth,
  renderAppLiteral,
  resolveEiSuffix,
} from './index';

// An extension as somebody else would write it: only with the public API

const isId = (bytes: Uint8Array) => bytes.length === 2;

class IdItem extends CborByteString {
  override _toCDN(options: ToCDNOptions | undefined, depth: number): string {
    return (
      renderAppLiteral(this, options, {
        literal: () =>
          isId(this.value) ? `id'${bytesToHex(this.value)}'` : undefined,
        indicator: () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(BigInt(this.value.length))
          ),
      }) ?? super._toCDN(options, depth)
    );
  }
}

class TaggedIdItem extends CborTag {
  override _toCDN(options: ToCDNOptions | undefined, depth: number): string {
    const bytes = this.content as CborByteString;
    return (
      renderAppLiteral(this, options, {
        literal: () =>
          isId(bytes.value) && bytes.encodingWidth === undefined
            ? `ID'${bytesToHex(bytes.value)}'`
            : undefined,
        indicator: () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(this.tag)
          ),
      }) ?? super._toCDN(options, depth)
    );
  }
}

const build = (prefix: string, bytes: Uint8Array): CborItem =>
  prefix === 'ID'
    ? new TaggedIdItem(1000n, new CborByteString(bytes))
    : new IdItem(bytes);

const id: CborExtension = {
  appStringPrefixes: ['id', 'ID'],
  tagNumbers: [1000n],
  preserveAppSeqSource: 'optional',
  parseAppString: (prefix, content) => build(prefix, hexToBytes(content)),
  parseAppSequence: (prefix, [item]) =>
    build(
      prefix,
      item instanceof CborByteString ? item.value : Uint8Array.of(0, 0)
    ),
  parseTag: (tag, content) => new TaggedIdItem(tag, content),
};

const read = (text: string, options?: FromCDNOptions) =>
  CBOR.fromCDN(text, { extensions: [id, same], silent: true, ...options });

describe('renderAppLiteral() of @cbortech/cbor/cdn', () => {
  const keep = { preserveAppPrefix: true } as const;

  test.each<[string, ToCDNOptions | undefined, string]>([
    // The literal
    ['id`FF01`', undefined, "id'ff01'"],
    ["id<<h'ff01'>>_1", undefined, "id'ff01'_1"],
    ["1000(h'ff01')", undefined, "ID'ff01'"],
    ["id'ff01'_1", { encodingIndicators: 'never' }, "id'ff01'"],
    ["id'ff01'", { encodingIndicators: 'always' }, "id'ff01'_i"],
    ["ID'ff01'", { encodingIndicators: 'always' }, "ID'ff01'_1"],
    // The original text
    ['id`FF01`', keep, 'id`FF01`'],
    ["id<<h'ff 01'>>_1", keep, "id<<h'ff 01'>>_1"],
    ["1000( h'FF01' )", keep, "1000( h'FF01' )"],
    [
      "id<<h'ff01'_2>>_1",
      { ...keep, encodingIndicators: 'never' },
      "id<<h'ff01'>>",
    ],
    [
      "1000(h'ff01')",
      { ...keep, encodingIndicators: 'always' },
      "1000_1(h'ff01'_i)",
    ],
    ["id<<b64'/wE'>>", { ...keep, preserveByteString: false }, "id'ff01'"],
    // The notation of the type
    ["id'ff01'", { appPrefix: false }, "h'ff01'"],
    ["ID'ff01'", { ...keep, appPrefix: false }, "1000(h'ff01')"],
    ["id'ff01ff'", undefined, "h'ff01ff'"],
    ["1000(h'ff01'_1)", undefined, "1000(h'ff01'_1)"],
  ])('%s, %o', (text, options, expected) => {
    expect(read(text).toCDN(options)).toBe(expected);
  });

  test('comments stay where they are', () => {
    const options = { preserveComments: true, indent: 2 } as const;
    const bare = "id<</a/ h'ff01' /b/>>";
    expect(read(bare, options).toCDN(options)).toBe(bare);
    expect(read("1000(/a/ h'ff01')", options).toCDN(options)).toBe(
      "1000(\n  /a/ h'ff01'\n)"
    );
  });

  test('a text that says something else than the node is not written', () => {
    for (const text of ['id`FF01`', "1000(h'FF01')"]) {
      const node = read(text);
      const bytes = node instanceof CborTag ? node.content : node;
      (bytes as CborByteString).value[0] = 0;
      expect(node.toCDN(keep)).not.toMatch(/ff/i);
      expect(read(node.toCDN(keep)).toCBOR()).toEqual(node.toCBOR());
    }
  });

  // Then the library looks for what can be read back, and knows nothing of `id`
  test.each<[string, FromCDNOptions, string]>([
    ["id<<unk'a'_1>>", {}, "id'0000'"],
    ["ID<<unk'a'_1>>", {}, "ID'0000'"],
    ["[id'ff01', unk'a'_1]", { builtinExtensions: false }, "[id'ff01',unk'a']"],
    ["[id'ff01', unk'a'_1]", { builtinExtensions: [dt] }, "[id'ff01',unk'a']"],
  ])('with an ignored indicator: %s, %o', (text, options, expected) => {
    expect(read(text, options).toCDN()).toBe(expected);
    expect(read(text, options).toCDN({ preserveAll: true })).toBe(expected);
  });

  describe('not if no extension reads that form', () => {
    class SequenceItem extends CborByteString {
      override _toCDN(
        options: ToCDNOptions | undefined,
        depth: number
      ): string {
        return (
          renderAppLiteral(this, options, {
            literal: () => `id<<h'${bytesToHex(this.value)}'>>`,
            indicator: () => '',
          }) ?? super._toCDN(options, depth)
        );
      }
    }
    const { parseAppString, parseAppSequence } = id;
    const appStringPrefixes = ['id'];
    const onlyString: CborExtension = { appStringPrefixes, parseAppString };
    const onlySequence: CborExtension = { appStringPrefixes, parseAppSequence };
    const neither: CborExtension = { appStringPrefixes };

    test.each([
      ['no extension', IdItem, undefined, "h'ff01'"],
      ['neither', IdItem, neither, "h'ff01'"],
      ['only parseAppSequence()', IdItem, onlySequence, "h'ff01'"],
      ['only parseAppString()', IdItem, onlyString, "id'ff01'"],
      ['both', IdItem, id, "id'ff01'"],
      ['no extension', SequenceItem, undefined, "h'ff01'"],
      ['neither', SequenceItem, neither, "h'ff01'"],
      ['only parseAppSequence()', SequenceItem, onlySequence, "id<<h'ff01'>>"],
      ['only parseAppString()', SequenceItem, onlyString, "h'ff01'"],
      ['both', SequenceItem, id, "id<<h'ff01'>>"],
    ])('%s, %o', (_name, Item, reader, expected) => {
      const other: CborExtension = {
        appStringPrefixes: ['other'],
        preserveAppSeqSource: 'optional',
        parseAppSequence: () => new Item(Uint8Array.of(255, 1)),
      };
      const extensions = reader ? [other, reader] : [other];
      const node = read("other<<unk'a'_1>>", { extensions });
      expect(node.toCDN()).toBe(expected);
      expect(read(node.toCDN(), { extensions }).toCBOR()).toEqual(
        node.toCBOR()
      );
    });
  });

  test('writes the same as the extensions of the library', () => {
    const texts = [
      "ip'192.0.2.1'",
      "ip<</a/ '192.0.2.1'_1 /b/>>_0",
      'IP`192.0.2.1`_2',
      "52(/a/ h'c0000201')",
      "52_1([24, h'c00002'])",
    ];
    const indicators = ['auto', 'always', 'never'] as const;
    for (const text of texts)
      for (const encodingIndicators of indicators)
        for (const more of [
          {},
          { preserveAppPrefix: true },
          { preserveComments: true, indent: 2 },
          { preserveAppPrefix: true, comments: 'strip' as const },
          { preserveAppPrefix: true, preserveByteString: false },
          { appPrefix: false },
        ]) {
          const options: ToCDNOptions = { encodingIndicators, ...more };
          const node = CBOR.fromCDN(text, {
            extensions: [ip],
            preserveComments: true,
          });
          const expected = node._toCDN(options, 0);
          const plain = node.toCDN({ encodingIndicators: 'never' });
          const width =
            node instanceof CborTag
              ? node.tag
              : BigInt((node as CborByteString).value.length);
          const result = renderAppLiteral(node, options, {
            literal: () => plain,
            indicator: () =>
              resolveEiSuffix(
                options,
                (node as CborByteString).encodingWidth,
                () => canonicalEncodingWidth(width)
              ),
          });
          // Or it is left to the class
          if (result !== undefined) expect(result).toBe(expected);
          else expect(expected).toMatch(/^(h'|52)/);
        }
  });
});
