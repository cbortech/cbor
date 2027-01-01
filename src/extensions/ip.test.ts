import { describe, test, expect } from 'vitest';
import { CBOR } from '../cbor';
import { decodeCBOR } from '../cbor/decoder';
import { fromJS } from '../js/fromJS';
import { CborIpExt, CborIpPrefixExt, CborTaggedIpExt } from './ip';
import { CborByteString } from '../ast/CborByteString';
import { CborTag } from '../ast/CborTag';
import { CborArray } from '../ast/CborArray';
import { CborUint } from '../ast/CborUint';

// ─── ip'…' — bare byte string ─────────────────────────────────────────────────

describe("ip — ip'…' (lowercase, untagged)", () => {
  test("ip'192.0.2.42' → CborIpExt, 4 bytes, h'c000022a'", () => {
    const v = CBOR.fromCDN("ip'192.0.2.42'");
    expect(v).toBeInstanceOf(CborIpExt);
    expect((v as CborIpExt).value).toEqual(
      new Uint8Array([0xc0, 0x00, 0x02, 0x2a])
    );
    expect(v.toCDN()).toBe("ip'192.0.2.42'");
  });

  test("ip'0.0.0.0' → 4 zero bytes", () => {
    const v = CBOR.fromCDN("ip'0.0.0.0'");
    expect((v as CborIpExt).value).toEqual(new Uint8Array(4));
    expect(v.toCDN()).toBe("ip'0.0.0.0'");
  });

  test("ip'255.255.255.255' → 4 bytes 0xff", () => {
    const v = CBOR.fromCDN("ip'255.255.255.255'");
    expect((v as CborIpExt).value).toEqual(
      new Uint8Array([0xff, 0xff, 0xff, 0xff])
    );
    expect(v.toCDN()).toBe("ip'255.255.255.255'");
  });

  test("ip'::1' → CborIpExt, 16 bytes (loopback)", () => {
    const v = CBOR.fromCDN("ip'::1'");
    expect(v).toBeInstanceOf(CborIpExt);
    const expected = new Uint8Array(16);
    expected[15] = 1;
    expect((v as CborIpExt).value).toEqual(expected);
    expect(v.toCDN()).toBe("ip'::1'");
  });

  test("ip'2001:db8::42' → 16 bytes", () => {
    const v = CBOR.fromCDN("ip'2001:db8::42'");
    expect(v).toBeInstanceOf(CborIpExt);
    const expected = new Uint8Array([
      0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x42,
    ]);
    expect((v as CborIpExt).value).toEqual(expected);
    expect(v.toCDN()).toBe("ip'2001:db8::42'");
  });

  test("ip'::' → 16 zero bytes", () => {
    const v = CBOR.fromCDN("ip'::'");
    expect((v as CborIpExt).value).toEqual(new Uint8Array(16));
    expect(v.toCDN()).toBe("ip'::'");
  });

  test("ip'fe80::1' → toCDN round-trips", () => {
    const v = CBOR.fromCDN("ip'fe80::1'");
    expect(v.toCDN()).toBe("ip'fe80::1'");
  });

  test("ip'::ffff:192.0.2.1' → IPv4-mapped, toCDN preserves dotted notation", () => {
    const v = CBOR.fromCDN("ip'::ffff:192.0.2.1'");
    expect(v).toBeInstanceOf(CborIpExt);
    const expected = new Uint8Array([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xc0, 0x00, 0x02, 0x01,
    ]);
    expect((v as CborIpExt).value).toEqual(expected);
    expect(v.toCDN()).toBe("ip'::ffff:192.0.2.1'");
  });

  test("ip'::ffff:0:0' → IPv4-mapped, formats as dotted '::ffff:0.0.0.0'", () => {
    const v = CBOR.fromCDN("ip'::ffff:0:0'");
    expect(v.toCDN()).toBe("ip'::ffff:0.0.0.0'");
  });

  test("ip'::1' (loopback) is NOT formatted with IPv4 suffix", () => {
    const v = CBOR.fromCDN("ip'::1'");
    expect(v.toCDN()).toBe("ip'::1'");
  });

  test("ip'192.0.2.0/24' → CborIpPrefixExt (bare [24, h'c00002'])", () => {
    const v = CBOR.fromCDN("ip'192.0.2.0/24'");
    expect(v).toBeInstanceOf(CborIpPrefixExt);
    expect(v).not.toBeInstanceOf(CborTag);
    expect(v.toCDN()).toBe("ip'192.0.2.0/24'");
  });

  test("ip'2001:db8::/32' → CborIpPrefixExt (bare [32, h'20010db8'])", () => {
    const v = CBOR.fromCDN("ip'2001:db8::/32'");
    expect(v).toBeInstanceOf(CborIpPrefixExt);
    expect(v).not.toBeInstanceOf(CborTag);
    expect(v.toCDN()).toBe("ip'2001:db8::/32'");
  });

  test("ip'192.0.2.0/24' toCBOR() produces bare array (no tag)", () => {
    const v = CBOR.fromCDN("ip'192.0.2.0/24'");
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborArray);
    expect(decoded).not.toBeInstanceOf(CborTag);
    expect((decoded as CborArray).items[0]).toBeInstanceOf(CborUint);
    expect((decoded as CborArray).items[1]).toBeInstanceOf(CborByteString);
  });

  test("ip'0.0.0.0/0' → bare [0, h'']", () => {
    const v = CBOR.fromCDN("ip'0.0.0.0/0'");
    expect(v).toBeInstanceOf(CborIpPrefixExt);
    expect(v.toCDN()).toBe("ip'0.0.0.0/0'");
  });

  test("ip'…/prefix' falls back to plain array notation", () => {
    const v = CBOR.fromCDN("ip'192.0.2.0/24'");
    expect(v.toCDN({ appPrefix: false })).toBe("[24,h'c00002']");
  });

  test("ip'...' toCBOR() produces bare byte string (no tag)", () => {
    const v = CBOR.fromCDN("ip'192.0.2.42'");
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborByteString);
    expect(decoded).not.toBeInstanceOf(CborTag);
  });
});

