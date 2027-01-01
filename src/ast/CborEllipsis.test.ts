import { describe, test, expect } from 'vitest';
import { CBOR } from '../cbor';
import { decodeCBOR } from '../cbor/decoder';
import { CborEllipsis } from './CborEllipsis';
import { CPA888_TAG } from '../cbor/constants';
import { CborByteString } from './CborByteString';
import { CborTextString } from './CborTextString';
import { CborArray } from './CborArray';
import { CborMap } from './CborMap';
import { CborTag } from './CborTag';
import { CborSimple } from './CborSimple';
import { CborFloat } from './CborFloat';
import { CborUint } from './CborUint';
import type { CborItem } from './CborItem';
import { b32 } from '../extensions/b32';
import { same } from '../extensions/same';
import { bytesToHex } from '../utils/hex';
import type { CborExtension } from '../extensions/types';
import type { CdnItemContext, ToCDNOptions } from '../types';

// ─── Subtree elision: standalone ... ─────────────────────────────────────────

describe('CborEllipsis — subtree elision (888(null))', () => {
  test('... parses to CborEllipsis with CborSimple.NULL content', () => {
    const v = CBOR.fromCDN('...');
    expect(v).toBeInstanceOf(CborEllipsis);
    expect((v as CborEllipsis).tag).toBe(CPA888_TAG);
    expect((v as CborEllipsis).content).toBe(CborSimple.NULL);
  });

  test('... toCDN() round-trips to "..."', () => {
    const v = CBOR.fromCDN('...');
    expect(v.toCDN()).toBe('...');
  });

  test('... toCBOR() → tag(888, null)', () => {
    const v = CBOR.fromCDN('...');
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborTag);
    expect((decoded as CborTag).tag).toBe(888n);
    expect((decoded as CborTag).content).toBeInstanceOf(CborSimple);
    expect(((decoded as CborTag).content as CborSimple).value).toBe(22);
  });

  test('new CborEllipsis() constructs subtree elision', () => {
    const e = new CborEllipsis();
    expect(e.tag).toBe(888n);
    expect(e.content).toBe(CborSimple.NULL);
    expect(e.toCDN()).toBe('...');
  });

  test('... inside array', () => {
    const v = CBOR.fromCDN('[1, ..., 3]');
    expect(v).toBeInstanceOf(CborArray);
    const arr = v as CborArray;
    expect(arr.items[1]).toBeInstanceOf(CborEllipsis);
    expect(arr.items[1].toCDN()).toBe('...');
  });

  test('... inside map value', () => {
    const v = CBOR.fromCDN('{"key": ...}');
    expect(v.toCDN()).toContain('...');
  });
});

// ─── String elision: "prefix" + ... + "suffix" ───────────────────────────────

describe('CborEllipsis — text string elision (888([...]))', () => {
  test('"foo" + ... + "bar" → CborEllipsis with 3 items', () => {
    const v = CBOR.fromCDN('"foo" + ... + "bar"');
    expect(v).toBeInstanceOf(CborEllipsis);
    const e = v as CborEllipsis;
    expect(e.content).toBeInstanceOf(CborArray);
    const items = (e.content as CborArray).items;
    expect(items).toHaveLength(3);
    expect(items[0]).toBeInstanceOf(CborTextString);
    expect((items[0] as CborTextString).value).toBe('foo');
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect(items[2]).toBeInstanceOf(CborTextString);
    expect((items[2] as CborTextString).value).toBe('bar');
  });

  test('"foo" + ... + "bar" toCDN() → "foo" + ... + "bar"', () => {
    const v = CBOR.fromCDN('"foo" + ... + "bar"');
    expect(v.toCDN()).toBe('"foo" + ... + "bar"');
  });

  test('"foo" + ... → elision at end', () => {
    const v = CBOR.fromCDN('"foo" + ...');
    expect(v).toBeInstanceOf(CborEllipsis);
    expect(v.toCDN()).toBe('"foo" + ...');
  });

  test('... is a standalone subtree elision value', () => {
    // ... on its own parses as subtree elision, not a concat chain
    const v = CBOR.fromCDN('...');
    expect(v).toBeInstanceOf(CborEllipsis);
    expect((v as CborEllipsis).content).toBe(CborSimple.NULL);
  });

  test('"a" + "b" + ... + "c" → adjacent string fragments merged', () => {
    const v = CBOR.fromCDN('"a" + "b" + ... + "c"');
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    // "a" + "b" should merge into "ab"
    expect(items[0]).toBeInstanceOf(CborTextString);
    expect((items[0] as CborTextString).value).toBe('ab');
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect(items[2]).toBeInstanceOf(CborTextString);
    expect((items[2] as CborTextString).value).toBe('c');
  });

  test('"a" + ... + "b" + ... + "c" → multiple ellipsis', () => {
    const v = CBOR.fromCDN('"a" + ... + "b" + ... + "c"');
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(5);
    expect((items[0] as CborTextString).value).toBe('a');
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect((items[2] as CborTextString).value).toBe('b');
    expect(items[3]).toBeInstanceOf(CborEllipsis);
    expect((items[4] as CborTextString).value).toBe('c');
  });

  test('"foo" + ... + "bar" toCBOR() → tag(888, ["foo", 888(null), "bar"])', () => {
    const v = CBOR.fromCDN('"foo" + ... + "bar"');
    const decoded = decodeCBOR(v.toCBOR());
    expect(decoded).toBeInstanceOf(CborTag);
    expect((decoded as CborTag).tag).toBe(888n);
    const arr = (decoded as CborTag).content as CborArray;
    expect(arr).toBeInstanceOf(CborArray);
    expect(arr.items).toHaveLength(3);
  });

  test('new CborEllipsis([items]) constructs string/bytes elision', () => {
    const items = [
      new CborTextString('foo'),
      new CborEllipsis(),
      new CborTextString('bar'),
    ];
    const e = new CborEllipsis(items);
    expect(e.tag).toBe(888n);
    expect(e.content).toBeInstanceOf(CborArray);
    expect(e.toCDN()).toBe('"foo" + ... + "bar"');
  });
});

// ─── Bytes elision: h'xx' + ... + h'yy' ──────────────────────────────────────

