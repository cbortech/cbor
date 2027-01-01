import { describe, test, expect, vi } from 'vitest';
import { CBOR } from '../cbor';
import { decodeCBOR } from '../cbor/decoder';
import { cri, CborCriExt, CborTaggedCriExt, TAG_CRI } from './cri';
import { CborNint } from '../ast/CborNint';
import { CborUint } from '../ast/CborUint';
import { CborTextString } from '../ast/CborTextString';
import { CborByteString } from '../ast/CborByteString';
import { CborArray } from '../ast/CborArray';
import { CborSimple } from '../ast/CborSimple';
import { CborTag } from '../ast/CborTag';
import type { CborItem } from '../ast/CborItem';

// ─── cri'…' — bare CRI array ──────────────────────────────────────────────────

describe("cri — cri'…' (lowercase, untagged)", () => {
  test("cri'https://example.com/bottarga/shaved' → CborCriExt", () => {
    const v = CBOR.fromCDN("cri'https://example.com/bottarga/shaved'");
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    expect(arr.items[0]).toBeInstanceOf(CborNint);
    expect((arr.items[0] as CborNint).value).toBe(-4n); // https
    expect(arr.items[1]).toBeInstanceOf(CborArray);
    // authority: ["example", "com"]
    const auth = arr.items[1] as CborArray;
    expect(auth.items.map((i) => (i as CborTextString).value)).toEqual([
      'example',
      'com',
    ]);
    // path: ["bottarga", "shaved"]
    const path = arr.items[2] as CborArray;
    expect(path.items.map((i) => (i as CborTextString).value)).toEqual([
      'bottarga',
      'shaved',
    ]);
  });

  test("cri'https://example.com/bottarga/shaved' round-trips via toCDN", () => {
    const uri = 'https://example.com/bottarga/shaved';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test("cri'http://example.com/' — scheme -3, trailing slash kept", () => {
    const v = CBOR.fromCDN("cri'http://example.com/'");
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    expect((arr.items[0] as CborNint).value).toBe(-3n); // http
    const path = arr.items[2] as CborArray;
    // trailing slash → one empty segment
    expect(path.items).toHaveLength(1);
    expect((path.items[0] as CborTextString).value).toBe('');
    expect(v.toCDN()).toBe("cri'http://example.com/'");
  });

  test("cri'https://example.com' — no path → trimmed to 2 items", () => {
    const v = CBOR.fromCDN("cri'https://example.com'");
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    expect(arr.items).toHaveLength(2); // scheme + authority only
    expect(v.toCDN()).toBe("cri'https://example.com'");
  });

  test('coap URI with IPv4 host and port', () => {
    const uri = 'coap://198.51.100.1:61616/.well-known/core';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    expect((arr.items[0] as CborNint).value).toBe(-1n); // coap
    const auth = arr.items[1] as CborArray;
    // host-ip: 4 bytes for 198.51.100.1
    expect(auth.items[0]).toBeInstanceOf(CborByteString);
    expect((auth.items[0] as CborByteString).value).toEqual(
      new Uint8Array([198, 51, 100, 1])
    );
    // port: 61616
    expect(auth.items[1]).toBeInstanceOf(CborUint);
    expect((auth.items[1] as CborUint).value).toBe(61616n);
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('URI with IPv6 host', () => {
    const uri = 'coaps://[2001:db8::1]/path';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    const auth = (v as CborCriExt).items[1] as CborArray;
    expect(auth.items[0]).toBeInstanceOf(CborByteString);
    expect((auth.items[0] as CborByteString).value).toHaveLength(16);
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('URI with port', () => {
    const uri = 'https://example.com:8080/api';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    const auth = (v as CborCriExt).items[1] as CborArray;
    // labels: "example", "com", then port
    expect((auth.items[0] as CborTextString).value).toBe('example');
    expect((auth.items[1] as CborTextString).value).toBe('com');
    expect((auth.items[2] as CborUint).value).toBe(8080n);
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('URI with query string', () => {
    const uri = 'https://example.com/search?q=cbor&lang=en';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    const query = arr.items[3] as CborArray;
    expect(query.items.map((i) => (i as CborTextString).value)).toEqual([
      'q=cbor',
      'lang=en',
    ]);
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('URI with fragment', () => {
    const uri = 'https://example.com/page#section-1';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    // query placeholder [] trimmed, fragment present at index 3
    const frag = arr.items[arr.items.length - 1] as CborTextString;
    expect(frag.value).toBe('section-1');
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('URI with query and fragment', () => {
    const uri = 'https://example.com/path?q=1#top';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    const arr = v as CborCriExt;
    expect(arr.items).toHaveLength(5); // scheme, auth, path, query, fragment
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('unknown scheme stored as text string', () => {
    const uri = 'ftp://ftp.example.com/file.txt';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    expect((v as CborCriExt).items[0]).toBeInstanceOf(CborTextString);
    expect(((v as CborCriExt).items[0] as CborTextString).value).toBe('ftp');
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('did: URI — rootless, no authority (NOAUTH-ROOTLESS = true)', () => {
    const uri = 'did:web:alice:bob';
    const v = CBOR.fromCDN(`cri'${uri}'`);
    expect(v).toBeInstanceOf(CborCriExt);
    const arr = v as CborCriExt;
    // scheme-id -6, true (NOAUTH-ROOTLESS), ["web:alice:bob"]
    expect((arr.items[0] as CborNint).value).toBe(-6n);
    expect(arr.items[1]).toBeInstanceOf(CborSimple);
    expect((arr.items[1] as CborSimple).value).toBe(21); // true
    expect(v.toCDN()).toBe(`cri'${uri}'`);
  });

  test('hostname is lowercased', () => {
    const v = CBOR.fromCDN("cri'https://Example.COM/path'");
    const auth = (v as CborCriExt).items[1] as CborArray;
    expect((auth.items[0] as CborTextString).value).toBe('example');
    expect((auth.items[1] as CborTextString).value).toBe('com');
    // toCDN reflects the normalised form
    expect(v.toCDN()).toBe("cri'https://example.com/path'");
  });

  test('percent-encoded path segment is stored decoded', () => {
    const v = CBOR.fromCDN("cri'https://example.com/a%20b/c'");
    const path = (v as CborCriExt).items[2] as CborArray;
    expect((path.items[0] as CborTextString).value).toBe('a b');
    // re-encoded on toCDN
    expect(v.toCDN()).toBe("cri'https://example.com/a%20b/c'");
  });

  test('appPrefix:false falls back to generic array notation', () => {
    const v = CBOR.fromCDN("cri'https://example.com/path'");
    const edn = v.toCDN({ appPrefix: false });
    expect(edn).not.toContain("cri'");
    expect(edn).toMatch(/^\[/); // plain array
  });

  // ── Issue fixes ────────────────────────────────────────────────────────────

  // Issue 1: empty query "?" must be distinguishable from no query
  test("empty query '?' is preserved and distinct from no query", () => {
    const withQuery = CBOR.fromCDN("cri'https://example.com?'");
    const noQuery = CBOR.fromCDN("cri'https://example.com'");
    // Different CBOR representations
    expect(withQuery.toCBOR()).not.toEqual(noQuery.toCBOR());
    // toCDN round-trips
    expect(withQuery.toCDN()).toBe("cri'https://example.com?'");
    expect(noQuery.toCDN()).toBe("cri'https://example.com'");
  });

  test("empty query ['' ] is at position 3 in the CRI array (§5.1: '?' = [''])", () => {
    const v = CBOR.fromCDN("cri'https://example.com?'") as CborCriExt;
    // items: [scheme, auth, path[], query[""]]
    // Per draft-ietf-core-href §5.1: [] = absent query; [""] = present but empty query
    expect(v.items).toHaveLength(4);
    expect(v.items[2]).toBeInstanceOf(CborArray); // path []
    expect((v.items[2] as CborArray).items).toHaveLength(0);
    expect(v.items[3]).toBeInstanceOf(CborArray); // query [""]
    expect((v.items[3] as CborArray).items).toHaveLength(1);
    expect(((v.items[3] as CborArray).items[0] as CborTextString).value).toBe(
      ''
    );
  });

  test("empty query with path: 'https://example.com/?'", () => {
    const v = CBOR.fromCDN("cri'https://example.com/?'");
    expect(v.toCDN()).toBe("cri'https://example.com/?'");
  });

  test("empty query + fragment: 'https://example.com?#section'", () => {
    const v = CBOR.fromCDN("cri'https://example.com?#section'") as CborCriExt;
    // items: [scheme, auth, path[], query[""], fragment]
    // Per §5.1: [""] = present but empty query
    expect(v.items).toHaveLength(5);
    expect((v.items[3] as CborArray).items).toHaveLength(1); // query [""]
    expect(((v.items[3] as CborArray).items[0] as CborTextString).value).toBe(
      ''
    );
    expect((v.items[4] as CborTextString).value).toBe('section');
    expect(v.toCDN()).toBe("cri'https://example.com?#section'");
  });

  test("no-query + fragment: 'https://example.com#section'", () => {
    const v = CBOR.fromCDN("cri'https://example.com#section'") as CborCriExt;
    // items: [scheme, auth, path[], query[], fragment]
    expect(v.items).toHaveLength(5);
    expect((v.items[3] as CborArray).items).toHaveLength(0); // no query
    expect(v.items[4]).toBeInstanceOf(CborTextString);
    expect(v.toCDN()).toBe("cri'https://example.com#section'");
  });

  // Issue 2: "&" inside a query parameter value must be percent-encoded
  test("literal '&' in query value is stored decoded and re-encoded as %26", () => {
    const v = CBOR.fromCDN(
      "cri'https://example.com/path?a%26b=c'"
    ) as CborCriExt;
    const query = v.items[3] as CborArray;
    // stored as one item with decoded "&"
    expect(query.items).toHaveLength(1);
    expect((query.items[0] as CborTextString).value).toBe('a&b=c');
    // re-encoded as %26 on output
    expect(v.toCDN()).toBe("cri'https://example.com/path?a%26b=c'");
  });

  test("'&' literal in query splits into two parameters", () => {
    const v = CBOR.fromCDN(
      "cri'https://example.com/path?a=1&b=2'"
    ) as CborCriExt;
    const query = v.items[3] as CborArray;
    expect(query.items).toHaveLength(2);
    expect((query.items[0] as CborTextString).value).toBe('a=1');
    expect((query.items[1] as CborTextString).value).toBe('b=2');
    expect(v.toCDN()).toBe("cri'https://example.com/path?a=1&b=2'");
  });

  // Issue 3: ":" in userinfo must not be percent-encoded
  test("':' in userinfo is preserved as-is", () => {
    const v = CBOR.fromCDN("cri'https://user:pass@example.com/'");
    expect(v.toCDN()).toBe("cri'https://user:pass@example.com/'");
  });

  test("userinfo with ':' is stored decoded in the CRI authority", () => {
    const v = CBOR.fromCDN("cri'https://user:pass@example.com/'") as CborCriExt;
    const auth = v.items[1] as CborArray;
    // [false, "user:pass", "example", "com"]
    expect(auth.items[0]).toBeInstanceOf(CborSimple);
    expect((auth.items[0] as CborSimple).value).toBe(20); // false
    expect((auth.items[1] as CborTextString).value).toBe('user:pass');
  });
});

// ─── CRI'…' — tag(99, …) ─────────────────────────────────────────────────────

describe("cri — CRI'…' (uppercase, tag 99)", () => {
  test("CRI'https://example.com/path' → CborTaggedCriExt with tag 99", () => {
    const v = CBOR.fromCDN("CRI'https://example.com/path'");
    expect(v).toBeInstanceOf(CborTaggedCriExt);
    expect((v as CborTaggedCriExt).tag).toBe(TAG_CRI); // 99n
    expect((v as CborTaggedCriExt).content).toBeInstanceOf(CborCriExt);
  });

  test("CRI'…' round-trips via toCDN", () => {
    const uri = 'https://example.com/bottarga/shaved';
    const v = CBOR.fromCDN(`CRI'${uri}'`);
    expect(v.toCDN()).toBe(`CRI'${uri}'`);
  });

  test("CRI'…' encodes to tag(99, […])", () => {
    const v = CBOR.fromCDN("CRI'https://example.com'");
    const cbor = v.toCBOR();
    const decoded = decodeCBOR(cbor);
    // Should decode back to CborTaggedCriExt via parseTag
    expect(decoded).toBeInstanceOf(CborTaggedCriExt);
    expect(decoded.toCDN()).toBe("CRI'https://example.com'");
  });

  test('appPrefix:false falls back to generic tag(99, …) notation', () => {
    const v = CBOR.fromCDN("CRI'https://example.com/path'");
    const edn = v.toCDN({ appPrefix: false });
    expect(edn).toMatch(/^99\(/);
    expect(edn).not.toContain("CRI'");
  });
});

// ─── preserveAppPrefix ───────────────────────────────────────────────────────

describe('cri — preserveAppPrefix', () => {
  // By design, cri/CRI regenerate their notation from the resolved URI on
  // every format() call — so <<...>> normally collapses to '...' even
  // though both spell the same URI. preserveAppPrefix keeps the original
  // bracketed spelling instead, without changing the parsed node's class
  // (CborCriExt / CborTaggedCriExt).

  test("cri<<'...'>> keeps its bracketed notation when requested", () => {
    expect(
      CBOR.format("cri<<'https://example.com/'>>", {
        preserveAppPrefix: true,
      })
    ).toBe("cri<<'https://example.com/'>>");
    // Default output normalises to the cri'...' form.
    expect(CBOR.format("cri<<'https://example.com/'>>")).toBe(
      "cri'https://example.com/'"
    );
  });

  test("CRI<<'...'>> (tagged) keeps its bracketed notation when requested", () => {
    expect(
      CBOR.format("CRI<<'https://example.com/'>>", {
        preserveAppPrefix: true,
      })
    ).toBe("CRI<<'https://example.com/'>>");
  });

  test('appPrefix:false still wins over preserveAppPrefix', () => {
    expect(
      CBOR.format("CRI<<'https://example.com/'>>", {
        preserveAppPrefix: true,
        appPrefix: false,
      })
    ).toMatch(/^99\(/);
  });

  test('keeps a non-canonical cri/CRI app-string spelling too, not just <<...>>', () => {
    // Percent-encoded and literal spellings of the same path segment are
    // both valid, but criItemsToUri() would normally regenerate the
    // percent-decoded canonical form.
    expect(
      CBOR.format("cri'https://example.com/foo%2Fbar'", {
        preserveAppPrefix: true,
      })
    ).toBe("cri'https://example.com/foo%2Fbar'");
    expect(CBOR.format("cri'https://example.com/foo%2Fbar'")).toBe(
      "cri'https://example.com/foo%2Fbar'"
    );
  });

  test('keeps prefix`...` (backtick app-string) notation when requested', () => {
    expect(
      CBOR.format('cri`https://example.com/`', { preserveAppPrefix: true })
    ).toBe('cri`https://example.com/`');
    expect(
      CBOR.format('CRI`https://example.com/`', { preserveAppPrefix: true })
    ).toBe('CRI`https://example.com/`');
    // Default output normalises to the single-quoted form.
    expect(CBOR.format('cri`https://example.com/`')).toBe(
      "cri'https://example.com/'"
    );
  });

  test('backtick node keeps its dedicated class/identity', () => {
    const n = CBOR.fromCDN('cri`https://example.com/`');
    expect(n).toBeInstanceOf(CborCriExt);
  });

  test('keeps raw tag notation (99(...)) instead of upgrading to CRI notation', () => {
    const rawTag = '99([-4,["example","com"],[""]])';
    expect(CBOR.format(rawTag, { preserveAppPrefix: true })).toBe(rawTag);
    // Default output normalises to the regenerated CRI'...' form.
    expect(CBOR.format(rawTag)).toBe("CRI'https://example.com/'");
  });

  test('appPrefix:false still wins over preserveAppPrefix for raw tag notation', () => {
    const rawTag = '99([-4,["example","com"],[""]])';
    expect(
      CBOR.format(rawTag, { preserveAppPrefix: true, appPrefix: false })
    ).toBe(rawTag);
  });

  test('raw tag notation node keeps its dedicated class/identity', () => {
    const n = CBOR.fromCDN('99([-4,["example","com"],[""]])');
    expect(n).toBeInstanceOf(CborTaggedCriExt);
  });

  test('a huge path segment array does not overflow the call stack collecting encoding-indicator edits', () => {
    // Regression: parsing raw tag notation recursively collects
    // content-encoding edits via `edits.push(...itemEdits)`, where
    // `itemEdits` is one whole subtree's worth of edits gathered in a
    // single call — spreading it as call arguments hits the engine's
    // argument-count limit well before 130k path segments.
    const path = Array(130_000).fill('"a"').join(',');
    const source = `99([-4,["example","com"],[${path}]])`;
    expect(() => CBOR.fromCDN(source)).not.toThrow();
  });

  test('preserveNumberFormat: false overrides verbatim raw tag notation', () => {
    // preserveAll turns preserveAppPrefix on but leaves an explicit
    // preserveNumberFormat: false alone; the 'structural' fallback must
    // force appPrefix: false when re-deriving, otherwise CborCriExt's own
    // _toCDN() would switch straight back to cri'...' notation.
    expect(
      CBOR.format('0x63([-0x4,["example","com"],[""]])', {
        preserveAll: true,
        preserveNumberFormat: false,
      })
    ).toBe('99([-4,["example","com"],[""]])');
  });
});

describe('cri — encoding indicators and generic notation', () => {
  test.each([
    ["cri'/a'", "cri'/a'_i"],
    ["CRI'/a'", "CRI'/a'_0"],
    ['99([true,[1]])', '99_0([_i true,[_i 1_i]])'],
  ])('encodingIndicators: always: %s', (cdn, expected) => {
    expect(CBOR.format(cdn, { encodingIndicators: 'always' })).toBe(expected);
  });

  test('encodingIndicators applies to a map in raw tag notation', () => {
    // A map, of which the parser doesn't note where the indicators are
    const format = (encodingIndicators: 'always' | 'never') =>
      CBOR.format('99([0x5_1, {1_1: 2}])', {
        preserveAppPrefix: true,
        encodingIndicators,
      });
    expect(format('never')).toBe('99([5,{1:2}])');
    expect(format('always')).toBe('99_0([_i 5_1,{_i 1_1:2_i}])');
  });

  test.each([
    // The same bytes as without it
    ['i', (node: CborItem) => node],
    [1, (node: CborItem) => new Proxy(node, {})],
    // Not known to have been parsed
    [
      1,
      (node: CborItem) =>
        Object.assign(
          Object.create(Object.getPrototypeOf(node) as object) as CborItem,
          node
        ),
    ],
  ] as const)('width %s set on the array after parsing', (width, wrap) => {
    for (const cdn of ["CRI'/a'", "CRI<<'/a'>>"]) {
      const node = wrap(CBOR.fromCDN(cdn)) as CborTaggedCriExt;
      (node.content as CborArray).encodingWidth = width;
      const text = node.toCDN({ preserveAppPrefix: true });
      expect(text).toBe(`99(cri'/a'_${width})`);
      expect(CBOR.fromCDN(text).toCBOR()).toEqual(node.toCBOR());
    }
  });

  test('width of the array in raw tag notation', () => {
    const cdn = '99([_1 -4, ["a"]])';
    expect(CBOR.format(cdn)).toBe("99(cri'https://a'_1)");
    expect(CBOR.format(cdn, { preserveAppPrefix: true })).toBe(cdn);
  });

  test('raw tag notation keeps app-strings in content that is no CRI', () => {
    expect(
      CBOR.format("99([0x5, dt'1970-01-01T00:00:02Z'])", {
        preserveAppPrefix: true,
        preserveNumberFormat: false,
      })
    ).toBe("99([5,dt'1970-01-01T00:00:02Z'])");
  });

  describe('options from a class', () => {
    // What a class instance inherits is lost in a copy with `{ ...options }`
    class Options {
      get encodingIndicators() {
        return 'never' as const;
      }
    }
    class Generic extends Options {
      appPrefix = false;
    }
    class RawTag extends Options {
      preserveAppPrefix = true;
      preserveNumberFormat = false;
    }

    test.each([
      ["cri'/a'_1", '[true,["a"]]'],
      ["CRI'/a'_1", '99([true,["a"]])'],
    ])('appPrefix: false: %s', (cdn, expected) => {
      expect(CBOR.fromCDN(cdn).toCDN(new Generic())).toBe(expected);
    });

    test('content that is no CRI', () => {
      const node = CBOR.fromCDN('99_1([5_1])');
      expect(node).toBeInstanceOf(CborTaggedCriExt);
      expect(node.toCDN(new Options())).toBe('99([5])');
      expect(node.toCDN(new RawTag())).toBe('99([5])');
    });
  });
});

// ─── CBOR round-trip ──────────────────────────────────────────────────────────

describe('cri — CBOR round-trip', () => {
  test("cri'…' binary round-trip preserves CBOR bytes", () => {
    // Bare cri arrays have no CBOR tag, so the decoder cannot distinguish them
    // from generic arrays. Binary round-trip preserves bytes; EDN re-emission
    // requires the tagged CRI'…' form (see CRI'…' tests below).
    const uris = [
      'https://example.com/path',
      'coap://198.51.100.1:61616/.well-known/core',
      'https://example.com/search?q=test',
      'https://example.com/page#anchor',
      'did:web:alice:bob',
    ];
    for (const uri of uris) {
      const original = CBOR.fromCDN(`cri'${uri}'`);
      const cbor = original.toCBOR();
      const decoded = decodeCBOR(cbor);
      // Decoded back as plain CborArray (no tag to identify it as CRI)
      expect(decoded).toBeInstanceOf(CborArray);
      // CBOR bytes are identical
      expect(decoded.toCBOR()).toEqual(cbor);
    }
  });

  test('tag(99, generic array) parsed as CborTaggedCriExt via parseTag', () => {
    // Manually build tag(99, [-4, ["example", "com"], ["path"]])
    const inner = new CborArray([
      new CborNint(-4n),
      new CborArray([new CborTextString('example'), new CborTextString('com')]),
      new CborArray([new CborTextString('path')]),
    ]);
    const tag = new CborTag(99n, inner);
    const cbor = tag.toCBOR();
    const decoded = decodeCBOR(cbor);
    expect(decoded).toBeInstanceOf(CborTaggedCriExt);
    expect(decoded.toCDN()).toBe("CRI'https://example.com/path'");
  });
});

// ─── parseTag byte-offset propagation ────────────────────────────────────────

describe('cri — parseTag byte-offset propagation', () => {
  test('fromCBOR: CborCriExt inner node carries start/end byte offsets', () => {
    // Bug: parseTag built a new CborCriExt without copying value.start/end,
    // so buildRows() could not split the hex view into separate tag + content rows.
    const v = CBOR.fromCDN("CRI'https://example.com'");
    const cbor = v.toCBOR();
    const decoded = decodeCBOR(cbor) as CborTaggedCriExt;
    expect(decoded).toBeInstanceOf(CborTaggedCriExt);
    expect(decoded.content).toBeInstanceOf(CborCriExt);
    // Tag 99 header is 2 bytes (D8 63); content starts after that.
    expect((decoded.content as CborCriExt).start).toBe(2);
    expect((decoded.content as CborCriExt).end).toBeDefined();
  });
});

// ─── cri<<…>> app-sequence ────────────────────────────────────────────────────

describe('cri — app-sequence cri<<…>>', () => {
  test('cri<<"https://example.com/path">> → same as cri\'…\'', () => {
    const v = CBOR.fromCDN('cri<<"https://example.com/path">>');
    expect(v).toBeInstanceOf(CborCriExt);
    expect(v.toCDN()).toBe("cri'https://example.com/path'");
  });
});

// ─── Relative CRI references ──────────────────────────────────────────────────

describe('cri — relative CRI references', () => {
  // ── Same-document references (discard = 0) ─────────────────────────────────

  test("cri'' — empty same-document reference → [] (canonical per §5.2)", () => {
    const v = CBOR.fromCDN("cri''") as CborCriExt;
    // Per §5.2: [discard=0] with nothing else is canonically sent as []
    expect(v.items).toHaveLength(0);
    expect(v.toCDN()).toBe("cri''");
  });

  test("cri'#section' — fragment-only → [0, null, null, 'section']", () => {
    const v = CBOR.fromCDN("cri'#section'") as CborCriExt;
    expect(v.items).toHaveLength(4);
    expect((v.items[0] as CborUint).value).toBe(0n);
    expect((v.items[1] as CborSimple).value).toBe(22); // path is not set
    expect((v.items[2] as CborSimple).value).toBe(22); // query is not set
    expect((v.items[3] as CborTextString).value).toBe('section');
    expect(v.toCDN()).toBe("cri'#section'");
  });

  test("cri'?q=1' — query-only → [0, null, ['q=1']]", () => {
    const v = CBOR.fromCDN("cri'?q=1'") as CborCriExt;
    expect(v.items).toHaveLength(3);
    expect((v.items[0] as CborUint).value).toBe(0n);
    expect((v.items[1] as CborSimple).value).toBe(22); // path is not set
    const query = v.items[2] as CborArray;
    expect(query.items).toHaveLength(1);
    expect((query.items[0] as CborTextString).value).toBe('q=1');
    expect(v.toCDN()).toBe("cri'?q=1'");
  });

  test("cri'?q=1#top' — query and fragment → [0, null, ['q=1'], 'top']", () => {
    const v = CBOR.fromCDN("cri'?q=1#top'") as CborCriExt;
    expect(v.items).toHaveLength(4);
    expect((v.items[0] as CborUint).value).toBe(0n);
    expect((v.items[1] as CborSimple).value).toBe(22); // path is not set
    expect(v.toCDN()).toBe("cri'?q=1#top'");
  });

  // ── Relative-path references (discard ≥ 1) ────────────────────────────────

  test("cri'foo' — same-directory → [1, ['foo']]", () => {
    const v = CBOR.fromCDN("cri'foo'") as CborCriExt;
    expect((v.items[0] as CborUint).value).toBe(1n);
    const path = v.items[1] as CborArray;
    expect(path.items).toHaveLength(1);
    expect((path.items[0] as CborTextString).value).toBe('foo');
    expect(v.toCDN()).toBe("cri'foo'");
  });

  test("cri'foo/bar' — same-directory, multi-segment → [1, ['foo','bar']]", () => {
    const v = CBOR.fromCDN("cri'foo/bar'") as CborCriExt;
    expect((v.items[0] as CborUint).value).toBe(1n);
    expect((v.items[1] as CborArray).items).toHaveLength(2);
    expect(v.toCDN()).toBe("cri'foo/bar'");
  });

  test("cri'./foo' normalises to cri'foo' (same discard=1)", () => {
    const v = CBOR.fromCDN("cri'./foo'") as CborCriExt;
    expect((v.items[0] as CborUint).value).toBe(1n);
    expect(v.toCDN()).toBe("cri'foo'"); // canonical form without ./
  });

  test("cri'../sibling' — one level up → [2, ['sibling']]", () => {
    const v = CBOR.fromCDN("cri'../sibling'") as CborCriExt;
    expect((v.items[0] as CborUint).value).toBe(2n);
    expect(((v.items[1] as CborArray).items[0] as CborTextString).value).toBe(
      'sibling'
    );
    expect(v.toCDN()).toBe("cri'../sibling'");
  });

  test("cri'../../other/path' — two levels up → [3, ['other','path']]", () => {
    const v = CBOR.fromCDN("cri'../../other/path'") as CborCriExt;
    expect((v.items[0] as CborUint).value).toBe(3n);
    expect((v.items[1] as CborArray).items).toHaveLength(2);
    expect(v.toCDN()).toBe("cri'../../other/path'");
  });

  test("cri'../sibling?q=1#frag' — relative with query and fragment", () => {
    const v = CBOR.fromCDN("cri'../sibling?q=1#frag'");
    expect(v.toCDN()).toBe("cri'../sibling?q=1#frag'");
  });

  // ── Absolute-path references (first element = true / simple(21)) ──────────

  test("cri'/abs/path' — absolute-path reference → [true, ['abs','path']]", () => {
    const v = CBOR.fromCDN("cri'/abs/path'") as CborCriExt;
    expect(v.items[0]).toBeInstanceOf(CborSimple);
    expect((v.items[0] as CborSimple).value).toBe(21); // true
    expect((v.items[1] as CborArray).items).toHaveLength(2);
    expect(v.toCDN()).toBe("cri'/abs/path'");
  });

  test("cri'/' — root path only → [true, ['']]", () => {
    const v = CBOR.fromCDN("cri'/'") as CborCriExt;
    expect((v.items[0] as CborSimple).value).toBe(21);
    expect(v.toCDN()).toBe("cri'/'");
  });

  test("cri'/path?q=1#top' — absolute-path with query and fragment", () => {
    const v = CBOR.fromCDN("cri'/path?q=1#top'");
    expect(v.toCDN()).toBe("cri'/path?q=1#top'");
  });

  // ── Network-path references (first element = null / simple(22)) ──────────

  test("cri'//other.example.com/path' — network-path reference → [null, authority, path]", () => {
    const v = CBOR.fromCDN("cri'//other.example.com/path'") as CborCriExt;
    expect(v.items[0]).toBeInstanceOf(CborSimple);
    expect((v.items[0] as CborSimple).value).toBe(22); // null
    expect(v.items[1]).toBeInstanceOf(CborArray); // authority
    expect(v.items[2]).toBeInstanceOf(CborArray); // path
    expect(v.toCDN()).toBe("cri'//other.example.com/path'");
  });

  test("cri'//other.example.com:8080/api' — network-path with port", () => {
    const v = CBOR.fromCDN("cri'//other.example.com:8080/api'");
    expect(v.toCDN()).toBe("cri'//other.example.com:8080/api'");
  });

  test("cri'//other.example.com' — network-path, no path", () => {
    const v = CBOR.fromCDN("cri'//other.example.com'");
    expect(v.toCDN()).toBe("cri'//other.example.com'");
  });

  // ── Manual construction round-trip ────────────────────────────────────────

  test("manually constructed [2, ['sibling']] → cri'../sibling'", () => {
    const v = new CborCriExt([
      new CborUint(2n),
      new CborArray([new CborTextString('sibling')]),
    ]);
    expect(v.toCDN()).toBe("cri'../sibling'");
  });

  test("manually constructed [0, null, null, 'section'] → cri'#section'", () => {
    const v = new CborCriExt([
      new CborUint(0n),
      CborSimple.NULL,
      CborSimple.NULL,
      new CborTextString('section'),
    ]);
    expect(v.toCDN()).toBe("cri'#section'");
  });

  // ── appPrefix:false falls back to generic array ──────────────────────────

  test('relative CRI with appPrefix:false falls back to array notation', () => {
    const v = CBOR.fromCDN("cri'../sibling'");
    const edn = v.toCDN({ appPrefix: false });
    expect(edn).toMatch(/^\[/);
    expect(edn).not.toContain("cri'");
  });
});

// ─── Error cases ──────────────────────────────────────────────────────────────

describe('cri — parse errors', () => {
  test("':foo' — colon in first segment without './' throws SyntaxError (RFC 3986 §3.3)", () => {
    expect(() => CBOR.fromCDN("cri':foo'")).toThrow(SyntaxError);
  });

  test("'1abc:def' — colon in first segment without './' throws SyntaxError", () => {
    expect(() => CBOR.fromCDN("cri'1abc:def'")).toThrow(SyntaxError);
  });

  test("'foo:bar/baz' — valid scheme, treated as absolute URI (not relative)", () => {
    // 'foo' is a valid scheme token → absolute URI, no error
    expect(() => CBOR.fromCDN("cri'foo:bar/baz'")).not.toThrow();
  });

  test("'../foo:bar' — valid relative-path reference (discard=2 disambiguates)", () => {
    // [2, ["foo:bar"]] is a valid CRI per §2.2; ../foo:bar is a valid URI reference
    expect(() => CBOR.fromCDN("cri'../foo:bar'")).not.toThrow();
    expect(CBOR.fromCDN("cri'../foo:bar'").toCDN()).toBe("cri'../foo:bar'");
  });

  test("'./this:that' — valid with explicit './' prefix", () => {
    // ./this:that → [1, ["this:that"]]; re-emitted as ./this:that (§6.1)
    expect(() => CBOR.fromCDN("cri'./this:that'")).not.toThrow();
    expect(CBOR.fromCDN("cri'./this:that'").toCDN()).toBe("cri'./this:that'");
  });

  test("'foo/bar:baz' — colon in second segment is fine", () => {
    expect(() => CBOR.fromCDN("cri'foo/bar:baz'")).not.toThrow();
  });

  test('invalid port throws SyntaxError', () => {
    expect(() => CBOR.fromCDN("cri'https://example.com:abc/path'")).toThrow(
      SyntaxError
    );
  });

  test('port out of range throws SyntaxError', () => {
    expect(() => CBOR.fromCDN("cri'https://example.com:99999/path'")).toThrow(
      SyntaxError
    );
  });
});

// ─── CRI: non-canonical inner encoding falls back to generic tag notation ─────

function hexBytes(s: string): Uint8Array {
  s = s.replace(/\s+/g, '');
  const result = new Uint8Array(s.length / 2);
  for (let i = 0; i < s.length; i += 2)
    result[i / 2] = parseInt(s.slice(i, i + 2), 16);
  return result;
}

describe('cri — non-canonical inner encoding falls back to generic tag notation', () => {
  // Per §4.1: CRI'...'_N encodes only the tag number's width.
  // When the inner CRI array uses a non-canonical count header, _toCDN() falls
  // back to CborTag._toCDN() so the inner EI is preserved.

  test("tag(99, array with 2-byte count) → 99(cri'https:'_1)", () => {
    // CRI'https:' encodes as tag(99, array(1: nint(-4))).
    // d8 63 = tag(99, 1-byte number)
    // 99 0001 = array with 2-byte count=1 (non-canonical; canonical is 81)
    // 23 = nint(-4, inline)
    const r = decodeCBOR(hexBytes('d8 63 99 0001 23'));
    expect(r).toBeInstanceOf(CborTaggedCriExt);
    expect(r.toCDN()).toBe("99(cri'https:'_1)");
  });

  test('direct construction: CborTaggedCriExt with inner encodingWidth=1 → fallback', () => {
    const inner = new CborCriExt([new CborNint(-4n)], { encodingWidth: 1 });
    const tagged = new CborTaggedCriExt(inner);
    expect(tagged.toCDN()).toBe("99(cri'https:'_1)");
  });
});

// ─── Lossless notation ────────────────────────────────────────────────────────

describe('cri — CBOR → CDN → CBOR keeps the content', () => {
  /** CDN → CBOR → CDN, checking that the result stands for the same bytes. */
  function rewrite(array: string): string {
    const bytes = CBOR.fromCDN(`99(${array})`).toCBOR();
    const node = CBOR.fromCBOR(bytes);
    expect(node).toBeInstanceOf(CborTaggedCriExt);
    const cdn = node.toCDN();
    expect(CBOR.fromCDN(cdn).toCBOR()).toEqual(bytes);
    return cdn;
  }

  test.each([
    // "'" ends an app-string unless escaped
    [`[-4,["a"],["it's"]]`, "CRI'https://a/it\\'s'"],
    [`[-4,[false,"o'x","a"]]`, "CRI'https://o\\'x@a'"],
    [`[0,null,["it's"],"it's"]`, "CRI'?it\\'s#it\\'s'"],
    // Host labels
    [`[-4,["a b","com"],["a b"]]`, "CRI'https://a%20b.com/a%20b'"],
    [`[-4,["é"]]`, "CRI'https://%C3%A9'"],
    [`[-4,["a.b","com"]]`, "CRI'https://a%2Eb.com'"],
    [`[-4,["a:b","c@d/e"],["x"]]`, "CRI'https://a%3Ab.c%40d%2Fe/x'"],
    [`[-4,["a%41"]]`, "CRI'https://a%2541'"],
    // Bytes that aren't UTF-8
    [`[-4,["a"],[["b",h'ff',"c"],[h'c3']]]`, "CRI'https://a/b%FFc/%C3'"],
    [`[-4,[false,[h'ff'],["a",h'80'],"b",80]]`, "CRI'https://%FF@a%80.b:80'"],
    [`[-4,["a"],[""],[["=",h'ff'],"é"]]`, "CRI'https://a/?=%FF&%C3%A9'"],
    [`[-4,["a"],[""],["q"],["f",h'ff']]`, "CRI'https://a/?q#f%FF'"],
    [`[-4,["a"],[""],[],["f",h'ff']]`, "CRI'https://a/#f%FF'"],
    [`[1,[["%FF",h'ff']]]`, "CRI'%25FF%FF'"],
    // An empty segment at the start of a relative path
    [`[1,[""]]`, "CRI'./'"],
    [`[1,["","a"]]`, "CRI'.//a'"],
    [`[2,["","a"]]`, "CRI'..//a'"],
    // No authority and nothing else
    [`[-4]`, "CRI'https:'"],
    // discard
    [`[127,["a"]]`, `CRI'${'../'.repeat(126)}a'`],
  ])('%s → %s', (array, cdn) => {
    expect(rewrite(array)).toBe(cdn);
  });

  test.each([
    // A URI that would be read as something else
    '[-4,["A","com"]]',
    '[-4,["1","2","3","4"]]',
    '[-4,[""]]',
    '[-4,true]',
    '[-6,true,[]]',
    '[-6,true,["","a"]]',
    '[-6,null,["","a"]]',
    '["HTTP",["a"]]',
    '["https",["a"]]',
    '["a\'b",["a"]]',
    '[-4,["a",70000]]',
    '[0]',
    '[1,["..","a"]]',
    '[-4,true,[""]]',
    '[1]',
    '[2]',
    '[1,null,["q"]]',
    '[true]',
    '[true,null,["q"]]',
    '[true,["","a"]]',
    // Defaults that aren't left out, and items a URI has no place for
    '[-4,["a"],[]]',
    // `null` for "not set" is only for references, `[]` only for absolute CRIs
    '[-4,null]',
    '[-4,["a"],null,["q"]]',
    '[-4,["a"],[],null,"f"]',
    '[null,["a"],[],["q"]]',
    '[null,["a"],["x"],[],"f"]',
    '[true,["a"],[],"f"]',
    '[1,["a"],[],"f"]',
    '[0,null,[]]',
    '[0,null,[],"f"]',
    '[0,[],["q"]]',
    '[0,null]',
    '[0,null,null,null]',
    '[null]',
    '[null,null,["a"]]',
    '[null,true,["a"]]',
    // §6.1: a path is added to that of the base, unlike `?p`
    '[0,["p"]]',
    // How this library has written `?p`, `#f`, `?p#f`, `/a#f`, `https://a/#f`
    // and `//a` before; not to be taken for them
    '[0,"f"]',
    '[0,["p"],"f"]',
    '[true,["a"],"f"]',
    '[-4,["a"],[""],"f"]',
    `[-4,["a"],[""],["f",h'ff']]`,
    '[false,["a"]]',
    // Defaults
    '[-4,["a"],["x"],null]',
    '[-4,["a"],["x"],null,"f"]',
    '[-4,["a"],["x"],["q"],"f",1]',
    '[-4,[h\'00000000000000000000000000000001\',"eth0",80]]',
    '[-4,[h\'01020304\',"eth0"]]',
    // Encodings
    '[_ -4,["a"]]',
    '[-4,[_ "a"]]',
    '[-4_1,["a"]]',
    '[-4,["a"],["x"_1]]',
    '[-4,["a",80_1]]',
    // Text and bytes that are not as short as possible, or don't alternate
    `[-4,["a"],[["b"]]]`,
    `[-4,["a"],[[]]]`,
    `[-4,["a"],[["b","c",h'ff']]]`,
    `[-4,["a"],[["",h'ff']]]`,
    `[-4,["a"],[["b",'']]]`,
    `[-4,["a"],[[h'ff',h'fe']]]`,
    `[-4,["a"],[[h'41ff']]]`,
    `[-4,["a"],[[h'2fff']]]`,
    `[-4,["a"],[['é']]]`,
    `[-4,["a"],[[h'c3',h'a9']]]`,
    `[-4,["a"],[["b",[h'ff']]]]`,
    `[-4,["a"],[["b",h'ff'_1]]]`,
    `[-4,["a"],[[_ "b",h'ff']]]`,
    `[-4,[["A",h'ff']]]`,
    `[-4,["a"],h'ff']`,
    // A few bytes that would become very long text
    '[128,["a"]]',
    '[18446744073709551615,["a"]]',
  ])('%s stays an array', (array) => {
    expect(rewrite(array)).toBe(`99(${array})`);
  });

  test.each([
    ['[128,[LONG]]'],
    ['[128,[LONG],[LONG],LONG]'],
    ['[0,[LONG]]'],
    ['[0,[LONG],[LONG],LONG]'],
    ['[1,null,[LONG],LONG]'],
    ['[false,["a"],[LONG],[LONG],LONG]'],
    ['[-4,["a"],[LONG],"f"]'],
    ['[true,[LONG],"f"]'],
  ])('%s is rejected without converting its text', (array) => {
    const cdn = `99(${array.replaceAll('LONG', '"ééé"')})`;
    const node = CBOR.fromCBOR(CBOR.fromCDN(cdn).toCBOR());
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      expect(node.toCDN()).toBe(cdn);
      expect(encode).not.toHaveBeenCalled();
      // The spy does see the conversion of text
      CBOR.fromCDN(`99([1,["é"]])`).toCDN();
      expect(encode).toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  test('sweep over combinations of items', () => {
    let seed = 1;
    const pick = <T>(choices: readonly T[]): T =>
      choices[
        Math.floor(
          ((seed = (seed * 48271) % 2147483647) / 2147483647) * choices.length
        )
      ];
    const texts = ['', 'a', "'", 'a b', '.', '..', 'A', 'é', ':', '@', '%41'];
    const text = () => JSON.stringify(pick([...texts, '1', '/', '&', '#?']));
    const bytes = () =>
      pick(["h'ff'", "h'c3'", "h'e282'", "h'41ff'", "h'3aff'", "h''"]);
    const textOrBytes = () =>
      pick([true, true, true, false])
        ? text()
        : `[${pick([[bytes()], [text(), bytes()], [bytes(), text(), bytes()]]).join(',')}]`;
    const list = () =>
      `[${Array.from({ length: pick([0, 1, 1, 2, 4]) }, textOrBytes).join(',')}]`;
    const authority = () =>
      `[${[
        ...pick([[], [], ['false', textOrBytes()]]),
        ...pick([
          [textOrBytes()],
          [text(), textOrBytes()],
          ["h'01020304'"],
          [],
        ]),
        ...pick([[], [], ['80'], ['99999']]),
      ].join(',')}]`;
    const firsts = [
      () => `-4,${authority()}`,
      () => `"foo",${authority()}`,
      () => `null,${authority()}`,
      () => `-6,${pick(['true', 'null'])}`,
      () => 'true',
      () => pick(['0', '1', '2', '3']),
    ];
    let literals = 0;
    for (let i = 0; i < 4000; i++) {
      const unset = pick(['null', '[]']);
      const sections = [list, list, textOrBytes].slice(0, pick([0, 1, 2, 3]));
      const items = [
        pick(firsts)(),
        ...sections.map((section) =>
          pick([true, false, false]) ? unset : section()
        ),
      ];
      if (rewrite(`[${items.join(',')}]`).startsWith('CRI')) literals++;
    }
    expect(literals).toBeGreaterThan(500);
    expect(literals).toBeLessThan(3500);
  });

  test("untagged cri'…' falls back too", () => {
    const node = new CborCriExt([new CborUint(1n)]);
    expect(node.toCDN()).toBe('[1]');
    expect(CBOR.format("cri'it\\'s'")).toBe("cri'it\\'s'");
  });
});

// ─── Structure ────────────────────────────────────────────────────────────────

describe('cri — the structure of draft-ietf-core-href-30', () => {
  // Written out from the text, not from what this library writes
  test.each([
    // §2.2, Table 1
    ['a', '[1, ["a"]]'],
    ['./this:that', '[1, ["this:that"]]'],
    ['a/b', '[1, ["a", "b"]]'],
    ['../a', '[2, ["a"]]'],
    ['../../a', '[3, ["a"]]'],
    ['/a', '[true, ["a"]]'],
    // §5.1.3, §7.2, Appendix A
    [
      'coap://198.51.100.1:61616/.well-known/core',
      `[-1, [h'C6336401', 61616], [".well-known", "core"]]`,
    ],
    [
      '/.well-known/core?rt=temperature-c',
      '[true, [".well-known", "core"], ["rt=temperature-c"]]',
    ],
    ['did:web:alice:bob', '[-6, true, ["web:alice:bob"]]'],
    ['https://alice/3%2f4-inch', '[-4, ["alice"], ["3/4-inch"]]'],
    ['https://@example.com', '[-4, [false, "", "example", "com"]]'],

    // References: `null` is "not set", also for the scheme before an authority
    ['', '[]'],
    ['?', '[0, null, [""]]'],
    ['?p', '[0, null, ["p"]]'],
    ['?p&q', '[0, null, ["p", "q"]]'],
    ['#', '[0, null, null, ""]'],
    ['#x', '[0, null, null, "x"]'],
    ['?#', '[0, null, [""], ""]'],
    ['?p#x', '[0, null, ["p"], "x"]'],
    ['a?', '[1, ["a"], [""]]'],
    ['a#x', '[1, ["a"], null, "x"]'],
    ['a?p#x', '[1, ["a"], ["p"], "x"]'],
    ['/', '[true, [""]]'],
    ['/#x', '[true, [""], null, "x"]'],
    ['//h', '[null, ["h"]]'],
    ['//h/', '[null, ["h"], [""]]'],
    ['//h/a#x', '[null, ["h"], ["a"], null, "x"]'],
    ['//h?p', '[null, ["h"], null, ["p"]]'],
    ['//h#x', '[null, ["h"], null, null, "x"]'],
    ['//u@h:1/a', '[null, [false, "u", "h", 1], ["a"]]'],

    // Absolute CRIs: an empty path or query is `[]`
    ['https://h', '[-4, ["h"]]'],
    ['https://h/', '[-4, ["h"], [""]]'],
    ['https://h?', '[-4, ["h"], [], [""]]'],
    ['https://h?p', '[-4, ["h"], [], ["p"]]'],
    ['https://h#', '[-4, ["h"], [], [], ""]'],
    ['https://h#x', '[-4, ["h"], [], [], "x"]'],
    ['https://h/#x', '[-4, ["h"], [""], [], "x"]'],
    ['https://h/?#x', '[-4, ["h"], [""], [""], "x"]'],
    ['https://h/a?p#x', '[-4, ["h"], ["a"], ["p"], "x"]'],
    ['file:///a', '["file", [], ["a"]]'],
    // Without an authority; `true` requires a path (§2.3)
    ['foo:a#x', '["foo", true, ["a"], [], "x"]'],
    ['foo:/a#x', '["foo", null, ["a"], [], "x"]'],
    ['foo:', '["foo"]'],
    ['foo:?p', '["foo", null, [], ["p"]]'],
    ['foo:#x', '["foo", null, [], [], "x"]'],
  ])('%j is %s', (uri, array) => {
    const expected = CBOR.fromCDN(array).toCBOR();
    expect(CBOR.fromCDN(`cri'${uri}'`).toCBOR()).toEqual(expected);
    expect(CBOR.fromCBOR(CBOR.fromCDN(`99(${array})`).toCBOR()).toCDN()).toBe(
      `CRI'${uri.replace('%2f', '%2F')}'`
    );
  });

  type Sections = {
    scheme: unknown;
    authority: unknown;
    discard: number | true;
    path: unknown[] | null;
    query: unknown[] | null;
    fragment: unknown;
  };

  /** §5.2: what is not there is `null`. */
  function sections(uri: string): Sections {
    const items = CBOR.fromCDN(`cri'${uri}'`).toJS() as any[];
    const [first = 0] = items;
    const isDiscard = first === true || (first !== null && first >= 0);
    const rest = items.slice(isDiscard ? 1 : 2);
    expect(rest.length).toBeLessThanOrEqual(3);
    for (const list of rest.slice(0, 2))
      expect(list === null || Array.isArray(list)).toBe(true);
    return {
      scheme: isDiscard ? null : first,
      authority: isDiscard ? null : (items[1] ?? null),
      discard: isDiscard ? first : true,
      path: rest[0] ?? null,
      query: rest[1] ?? null,
      fragment: rest[2] ?? null,
    };
  }

  /** §5.3 */
  function resolve(reference: string, base: string): Sections {
    const buffer = sections(base);
    buffer.path ??= [];
    buffer.query ??= [];
    const ref = sections(reference);
    if (ref.discard === true) buffer.path = [];
    else if (ref.discard > 0) buffer.path = buffer.path.slice(0, -ref.discard);
    if (ref.discard !== 0 || ref.path !== null) {
      buffer.query = [];
      buffer.fragment = null;
    }
    if (ref.path !== null) buffer.path = [...buffer.path, ...ref.path];
    if (ref.query !== null) {
      buffer.query = ref.query;
      buffer.fragment = null;
    }
    buffer.scheme = ref.scheme ?? buffer.scheme;
    buffer.authority = ref.authority ?? buffer.authority;
    buffer.fragment = ref.fragment ?? buffer.fragment;
    return buffer;
  }

  // RFC 3986 §5.4
  test.each([
    ['g', 'http://a/b/c/g'],
    ['./g', 'http://a/b/c/g'],
    ['g/', 'http://a/b/c/g/'],
    ['/g', 'http://a/g'],
    ['//g', 'http://g'],
    ['?y', 'http://a/b/c/d;p?y'],
    ['g?y', 'http://a/b/c/g?y'],
    ['#s', 'http://a/b/c/d;p?q#s'],
    ['g#s', 'http://a/b/c/g#s'],
    ['g?y#s', 'http://a/b/c/g?y#s'],
    [';x', 'http://a/b/c/;x'],
    ['g;x?y#s', 'http://a/b/c/g;x?y#s'],
    ['', 'http://a/b/c/d;p?q'],
    ['.', 'http://a/b/c/'],
    ['./', 'http://a/b/c/'],
    ['..', 'http://a/b/'],
    ['../', 'http://a/b/'],
    ['../g', 'http://a/b/g'],
    ['../..', 'http://a/'],
    ['../../', 'http://a/'],
    ['../../g', 'http://a/g'],
    ['../../../g', 'http://a/g'],
    ['../../../../g', 'http://a/g'],
    ['/./g', 'http://a/g'],
    ['/../g', 'http://a/g'],
    ['g.', 'http://a/b/c/g.'],
    ['.g', 'http://a/b/c/.g'],
    ['g..', 'http://a/b/c/g..'],
    ['..g', 'http://a/b/c/..g'],
    ['./../g', 'http://a/b/g'],
    ['./g/.', 'http://a/b/c/g/'],
    ['g/./h', 'http://a/b/c/g/h'],
    ['g/../h', 'http://a/b/c/h'],
    ['g;x=1/./y', 'http://a/b/c/g;x=1/y'],
    ['g;x=1/../y', 'http://a/b/c/y'],
    ['g?y/../x', 'http://a/b/c/g?y/../x'],
    ['g#s/./x', 'http://a/b/c/g#s/./x'],
    ['g?y/./x', 'http://a/b/c/g?y/./x'],
    ['g#s/../x', 'http://a/b/c/g#s/../x'],
  ])('%j resolves to %s', (reference, target) => {
    const expected = sections(target);
    expect(resolve(reference, 'http://a/b/c/d;p?q')).toEqual({
      ...expected,
      path: expected.path ?? [],
      query: expected.query ?? [],
    });
  });
});

// ─── Dot segments ─────────────────────────────────────────────────────────────

describe('cri — dot segments (RFC 3986 §5.2.4)', () => {
  test.each([
    // Paths that start with a "/"
    ['/a/../b', '/b', '[true, ["b"]]'],
    ['/a/./b', '/a/b', '[true, ["a", "b"]]'],
    ['/a/b/c/./../../g', '/a/g', '[true, ["a", "g"]]'],
    ['/a/..', '/', '[true, [""]]'],
    ['/a/b/..', '/a/', '[true, ["a", ""]]'],
    ['/a/.', '/a/', '[true, ["a", ""]]'],
    ['/a/./', '/a/', '[true, ["a", ""]]'],
    ['/..', '/', '[true, [""]]'],
    ['/../../a', '/a', '[true, ["a"]]'],
    ['/a//../b', '/a/b', '[true, ["a", "b"]]'],
    [
      '/a/../b?x/../y#z/../w',
      '/b?x/../y#z/../w',
      '[true, ["b"], ["x/../y"], "z/../w"]',
    ],
    ['https://h/a/../b', 'https://h/b', '[-4, ["h"], ["b"]]'],
    ['https://h/..', 'https://h/', '[-4, ["h"], [""]]'],
    ['https://h/a/..//b', 'https://h//b', '[-4, ["h"], ["", "b"]]'],
    ['//h/a/../b', '//h/b', '[null, ["h"], ["b"]]'],
    ['foo:/a/../b', 'foo:/b', '["foo", null, ["b"]]'],
    // Relative-path references: what can't be resolved is the discard count
    ['a/../b', 'b', '[1, ["b"]]'],
    ['a/../../b', '../b', '[2, ["b"]]'],
    ['../a/../../b', '../../b', '[3, ["b"]]'],
    ['.././../b', '../../b', '[3, ["b"]]'],
    ['././a', 'a', '[1, ["a"]]'],
    ['a/..', './', '[1, [""]]'],
    ['a/b/..', 'a/', '[1, ["a", ""]]'],
    ['a/../..', '../', '[2, [""]]'],
    ['a/..//b', './/b', '[1, ["", "b"]]'],
    ['..//../a', '../a', '[2, ["a"]]'],
    ['a/../b:c', './b:c', '[1, ["b:c"]]'],
    // No "/" after the scheme
    ['foo:a/b/../c', 'foo:a/c', '["foo", true, ["a", "c"]]'],
    ['foo:a/.', 'foo:a/', '["foo", true, ["a", ""]]'],
    ['foo:./a', 'foo:a', '["foo", true, ["a"]]'],
    ['foo:../../a', 'foo:a', '["foo", true, ["a"]]'],
    ['foo:a/../b', 'foo:/b', '["foo", null, ["b"]]'],
    ['foo:a/..', 'foo:/', '["foo", null, [""]]'],
    ['foo:a//../../../b', 'foo:/b', '["foo", null, ["b"]]'],
    ['foo:.//b', 'foo:/b', '["foo", null, ["b"]]'],
    ['foo:..', 'foo:', '["foo"]'],
    ['foo:./?q', 'foo:?q', '["foo", null, [], ["q"]]'],
    // Percent-encoded
    ['/a/%2e%2E/b', '/b', '[true, ["b"]]'],
    ['/a/.%2e/%2E/b', '/b', '[true, ["b"]]'],
    ['%2e%2e/b', '../b', '[2, ["b"]]'],
    ['foo:%2e/a', 'foo:a', '["foo", true, ["a"]]'],
    // Not dot segments
    ['/a/.../b', '/a/.../b', '[true, ["a", "...", "b"]]'],
    ['/a/..;/b', '/a/..;/b', '[true, ["a", "..;", "b"]]'],
    ['/a/..%2Fb', '/a/..%2Fb', '[true, ["a", "../b"]]'],
    ['/a/%252e%252e/b', '/a/%252e%252e/b', '[true, ["a", "%2e%2e", "b"]]'],
    ['/a/..%FF/b', '/a/..%FF/b', `[true, ["a", ["..", h'ff'], "b"]]`],
  ])('%j is %s, %s', (uri, normalized, array) => {
    const node = CBOR.fromCDN(`cri'${uri}'`);
    expect(node.toCBOR()).toEqual(CBOR.fromCDN(array).toCBOR());
    expect(node.toCDN()).toBe(`cri'${normalized}'`);
    expect(CBOR.fromCDN(node.toCDN()).toCBOR()).toEqual(node.toCBOR());
  });

  test.each([
    '/.//b',
    '/a/..//b',
    '/..//',
    'foo:/.//b',
    'foo:a/..//b',
    'foo:.///b',
  ])(
    'a path that would start with "//" without an authority is an error: %j',
    (uri) => {
      expect(() => CBOR.fromCDN(`cri'${uri}'`)).toThrow(/must not start with/);
    }
  );

  describe('the discard count is at most 127 (§5.1)', () => {
    const UP = '../';
    const forms: [string, (excess: number) => string][] = [
      ['at the start', (n) => UP.repeat(n) + 'x'],
      ['after a segment', (n) => 'a/../' + UP.repeat(n) + 'x'],
      ['percent-encoded', (n) => '%2e%2E/'.repeat(n) + 'x'],
      ['after a percent-encoded one', (n) => 'a/%2e%2e/' + UP.repeat(n) + 'x'],
    ];

    describe.each(forms)('%s', (_, uri) => {
      test.each(['cri', 'CRI'])('%s', (prefix) => {
        const array = (cdn: string) => (prefix === 'CRI' ? `99(${cdn})` : cdn);
        const node = CBOR.fromCDN(`${prefix}'${uri(126)}'`);
        expect(node.toCBOR()).toEqual(
          CBOR.fromCDN(array('[127,["x"]]')).toCBOR()
        );
        expect(node.toCDN()).toBe(`${prefix}'${UP.repeat(126)}x'`);

        const text = `${prefix}'${uri(127)}'`;
        const message = 'cri: discard count 128 exceeds 127';
        expect(() => CBOR.fromCDN(text)).toThrow(message);
        const warnings: string[] = [];
        const unresolved = CBOR.fromCDN(text, {
          strict: false,
          onWarning: (warning) => warnings.push(warning.message),
        });
        expect(warnings).toEqual([message]);
        expect((unresolved as CborTag).tag).toBe(999n);
        expect(unresolved.toCDN()).toBe(text);
      });
    });

    test('ending with ".."', () => {
      const uri = (excess: number) => UP.repeat(excess - 1) + '..';
      expect(CBOR.fromCDN(`cri'${uri(126)}'`).toJS()).toEqual([127, ['']]);
      expect(() => CBOR.fromCDN(`cri'${uri(127)}'`)).toThrow(/exceeds 127/);
    });

    test('".." that removes a segment does not count', () => {
      const uri = 'a/'.repeat(200) + UP.repeat(200) + 'x';
      expect(CBOR.fromCDN(`cri'${uri}'`).toJS()).toEqual([1, ['x']]);
    });

    test.each([
      ['/', '[true,["x"]]'],
      ['//h/', '[null,["h"],["x"]]'],
      ['https://h/', '[-4,["h"],["x"]]'],
      ['foo:/', '["foo",null,["x"]]'],
      ['foo:', '["foo",true,["x"]]'],
    ])('excess ".." after %j has no effect', (start, array) => {
      const expected = CBOR.fromCDN(array).toCBOR();
      for (const up of [UP, '%2e%2e/'])
        expect(
          CBOR.fromCDN(`cri'${start}${up.repeat(200)}x'`).toCBOR()
        ).toEqual(expected);
    });
  });

  test.each([
    '[-4,["a"],["x","..","b"]]',
    '[-4,["a"],["."]]',
    '[true,["x",".."]]',
    '[1,["x","..","b"]]',
    `[-4,["a"],[['..']]]`,
  ])('an array with dot segments stays an array: %s', (array) => {
    const bytes = CBOR.fromCDN(`99(${array})`).toCBOR();
    expect(CBOR.fromCBOR(bytes).toCDN()).toBe(`99(${array})`);
  });

  /** RFC 3986 §5.2.4, as it is written there. */
  function removeDotSegments(input: string): string {
    let output = '';
    while (input !== '') {
      if (/^\.\.?\//.test(input)) input = input.replace(/^\.\.?\//, '');
      else if (/^\/\.(\/|$)/.test(input))
        input = input.replace(/^\/\.(\/|$)/, '/');
      else if (/^\/\.\.(\/|$)/.test(input)) {
        input = input.replace(/^\/\.\.(\/|$)/, '/');
        output = output.replace(/\/?[^/]*$/, '');
      } else if (input === '.' || input === '..') input = '';
      else {
        const [segment] = /^\/?[^/]*/.exec(input)!;
        output += segment;
        input = input.slice(segment.length);
      }
    }
    return output;
  }

  test('all short paths give what remove_dot_segments does', () => {
    const bytes = (uri: string) => CBOR.fromCDN(`cri'${uri}'`).toCBOR();
    let paths = [''];
    let count = 0;
    for (let length = 1; length <= 5; length++) {
      paths = paths.flatMap((path) =>
        ['a', 'b', '', '.', '..'].map((s) => (length > 1 ? `${path}/${s}` : s))
      );
      for (const path of paths) {
        count++;
        const rooted = removeDotSegments('/' + path);
        expect(bytes(`foo://h/${path}`)).toEqual(bytes(`foo://h${rooted}`));
        // The start of an authority, or an absolute-path reference
        if (path.startsWith('/')) continue;
        const rootless = removeDotSegments(path);
        if (rootless.startsWith('//'))
          expect(() => bytes(`foo:${path}`)).toThrow(SyntaxError);
        else expect(bytes(`foo:${path}`)).toEqual(bytes(`foo:${rootless}`));
        if (path === '') continue;
        // §5.3, with a base that has enough segments to discard
        const base = Array.from({ length: 9 }, (_, i) => String(i));
        const [discard, segments] = CBOR.fromCDN(`cri'${path}'`).toJS() as [
          number,
          string[],
        ];
        const target = [...base.slice(0, -discard), ...segments].join('/');
        expect('/' + target).toBe(
          removeDotSegments(`/${base.slice(0, -1).join('/')}/${path}`)
        );
      }
    }
    expect(count).toBe(5 + 25 + 125 + 625 + 3125);
  });
});

describe('cri — authority parsing', () => {
  const items = (uri: string) =>
    CBOR.fromCDN(`cri'${uri}'`).toCDN({ appPrefix: false });

  test('host labels are percent-decoded, then lowercased', () => {
    expect(items('https://a%20b.com')).toBe('[-4,["a b","com"]]');
    expect(items('https://%41%C3%A9.com')).toBe('[-4,["aé","com"]]');
  });

  test('a percent-encoded "." or ":" does not split the host', () => {
    expect(items('https://a%2Eb.com')).toBe('[-4,["a.b","com"]]');
    expect(items('https://a%3Ab:80')).toBe('[-4,["a:b",80]]');
  });

  test('userinfo ends at the last "@"', () => {
    expect(items('https://a@b@c')).toBe('[-4,[false,"a@b","c"]]');
  });
});

describe('cri — percent-encoded bytes that are not UTF-8', () => {
  const items = (uri: string) =>
    CBOR.fromCDN(`cri'${uri}'`).toCDN({ appPrefix: false });

  // draft-ietf-core-href-30 §7.2
  test.each<[uri: string, array: string, normalized?: string]>([
    ['/%FF', "[true,[[h'ff']]]"],
    ['/a%ffb', `[true,[["a",h'ff',"b"]]]`, '/a%FFb'],
    ['/%FF%FE', "[true,[[h'fffe']]]"],
    ['/%C3%A9%FF', `[true,[["é",h'ff']]]`],
    ['/é%FF', `[true,[["é",h'ff']]]`, '/%C3%A9%FF'],
    ['/%F0%9F%98%80%FF%41', `[true,[["😀",h'ff',"A"]]]`, '/%F0%9F%98%80%FFA'],
    ['/%2F%FF', `[true,[["/",h'ff']]]`],
    ['/%25%FF', `[true,[["%",h'ff']]]`],
    ['/a/%FF', `[true,["a",[h'ff']]]`],
    ['%FF', "[1,[[h'ff']]]"],
    ['../%FF', "[2,[[h'ff']]]"],
    ['urn:%FF', "[-5,true,[[h'ff']]]"],
    ['//a%FF', `[null,[["a",h'ff']]]`],
    ['//A%FFB.%43%FF', `[null,[["a",h'ff',"b"],["c",h'ff']]]`, '//a%FFb.c%FF'],
    ['//%FF:80', "[null,[[h'ff'],80]]"],
    ['//%FF@a', `[null,[false,[h'ff'],"a"]]`],
    ['/?%FF&a%26%FF', `[true,[""],[[h'ff'],["a&",h'ff']]]`],
    ['/#%FF', `[true,[""],null,[h'ff']]`],
    ['/?q#a%FF', `[true,[""],["q"],["a",h'ff']]`],
  ])('%s', (uri, array, normalized = uri) => {
    expect(items(uri)).toBe(array);
    const formatted = CBOR.format(`cri'${uri}'`);
    expect(formatted).toBe(`cri'${normalized}'`);
    expect(CBOR.fromCDN(formatted).toCBOR()).toEqual(
      CBOR.fromCDN(array).toCBOR()
    );
  });

  // The escapes that a URI needs because the character is a delimiter
  test.each([
    ['/%FF%3B', "[true,[[h'ff3b']]]", '/%FF;', `[true,[[h'ff',";"]]]`],
    ['/a%3a%FF', `[true,[["a",h'3aff']]]`, '/a:%FF', `[true,[["a:",h'ff']]]`],
    ['/%40b%FF', `[true,[['@',"b",h'ff']]]`, '/@b%FF', `[true,[["@b",h'ff']]]`],
    ['%FF%27', "[1,[[h'ff27']]]", "%FF\\'", `[1,[[h'ff',"'"]]]`],
    [
      '/?x%3Dy%FF',
      `[true,[""],[["x",'=',"y",h'ff']]]`,
      '/?x=y%FF',
      `[true,[""],[["x=y",h'ff']]]`,
    ],
    [
      '/?%2F%3F%FF',
      `[true,[""],[[h'2f3fff']]]`,
      '/?/?%FF',
      `[true,[""],[["/?",h'ff']]]`,
    ],
    [
      '/#%FF%26%2F',
      `[true,[""],null,[h'ff262f']]`,
      '/#%FF&/',
      `[true,[""],null,[h'ff',"&/"]]`,
    ],
    [
      '//%FF%2C.b',
      `[null,[[h'ff2c'],"b"]]`,
      '//%FF,.b',
      `[null,[[h'ff',","],"b"]]`,
    ],
    [
      '//%FF%3A@b',
      `[null,[false,[h'ff3a'],"b"]]`,
      '//%FF:@b',
      `[null,[false,[h'ff',":"],"b"]]`,
    ],
  ])('%s and %s, %s and %s', (escaped, escapedItems, plain, plainItems) => {
    for (const [uri, array] of [
      [escaped, escapedItems],
      [plain, plainItems],
    ]) {
      expect(items(uri)).toBe(array);
      expect(CBOR.format(`cri'${uri}'`)).toBe(
        `cri'${uri.replace('%3a', '%3A')}'`
      );
    }
  });

  test('an escape that text needs anyway is text', () => {
    expect(items('/%2F%3F%23%5B%20%25%FF')).toBe(`[true,[["/?#[ %",h'ff']]]`);
    expect(items('/?%26%23%FF')).toBe(`[true,[""],[["&#",h'ff']]]`);
    expect(items('//%3A%40%2F%2E%FF')).toBe(`[null,[[":@/.",h'ff']]]`);
    expect(items('//%40%2F%FF@h')).toBe(`[null,[false,["@/",h'ff'],"h"]]`);
  });

  test('only in a component with such bytes', () => {
    expect(items('/a%3Bb/%3B%FF')).toBe(`[true,["a;b",[h'3bff']]]`);
  });

  test.each([
    // Around each limit of what is UTF-8
    ['%7E', '%80'],
    ['%C2%80', '%C1%BF'],
    ['%DF%BF', '%DF%C0'],
    ['%E0%A0%80', '%E0%9F%BF'],
    ['%ED%9F%BF', '%ED%A0%80'],
    ['%EE%80%80', '%ED%BF%BF'],
    ['%EF%BF%BF', '%EF%BF'],
    ['%F0%90%80%80', '%F0%8F%BF%BF'],
    ['%F3%BF%BF%BF', '%F3%BF%BF'],
    ['%F4%8F%BF%BF', '%F4%90%80%80'],
    ['%EF%BB%BF', '%F8%88%80%80%80'],
  ])('%s is text, %s is not', (valid, invalid) => {
    const text = decodeURIComponent(valid);
    const hex = (pct: string) => pct.replaceAll('%', '').toLowerCase();
    // `%FF` makes the decoder look at each character
    expect(CBOR.fromCDN(`cri'/${valid}%FF'`).toCBOR()).toEqual(
      CBOR.fromCDN(`[true, [[${JSON.stringify(text)}, h'ff']]]`).toCBOR()
    );
    expect(CBOR.fromCDN(`cri'/${invalid}'`).toCBOR()).toEqual(
      CBOR.fromCDN(`[true, [[h'${hex(invalid)}']]]`).toCBOR()
    );
  });

  test('%25FF is still text', () => {
    expect(items('/%25FF')).toBe('[true,["%FF"]]');
    expect(CBOR.format("cri'/%25FF'")).toBe("cri'/%25FF'");
  });

  test('is fast for long input', () => {
    const uri = `/${'%FF%41%C3%A9'.repeat(20_000)}`;
    expect(CBOR.format(`cri'${uri}'`)).toBe(
      `cri'${uri.replaceAll('%41', 'A')}'`
    );
  });
});

describe('cri — "%" without two hex digits', () => {
  test.each([
    ['/%zz', '%zz', '["%zz"]'],
    ['/%', '%', '["%"]'],
    ['/%4', '%4', '["%4"]'],
    ['/%/a', '%', '["%","a"]'],
    ['/a%4g', '%4g', '["a%4g"]'],
    ['/%FF%z', '%z', `[[h'ff',"%z"]]`],
    ['/%41%25%', '%', '["A%%"]'],
    ['/%3B%', '%', '[";%"]'],
  ])('%s', (uri, shown, path) => {
    for (const text of [`cri'${uri}'`, `cri<<"${uri}">>`]) {
      const message = `cri: "%" must be followed by two hex digits: "${shown}"`;
      expect(() => CBOR.fromCDN(text, { silent: true })).toThrow(message);
      const warnings: string[] = [];
      const node = CBOR.fromCDN(text, {
        strict: false,
        onWarning: (warning) => warnings.push(warning.message),
      });
      expect(warnings).toEqual([message]);
      expect(node.toCDN({ appPrefix: false })).toBe(`[true,${path}]`);
      // What is written is a URI
      expect(CBOR.fromCDN(node.toCDN()).toCBOR()).toEqual(node.toCBOR());
    }
  });

  test('without an error callback', () => {
    expect(() => cri.parseAppString!('cri', '/%zz')).toThrow(SyntaxError);
  });
});