// ─── ip<<…>> — app-sequence form ──────────────────────────────────────────────

describe('ip — ip<<…>> / IP<<…>> (app-sequence form)', () => {
  test("ip<<'192.0.2.42'>> → same as ip'192.0.2.42' (byte-string item)", () => {
    const v = CBOR.fromCDN("ip<<'192.0.2.42'>>");
    expect(v).toBeInstanceOf(CborIpExt);
    expect((v as CborIpExt).value).toEqual(
      new Uint8Array([0xc0, 0x00, 0x02, 0x2a])
    );
  });

  test('ip<<"192.0.2.42">> → same as ip\'192.0.2.42\' (text-string item)', () => {
    const v = CBOR.fromCDN('ip<<"192.0.2.42">>');
    expect(v).toBeInstanceOf(CborIpExt);
    expect((v as CborIpExt).value).toEqual(
      new Uint8Array([0xc0, 0x00, 0x02, 0x2a])
    );
  });

  test("IP<<'192.0.2.42'>> → same as IP'192.0.2.42'", () => {
    const v = CBOR.fromCDN("IP<<'192.0.2.42'>>");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect((v as CborTaggedIpExt).tag).toBe(52n);
    expect(v.toCDN()).toBe("IP'192.0.2.42'");
  });

  test("IP<<'2001:db8::42'>> → same as IP'2001:db8::42'", () => {
    const v = CBOR.fromCDN("IP<<'2001:db8::42'>>");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect((v as CborTaggedIpExt).tag).toBe(54n);
  });
});