describe('CborEllipsis — byte string elision (888([...]))', () => {
  test("h'4711' + ... + h'0815' → CborEllipsis", () => {
    const v = CBOR.fromCDN("h'4711' + ... + h'0815'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(3);
    expect(items[0]).toBeInstanceOf(CborByteString);
    expect((items[0] as CborByteString).value).toEqual(
      new Uint8Array([0x47, 0x11])
    );
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect(items[2]).toBeInstanceOf(CborByteString);
    expect((items[2] as CborByteString).value).toEqual(
      new Uint8Array([0x08, 0x15])
    );
  });

  test("h'4711' + ... + h'0815' toCDN() round-trips to the compact h'4711...0815' literal", () => {
    const v = CBOR.fromCDN("h'4711' + ... + h'0815'");
    expect(v.toCDN()).toBe("h'4711...0815'");
  });

  test("h'4711...0815' — inline ellipsis in hex literal", () => {
    const v = CBOR.fromCDN("h'4711...0815'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(3);
    expect((items[0] as CborByteString).value).toEqual(
      new Uint8Array([0x47, 0x11])
    );
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect((items[2] as CborByteString).value).toEqual(
      new Uint8Array([0x08, 0x15])
    );
  });

  test("h'4711...0815' toCDN() round-trips verbatim", () => {
    const v = CBOR.fromCDN("h'4711...0815'");
    expect(v.toCDN()).toBe("h'4711...0815'");
  });

  test("h'...ff' — leading ellipsis in hex literal", () => {
    const v = CBOR.fromCDN("h'...ff'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(2);
    expect(items[0]).toBeInstanceOf(CborEllipsis);
    expect((items[1] as CborByteString).value).toEqual(new Uint8Array([0xff]));
  });

  test("h'ff...' — trailing ellipsis in hex literal", () => {
    const v = CBOR.fromCDN("h'ff...'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(2);
    expect((items[0] as CborByteString).value).toEqual(new Uint8Array([0xff]));
    expect(items[1]).toBeInstanceOf(CborEllipsis);
  });

  test("h'...' — pure ellipsis hex literal", () => {
    const v = CBOR.fromCDN("h'...'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toBeInstanceOf(CborEllipsis);
  });

  test("h'aa' + ... — bytes then standalone ellipsis", () => {
    const v = CBOR.fromCDN("h'aa' + ...");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(2);
    expect((items[0] as CborByteString).value).toEqual(new Uint8Array([0xaa]));
    expect(items[1]).toBeInstanceOf(CborEllipsis);
  });

  test("h'aa' + h'bb' + ... + h'cc' — adjacent bytes merged", () => {
    const v = CBOR.fromCDN("h'aa' + h'bb' + ... + h'cc'");
    expect(v).toBeInstanceOf(CborEllipsis);
    const items = ((v as CborEllipsis).content as CborArray).items;
    expect(items).toHaveLength(3);
    expect((items[0] as CborByteString).value).toEqual(
      new Uint8Array([0xaa, 0xbb])
    );
    expect(items[1]).toBeInstanceOf(CborEllipsis);
    expect((items[2] as CborByteString).value).toEqual(new Uint8Array([0xcc]));
  });
});

// ─── CborEllipsis in EDN output via toCDN ────────────────────────────────────

describe('CborEllipsis — toCDN', () => {
  test('subtree elision → "..."', () => {
    expect(new CborEllipsis().toCDN()).toBe('...');
  });

  test('string elision → fragments joined with " + ", always single-line', () => {
    const e = new CborEllipsis([
      new CborTextString('hello'),
      new CborEllipsis(),
      new CborTextString('world'),
    ]);
    expect(e.toCDN()).toBe('"hello" + ... + "world"');
    // Unlike a real `+` concatenation, elision stays single-line even under
    // `indent`: it's an abbreviated, inherently short summary, not something
    // meant to be reflowed across lines.
    expect(e.toCDN({ indent: 2 })).toBe('"hello" + ... + "world"');
  });

  test("bytes elision (plain byte-string fragments) → compact h'xx...yy' literal", () => {
    const e = new CborEllipsis([
      new CborByteString(new Uint8Array([0x47, 0x11])),
      new CborEllipsis(),
      new CborByteString(new Uint8Array([0x08, 0x15])),
    ]);
    expect(e.toCDN()).toBe("h'4711...0815'");
    // Always hex, and always single-line, regardless of bstrEncoding/sqstr
    // or indent: h'...' is the only elidable literal form.
    expect(e.toCDN({ indent: 2, sqstr: 'none', bstrEncoding: 'base64' })).toBe(
      "h'4711...0815'"
    );
  });

  test("bytes elision with no byte fragment at all is h'...', as `...` is 888(null)", () => {
    const e = new CborEllipsis([new CborEllipsis()]);
    expect(e.toCDN()).toBe("h'...'");
    expect(e.toCDN({ modernConcat: true })).toBe("h'...'");
    expect(new CborEllipsis([new CborEllipsis(), e]).toCDN()).toBe(
      `888([...,h'...'])`
    );
  });

  test('preserveConcatenation has no effect without a realBoundary array (nothing to preserve) — stays compact', () => {
    // Constructed directly (no `realBoundary`), same as an ellipsis
    // reconstructed from raw CBOR bytes: there is no "was there a real +
    // here" information to preserve, so this is identical to the
    // reconstruction-from-bytes case in extensions/ellipsis.test.ts.
    const e = new CborEllipsis([
      new CborByteString(new Uint8Array([0x47, 0x11])),
      new CborEllipsis(),
      new CborByteString(new Uint8Array([0x08, 0x15])),
    ]);
    expect(e.realBoundary).toBeUndefined();
    expect(e.toCDN({ preserveConcatenation: true })).toBe("h'4711...0815'");
  });

  test('preserveConcatenation keeps the frag + ... + frag spelling when realBoundary marks it real', () => {
    // realBoundary[0] is never consulted (nothing precedes the first item);
    // both the ellipsis and the trailing fragment are real (`+`-joined)
    // boundaries here, matching how the parser marks a genuine `h'4711' +
    // ... + h'0815'` chain.
    const e = new CborEllipsis(
      [
        new CborByteString(new Uint8Array([0x47, 0x11])),
        new CborEllipsis(),
        new CborByteString(new Uint8Array([0x08, 0x15])),
      ],
      [false, true, true]
    );
    expect(e.toCDN({ preserveConcatenation: true })).toBe(
      "h'4711' + ... + h'0815'"
    );
  });

  test("preserveConcatenation shows only the real `+` boundaries, not a `h'xx...yy'` literal's own internal `...`", () => {
    // 'test' and h'1234...abcd' sit across a real `+`, so that boundary is
    // shown; but the `...` inside h'1234...abcd' is that single literal's
    // own notation, not a `+`-joined fragment, so it stays fused instead of
    // expanding into h'1234' + ... + h'abcd'.
    const src = "'test' + h'1234...abcd' + ...";
    const expected = "'test' + h'1234...abcd' + ...";
    expect(CBOR.format(src, { preserveConcatenation: true })).toBe(expected);
    expect(CBOR.format(src, { preserveConcatenation: true, indent: 2 })).toBe(
      expected
    );
    // Without preserveConcatenation, the default compact form merges
    // everything it can into hex, including 'test'.
    expect(CBOR.format(src)).toBe("h'746573741234...abcd...'");
  });

  test('preserveConcatenation still splits a real `+` between two plain (non-elided) byte literals', () => {
    expect(
      CBOR.format("h'1234' + ... + h'abcd'", { preserveConcatenation: true })
    ).toBe("h'1234' + ... + h'abcd'");
    expect(
      CBOR.format("'test' + h'12' + h'34...56'", {
        preserveConcatenation: true,
      })
    ).toBe("'test' + h'12' + h'34...56'");
  });

  describe('preserveConcatenation + preserveComments keeps a comment next to a real `...` boundary', () => {
    // Regression coverage: a comment sitting between two `+`-joined
    // fragments in a chain that also contains a `...` used to be silently
    // dropped — the whole value becomes a `CborEllipsis` (tag 888) rather
    // than a plain `CborByteString`, so the comment ends up either
    // `dangling` on a fused multi-part `CborByteString` fragment (no
    // ellipsis directly between the two literals — they merge into one
    // `ednParts` item during parsing) or as ordinary `leading`/`trailing` on
    // one of the `CborEllipsis`'s own array items (an ellipsis genuinely
    // sits between the two literals), and neither was ever consulted by
    // `_renderPreservedBytesElision`.
    //
    // Elision is compact/single-line by default and stays that way unless a
    // comment actually needs the extra room — see `joinElisionParts` — so
    // every case below needs `indent` to actually show anything; without it
    // every comment is dropped, same as any other comment kind in
    // single-line output (covered at the end of this block).
    test('comment between two literals that merge into one ednParts fragment (no ellipsis between them)', () => {
      expect(
        CBOR.format("h'aa' + /* c */ h'bb' + ...", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' +\n  /* c */\n  h'bb' +\n  ...");
    });

    test('comment between an ellipsis and the literal that follows it (ordinary array items)', () => {
      expect(
        CBOR.format("h'aa' + ... + /* c */ h'bb'", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' +\n  ... +\n  /* c */\n  h'bb'");
    });

    test('comment between the literal that precedes an ellipsis and the ellipsis itself', () => {
      expect(
        CBOR.format("h'aa' + /* c */ ... + h'bb'", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' +\n  /* c */\n  ... +\n  h'bb'");
    });

    test('a # line comment in either position is preserved when indent lets the chain reflow', () => {
      expect(
        CBOR.format("h'aa' + # note\n  h'bb' + ...", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' +\n  # note\n  h'bb' +\n  ...");
      expect(
        CBOR.format("h'aa' + ... + # note\n  h'bb'", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' +\n  ... +\n  # note\n  h'bb'");
    });

    test('a trailing comment after the very last fragment is preserved, not lost', () => {
      // The comment ties, in source position, with this CborEllipsis's own
      // end (there's no closing delimiter after the last fragment to give
      // it a later end of its own), so `attachComments` resolves the tie in
      // favour of the last fragment itself. `promoteEllipsisTailComments`
      // (in the parser) moves it up onto the `CborEllipsis`'s own
      // `comments.trailing` right after parsing, so the ordinary
      // `entryTrailing`/root-`toCDN()` machinery renders it — on the same
      // line as the rest of the chain, since nothing else follows it there
      // (no reflow needed just for this).
      expect(
        CBOR.format("h'aa' + ... /* end */", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' + ... /* end */");
      expect(
        CBOR.format("h'aa' + h'bb' + ... # end\n", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' + h'bb' + ... # end");
    });

    test('the same trailing comment is preserved when nested inside an array', () => {
      // A `#` comment here is only safe because it's promoted onto the
      // CborEllipsis's own trailing — the array's `,` separator is emitted
      // by `entryTrailing`'s caller *before* the comment, not swallowed by
      // it (see the `# key`/`: value` map regression test below).
      expect(
        CBOR.format("[h'aa' + ... /* end */]", {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("[\n  h'aa' + ... /* end */\n]");
    });

    test('a trailing # comment does not swallow the parent separator (regression)', () => {
      // Before the last-fragment trailing comment was promoted onto the
      // CborEllipsis itself, it was folded directly into the chain's own
      // rendered body — so the parent's `:`/`,` separator, appended right
      // after, ended up as literal text *inside* the `#` comment, silently
      // corrupting the map/array on re-parse.
      const mapOut = CBOR.format("{h'aa' + ... # key\n: 1}", {
        indent: 2,
        preserveConcatenation: true,
        preserveComments: true,
      });
      expect(mapOut).toBe("{\n  h'aa' + ...: 1 # key\n}");
      const reparsedMap = CBOR.fromCDN(mapOut, {
        preserveAll: true,
      }) as CborMap;
      expect(reparsedMap).toBeInstanceOf(CborMap);
      expect(reparsedMap.entries).toHaveLength(1);
      expect(reparsedMap.entries[0]![0]).toBeInstanceOf(CborEllipsis);
      expect(reparsedMap.entries[0]![1]).toBeInstanceOf(CborUint);
      expect((reparsedMap.entries[0]![1] as CborUint).value).toBe(1n);

      const arrSrc = "[h'aa' + ..., # next\n 1]";
      const arrOnce = CBOR.format(arrSrc, {
        indent: 2,
        preserveConcatenation: true,
        preserveComments: true,
      });
      const arrTwice = CBOR.format(arrOnce, {
        indent: 2,
        preserveConcatenation: true,
        preserveComments: true,
      });
      expect(arrTwice).toBe(arrOnce);
    });

    test('without indent, every comment is dropped, matching single-line output elsewhere', () => {
      expect(
        CBOR.format("h'aa' + /* c */ h'bb' + ...", {
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' + h'bb' + ...");
      expect(
        CBOR.format("h'aa' + ... /* end */", {
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe("h'aa' + ...");
    });

    test('is stable under a second round trip', () => {
      const opts = {
        indent: 2,
        preserveConcatenation: true,
        preserveComments: true,
      };
      for (const src of [
        "h'aa' + /* c */ h'bb' + ...",
        "h'aa' + ... + /* c */ h'bb'",
        "h'aa' + /* c */ ... + h'bb'",
        "h'aa' + # note\n  h'bb' + ...",
        "h'aa' + ... /* end */",
      ]) {
        const once = CBOR.format(src, opts);
        expect(CBOR.format(once, opts)).toBe(once);
      }
    });

    test('without preserveComments the comment is dropped as before, with no crash', () => {
      expect(
        CBOR.format("h'aa' + /* c */ h'bb' + ...", {
          indent: 2,
          preserveConcatenation: true,
        })
      ).toBe("h'aa' + h'bb' + ...");
    });
  });

  describe('preserveConcatenation + preserveComments keeps a comment next to a real `...` boundary (text elision)', () => {
    // Same regression as the byte-string describe block above, for text
    // elision: "a" + "b" merge into one `CborTextString` (`ednPartSpans
    // .length > 1`) when no ellipsis sits between them, so a comment there
    // lands as `dangling` on that fused node; otherwise it lands as ordinary
    // `leading`/`trailing` on one of the `CborEllipsis`'s own array items.
    // `_renderFragment`/`_toCDN`'s `frag + ... + frag` path used to consult
    // neither.
    test('comment between two literals that merge into one ednPartSpans fragment (no ellipsis between them)', () => {
      expect(
        CBOR.format('"a" + /* c */ "b" + ...', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" +\n  /* c */\n  "b" + ...');
    });

    test('comment between an ellipsis and the literal that follows it (ordinary array items)', () => {
      expect(
        CBOR.format('"a" + ... + /* c */ "b"', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" +\n  ... +\n  /* c */\n  "b"');
    });

    test('comment between the literal that precedes an ellipsis and the ellipsis itself', () => {
      expect(
        CBOR.format('"a" + /* c */ ... + "b"', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" +\n  /* c */\n  ... +\n  "b"');
    });

    test('a # line comment in either position is preserved when indent lets the chain reflow', () => {
      expect(
        CBOR.format('"a" + # note\n  "b" + ...', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" +\n  # note\n  "b" + ...');
      expect(
        CBOR.format('"a" + ... + # note\n  "b"', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" +\n  ... +\n  # note\n  "b"');
    });

    test('a trailing comment after the very last fragment is preserved, not lost', () => {
      expect(
        CBOR.format('"a" + ... /* end */', {
          indent: 2,
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" + ... /* end */');
    });

    test('without indent, every comment is dropped, matching single-line output elsewhere', () => {
      expect(
        CBOR.format('"a" + /* c */ "b" + ...', {
          preserveConcatenation: true,
          preserveComments: true,
        })
      ).toBe('"a" + "b" + ...');
    });

    test('is stable under a second round trip', () => {
      const opts = {
        indent: 2,
        preserveConcatenation: true,
        preserveComments: true,
      };
      const src = '"a" + /* c */ "b" + ...';
      const once = CBOR.format(src, opts);
      expect(CBOR.format(once, opts)).toBe(once);
    });

    test('without preserveComments the comment is dropped as before, with no crash', () => {
      expect(
        CBOR.format('"a" + /* c */ "b" + ...', {
          indent: 2,
          preserveConcatenation: true,
        })
      ).toBe('"a" + "b" + ...');
    });
  });

  describe('preserveConcatenation with a leading/trailing/fully-elided literal on either side of a real +', () => {
    // Regression coverage for the case where an elided-hex literal's own
    // `...` sits at the very start or end of the literal (so the atom
    // adjacent to the real `+` boundary is the ellipsis itself, not a byte
    // segment) — the boundary must still land between the two *literals*,
    // not get absorbed into treating the ellipsis as a standalone token.
    test('leading-ellipsis literal on the right of +', () => {
      expect(
        CBOR.format("h'12' + h'...ff'", { preserveConcatenation: true })
      ).toBe("h'12' + h'...ff'");
    });

    test('leading-ellipsis literal on the left of +', () => {
      expect(
        CBOR.format("h'...ff' + h'12'", { preserveConcatenation: true })
      ).toBe("h'...ff' + h'12'");
    });

    test('trailing-ellipsis literal on the left of +', () => {
      expect(
        CBOR.format("h'12...' + h'ff'", { preserveConcatenation: true })
      ).toBe("h'12...' + h'ff'");
    });

    test('trailing-ellipsis literal on the right of +', () => {
      expect(
        CBOR.format("h'ff' + h'12...'", { preserveConcatenation: true })
      ).toBe("h'ff' + h'12...'");
    });

    test('fully-elided literal on the right of +', () => {
      expect(
        CBOR.format("h'12' + h'...'", { preserveConcatenation: true })
      ).toBe("h'12' + h'...'");
    });

    test('fully-elided literal on the left of +', () => {
      expect(
        CBOR.format("h'...' + h'12'", { preserveConcatenation: true })
      ).toBe("h'...' + h'12'");
    });

    test('two elided literals joined by a real +', () => {
      expect(
        CBOR.format("h'12...' + h'...ff'", { preserveConcatenation: true })
      ).toBe("h'12...' + h'...ff'");
    });
  });

  describe("preserveConcatenation + preserveByteString keeps a lone fragment's own spelling", () => {
    // A single byte atom next to an ellipsis (no `+`-merge with a neighbor,
    // so it never gets an `ednParts` array) still needs its own source
    // spelling preserved via `ednSource`, the same as a plain non-elided
    // byte-string literal.
    const opts = { preserveConcatenation: true, preserveByteString: true };

    test("h'41' next to a trailing ellipsis", () => {
      expect(CBOR.format("h'41' + ...", opts)).toBe("h'41' + ...");
    });

    test("h'41' next to a leading ellipsis", () => {
      expect(CBOR.format("... + h'41'", opts)).toBe("... + h'41'");
    });

    test("b64'QQ==' next to a trailing ellipsis", () => {
      expect(CBOR.format("b64'QQ==' + ...", opts)).toBe("b64'QQ==' + ...");
    });

    test("b64'QQ==' next to a leading ellipsis", () => {
      expect(CBOR.format("... + b64'QQ=='", opts)).toBe("... + b64'QQ=='");
    });

    test("empty h'' next to a trailing ellipsis", () => {
      expect(CBOR.format("h'' + ...", opts)).toBe("h'' + ...");
    });

    test("empty h'' next to a leading ellipsis", () => {
      expect(CBOR.format("... + h''", opts)).toBe("... + h''");
    });

    test("empty h'' as the fragment following a leading-ellipsis literal", () => {
      expect(CBOR.format("h'12...' + h''", opts)).toBe("h'12...' + h''");
    });

    test('without preserveByteString, the lone fragment still round-trips (just not verbatim)', () => {
      // 0x41 is printable ASCII, so the default (non-preserved) spelling is
      // the sqstr form 'A', not h'41' — this only confirms nothing throws
      // or drops the fragment when preserveByteString is off.
      expect(CBOR.format("h'41' + ...", { preserveConcatenation: true })).toBe(
        "'A' + ..."
      );
    });
  });

  describe("preserveConcatenation + preserveByteString keeps an elided h'xx...yy' literal's own spelling", () => {
    // The literal itself (case, interior whitespace, comments) is preserved
    // verbatim rather than re-encoded as fresh lower-case hex — the same
    // fidelity `preserveByteString` gives a non-elided byte-string literal.
    const opts = { preserveConcatenation: true, preserveByteString: true };

    test('uppercase hex digits', () => {
      expect(CBOR.format("h'AB...CD' + ...", opts)).toBe("h'AB...CD' + ...");
      expect(CBOR.format("... + h'AB...CD'", opts)).toBe("... + h'AB...CD'");
    });

    test('interior whitespace (no newline)', () => {
      const src = "h'ab ... cd' + ...";
      expect(CBOR.format(src, opts)).toBe(src);
    });

    test('a block comment inside the literal', () => {
      const src = "h'AB /x/ ... CD' + ...";
      // preserveByteString alone strips it — combine with preserveComments
      // to keep it, the same as for a non-elided h'...' literal.
      expect(CBOR.format(src, opts)).toBe("h'AB  ... CD' + ...");
      expect(CBOR.format(src, { ...opts, preserveComments: true })).toBe(src);
    });

    test('leading-ellipsis and trailing-ellipsis literals on either side of +', () => {
      expect(CBOR.format("h'AB' + h'...CD'", opts)).toBe("h'AB' + h'...CD'");
      expect(CBOR.format("h'AB...' + h'CD'", opts)).toBe("h'AB...' + h'CD'");
    });

    test('without preserveByteString, falls back to fresh lower-case hex (no comments)', () => {
      expect(
        CBOR.format("h'AB...CD' + ...", { preserveConcatenation: true })
      ).toBe("h'ab...cd' + ...");
    });

    describe('a preserved spelling that spans multiple lines', () => {
      // ToCDNOptions.indent guarantees single-line output contains no
      // newlines when indent is omitted (the same guarantee
      // CborByteString/CborTextString's own preserved-source fallback
      // honors) — a literal spelling with an embedded newline (interior
      // line break, or a `#`/`//` line comment) is only safe to re-emit
      // verbatim when `indent` enables multi-line output.
      test('interior line break falls back to fresh hex without indent', () => {
        expect(CBOR.format("h'ab\n  ...\n  cd' + ...", opts)).toBe(
          "h'ab...cd' + ..."
        );
      });

      test('interior line break is preserved verbatim with indent', () => {
        const src = "h'ab\n  ...\n  cd' + ...";
        expect(CBOR.format(src, { ...opts, indent: 2 })).toBe(src);
      });

      test('a line comment forces a fallback to fresh hex without indent', () => {
        expect(CBOR.format("h'ab # note\n  ...cd' + ...", opts)).toBe(
          "h'ab...cd' + ..."
        );
      });

      test('a line comment is stripped by preserveByteString alone, even with indent', () => {
        const src = "h'ab # note\n  ...cd' + ...";
        expect(CBOR.format(src, { ...opts, indent: 2 })).toBe(
          "h'ab \n  ...cd' + ..."
        );
      });

      test('a line comment is preserved verbatim with indent + preserveComments', () => {
        const src = "h'ab # note\n  ...cd' + ...";
        expect(
          CBOR.format(src, { ...opts, indent: 2, preserveComments: true })
        ).toBe(src);
      });
    });
  });

  describe("preserveByteString alone (no preserveConcatenation) preserves a non-concatenated h'xx...yy' literal", () => {
    // Per preserveByteString's own docs, "Byte strings produced by +
    // concatenation are normalised as usual; combine with
    // preserveConcatenation to keep both the part boundaries and each
    // part's spelling" — but a lone h'xx...yy' literal (no + anywhere) was
    // never "produced by + concatenation" in the first place, so
    // preserveByteString alone is enough, the same as for a non-elided
    // h'...' literal.
    const opts = { preserveByteString: true };

    test('uppercase hex digits, no + at all', () => {
      expect(CBOR.format("h'AB...CD'", opts)).toBe("h'AB...CD'");
    });

    test('a block comment inside the literal, no + at all', () => {
      const src = "h'AB /x/ ... CD'";
      // preserveByteString alone strips it — combine with preserveComments
      // to keep it.
      expect(CBOR.format(src, opts)).toBe("h'AB  ... CD'");
      expect(CBOR.format(src, { ...opts, preserveComments: true })).toBe(src);
    });

    test('a fully-elided literal, no + at all', () => {
      expect(CBOR.format("h'  ...  '", opts)).toBe("h'  ...  '");
    });

    test('leading/trailing-ellipsis literal, no + at all', () => {
      expect(CBOR.format("h'...CD'", opts)).toBe("h'...CD'");
      expect(CBOR.format("h'AB...'", opts)).toBe("h'AB...'");
    });

    test('a real + concatenation still merges/lower-cases as usual (preserveConcatenation not set)', () => {
      // The whole point of requiring preserveConcatenation for a genuine
      // `+`-joined chain: without it, this is normalised the same way a
      // plain `h'AB' + h'CD'` (non-elided) concatenation would be.
      expect(CBOR.format("h'AB' + h'CD...EF'", opts)).toBe("h'abcd...ef'");
      expect(CBOR.format("h'AB' + h'CD...EF'")).toBe("h'abcd...ef'");
    });

    test('a real + concatenation combined with preserveConcatenation still splits, uppercase kept', () => {
      expect(
        CBOR.format("h'AB' + h'CD...EF'", {
          ...opts,
          preserveConcatenation: true,
        })
      ).toBe("h'AB' + h'CD...EF'");
    });

    test('without preserveByteString, falls back to fresh lower-case hex', () => {
      expect(CBOR.format("h'AB...CD'")).toBe("h'ab...cd'");
    });

    test('a preserved spelling with an interior line break falls back without indent, keeps it with indent', () => {
      expect(CBOR.format("h'ab\n...\ncd'", opts)).toBe("h'ab...cd'");
      const src = "h'ab\n...\ncd'";
      expect(CBOR.format(src, { ...opts, indent: 2 })).toBe(src);
    });
  });

  test('stays single-line even inside an indented container', () => {
    const node = new CborArray([
      new CborEllipsis([
        new CborTextString('hello'),
        new CborEllipsis(),
        new CborTextString('world'),
      ]),
    ]);
    expect(node.toCDN({ indent: 2 })).toBe('[\n  "hello" + ... + "world"\n]');
  });

  test('a huge number of `...` markers inside one elided hex literal does not overflow the call stack', () => {
    // Regression: parsing an elided hex literal's atoms (split on `...`)
    // used `atoms.push(...sub)` — spreading `sub` as call arguments hits
    // the engine's argument-count limit long before 130k markers, and
    // `...` count inside a single token is unbounded by input size.
    const source = `h'00' + h'${'00...'.repeat(130_000)}00'`;
    expect(() => CBOR.fromCDN(source)).not.toThrow();
  });
});

// ─── modernConcat ─────────────────────────────────────────────────────────────

describe('CborEllipsis — toCDN with modernConcat', () => {
  const opts = { preserveConcatenation: true, modernConcat: true };

  test('text elision renders as t1<<...>>, with ... as a literal argument', () => {
    expect(CBOR.format('"a" + ... + "b"', opts)).toBe('t1<<"a", ..., "b">>');
  });

  test('bytes elision with a real boundary renders as b1<<...>>', () => {
    expect(CBOR.format("h'ab' + h'cd...ef' + h'01'", opts)).toBe(
      "b1<<h'ab', h'cd...ef', h'01'>>"
    );
  });

  test("a lone h'xx...yy' literal (no real boundary) is not wrapped", () => {
    // Nothing to concatenate — modernConcat only changes how a real `+`
    // boundary is spelled, not the compact elided-literal form itself.
    expect(CBOR.format("h'AB...CD'", opts)).toBe("h'ab...cd'");
  });

  test('falls back to raw tag notation when appPrefix is false, same as without modernConcat', () => {
    // `...`/`+` elision notation is itself app-string sugar, so
    // `appPrefix: false` already reverts the whole thing to `888([...])`
    // regardless of `modernConcat` — matching plain `preserveConcatenation`
    // with `appPrefix: false`.
    const withT1B1 = CBOR.format('"a" + ... + "b"', {
      ...opts,
      appPrefix: false,
    });
    const withoutT1B1 = CBOR.format('"a" + ... + "b"', {
      preserveConcatenation: true,
      appPrefix: false,
    });
    expect(withT1B1).toBe(withoutT1B1);
  });

  test('applies even without preserveConcatenation — an elision chain always renders as multiple parts', () => {
    // Unlike plain (non-elision) concatenation, an elision chain has no
    // single-merged-literal state to begin with (the `...` denotes
    // genuinely unknown content), so modernConcat isn't gated behind
    // preserveConcatenation here.
    expect(CBOR.format('"a" + ... + "b"', { modernConcat: true })).toBe(
      't1<<"a", ..., "b">>'
    );
    // Also applies to a value reconstructed with no realBoundary info at
    // all (e.g. from raw CBOR — `_hasRealConcatenation`-style provenance is
    // irrelevant here, only the fragment shape matters).
    const raw = new CborEllipsis([
      new CborTextString('a'),
      new CborEllipsis(),
      new CborTextString('b'),
    ]);
    expect(raw.toCDN({ modernConcat: true })).toBe('t1<<"a", ..., "b">>');
  });

  test('plain (non-elision) concatenation still requires preserveConcatenation', () => {
    // The asymmetry with the elision case above is intentional: plain
    // concatenation collapses to one merged literal by default, and
    // modernConcat only changes the spelling of an already-preserved
    // expansion — see CborTextString/CborByteString.
    expect(CBOR.format('"a" + "b"', { modernConcat: true })).toBe('"ab"');
  });

  test('a fused (non-elided) `+` part inside an elision fragment nests its own t1<<>>', () => {
    const original = CBOR.fromCDN('"a" + "b" + ... + "c"');
    const rendered = original.toCDN(opts);
    expect(rendered).toBe('t1<<t1<<"a", "b">>, ..., "c">>');
    // Round-trips through t1/b1's own parser back to an equivalent value
    // (t1<<>>'s own parseAppSequence flattens the nested t1<<>> argument).
    expect(CBOR.fromCDN(rendered).toCBOR()).toEqual(original.toCBOR());
  });

  test('round-trips through the parser to an equivalent CBOR encoding', () => {
    const original = CBOR.fromCDN("h'ab' + h'cd...ef' + h'01'");
    const rendered = original.toCDN(opts);
    const reparsed = CBOR.fromCDN(rendered);
    expect(reparsed.toCBOR()).toEqual(original.toCBOR());
  });

  test('stays single-line even with indent, matching the plain + rendering', () => {
    expect(CBOR.format('"a" + ... + "b"', { ...opts, indent: 2 })).toBe(
      't1<<"a", ..., "b">>'
    );
  });
});

describe('an elision is only written in a notation that stands for the same items', () => {
  const indent = 2;
  const OPTIONS: ToCDNOptions[] = [
    {},
    { indent },
    { sqstr: 'none', bstrEncoding: 'base64' },
    { preserveByteString: true },
    { preserveConcatenation: true, indent },
    { preserveAll: true, indent },
    { modernConcat: true },
    { modernConcat: true, preserveAll: true, indent },
    { encodingIndicators: 'always' },
    { encodingIndicators: 'always', preserveAll: true, indent },
  ];
  const parse = (text: string) => CBOR.fromCDN(text, { extensions: [b32] });
  const elision = (text: string) => {
    const node = parse(text) as CborEllipsis;
    return { node, items: (node.content as CborArray).items };
  };

  test('an empty byte string in a literal', () => {
    const { node, items } = elision("h'0102...03'");
    items[0] = parse("h''");
    expect(node.toCDN({ sqstr: 'none' })).toBe("h'' + ... + h'03'");
    expect(node.toCDN({ preserveAll: true, indent })).toBe("h'' + ... + h'03'");
    expect(node.toCDN({ modernConcat: true, sqstr: 'none' })).toBe(
      "888([h'',...,h'03'])"
    );
  });

  test('only the literal with the empty byte string is taken apart', () => {
    const { node, items } = elision("h'AB /c/ ...02' + ... + h'0102...03'");
    items[4] = parse("h''");
    expect(node.toCDN({ preserveAll: true, indent })).toBe(
      "h'AB /c/ ...02' + ... + h'' + ... + h'03'"
    );
  });

  test('placeholders that change places', () => {
    const { node, items } = elision("h'...' + ...");
    expect(node.toCDN({ preserveAll: true, indent })).toBe("h'...' + ...");
    items.reverse();
    for (const options of [
      { preserveConcatenation: true },
      { preserveAll: true, indent },
    ])
      expect(node.toCDN(options)).toBe("... + h'...'");
  });

  // All the lists of up to three items. The notations must give the same
  // CBOR, whether the list was put into a parsed elision or read from CBOR.
  const ITEMS = [
    '...',
    "h'...'",
    "h''",
    "h'01'",
    "b32'AEBA'",
    '""',
    '"a"',
    '1',
    // With an encoding that only some of the notations can show
    "h'01'_1",
    '"a"_i',
    `h'01' + h'02'_1`,
    '"a" + "b"_1',
    '888_3(null)',
    // An elision of its own, and strings that `+` can only follow
    '888(["a", ...])',
    "888([h'01', ...])",
    't1<<"a">>',
    '(_ "a")',
  ];
  const lists: string[][] = ITEMS.map((a) => [a]);
  for (const a of ITEMS)
    for (const b of ITEMS) {
      lists.push([a, b]);
      for (const c of ITEMS) lists.push([a, b, c]);
    }
  /** `h'...'` stands for the placeholder in it here. */
  const item = (text: string) =>
    text === "h'...'" ? elision(text).items[0]! : parse(text);
  // With two and with three items, as `realBoundary` depends on the number
  const sources = [
    "h'AB...'",
    "h'...' + ...",
    '... + ...',
    "h'AB...CD'",
    "h'AB' + ... + h'CD'",
    '"x" + ... + "y"',
    '... + "x" + ...',
    "... + h'AB' + h'...'",
  ];

  // One `expect()` for all of them, as one for each takes most of the time
  const wrong = (node: CborItem, list: string[], expected = node.toCBOR()) => {
    const cbor = bytesToHex(expected);
    return OPTIONS.map((options) => node.toCDN(options))
      .filter((cdn) => bytesToHex(parse(cdn).toCBOR()) !== cbor)
      .map((cdn) => `${list}: ${cdn}`);
  };

  test.each(sources)(
    'items put into %s',
    (source) => {
      const failed = lists.flatMap((list) => {
        const { node, items } = elision(source);
        items.splice(0, Infinity, ...list.map(item));
        return wrong(node, list);
      });
      expect(failed).toEqual([]);
    },
    30_000
  );

  test('items read from CBOR', () => {
    const failed = lists
      .filter((list) => !list.includes("h'...'"))
      .flatMap((list) => {
        const cbor = parse(`888([${list.join(',')}])`).toCBOR();
        // Not what the node gives, which may have lost something in reading
        return wrong(CBOR.fromCBOR(cbor), list, cbor);
      });
    expect(failed).toEqual([]);
  }, 30_000);

  test.each([
    // The encoding of a string, of the tag number or of the array
    ["888([h'01'_1, ..., h'02'])", "888([h'01'_1,...,h'02'])", "h'01...02'"],
    ['888(["a", ..., "b"_1])', '888(["a",...,"b"_1])', '"a" + ... + "b"'],
    ['888_3(["a", ...])', '888_3(["a",...])', '"a" + ...'],
    ["888_3([h'01', ...])", "888_3([h'01',...])", "h'01...'"],
    ['888([_ ...])', '888([_ ...])', "h'...'"],
    ['888_3(null)', '888_3(null)', '...'],
    ['888(["a", 888_3(null)])', '888(["a",888_3(null)])', '"a" + ...'],
    // One that the last part of a chain with a leading `...` can show
    ['888([..., "a"_1])', '... + "a"_1', '... + "a"'],
    ["888([..., h'01'_1])", "... + h'01'_1", "h'...01'"],
    // None
    ['888([...])', "h'...'", "h'...'"],
    ["[h'...', ...]", "[h'...',...]", "[h'...',...]"],
  ])('%s keeps its encoding', (source, shown, without) => {
    const node = parse(source);
    for (const n of [node, CBOR.fromCBOR(node.toCBOR())]) {
      expect(n.toCDN({ sqstr: 'none' })).toBe(shown);
      expect(n.toCDN({ sqstr: 'none', encodingIndicators: 'never' })).toBe(
        without
      );
    }
    expect(parse(shown).toCBOR()).toEqual(node.toCBOR());
  });

  test.each([
    ['... + "a" + "b"_1', 'd9037882d90378f67900026162'],
    ["... + h'01' + h'02'_1", 'd9037882d90378f65900020102'],
  ])('%s keeps the encoding of the joined string', (source, hex) => {
    const node = parse(source);
    expect(bytesToHex(node.toCBOR())).toBe(hex);
    expect(node.toCDN({ preserveConcatenation: true })).toBe(source);
    const commented = source.replace(/ \+ (?=[^+]*$)/, ' + /c/ ');
    for (const options of [
      { preserveAll: true, indent },
      { preserveComments: true, indent },
    ]) {
      for (const text of [source, commented]) {
        const cdn = CBOR.format(text, options);
        expect(bytesToHex(parse(cdn).toCBOR()), cdn).toBe(hex);
        expect(cdn.includes('/c/')).toBe(text === commented);
      }
    }
  });

  test("a literal stays one with `encodingIndicators: 'always'`", () => {
    const options: ToCDNOptions = { encodingIndicators: 'always' };
    expect(parse("h'01...02'").toCDN(options)).toBe("h'01...02'");
    expect(parse("888([h'01'_1, ...])").toCDN(options)).toBe(
      "888_1([_i h'01'_1,...])"
    );
    const source = "h'AB /c/ ...02'";
    expect(parse(source).toCDN({ ...options, preserveAll: true, indent })).toBe(
      source
    );
  });

  test('strings with an encoding indicator', () => {
    const { node, items } = elision('"a" + ... + "b"');
    items[0] = parse('"a"_1');
    expect(node.toCDN()).toBe('888(["a"_1,...,"b"])');
    expect(node.toCDN({ encodingIndicators: 'never' })).toBe('"a" + ... + "b"');
  });
});

describe('an elision that starts with `...`', () => {
  const NULL = 'd90378f6';
  const parse = (text: string) => CBOR.fromCDN(text) as CborEllipsis;
  const hex = (text: string) => bytesToHex(parse(text).toCBOR());

  test.each([
    ['... + "a"', `82${NULL}6161`],
    ['... + "a" + ...', `83${NULL}6161${NULL}`],
    ['... + "a" + `b` + ... + "c"', `84${NULL}626162${NULL}6163`],
    [`... + "a" + h'62' + ...`, `83${NULL}626162${NULL}`],
    ["... + h'01' + ...", `83${NULL}4101${NULL}`],
    ["... + h'01...02' + 'a'", `84${NULL}4101${NULL}420261`],
    ["... + b64'AQ==' + ... + h'02...'", `85${NULL}4101${NULL}4102${NULL}`],
    ['... + ... + "a"', `83${NULL}${NULL}6161`],
    ['... + <<1>> + "a" + ...', `84${NULL}41016161${NULL}`],
    // An elision that isn't part of the chain
    ['... + t1<<"a", ...>>', `82${NULL}d90378826161${NULL}`],
  ])('%s has one list of items', (text, items) => {
    expect(hex(text)).toBe(`d90378${items}`);
    expect(CBOR.fromCBOR(parse(text).toCBOR()).toCBOR()).toEqual(
      parse(text).toCBOR()
    );
  });

  test('it is the same as with t1/b1, and is one when read from CBOR', () => {
    for (const [chain, call] of [
      ['... + "a" + ...', 't1<<..., "a", ...>>'],
      ["... + h'01' + ... + 'a'", "b1<<..., h'01', ..., 'a'>>"],
    ] as const) {
      expect(hex(chain)).toBe(hex(call));
      const node = CBOR.fromCBOR(parse(chain).toCBOR());
      expect(node).toBeInstanceOf(CborEllipsis);
      expect(hex(node.toCDN())).toBe(hex(chain));
    }
  });

  test('it is written with + again', () => {
    const cases = [
      '... + "a" + ...',
      '... + "a" + "b" + ... + `c`',
      "... + h'AB' + ...",
      "... + 'x' + b64'AQ==' + h'01 ... 02' + ...",
      '... + ... + "a" + ...',
      "... + h'...' + h'01'",
      `... + zz'1' + "a" + ...`,
      '... + /1/ "a" + /2/ ... + /3/ "b"',
      "... + /1/ h'01 /2/ ...' + /3/ ...",
    ];
    for (const text of cases) {
      const out = CBOR.format(text, { preserveAll: true, indent: 2 });
      expect(out.replace(/\s+/g, ' ')).toBe(text);
      expect(hex(CBOR.format(text))).toBe(hex(text));
      expect(hex(CBOR.format(text, { modernConcat: true }))).toBe(hex(text));
    }
    expect(CBOR.format('... + "a" + ...')).toBe('... + "a" + ...');
    expect(CBOR.format("... + h'01' + ...")).toBe("h'...01...'");
  });

  test('a comment in a literal is kept if b1<<...>> is not possible', () => {
    const options = { modernConcat: true, preserveAll: true, indent: 2 };
    for (const text of [
      "... + ... + h'03 /c/ ...'",
      "h'01' + ... + ... + h'03 /c/ ...'",
    ])
      expect(CBOR.format(text, options)).toBe(text);
  });

  // Literals after a value, whose comments are only in their source
  test.each([
    "... + b1<<'a'>> + h'... /c/ 02'",
    "... + b1<<'a'>> + h'01 /c/ ...'",
    "... + <<1>> + h'01 /c/ ...' + h'AA /d/ BB'",
    "... + h'02'_1 + h'01 /c/ ...'",
    "... + ip'1.2.3.4' + h'01 /c/ ...'",
  ])('a comment in a literal is kept after a value: %s', (text) => {
    const all = { preserveAll: true, indent: 2 };
    for (const options of [
      all,
      { ...all, modernConcat: true },
      { preserveByteString: true, preserveComments: true, indent: 2 },
    ])
      expect(CBOR.format(text, options)).toBe(text);
    const always = CBOR.format(text, { ...all, encodingIndicators: 'always' });
    expect(hex(always)).toBe(hex(text));
    // Also if a callback is asked that changes nothing
    const itemOptions = () => undefined;
    expect(CBOR.format(text, { ...all, itemOptions })).toBe(text);
  });

  test('a byte string after a value keeps its encoding', () => {
    expect(
      CBOR.format("... + <<null>> + b64'Ag=='", { preserveConcatenation: true })
    ).toBe("... + <<null>> + b64'Ag'");
  });

  test('other elisions and joined strings before a literal', () => {
    for (const text of [
      '... + t1<<"a", ...>> + h\'01 /c/ ...\'',
      "... + h'01' + h'02'_1 + h'01 /c/ ...'",
      '... + <<1>> + ... + t1<<"a", ...>> + h\'01 /c/ 02\' + ...',
    ])
      for (const modernConcat of [false, true]) {
        const options = { preserveAll: true, indent: 2, modernConcat };
        const out = CBOR.format(text, options);
        expect(out).toMatch(/h'01 \/c\/ /);
        expect(hex(out), out).toBe(hex(text));
      }
  });

  test('what can be joined depends on how t1<<...>> is written', () => {
    const text = '... + t1<<"a">> + "b" + ...';
    expect(CBOR.format(text)).toBe(text);
    // Here it would be `... + "a" + "b" + ...`
    expect(CBOR.format(text, { encodingIndicators: 'never' })).toBe(
      '888([...,"a","b",...])'
    );
    // Neither would an elision remain one of its own
    const elision = '... + t1<<"a", ...>> + "b"';
    expect(CBOR.format(elision)).toBe(elision);
    expect(CBOR.format(elision, { encodingIndicators: 'never' })).toBe(
      '888([...,"a" + ...,"b"])'
    );
    expect(CBOR.format('... + "a"_1 + ...')).toBe('... + "a"_1 + ...');
  });

  test('a comment in a literal is kept with `preserveByteString` alone', () => {
    const options = {
      preserveByteString: true,
      preserveComments: true,
      indent: 2,
    };
    for (const text of [
      "... + h'01 /c/ ...02'",
      "... + ... + h'01 /c/ ...02'",
      "h'00' + h'01 /c/ ...02'",
      "... + h'00 /c/ 01'",
    ])
      expect(CBOR.format(text, options)).toBe(text);
    // Without one, the bytes are shown as one literal
    expect(CBOR.format("... + h'01 ...02'", options)).toBe("h'...01...02'");
  });

  test('a `_` after an ellipsis is skipped if not strict', () => {
    const text = '... + ... _ + "a", 2';
    const nodes = [...CBOR.fromCDNSeq(text, { strict: false, silent: true })];
    expect(nodes.map((n) => n.toCDN())).toEqual(['... + ... + "a"', '2']);
    expect(() => [...CBOR.fromCDNSeq(text)]).toThrow('bare _ is not a valid');
  });

  describe('comments in a literal that tag notation takes the place of', () => {
    // `... + 888(null)` is an error otherwise
    const options = {
      preserveAll: true,
      indent: 2,
      strict: false,
      silent: true,
    };
    const hexOf = (text: string) =>
      bytesToHex(CBOR.fromCDN(text, options).toCBOR());
    const lines = (...items: string[]) => `888([\n  ${items.join('\n  ')}\n])`;

    test.each([
      [
        "... + 888_2(null) + h'01 /c/ ...02'",
        lines('...,', '888_2(null),', "h'01',", '/c/ ...,', "h'02'"),
      ],
      [
        "... + ip<<'1.2.3.4' /a/>> + h'... /c/ 02'",
        lines('...,', "ip<<'1.2.3.4' /a/>>,", '...,', "/c/ h'02'"),
      ],
      [
        "... + 888_2(null) + h'/a/ 01 # it\\'s\n ... // b\n 02 /* c */'",
        lines(
          '...,',
          '888_2(null),',
          "/a/ h'01',",
          "# it's",
          '...,',
          '// b',
          "h'02' /* c */"
        ),
      ],
      [
        // Several literals, with bytes that are joined
        "... + 888_2(null) + h'AA /a/' + h'/b/ BB /c/ ... CC /d/' + h'DD /e/'",
        lines(
          '...,',
          '888_2(null),',
          "h'AA /a/' +",
          "  h'bb',",
          '/b/ /c/ ...,',
          "/d/ h'cc' +",
          "  h'DD /e/'"
        ),
      ],
    ])('%s', (text, expected) => {
      const formatted = CBOR.format(text, options);
      expect(formatted).toBe(expected);
      expect(hex(formatted)).toBe(hexOf(text));
    });

    test('with any options that lead to tag notation', () => {
      const text = "... + 888(/a/ null) + h'01 /c/ ...02' + h'03 /d/'";
      for (const other of [
        {},
        { appPrefix: false },
        { encodingIndicators: 'always' },
        { encodingIndicators: 'never' },
        { modernConcat: true },
        { preserveConcatenation: false },
        { itemOptions: () => ({ sqstr: 'none' }) },
      ] as ToCDNOptions[]) {
        const formatted = CBOR.format(text, { ...options, ...other });
        expect(formatted).toMatch(/^888(_1)?\(\[/);
        expect(formatted.match(/\/[a-z]\//g)).toEqual(['/a/', '/c/', '/d/']);
      }
    });

    test('are left out with the spelling of the literal', () => {
      const text = "... + 888_2(null) + h'01 /c/ ...02'";
      for (const other of [
        { preserveByteString: false },
        { preserveComments: false },
        { indent: undefined },
      ])
        expect(CBOR.format(text, { ...options, ...other })).not.toContain(
          '/c/'
        );
    });
  });

  describe('a literal of which only a part is left in the chain', () => {
    const changed = (text: string, change: (items: CborItem[]) => void) => {
      const node = parse(text);
      change((node.content as CborArray).items);
      return node;
    };
    const setWidth =
      (...indices: number[]) =>
      (items: CborItem[]) => {
        for (const i of indices) (items[i] as CborByteString).encodingWidth = 1;
      };

    test.each<[string, (items: CborItem[]) => void, string]>([
      ["... + h'01...02'", setWidth(1), "... + h'01'_1 + h'...02'"],
      [
        // Its bytes, but not the literal that they are joined with
        "... + h'0A ...02' + h'0B ...' + h'0C ...'",
        setWidth(1),
        "... + h'0a'_1 + h'...02' + h'0B ...' + h'0C ...'",
      ],
      [
        "... + h'01 ... 02 ... 03'",
        (items) => {
          setWidth(1)(items);
          items[2] = parse('<<5>>');
        },
        "... + h'01'_1 + <<5>> + h'02...03'",
      ],
    ])('%s', (text, change, expected) => {
      const node = changed(text, change);
      for (const options of [
        { preserveAll: true },
        { preserveAll: true, modernConcat: true },
      ]) {
        const written = node.toCDN(options);
        expect(written).toBe(expected);
        expect(hex(written)).toBe(bytesToHex(node.toCBOR()));
      }
    });

    test.each([[[1]], [[1, 3]]])('keeps its comments (%j)', (indices) => {
      const node = changed("... + h'01 /c/ ...02'", setWidth(...indices));
      const written = node.toCDN({ preserveAll: true, indent: 2 });
      expect(written).toContain('/c/ ...');
      expect(hex(written)).toBe(bytesToHex(node.toCBOR()));
    });

    test('only a string literal can start a chain without `...`', () => {
      const node = changed("... + b1<<h'09'>> + h'AB ... CD'", (items) =>
        items.unshift(...items.splice(1, 1))
      );
      const written = node.toCDN({ preserveAll: true });
      expect(hex(written)).toBe(bytesToHex(node.toCBOR()));
    });
  });

  test('`itemOptions` gets no internal options', () => {
    const seen: CdnItemContext['options'][] = [];
    for (const text of [
      '... + t1<<"a", ...>> + "b"',
      "... + 888_2(null) + h'01 /c/ ...02'",
    ])
      CBOR.format(text, {
        strict: false,
        silent: true,
        preserveAll: true,
        indent: 2,
        itemOptions: (_item, ctx) => {
          seen.push(ctx.options);
          return undefined;
        },
      });
    expect(seen.length).toBeGreaterThan(5);
    const other = parse('"x" + ...');
    // Without the function from above, which would add to `seen`
    for (const { itemOptions: _, ...options } of seen) {
      expect(Object.getOwnPropertySymbols(options)).toEqual([]);
      expect(other.toCDN(options as ToCDNOptions)).toBe('"x" + ...');
    }
  });

  test('a warning is on the part that it is about', () => {
    const lenient = (text: string) =>
      CBOR.fromCDN(text, { strict: false, silent: true }) as CborEllipsis;
    const warnings = (text: string) =>
      (lenient(text).content as CborArray).items.map((item) =>
        item.warnings?.map((w) => w.offset)
      );
    expect(warnings('... + ... _ + "a"')).toEqual([undefined, [10], undefined]);
    expect(warnings('... + 1 _ + ... + "a"')).toEqual([
      undefined,
      [6, 8],
      undefined,
      undefined,
    ]);
    // That about a string is on the whole chain, not on the next part
    const text = `... + h'01' + ... + "b" _ + ...`;
    expect(warnings(text)).toEqual(Array(5).fill(undefined));
    expect(lenient(text).warnings?.map((w) => w.offset)).toEqual([20, 24]);
  });

  describe('only what can stand for a string can be joined to it', () => {
    const lenient = { strict: false, silent: true };

    test.each([
      ['1', '1'],
      ['-1.5', '-1.5'],
      ['true', 'true'],
      ['simple(5)', 'simple(5)'],
      ['[1, [2]]', '[1,[2]]'],
      ['{1: 2}', '{1:2}'],
      ['100("a")', '100("a")'],
      ['888(null)', '...'],
      ['(_ "a")', '(_ "a")'],
      ["(_ h'01')", "(_ h'01')"],
      ['18446744073709551616', '18446744073709551616'],
    ])('... + %s', (part, item) => {
      for (const [text, offset] of [
        [`... + ${part}`, 6],
        [`... + ... + ${part}`, 12],
        [`... + ip'1.2.3.4' + ${part}`, 20],
      ] as const) {
        const error = 'expected string or byte string after +';
        expect(() => parse(text)).toThrow(error);
        expect(() => parse(text)).toThrow(`column ${offset + 1}`);

        // One warning, on the part as a whole
        const reported: number[] = [];
        const node = CBOR.fromCDN(text, {
          ...lenient,
          onWarning: (w) => void reported.push(w.offset!),
        }) as CborEllipsis;
        expect(reported).toEqual([offset]);
        const { items } = node.content as CborArray;
        expect(items.at(-1)!.warnings).toMatchObject([
          { offset, message: expect.stringContaining(error) as string },
        ]);
        expect(node.warnings).toBeUndefined();

        // It can be read again without `strict: false`
        const written = node.toCDN();
        if (part !== '888(null)') expect(written).toMatch(/^888\(\[/);
        expect(written).toContain(item);
        expect(hex(written)).toBe(bytesToHex(node.toCBOR()));
      }
    });

    test.each([
      '<<1,[2]>>',
      "ip'1.2.3.4'",
      "IP'1.2.3.0/24'",
      "DT'2020-01-01T00:00:00Z'",
      "dt'2020-01-01T00:00:00Z'",
      "float'3e00'",
      "zz'a'",
      'zz<<1, [2]>>',
      'ilts<<"a">>',
      't1<<"a", ...>>',
      '"a"_1',
      '""_',
      "''_",
    ])('... + %s is written like that again', (part) => {
      const text = `... + ${part}`;
      const options = { preserveAll: true };
      expect(CBOR.format(text, options)).toBe(text);
      for (const other of [
        {},
        { appPrefix: false },
        { encodingIndicators: 'always' },
        { modernConcat: true },
        { indent: 2, preserveAll: true },
        { itemOptions: () => undefined },
        { itemOptions: () => ({ appPrefix: false }) },
      ] as ToCDNOptions[])
        expect(hex(CBOR.format(text, other)), JSON.stringify(other)).toBe(
          hex(text)
        );
    });

    test('nor is anything else written, e.g. for what comes from CBOR', () => {
      for (const text of [
        '888([..., 1])',
        '888([..., [1], "a"])',
        '888([..., "a", 1, ...])',
        "888([..., h'01', {}, h'02'])",
        '888([..., 888([..., 1])])',
        '888([..., 888(["a", ...])])',
      ])
        for (const options of [
          {},
          { indent: 2 },
          { modernConcat: true },
          { preserveAll: true },
        ]) {
          const node = CBOR.fromCBOR(parse(text).toCBOR());
          expect(hex(node.toCDN(options))).toBe(hex(text));
        }
    });

    test('an app-sequence depends on how it is written', () => {
      const extensions = [same];
      const write = (text: string, options?: ToCDNOptions) =>
        CBOR.fromCDN(text, { extensions }).toCDN(options);
      const text = '... + same<<[1]>>';
      expect(write(text)).toBe(text);
      expect(write(text, { itemOptions: () => undefined })).toBe(text);
      const tag = '888([...,[1]])';
      expect(write(text, { encodingIndicators: 'never' })).toBe(tag);
      const itemOptions: ToCDNOptions['itemOptions'] = (item) =>
        item instanceof CborArray ? { encodingIndicators: 'never' } : undefined;
      expect(() =>
        CBOR.fromCDN(write(text, { itemOptions }), { extensions })
      ).not.toThrow();
    });

    // `expected` is with `preserveAll`. It has to be valid.
    test.each<[text: string, expected: string]>([
      ['same<<... + 1>>', '888([...,1])'],
      ['same<<[... + 1, 0x10]>>', '[888([...,1]),0x10]'],
      ['same<<same<<... + 1>>>>', '888([...,1])'],
      ['same<<... + [same<<0x10>>]>>', '888([...,[same<<0x10>>]])'],
      ['same<<... + same<<... + 1>>>>', '888([...,888([...,1])])'],
      ['52([... + 1])', '52([888([...,1])])'],
      ['99([... + 1])', '99([888([...,1])])'],
      ['same<<52([... + 1])>>', '52([888([...,1])])'],
      ['zz<<... + 1, 0x10>>', 'zz<<888([...,1]), 0x10>>'],
      // The source of what is next to it can still be used
      ['[... + 1, same<<0x10>>]', '[888([...,1]),same<<0x10>>]'],
      ['[same<<0x10>>, ... + 1]', '[same<<0x10>>,888([...,1])]'],
      ['... + [1] + same<<[0x10]>>', '888([...,[1],same<<[0x10]>>])'],
      ['same<<... + "a">>', 'same<<... + "a">>'],
    ])('the source around it is not written again: %s', (text, expected) => {
      const extensions = [same];
      const node = CBOR.fromCDN(text, { extensions, ...lenient });
      expect(node.toCDN({ preserveAll: true })).toBe(expected);
      for (const options of [
        {},
        { preserveAll: true },
        { preserveAll: true, indent: 2 },
        { preserveAll: true, itemOptions: () => undefined },
        { preserveAppPrefix: true, encodingIndicators: 'always' },
      ] as ToCDNOptions[])
        expect(
          CBOR.fromCDN(node.toCDN(options), { extensions }).toCBOR(),
          JSON.stringify(options)
        ).toEqual(node.toCBOR());
    });

    test('the comments in a source that is not used are kept', () => {
      const extensions = [same];
      for (const text of [
        'same<<... + /*c*/ 1>>',
        'same<<... + 1 /*c*/>>',
        'same<</*c*/ ... + 1>>',
        '52([... + /*c*/ 1])',
      ]) {
        const options = { extensions, preserveAll: true, indent: 2 } as const;
        const out = CBOR.fromCDN(text, { ...lenient, ...options }).toCDN(
          options
        );
        expect(out.split('/*c*/'), out).toHaveLength(2);
        expect(() => CBOR.fromCDN(out, { extensions })).not.toThrow();
      }
    });

    test('a float whose source is not used', () => {
      const half: CborExtension = {
        appStringPrefixes: ['half'],
        parseAppSequence: () => new CborFloat(0.5),
      };
      const write = (text: string) =>
        CBOR.fromCDN(text, { extensions: [half], ...lenient }).toCDN();
      expect(write('half<<... + "a">>')).toBe('half<<... + "a">>');
      expect(write('half<<... + 1>>')).toBe('0.5');
    });

    test('nor is that of a float in it that has got another width', () => {
      const first: CborExtension = {
        appStringPrefixes: ['first'],
        parseAppSequence: (_, [item]) => item!,
      };
      const one: CborExtension = {
        appStringPrefixes: ['one'],
        parseAppString: () => new CborFloat(1, { precision: 'half' }),
      };
      const extensions = [first, one];
      const text = "first<<one'', ... + 1>>";
      const node = CBOR.fromCDN(text, { extensions, ...lenient });
      // `first` may have changed it, which its source wouldn't say
      expect(node.toCDN()).toBe('1.0');
      const single = CBOR.fromCDN(`${text}_2`, { extensions, ...lenient });
      expect(bytesToHex(single.toCBOR())).toBe('fa3f800000');
      expect(hex(single.toCDN())).toBe('fa3f800000');
    });

    test('comments are written once if only the text shows that', () => {
      const extensions = [same];
      for (const [text, expected] of [
        ['... + same<</*c*/ 1>>', '888([\n  ...,\n  1 /*c*/\n])'],
        ['... + /*b*/ same<<1 /*c*/>>', undefined],
        ['... + same<</*b*/ 1>> + same<</*c*/ 2>>', undefined],
      ] as const) {
        const parsed = {
          extensions,
          preserveAll: true,
          strict: false,
        } as const;
        const node = CBOR.fromCDN(text, { ...parsed, silent: true });
        const out = node.toCDN({
          indent: 2,
          preserveAll: true,
          itemOptions: () => ({ sqstr: 'none' }),
        });
        if (expected) expect(out).toBe(expected);
        for (const comment of ['/*b*/', '/*c*/'])
          expect(out.split(comment).length, out).toBe(
            text.split(comment).length
          );
      }
    });

    test.each([
      { encodingIndicators: 'always' },
      { encodingIndicators: 'always', modernStreamSyntax: true },
      { appPrefix: false, modernStreamSyntax: true },
    ] as ToCDNOptions[])(
      'itemOptions gets the path of a chunk: %j',
      (options) => {
        const paths: unknown[] = [];
        parse("... + ilts<<'a'>>").toCDN({
          modernConcat: true,
          ...options,
          itemOptions(item, ctx) {
            if (item instanceof CborTextString) paths.push(ctx.path);
            return undefined;
          },
        });
        expect(paths).toEqual([[1, 0]]);
      }
    );

    test('nested ones are not rendered again for every level', () => {
      const depth = 40;
      const text = '... + same<<['.repeat(depth) + '1' + ']>>'.repeat(depth);
      const node = CBOR.fromCDN(text, { extensions: [same] });
      for (const changes of [CborArray, CborUint, CborEllipsis]) {
        let calls = 0;
        const out = node.toCDN({
          itemOptions: (item) => {
            calls++;
            return item instanceof changes ? { sqstr: 'none' } : undefined;
          },
        });
        expect(calls).toBeLessThan(10 * depth * depth);
        expect(CBOR.fromCDN(out, { extensions: [same] }).toCBOR()).toEqual(
          node.toCBOR()
        );
      }
      const bytes = node.toCBOR();
      expect(CBOR.fromCBOR(bytes).toCDN()).toMatch(/^888\(\[\.\.\.,\[888/);
    });
  });

  test('the kind of the first string counts', () => {
    expect(() => parse(`... + 'a' + ... + "b"`)).toThrow(
      'text string in a byte-string concatenation is not allowed'
    );
    expect(() => parse('... + "a" + ... + 1')).toThrow(
      'expected string or byte string after +'
    );
  });

  test('warnings about the strings are on the node', () => {
    const node = CBOR.fromCDN(`... + 'a' + ... + "b"`, {
      strict: false,
      silent: true,
    });
    expect(node.warnings).toHaveLength(1);
    expect(hex(node.toCDN())).toBe(hex("... + 'a' + ... + 'b'"));
  });

  test('a long chain needs no deep recursion', () => {
    const n = 20_000;
    const node = parse(`${'... + '.repeat(n)}"a" + ...`);
    expect((node.content as CborArray).items).toHaveLength(n + 2);
    const options = { indent: 2, inlineLeafContainers: true };
    const text = new CborArray([node]).toCDN(options);
    expect(text).toContain('... + "a" + ...');
    expect(parse(text).toCBOR().length).toBe(node.toCBOR().length + 1);
  });
});