describe('ip — preserveAppPrefix', () => {
  // By design, ip/IP regenerate their notation from the resolved address on
  // every format() call — so <<...>> normally collapses to '...' even
  // though both spell the same address. preserveAppPrefix keeps the
  // original bracketed spelling instead, without changing the parsed
  // node's class (CborIpExt / CborIpPrefixExt / CborTaggedIpExt).

  test("ip<<'...'>> keeps its bracketed notation when requested", () => {
    expect(CBOR.format("ip<<'192.0.2.42'>>", { preserveAppPrefix: true })).toBe(
      "ip<<'192.0.2.42'>>"
    );
    // Default output normalises to the ip'...' form.
    expect(CBOR.format("ip<<'192.0.2.42'>>")).toBe("ip'192.0.2.42'");
  });

  test("IP<<'...'>> (tagged) keeps its bracketed notation when requested", () => {
    expect(CBOR.format("IP<<'192.0.2.42'>>", { preserveAppPrefix: true })).toBe(
      "IP<<'192.0.2.42'>>"
    );
  });

  test("ip<<'.../prefix'>> (CIDR, untagged) keeps its bracketed notation", () => {
    expect(
      CBOR.format("ip<<'2001:db8::/32'>>", { preserveAppPrefix: true })
    ).toBe("ip<<'2001:db8::/32'>>");
  });

  test("IP<<'.../prefix'>> (CIDR, tagged) keeps its bracketed notation", () => {
    expect(
      CBOR.format("IP<<'2001:db8::/32'>>", { preserveAppPrefix: true })
    ).toBe("IP<<'2001:db8::/32'>>");
  });

  test('appPrefix:false still wins over preserveAppPrefix', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'>>", {
        preserveAppPrefix: true,
        appPrefix: false,
      })
    ).toBe("52(h'c000022a')");
  });

  test('keeps a non-canonical ip/IP app-string spelling too, not just <<...>>', () => {
    // A leading zero and full (non-compressed) form are both valid IPv6
    // spellings of the same address that formatAddress() would normally
    // regenerate as the compressed canonical form.
    expect(CBOR.format("ip'2001:0db8::1'", { preserveAppPrefix: true })).toBe(
      "ip'2001:0db8::1'"
    );
    expect(CBOR.format("ip'2001:0db8::1'")).toBe("ip'2001:db8::1'");
  });

  test('keeps prefix`...` (backtick app-rstring) notation when requested', () => {
    expect(CBOR.format('ip`192.0.2.42`', { preserveAppPrefix: true })).toBe(
      'ip`192.0.2.42`'
    );
    expect(CBOR.format('IP`192.0.2.42`', { preserveAppPrefix: true })).toBe(
      'IP`192.0.2.42`'
    );
    // Default output normalises to the single-quoted form.
    expect(CBOR.format('ip`192.0.2.42`')).toBe("ip'192.0.2.42'");
  });

  test('backtick node keeps its dedicated class/identity', () => {
    const n = CBOR.fromCDN('ip`192.0.2.42`');
    expect(n).toBeInstanceOf(CborIpExt);
  });

  test('keeps raw tag notation (52(...)) instead of upgrading to IP notation', () => {
    expect(CBOR.format("52(h'c000022a')", { preserveAppPrefix: true })).toBe(
      "52(h'c000022a')"
    );
    // Default output normalises to the regenerated IP'...' form.
    expect(CBOR.format("52(h'c000022a')")).toBe("IP'192.0.2.42'");
  });

  test('appPrefix:false still wins over preserveAppPrefix for raw tag notation', () => {
    expect(
      CBOR.format("52(h'c000022a')", {
        preserveAppPrefix: true,
        appPrefix: false,
      })
    ).toBe("52(h'c000022a')");
  });

  test('raw tag notation node keeps its dedicated class/identity', () => {
    const n = CBOR.fromCDN("52(h'c000022a')");
    expect(n).toBeInstanceOf(CborTaggedIpExt);
  });

  test('encodingIndicators applies to both items in raw tag notation', () => {
    expect(
      CBOR.format("52_1(h'c000022a'_2)", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("52(h'c000022a')");
    expect(
      CBOR.format("52(h'c000022a')", {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("52_0(h'c000022a'_i)");
  });

  test('encodingIndicators edits raw-tag source without changing unrelated spelling/layout', () => {
    expect(
      CBOR.format("0x34_1( b64'wAACKg=='_1 )", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("0x34( b64'wAACKg==' )");
    expect(
      CBOR.format("0x34( b64'wAACKg==' )", {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("0x34_0( b64'wAACKg=='_i )");
  });

  test('encodingIndicators edits every nested item in raw CIDR tag source', () => {
    expect(
      CBOR.format("0x34_1([_1 24_1, h'c00002'_1])", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("0x34([ 24, h'c00002'])");
    expect(
      CBOR.format("0x34([24,h'c00002'])", {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("0x34_0([_i 24_0,h'c00002'_i])");
  });

  test('encodingIndicators: always adds a missing indicator to <<...>> notation', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'>>", {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("IP<<'192.0.2.42'>>_0");
  });

  test('encodingIndicators: never also strips an inner (item-level) indicator', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'_1>>_1", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("IP<<'192.0.2.42'>>");
  });

  test('encodingIndicators: never strips an inner indicator across whitespace/comma before >>', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'_1, >>_1", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("IP<<'192.0.2.42', >>");
  });

  test('encodingIndicators: never strips an inner indicator across a comment before >>', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'_1 # x\n>>_1", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
        indent: 2,
      })
    ).toBe("IP<<'192.0.2.42' # x\n>>");
  });

  test('comment style options preserve notation and normalise comments', () => {
    expect(
      CBOR.format("IP<<'192.0.2.42'>>", {
        preserveAppPrefix: true,
        preserveComments: 'c-style',
        indent: 2,
      })
    ).toBe("IP<<'192.0.2.42'>>");
    expect(
      CBOR.format("IP<</note/ '192.0.2.42'>>", {
        preserveAppPrefix: true,
        preserveComments: 'c-style',
        indent: 2,
      })
    ).toBe("IP<</*note*/ '192.0.2.42'>>");
  });

  test('untagged ip<<...>> keeps its bracketed notation under always/never too', () => {
    expect(
      CBOR.format("ip<<'192.0.2.42'>>", {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe("ip<<'192.0.2.42'>>");
    expect(
      CBOR.format("ip<<'192.0.2.42'>>", {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("ip<<'192.0.2.42'>>_i");
  });

  test('explicit byte-string/concatenation overrides apply inside <<...>>', () => {
    expect(
      CBOR.format("IP<<b64'MTkyLjAuMi40Mg=='>>", {
        preserveAll: true,
        preserveByteString: false,
      })
    ).toBe("IP'192.0.2.42'");
    expect(
      CBOR.format("IP<<h'3139322e' + h'302e322e3432'>>", {
        preserveAll: true,
        preserveConcatenation: false,
        indent: 2,
      })
    ).toBe("IP'192.0.2.42'");
  });

  test('an unrelated explicit text-string override keeps byte-string <<...>> source', () => {
    expect(
      CBOR.format("IP<<b64'MTkyLjAuMi40Mg=='>>", {
        preserveAll: true,
        preserveTextString: false,
      })
    ).toBe("IP<<b64'MTkyLjAuMi40Mg=='>>");
  });

  test('preserveConcatenation: false overrides verbatim raw tag notation', () => {
    expect(
      CBOR.format("52(h'c000' + h'022a')", {
        preserveAll: true,
        preserveConcatenation: false,
      })
    ).toBe("52(h'c000022a')");
  });

  test('preserveByteString: false overrides verbatim raw tag notation', () => {
    // Verbatim raw-tag text is itself byte-string-literal spelling for ip's
    // untagged content, so it must not be used when that's explicitly off.
    expect(
      CBOR.format("52(h'c000022a')", {
        preserveAppPrefix: true,
        preserveByteString: false,
        bstrEncoding: 'base64',
      })
    ).toBe("52(b64'wAACKg')");
  });

  test('preserveComments: false overrides verbatim raw tag notation', () => {
    expect(
      CBOR.format("52(/note/ h'c000022a')", {
        preserveAll: true,
        preserveComments: false,
        indent: 2,
      })
    ).toBe("52( h'c000022a')");
    expect(
      CBOR.format("52(/note/ h'c000022a')", { preserveAppPrefix: true })
    ).toBe("52(/note/ h'c000022a')");
  });

  test('preserveComments: c-style/cdn-style override verbatim, normalising the marker', () => {
    expect(
      CBOR.format("52(/note/ h'c000022a')", {
        preserveAll: true,
        preserveComments: 'c-style',
        indent: 2,
      })
    ).toBe("52(/*note*/ h'c000022a')");
    expect(
      CBOR.format("52(/note/ h'c000022a')", {
        preserveAll: true,
        preserveComments: 'cdn-style',
        indent: 2,
      })
    ).toBe("52(/note/ h'c000022a')");
    expect(
      CBOR.format("0x34(b64'wAACKg==')", {
        preserveAppPrefix: true,
        preserveComments: 'c-style',
        indent: 2,
      })
    ).toBe("0x34(b64'wAACKg==')");
  });

  test('parsed node keeps its dedicated class/identity, unlike CborAppSeqResult wrapping', () => {
    const n = CBOR.fromCDN("ip<<'192.0.2.42'>>");
    expect(n).toBeInstanceOf(CborIpExt);
    const t = CBOR.fromCDN("IP<<'192.0.2.42'>>");
    expect(t).toBeInstanceOf(CborTaggedIpExt);
  });

  test('preserveComments: false replaces a comment with a space when removing it would fuse adjacent tokens', () => {
    const formatted = CBOR.format("52([24/x/h'c00002'])", {
      preserveAll: true,
      preserveComments: false,
      indent: 2,
    });
    expect(formatted).toBe("52([24 h'c00002'])");
    expect(() => CBOR.fromCDN(formatted)).not.toThrow();
  });

  test('preserveComments: false inserts a separator even when the following token is not word-like', () => {
    // '\'' isn't a "word" character, but 24'abc' is still two array items
    // flush against each other with nothing separating them — the parser
    // rejects that regardless of what the adjacent tokens are.
    const formatted = CBOR.format("52([24/x/'abc'])", {
      preserveAll: true,
      preserveComments: false,
      indent: 2,
    });
    expect(formatted).toBe("52([24 'abc'])");
    expect(() => CBOR.fromCDN(formatted)).not.toThrow();
  });

  test('a comment removal overlapping an inserted encoding indicator still produces valid CDN', () => {
    // The comment sits in the exact gap where the array's own missing
    // encoding indicator gets inserted; both edits land at the same source
    // position and must not fuse into one identifier.
    const formatted = CBOR.format("52([/x/24,h'c00002'])", {
      preserveAll: true,
      preserveComments: false,
      encodingIndicators: 'always',
      indent: 2,
    });
    expect(formatted).toBe("52_0([_i 24_0,h'c00002'_i])");
    expect(() => CBOR.fromCDN(formatted)).not.toThrow();
  });

  test('preserveTextString: false / preserveRawString: false override verbatim raw tag notation', () => {
    expect(
      CBOR.format('52(["\\u0078"])', {
        preserveAll: true,
        preserveTextString: false,
      })
    ).toBe('52(["x"])');
    expect(
      CBOR.format('52([`x`])', {
        preserveAll: true,
        preserveRawString: false,
      })
    ).toBe('52(["x"])');
    // Unset, both keep the verbatim source.
    expect(CBOR.format('52(["\\u0078"])', { preserveAppPrefix: true })).toBe(
      '52(["\\u0078"])'
    );
    expect(CBOR.format('52([`x`])', { preserveAppPrefix: true })).toBe(
      '52([`x`])'
    );
  });

  test('source features are detected through an indefinite-length byte string nested in raw tag content', () => {
    expect(
      CBOR.format("52([(_ b64'YQ==', b64'Yg==')])", {
        preserveAll: true,
        preserveByteString: false,
      })
    ).toBe("52([(_ 'a','b')])");
    expect(
      CBOR.format("52([(_ b64'YQ==', b64'Yg==')])", {
        preserveAppPrefix: true,
      })
    ).toBe("52([(_ b64'YQ==', b64'Yg==')])");
  });

  test("a nested extension's own source features are combined with its structural content", () => {
    // DT<<b64'...'>> resolves to a plain epoch number, so there is nothing
    // byte-string-like in its *structural* content — the byte-string
    // literal only shows up in the DT node's own appSeqSourceFeatures, from
    // when it was itself parsed as an app-sequence.
    expect(
      CBOR.format("52([DT<<b64'MTk2OS0wNy0yMVQwMjo1NjoxNlo='>>])", {
        preserveAll: true,
        preserveByteString: false,
      })
    ).toBe("52([DT'1969-07-21T02:56:16Z'])");
    expect(
      CBOR.format("52([DT<<b64'MTk2OS0wNy0yMVQwMjo1NjoxNlo='>>])", {
        preserveAppPrefix: true,
      })
    ).toBe("52([DT<<b64'MTk2OS0wNy0yMVQwMjo1NjoxNlo='>>])");
  });

  test('a nested map inside raw tag content is scanned for source features', () => {
    // ip accepts an arbitrary CborArray as tag content, so a map nested in
    // it can itself contain a concatenation that an explicit
    // preserveConcatenation: false must still veto.
    expect(
      CBOR.format("52([{0: h'61' + h'62'}])", {
        preserveAll: true,
        preserveConcatenation: false,
      })
    ).toBe("52([{0:'ab'}])");
    expect(
      CBOR.format("52([{0: h'61' + h'62'}])", { preserveAppPrefix: true })
    ).toBe("52([{0: h'61' + h'62'}])");
  });

  test('encodingIndicators falls back to structural output for an unsupported node type nested in raw tag content', () => {
    expect(
      CBOR.format('52(["x"_1])', {
        preserveAppPrefix: true,
        encodingIndicators: 'never',
      })
    ).toBe('52(["x"])');
    expect(
      CBOR.format('52(["x"])', {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe('52_0([_i "x"_i])');
    // A map, of which the parser doesn't note where the indicators are
    const map = "52([24_1, {1_1: h'00'}])";
    expect(
      CBOR.format(map, { preserveAppPrefix: true, encodingIndicators: 'never' })
    ).toBe("52([24,{1:h'00'}])");
    expect(
      CBOR.format(map, {
        preserveAppPrefix: true,
        encodingIndicators: 'always',
      })
    ).toBe("52_0([_i 24_1,{_i 1_1:h'00'_i}])");
  });
});

// ─── IP'…' — tagged ───────────────────────────────────────────────────────────

describe("ip — IP'…' (uppercase, tagged)", () => {
  test("IP'192.0.2.42' → CborTaggedIpExt, tag 52", () => {
    const v = CBOR.fromCDN("IP'192.0.2.42'");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect((v as CborTaggedIpExt).tag).toBe(52n);
    expect(v.toCDN()).toBe("IP'192.0.2.42'");
  });

  test("IP'2001:db8::42' → CborTaggedIpExt, tag 54", () => {
    const v = CBOR.fromCDN("IP'2001:db8::42'");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect((v as CborTaggedIpExt).tag).toBe(54n);
    expect(v.toCDN()).toBe("IP'2001:db8::42'");
  });

  test("IP'192.0.2.42' toCBOR() → tag(52, h'c000022a')", () => {
    const v = CBOR.fromCDN("IP'192.0.2.42'");
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborTag);
    expect((decoded as CborTag).tag).toBe(52n);
    expect(((decoded as CborTag).content as CborByteString).value).toEqual(
      new Uint8Array([0xc0, 0x00, 0x02, 0x2a])
    );
  });

  test("IP'2001:db8::42' toCBOR() → tag(54, h'...')", () => {
    const v = CBOR.fromCDN("IP'2001:db8::42'");
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborTag);
    expect((decoded as CborTag).tag).toBe(54n);
    const bytes = ((decoded as CborTag).content as CborByteString).value;
    expect(bytes).toEqual(
      new Uint8Array([
        0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x42,
      ])
    );
  });
});

// ─── IP'…/prefix' — CIDR ─────────────────────────────────────────────────────

describe("ip — IP'…/prefix' (CIDR)", () => {
  test("IP'192.0.2.0/24' → tag(52, [24, h'c00002'])", () => {
    const v = CBOR.fromCDN("IP'192.0.2.0/24'");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect((v as CborTaggedIpExt).tag).toBe(52n);
    expect(v.toCDN()).toBe("IP'192.0.2.0/24'");

    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborTag);
    expect((decoded as CborTag).tag).toBe(52n);
    const arr = (decoded as CborTag).content as CborArray;
    expect((arr.items[0] as CborUint).value).toBe(24n);
    expect((arr.items[1] as CborByteString).value).toEqual(
      new Uint8Array([0xc0, 0x00, 0x02])
    );
  });

  test("IP'2001:db8::/32' → tag(54, [32, h'20010db8'])", () => {
    const v = CBOR.fromCDN("IP'2001:db8::/32'");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect(v.toCDN()).toBe("IP'2001:db8::/32'");

    const decoded = decodeCBOR(v.toCBOR());
    const arr = (decoded as CborTag).content as CborArray;
    expect((arr.items[0] as CborUint).value).toBe(32n);
    expect((arr.items[1] as CborByteString).value).toEqual(
      new Uint8Array([0x20, 0x01, 0x0d, 0xb8])
    );
  });

  test("IP'2001:db8::/64' → tag(54, [64, h'20010db8']) — trailing zeros stripped", () => {
    // RFC 9164 §2.3: after truncation to 8 bytes, trailing zero bytes are removed.
    // 2001:db8::  truncated to 64 bits = 20 01 0d b8 00 00 00 00 → strip → 20 01 0d b8
    const v = CBOR.fromCDN("IP'2001:db8::/64'");
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect(v.toCDN()).toBe("IP'2001:db8::/64'");

    const decoded = decodeCBOR(v.toCBOR());
    const arr = (decoded as CborTag).content as CborArray;
    expect((arr.items[0] as CborUint).value).toBe(64n);
    expect((arr.items[1] as CborByteString).value).toEqual(
      new Uint8Array([0x20, 0x01, 0x0d, 0xb8])
    );
  });

  test("IP'10.0.0.0/8' → 1 byte truncation", () => {
    const v = CBOR.fromCDN("IP'10.0.0.0/8'");
    expect(v.toCDN()).toBe("IP'10.0.0.0/8'");
    const decoded = decodeCBOR(v.toCBOR());
    const arr = (decoded as CborTag).content as CborArray;
    expect((arr.items[1] as CborByteString).value).toEqual(
      new Uint8Array([0x0a])
    );
  });

  test("IP'0.0.0.0/0' → 0 bytes, prefix 0", () => {
    const v = CBOR.fromCDN("IP'0.0.0.0/0'");
    expect(v.toCDN()).toBe("IP'0.0.0.0/0'");
    const decoded = decodeCBOR(v.toCBOR());
    const arr = (decoded as CborTag).content as CborArray;
    expect((arr.items[0] as CborUint).value).toBe(0n);
    expect((arr.items[1] as CborByteString).value).toEqual(new Uint8Array(0));
  });

  test("IP'192.168.0.0/16' → 2-byte truncation", () => {
    const v = CBOR.fromCDN("IP'192.168.0.0/16'");
    expect(v.toCDN()).toBe("IP'192.168.0.0/16'");
  });

  test('prefix length exceeding max throws SyntaxError', () => {
    expect(() => CBOR.fromCDN("IP'192.0.2.0/33'")).toThrow(SyntaxError);
    expect(() => CBOR.fromCDN("IP'2001:db8::/129'")).toThrow(SyntaxError);
  });
});

// ─── fromCBOR with IP_EXT ─────────────────────────────────────────────────────

describe('ip — fromCBOR', () => {
  test('tag(52, 4-byte string) → CborTaggedIpExt, toCDN round-trips', () => {
    const cbor = new CborTag(
      52n,
      new CborByteString(new Uint8Array([192, 0, 2, 42]))
    ).toCBOR();
    const v = decodeCBOR(cbor);
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect(v.toCDN()).toBe("IP'192.0.2.42'");
  });

  test('tag(54, 16-byte string) → CborTaggedIpExt, toCDN round-trips', () => {
    const bytes = new Uint8Array(16);
    bytes[15] = 1;
    const cbor = new CborTag(54n, new CborByteString(bytes)).toCBOR();
    const v = decodeCBOR(cbor);
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect(v.toCDN()).toBe("IP'::1'");
  });

  test("tag(52, [24, h'c00002']) → CborTaggedIpExt (CIDR), toCDN round-trips", () => {
    const cbor = new CborTag(
      52n,
      new CborArray([
        new CborUint(24n),
        new CborByteString(new Uint8Array([0xc0, 0x00, 0x02])),
      ])
    ).toCBOR();
    const v = decodeCBOR(cbor);
    expect(v).toBeInstanceOf(CborTaggedIpExt);
    expect(v.toCDN()).toBe("IP'192.0.2.0/24'");
  });

  test('tag(5, …) is not intercepted by IP_EXT', () => {
    const cbor = new CborTag(5n, new CborUint(42n)).toCBOR();
    const v = decodeCBOR(cbor);
    expect(v).toBeInstanceOf(CborTag);
    expect(v).not.toBeInstanceOf(CborTaggedIpExt);
  });
});

// ─── Round-trip ───────────────────────────────────────────────────────────────

describe('ip — round-trip', () => {
  test("ip'192.0.2.42' EDN → CBOR → fromCBOR → plain CborByteString", () => {
    const v = CBOR.fromCDN("ip'192.0.2.42'");
    const cbor = v.toCBOR();
    const decoded = decodeCBOR(cbor); // bare byte string, no tag
    expect(decoded).toBeInstanceOf(CborByteString);
  });

  test("IP'192.0.2.0/24' EDN → CBOR → fromCBOR → CborTaggedIpExt, toCBOR stable", () => {
    const original = CBOR.fromCDN("IP'192.0.2.0/24'");
    const decoded = decodeCBOR(original.toCBOR());
    expect(decoded).toBeInstanceOf(CborTaggedIpExt);
    expect(original.toCBOR()).toEqual(decoded.toCBOR());
  });

  test("IP'2001:db8::42' EDN → CBOR → fromCBOR → CborTaggedIpExt, toCDN round-trips", () => {
    const original = CBOR.fromCDN("IP'2001:db8::42'");
    const decoded = decodeCBOR(original.toCBOR());
    expect(decoded).toBeInstanceOf(CborTaggedIpExt);
    expect(decoded.toCDN()).toBe("IP'2001:db8::42'");
  });
});

// ─── fromJS round-trip ────────────────────────────────────────────────────────

describe('ip — fromJS round-trip', () => {
  test("IP'192.0.2.42' → toJS → fromJS → toCDN round-trips", () => {
    const original = CBOR.fromCDN("IP'192.0.2.42'");
    const restored = fromJS(original.toJS());
    expect(restored).toBeInstanceOf(CborTaggedIpExt);
    expect(restored.toCDN()).toBe("IP'192.0.2.42'");
  });

  test("IP'2001:db8::42' → toJS → fromJS → toCDN round-trips", () => {
    const original = CBOR.fromCDN("IP'2001:db8::42'");
    const restored = fromJS(original.toJS());
    expect(restored).toBeInstanceOf(CborTaggedIpExt);
    expect(restored.toCDN()).toBe("IP'2001:db8::42'");
  });

  test("IP'192.0.2.0/24' → toJS → fromJS → toCDN round-trips", () => {
    const original = CBOR.fromCDN("IP'192.0.2.0/24'");
    const restored = fromJS(original.toJS());
    expect(restored).toBeInstanceOf(CborTaggedIpExt);
    expect(restored.toCDN()).toBe("IP'192.0.2.0/24'");
  });

  test("IP'2001:db8::/32' → toJS → fromJS → toCDN round-trips", () => {
    const original = CBOR.fromCDN("IP'2001:db8::/32'");
    const restored = fromJS(original.toJS());
    expect(restored).toBeInstanceOf(CborTaggedIpExt);
    expect(restored.toCDN()).toBe("IP'2001:db8::/32'");
  });
});

// ─── appPrefix: false ────────────────────────────────────────────────────────

describe('ip — appPrefix: false', () => {
  test("ip'…' falls back to plain byte string notation", () => {
    const v = CBOR.fromCDN("ip'192.0.2.42'");
    expect(v.toCDN({ appPrefix: false })).toBe("h'c000022a'");
  });

  test("IP'…' falls back to tag notation", () => {
    const v = CBOR.fromCDN("IP'192.0.2.42'");
    expect(v.toCDN({ appPrefix: false })).toBe("52(h'c000022a')");
  });

  test("IP'…/prefix' (CIDR) falls back to tag notation", () => {
    const v = CBOR.fromCDN("IP'192.0.2.0/24'");
    expect(v.toCDN({ appPrefix: false })).toBe("52([24,h'c00002'])");
  });

  test("IP'…' IPv6 falls back to tag notation", () => {
    const v = CBOR.fromCDN("IP'2001:db8::42'");
    expect(v.toCDN({ appPrefix: false })).toBe(
      "54(h'20010db8000000000000000000000042')"
    );
  });
});

describe('ip — generic notation with options from a class', () => {
  // What a class instance inherits is lost in a copy with `{ ...options }`
  class Options {
    get bstrEncoding() {
      return 'base64' as const;
    }
    get encodingIndicators() {
      return 'never' as const;
    }
  }
  class Generic extends Options {
    appPrefix = false;
  }

  test.each([
    ["ip'192.0.2.42'_1", "h'c000022a'"],
    ["ip'192.0.2.0/24'_1", "[24,h'c00002']"],
    ["IP'192.0.2.42'_1", "52(h'c000022a')"],
    ["IP'192.0.2.0/24'_1", "52([24,h'c00002'])"],
  ])('appPrefix: false: %s', (cdn, expected) => {
    expect(CBOR.fromCDN(cdn).toCDN(new Generic())).toBe(expected);
  });

  test('content that is no address', () => {
    const node = CBOR.fromCDN("52_1(h'010203'_1)");
    expect(node).toBeInstanceOf(CborTaggedIpExt);
    expect(node.toCDN(new Options())).toBe("52(b64'AQID')");
  });
});

// ─── IP: non-canonical inner encoding falls back to generic tag notation ──────

function hexBytes(s: string): Uint8Array {
  s = s.replace(/\s+/g, '');
  const result = new Uint8Array(s.length / 2);
  for (let i = 0; i < s.length; i += 2)
    result[i / 2] = parseInt(s.slice(i, i + 2), 16);
  return result;
}

describe('ip — non-canonical inner encoding falls back to generic tag notation', () => {
  // Per §4.1: IP'...'_N encodes only the tag number's width.
  // When the inner byte string has a non-canonical length header, _toCDN() falls back
  // to CborTag._toCDN() so the inner EI is preserved.

  test("tag(52, 4-byte content with 2-byte length header) → 52(h'c000022a'_1)", () => {
    // d8 34 = tag(52, 1-byte number)
    // 59 0004 = byte-string with 2-byte length=4 (non-canonical; canonical is 44)
    // c0 00 02 2a = 192.0.2.42
    const r = decodeCBOR(
      hexBytes('d8 34 59 0004 c0 00 02 2a')
    ) as CborTaggedIpExt;
    expect(r).toBeInstanceOf(CborTaggedIpExt);
    expect(r.toCDN()).toBe("52(h'c000022a'_1)");
  });

  test("tag(54, 16-byte content with 2-byte length header) → 54(h'…'_1)", () => {
    // d8 36 = tag(54, 1-byte number); 59 0010 = 2-byte length=16 (non-canonical)
    const addr = '20010db8000000000000000000000001'; // 2001:db8::1
    const r = decodeCBOR(hexBytes(`d8 36 59 0010 ${addr}`)) as CborTaggedIpExt;
    expect(r).toBeInstanceOf(CborTaggedIpExt);
    expect(r.toCDN()).toBe(`54(h'${addr}'_1)`);
  });

  test("direct construction: tag(52, CborByteString with encodingWidth=1) → 52(h'…'_1)", () => {
    // Verify _toCDN fallback without going through decodeCBOR.
    const inner = new CborByteString(new Uint8Array([192, 0, 2, 42]));
    inner.encodingWidth = 1;
    const tagged = new CborTaggedIpExt(52n, inner);
    expect(tagged.toCDN()).toBe("52(h'c000022a'_1)");
  });
});

// ─── Lossless notation ────────────────────────────────────────────────────────

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('ip — CBOR → CDN → CBOR keeps the content', () => {
  test.each([
    // Byte strings that aren't an address of the tag's family
    ['d834 40', "52('')"],
    ['d834 43c00002', "52(h'c00002')"],
    ['d836 44c000022a', "54(h'c000022a')"],
    ['d834 50' + '00'.repeat(16), `52(h'${'00'.repeat(16)}')`],
    // Prefixes in the truncated form of RFC 9164
    ['d834 82181843c00002', "IP'192.0.2.0/24'"],
    ['d834 82181840', "IP'0.0.0.0/24'"],
    ['d834 82182044c0000201', "IP'192.0.2.1/32'"],
    ['d836 82186343c00002', "IP'c000:200::/99'"],
    // … and not in it: trailing zero bytes, host bits
    ['d834 82181844c0000200', "52([24,h'c0000200'])"],
    ['d834 82181842c000', "52([24,h'c000'])"],
    ['d834 82004100', "52([0,h'00'])"],
    ['d834 82181844c0000201', "52([24,h'c0000201'])"],
    ['d834 820843c00002', "52([8,h'c00002'])"],
    ['d834 820c42c001', "52([12,h'c001'])"],
    ['d836 82181844c0000200', "54([24,h'c0000200'])"],
    // More bytes than an address has
    ['d834 82181845c000020001', "52([24,h'c000020001'])"],
    // Prefix lengths out of range
    ['d834 82182143c00002', "52([33,h'c00002'])"],
    ['d836 82188143c00002', "54([129,h'c00002'])"],
    ['d834 821b002000000000000143c00002', "52([9007199254740993,h'c00002'])"],
    // Encodings IP'…' has no place for
    ['d834 9f181843c00002ff', "52([_ 24,h'c00002'])"],
    ['d834 9802181843c00002', "52([_0 24,h'c00002'])"],
    ['d834 8219001843c00002', "52([24_1,h'c00002'])"],
    ['d834 8218185803c00002', "52([24,h'c00002'_0])"],
    // The tag's own width has one
    ['d90034 82181843c00002', "IP'192.0.2.0/24'_1"],
  ])('%s → %s', (hex, cdn) => {
    const bytes = hexBytes(hex);
    const node = CBOR.fromCBOR(bytes);
    expect(node).toBeInstanceOf(CborTaggedIpExt);
    expect(node.toCDN()).toBe(cdn);
    expect(CBOR.fromCDN(cdn).toCBOR()).toEqual(bytes);
  });

  test('sweep over prefix lengths, byte lengths and byte values', () => {
    let seed = 1;
    const random = (n: number) =>
      Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * n);
    const seen = { literal: 0, generic: 0 };
    for (let i = 0; i < 4000; i++) {
      const isV4 = i % 2 === 0;
      const bytes = Uint8Array.from({ length: random(isV4 ? 6 : 18) }, () =>
        random(3) === 0 ? 0 : (0xff00 >> random(9)) & 0xff
      );
      const content =
        i % 5 === 0
          ? new CborByteString(bytes)
          : new CborArray([
              new CborUint(random(isV4 ? 40 : 140)),
              new CborByteString(bytes),
            ]);
      const cbor = new CborTag(isV4 ? 52 : 54, content).toCBOR();
      const cdn = CBOR.fromCBOR(cbor).toCDN();
      seen[cdn.startsWith('IP') ? 'literal' : 'generic']++;
      expect(toHex(CBOR.fromCDN(cdn).toCBOR()), cdn).toBe(toHex(cbor));
    }
    expect(seen.literal).toBeGreaterThan(300);
    expect(seen.generic).toBeGreaterThan(300);
  });
});

describe('ip — untagged notation keeps the content', () => {
  test("ip'…/prefix'_1 keeps the width of the array", () => {
    for (const cdn of ["ip'192.0.2.0/24'_1", "ip<<'192.0.2.0/24'>>_1"]) {
      const out = CBOR.format(cdn, { preserveAppPrefix: true });
      expect(out).toBe(cdn);
    }
    expect(CBOR.format("ip'192.0.2.0/24'_1")).toBe("ip'192.0.2.0/24'_1");
  });

  test('encodingIndicators applies to a prefix as to an address', () => {
    const format = (cdn: string, encodingIndicators: 'always' | 'never') =>
      CBOR.format(cdn, { encodingIndicators });
    expect(format("ip'192.0.2.0/24'", 'always')).toBe("ip'192.0.2.0/24'_i");
    expect(format("ip'192.0.2.0/24'_1", 'never')).toBe("ip'192.0.2.0/24'");
  });

  test('nodes built from other content use the generic notation', () => {
    const bytes = (...b: number[]) => new Uint8Array(b);
    expect(new CborIpExt(bytes(1, 2, 3)).toCDN()).toBe("h'010203'");
    expect(new CborIpPrefixExt(24, bytes(1, 2, 3, 4), true).toCDN()).toBe(
      "[24,h'01020304']"
    );
    expect(new CborIpPrefixExt(33, bytes(1), true).toCDN()).toBe("[33,h'01']");
    expect(new CborIpPrefixExt(33, bytes(1), false).toCDN()).toBe(
      "ip'100::/33'"
    );
  });
});
