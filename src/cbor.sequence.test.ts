import { describe, test, expect, vi } from 'vitest';
import { CBOR } from './cbor';
import { CdnSyntaxError } from './cdn/errors';
import { Tokenizer } from './cdn/tokenizer';
import type { ParseWarning } from './types';
import type { CborItem } from './ast/CborItem';
import { CborArray } from './ast/CborArray';
import { CborUint } from './ast/CborUint';
import { CborMap } from './ast/CborMap';
import { same } from './extensions/same';

/** Convert a hex string (spaces allowed) to Uint8Array. */
function hex(s: string): Uint8Array {
  s = s.replace(/\s+/g, '');
  const result = new Uint8Array(s.length / 2);
  for (let i = 0; i < s.length; i += 2)
    result[i / 2] = parseInt(s.slice(i, i + 2), 16);
  return result;
}

// ─── fromCBORSeq ─────────────────────────────────────────────────────────

describe('CBOR.fromCBORSeq', () => {
  test('empty input yields no items', () => {
    const items = [...CBOR.fromCBORSeq(new Uint8Array([]))];
    expect(items).toHaveLength(0);
  });

  test('single item yields one item matching fromCBOR', () => {
    const bytes = hex('01'); // uint 1
    const [item, ...rest] = [...CBOR.fromCBORSeq(bytes)];
    expect(rest).toHaveLength(0);
    expect(item).toBeInstanceOf(CborUint);
    expect((item as CborUint).value).toBe(1n);
  });

  test('two concatenated items are yielded in order', () => {
    // uint 1 (0x01) followed by uint 2 (0x02)
    const bytes = hex('01 02');
    const items = [...CBOR.fromCBORSeq(bytes)];
    expect(items).toHaveLength(2);
    expect((items[0] as CborUint).value).toBe(1n);
    expect((items[1] as CborUint).value).toBe(2n);
  });

  test('three items: start/end offsets are correct', () => {
    // uint 1 (0x01), uint 2 (0x02), uint 3 (0x03)
    const bytes = hex('01 02 03');
    const items = [...CBOR.fromCBORSeq(bytes)];
    expect(items).toHaveLength(3);
    expect(items[0]!.start).toBe(0);
    expect(items[0]!.end).toBe(1);
    expect(items[1]!.start).toBe(1);
    expect(items[1]!.end).toBe(2);
    expect(items[2]!.start).toBe(2);
    expect(items[2]!.end).toBe(3);
  });

  test('complex items (maps) are decoded correctly', () => {
    // {"a": 1} encoded as CBOR, twice concatenated
    const single = CBOR.fromJS({ a: 1 }).toCBOR();
    const seq = new Uint8Array([...single, ...single]);
    const items = [...CBOR.fromCBORSeq(seq)];
    expect(items).toHaveLength(2);
    expect(items[0]).toBeInstanceOf(CborMap);
    expect(items[1]).toBeInstanceOf(CborMap);
    expect(items[0]!.toJS()).toEqual({ a: 1 });
    expect(items[1]!.toJS()).toEqual({ a: 1 });
  });

  test('accepts ArrayBuffer', () => {
    const bytes = hex('01 02');
    const buf = bytes.buffer;
    const items = [...CBOR.fromCBORSeq(buf)];
    expect(items).toHaveLength(2);
  });

  test('options are forwarded to each item decode', () => {
    const bytes = hex('01 02');
    const warnings: unknown[] = [];
    const items = [
      ...CBOR.fromCBORSeq(bytes, {
        onWarning: (w) => warnings.push(w),
        silent: true,
      }),
    ];
    expect(items).toHaveLength(2);
  });
});

// ─── fromCDNSeq ─────────────────────────────────────────────────────────

describe('CBOR.fromCDNSeq', () => {
  test.each([
    [1, "1 same<<unk'a'>>_1 2"],
    [1, '1 same<<300>>_0 2'],
    [1, "1 dt'x' 2"],
    [1, "1 unk'a'_1 2"],
    [1, '1 simple(5_1) 2'],
    [1, "1 b64'AB' 2"],
    [1, String.raw`1 "\x41" 2`],
    // Reported by the sequence itself
    [0, ', 1'],
    [1, '1[2]'],
    [1, '1 ]'],
  ])('what onWarning() throws gets to the caller: %i, %s', (count, text) => {
    // `CdnSyntaxError` is what the errors in the text are, too
    for (const error of [
      new Error('stop'),
      new SyntaxError('stop'),
      new CdnSyntaxError('stop'),
    ]) {
      const onWarning = vi.fn(() => {
        if (onWarning.mock.calls.length === 1) throw error;
      });
      const items: CborItem[] = [];
      let thrown: unknown;
      try {
        for (const item of CBOR.fromCDNSeq(text, {
          extensions: [same],
          strict: false,
          onWarning,
        }))
          items.push(item);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(error);
      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(items).toHaveLength(count);
    }
  });

  test('empty string yields no items', () => {
    expect([...CBOR.fromCDNSeq('')]).toHaveLength(0);
  });

  test('whitespace-only string yields no items', () => {
    expect([...CBOR.fromCDNSeq('   \n  ')]).toHaveLength(0);
  });

  test('single item yields one item', () => {
    const items = [...CBOR.fromCDNSeq('42')];
    expect(items).toHaveLength(1);
    expect(items[0]!.toJS()).toBe(42);
  });

  test('comma-separated items', () => {
    const items = [...CBOR.fromCDNSeq('1, 2, 3')];
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.toJS())).toEqual([1, 2, 3]);
  });

  test('whitespace-separated items (no comma)', () => {
    const items = [...CBOR.fromCDNSeq('1 2 3')];
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.toJS())).toEqual([1, 2, 3]);
  });

  test('newline-separated items (JSONL style)', () => {
    const text = '{"a": 1}\n{"b": 2}\n{"c": 3}';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items[0]!.toJS()).toEqual({ a: 1 });
    expect(items[1]!.toJS()).toEqual({ b: 2 });
    expect(items[2]!.toJS()).toEqual({ c: 3 });
  });

  test('leading and trailing whitespace is ignored', () => {
    const items = [...CBOR.fromCDNSeq('  1, 2  ')];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('# line comment between items', () => {
    const text = '1 # first\n, 2 # second\n, 3';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.toJS())).toEqual([1, 2, 3]);
  });

  test('// line comment between items', () => {
    const text = '1 // first\n2 // second\n3';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.toJS())).toEqual([1, 2, 3]);
  });

  test('/* */ block comment between items', () => {
    const text = '1 /* between */ 2';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('complex CDN items (maps, arrays)', () => {
    const text = '{"x": 1}, [1, 2, 3], "hello"';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items[0]!.toJS()).toEqual({ x: 1 });
    expect(items[1]!.toJS()).toEqual([1, 2, 3]);
    expect(items[2]!.toJS()).toBe('hello');
  });

  test('RFC 7464 JSON Sequence: RS (0x1E) as separator', () => {
    const text = '\x1e{"a":1}\n\x1e{"b":2}\n\x1e{"c":3}\n';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items[0]!.toJS()).toEqual({ a: 1 });
    expect(items[1]!.toJS()).toEqual({ b: 2 });
    expect(items[2]!.toJS()).toEqual({ c: 3 });
  });

  test('comma is optional — no double-comma consumed', () => {
    // Two commas in a row would be a syntax error (second comma is not a separator)
    // Verify that a single comma between items works correctly
    const items = [...CBOR.fromCDNSeq('1,2')];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('toCBOR() on yielded items works', () => {
    const items = [...CBOR.fromCDNSeq('1, 2')];
    const seq = new Uint8Array([...items[0]!.toCBOR(), ...items[1]!.toCBOR()]);
    const back = [...CBOR.fromCBORSeq(seq)];
    expect(back.map((i) => i.toJS())).toEqual([1, 2]);
  });

  // ── MSC (separator) requirement ────────────────────────────────────────────

  test('adjacent items without separator throw in strict mode', () => {
    expect(() => [...CBOR.fromCDNSeq('1true')]).toThrow(SyntaxError);
    expect(() => [...CBOR.fromCDNSeq('1[]')]).toThrow(SyntaxError);
    expect(() => [...CBOR.fromCDNSeq('{}[]')]).toThrow(SyntaxError);
  });

  test('adjacent items without separator warn in non-strict mode', () => {
    const warnings: string[] = [];
    const items = [
      ...CBOR.fromCDNSeq('1true', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        silent: true,
      }),
    ];
    expect(items).toHaveLength(2);
    expect(items[0]!.toJS()).toBe(1);
    expect(items[1]!.toJS()).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('separated');
  });

  // ── Unterminated comments ──────────────────────────────────────────────────

  test('unterminated /* comment after item throws in strict mode', () => {
    expect(() => [...CBOR.fromCDNSeq('1 /* unterminated')]).toThrow(
      SyntaxError
    );
  });

  test('unterminated / comment after item throws in strict mode', () => {
    expect(() => [...CBOR.fromCDNSeq('1 / unterminated')]).toThrow(SyntaxError);
  });

  test('unterminated /* between items throws in strict mode', () => {
    // comment is in separator position (after comma), so only found after the item
    expect(() => [...CBOR.fromCDNSeq('1, /* unterminated')]).toThrow(
      SyntaxError
    );
  });

  test('unterminated /* comment warns and stops in non-strict mode', () => {
    // The item before the comment is complete, so it isn't lost
    const warnings: string[] = [];
    const items = [
      ...CBOR.fromCDNSeq('1 /* unterminated', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        silent: true,
      }),
    ];
    expect(items.map((i) => i.toJS())).toEqual([1]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('unterminated');
  });

  test('unterminated /* in separator warns, items before it are yielded', () => {
    // Comment is in separator position: found after the item.
    // Items successfully parsed before the separator are yielded.
    const warnings: string[] = [];
    const items = [
      ...CBOR.fromCDNSeq('1, /* unterminated', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        silent: true,
      }),
    ];
    expect(items).toHaveLength(1);
    expect(items[0]!.toJS()).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('unterminated');
  });

  test('unterminated / comment warns and stops in non-strict mode', () => {
    const warnings: string[] = [];
    const items = [
      ...CBOR.fromCDNSeq('1 / unterminated', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        silent: true,
      }),
    ];
    expect(items.map((i) => i.toJS())).toEqual([1]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('unterminated');
  });

  // ── Comment preservation (preserveComments) ───────────────────────────────

  describe('preserveComments', () => {
    // Comments are only emitted when indent enables pretty-printing.
    const roundtrip = (text: string): string[] =>
      [...CBOR.fromCDNSeq(text, { preserveComments: true })].map((item) =>
        item.toCDN({ preserveComments: true, indent: 2 })
      );

    test('leading comment before the first item is preserved', () => {
      expect(roundtrip('# top\n1')).toEqual(['# top\n1']);
    });

    test('same-line comment stays trailing on the previous item', () => {
      expect(roundtrip('1 # trail\n2')).toEqual(['1 # trail', '2']);
    });

    test('comment on its own line becomes leading of the next item', () => {
      expect(roundtrip('1\n# lead\n2')).toEqual(['1', '# lead\n2']);
    });

    test('comment on its own line is not duplicated as a dangling comment of the previous container item', () => {
      // Regression: parsing a sequence item with `allowTrailing: true` used
      // to let the tokenizer's one-token lookahead past the item's closing
      // bracket leak the following comment into that item's own comments
      // (as a spurious "dangling" one, since a container item — unlike a
      // scalar — renders dangling comments before its closing bracket).
      // fromCDNSeq already assigns the same comment as the next item's
      // leading comment, so it appeared twice.
      expect(roundtrip('{"a":1}\n# lead\n2')).toEqual([
        '{\n  "a": 1\n}',
        '# lead\n2',
      ]);
      expect(roundtrip('[1]\n# lead\n2')).toEqual(['[\n  1\n]', '# lead\n2']);
    });

    test('block comments round-trip across items', () => {
      // /* a */ and 1 were on the same source line, so the leading comment
      // stays inline instead of getting pushed onto its own line above.
      expect(roundtrip('/* a */ 1 /* b */ 2')).toEqual([
        '/* a */ 1 /* b */',
        '2',
      ]);
    });

    test('comments after the last item belong to it', () => {
      expect(roundtrip('1\n# footer\n')).toEqual(['1\n# footer']);
    });

    test('comment-only input yields no items', () => {
      expect(roundtrip('# only comment\n')).toEqual([]);
    });

    test('comma-separated items keep leading comments', () => {
      expect(roundtrip('1,\n# lead\n2')).toEqual(['1', '# lead\n2']);
    });

    test('comments after the comma stay with the item before it', () => {
      expect(roundtrip('1, # one\n[2] /* a */, /* b */\n# lead\n3,')).toEqual([
        '1 # one',
        '[\n  2\n] /* a */ /* b */',
        '# lead\n3',
      ]);
      expect(roundtrip('1, // last')).toEqual(['1 // last']);
    });

    test.each([
      ['1, /* a: */ # b\n2', ['1 /* a: */ # b', '2']],
      ['1, /a:/ /b/ 2', ['1 /a:/ /b/', '2']],
      ['1 /a:/, /b:/ /c/ 2', ['1 /a:/ /b:/ /c/', '2']],
    ])('a colon in a comment makes no difference: %j', (text, expected) => {
      expect(roundtrip(text)).toEqual(expected);
    });

    test('comments before something that is not readable are kept', () => {
      const items: string[] = [];
      expect(() => {
        for (const item of CBOR.fromCDNSeq('[1] # a\n@', {
          preserveComments: true,
        }))
          items.push(item.toCDN({ preserveComments: true, indent: 2 }));
      }).toThrow(CdnSyntaxError);
      expect(items).toEqual(['[\n  1\n] # a']);
    });

    test('a comment on its own line before the comma', () => {
      expect(roundtrip('1\n# lead\n, 2')).toEqual(['1', '# lead\n2']);
    });

    test('without preserveComments comments are still skipped', () => {
      const items = [...CBOR.fromCDNSeq('# a\n1\n# b\n2')];
      expect(items.map((i) => i.toCDN())).toEqual(['1', '2']);
    });

    test('single-line output (no indent) strips comments', () => {
      const items = [
        ...CBOR.fromCDNSeq('# a\n1 # b\n2', { preserveComments: true }),
      ];
      expect(items.map((i) => i.toCDN({ preserveComments: true }))).toEqual([
        '1',
        '2',
      ]);
    });

    test('unterminated comment after last item still throws in strict mode', () => {
      expect(() => [
        ...CBOR.fromCDNSeq('1 /* unterminated', { preserveComments: true }),
      ]).toThrow(SyntaxError);
    });

    test('preserveAll alone captures item-boundary comments, without preserveComments', () => {
      // Regression: the capture check only consulted preserveComments/
      // comments, not preserveAll, so a leading/between-item comment
      // was skipped by the tokenizer before parseCDN() ever saw it.
      const items = [
        ...CBOR.fromCDNSeq('# top\n1\n# between\n2', { preserveAll: true }),
      ];
      expect(
        items.map((i) => i.toCDN({ preserveAll: true, indent: 2 }))
      ).toEqual(['# top\n1', '# between\n2']);
    });
  });

  // ── Leading / trailing comma (ABNF: seq = S [item *(MSC item) SOC]) ──────────
  // SOC = S ["," S]  →  trailing comma is VALID per spec

  test('trailing comma is valid (SOC)', () => {
    // {} + SOC(",") — all valid
    expect([...CBOR.fromCDNSeq('1,')].map((i) => i.toJS())).toEqual([1]);
    expect([...CBOR.fromCDNSeq('1, ')].map((i) => i.toJS())).toEqual([1]);
    expect([...CBOR.fromCDNSeq('1, 2, 3,')].map((i) => i.toJS())).toEqual([
      1, 2, 3,
    ]);
  });

  test('leading comma throws in strict mode', () => {
    expect(() => [...CBOR.fromCDNSeq(',1')]).toThrow(SyntaxError);
    expect(() => [...CBOR.fromCDNSeq(', 1')]).toThrow(SyntaxError);
  });

  test('comma-only input throws in strict mode (leading comma)', () => {
    expect(() => [...CBOR.fromCDNSeq(',')]).toThrow(SyntaxError);
  });

  test('leading comma warns and still yields items in non-strict mode', () => {
    const warnings: string[] = [];
    const items = [
      ...CBOR.fromCDNSeq(',1', {
        strict: false,
        onWarning: (w) => warnings.push(w.message),
        silent: true,
      }),
    ];
    expect(items).toHaveLength(1);
    expect(items[0]!.toJS()).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('leading comma');
  });

  // ── The same separators as in an array ─────────────────────────────────────

  test.each([
    ' ',
    ',',
    '\u00a0',
    '\f',
    '\u2028',
    ' /a\\/b/ ',
    '/* a */',
    ' # a\n',
    ', // a\n',
    '',
    ',,',
  ])('items separated by %j', (separator) => {
    const text = `[1]${separator}"a"`;
    const parse = (f: () => unknown): unknown => {
      try {
        return f();
      } catch (e) {
        return (e as CdnSyntaxError).offset;
      }
    };
    const expected = parse(() => CBOR.fromCDN(`[${text}\n]`).toJS());
    const found = parse(() =>
      [...CBOR.fromCDNSeq(text)].map((item) => item.toJS())
    );
    expect(found).toEqual(
      typeof expected === 'number' ? expected - 1 : expected
    );
  });

  // ── Problems ───────────────────────────────────────────────────────────────

  const collect = (text: string, strict: boolean) => {
    const values: unknown[] = [];
    const warnings: ParseWarning[] = [];
    let error: unknown;
    try {
      for (const item of CBOR.fromCDNSeq(text, {
        strict,
        onWarning: (w) => warnings.push(w),
      }))
        values.push(item.toJS());
    } catch (e) {
      error = e;
    }
    return { values, warnings, error };
  };

  test.each([
    [',1', [1], { offset: 0, line: 1, column: 1, endOffset: 1 }],
    ['1\n2true', [1, 2, true], { offset: 3, line: 2, column: 2, endOffset: 7 }],
  ])('%j is reported with its position', (text, values, position) => {
    const lenient = collect(text, false);
    expect(lenient.values).toEqual(values);
    expect(lenient.warnings).toHaveLength(1);
    expect(lenient.warnings[0]).toMatchObject(position);
    expect(lenient.warnings[0]!.fatal).toBeUndefined();
    const { error } = collect(text, true);
    expect(error).toBeInstanceOf(CdnSyntaxError);
    expect(error).toMatchObject(position);
  });

  test.each([
    ['1 [2] @ 3', [1, [2]], 6],
    ['1 [2] /* a', [1, [2]], 6],
    ['1 [2], / a', [1, [2]], 7],
    ['1 [2], @ 3', [1, [2]], 7],
    ['1 "a" "b', [1, 'a'], 8],
    ['1 "a" + "b', [1], 10],
    ['1 [2, @', [1], 6],
    ['@', [], 0],
  ])('all complete items of %j are returned', (text, values, offset) => {
    const lenient = collect(text, false);
    expect(lenient.values).toEqual(values);
    expect(lenient.error).toBeUndefined();
    expect(lenient.warnings).toHaveLength(1);
    expect(lenient.warnings[0]).toMatchObject({ fatal: true, offset });
    const strict = collect(text, true);
    expect(strict.values).toEqual(values);
    expect(strict.error).toMatchObject({ offset });
  });

  test('a problem is reported once, and for the item that has it', () => {
    const warnings: ParseWarning[] = [];
    const items = [
      ...CBOR.fromCDNSeq('1 "\\q" 2', {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }),
    ];
    expect(warnings).toHaveLength(1);
    expect(items.map((i) => i.warnings?.length)).toEqual([
      undefined,
      1,
      undefined,
    ]);
  });

  test.each([
    ['123(0) @', 1, [1]],
    ['[123(0)] @', 1, [[1]]],
    ['123(0), @', 1, [1]],
    ['[123(0) @', 1, []],
  ])('%j calls the extension %d time(s)', (text, calls, values) => {
    let called = 0;
    const extension = {
      tagNumbers: [123n],
      parseTag: () => CBOR.fromJS(++called),
    };
    const items = CBOR.fromCDNSeq(text, {
      extensions: [extension],
      strict: false,
      silent: true,
    });
    expect([...items].map((item) => item.toJS())).toEqual(values);
    expect(called).toBe(calls);
  });

  test.each(["ip'x' @", "ip'x', @", "[ip'x' @"])(
    'the problems of an item before what is not readable: %s',
    (text) => {
      const { warnings } = collect(text, false);
      expect(warnings.map((w) => [w.offset, w.fatal])).toEqual([
        [text.indexOf('ip'), undefined],
        [text.indexOf('@'), true],
      ]);
      expect(warnings[0]!.message).toContain('invalid IPv6 address');
    }
  );

  test.each(['[1 @', '{1 @', '{1: @', '<<1 @', "ip<<'a' @", '1(@', '(_ "a" @'])(
    'what makes %j incomplete is what is not readable',
    (text) => {
      const { warnings } = collect(text, false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.offset).toBe(text.indexOf('@'));
      expect(collect(text, true).error).toMatchObject({
        offset: text.indexOf('@'),
      });
    }
  );

  test.each([false, true])(
    'comments are not kept longer than needed (preserveComments: %s)',
    (preserveComments) => {
      const peek = vi.spyOn(Tokenizer.prototype, 'peek');
      try {
        let count = 0;
        const text = '1 # a\n# b\n'.repeat(100);
        for (const _ of CBOR.fromCDNSeq(text, { preserveComments })) {
          const tokenizer = peek.mock.contexts[0] as Tokenizer;
          expect(tokenizer.comments.length).toBeLessThanOrEqual(1);
          count++;
        }
        expect(count).toBe(100);
      } finally {
        peek.mockRestore();
      }
    }
  );

  test('an error without a position is reported at its item', () => {
    const { warnings } = collect('1\n 5_(2)', false);
    expect(warnings.at(-1)).toMatchObject({ fatal: true, line: 2 });
  });

  // Took more than the time limit when the text before was searched or its
  // lines were counted for each item
  test.each([
    ['at the end of the line', '{"a": 1} # c\n'],
    ['on their own line', '# c\n1\n'],
    ['after another comment', '1\n/* a */ # b\n'],
    ['in an empty map', '{ # c\n}\n'],
    ['at the start of an array', '[\n# c\n1]\n'],
  ])('many items with comments %s', (_, item) => {
    const n = 100_000;
    const text = item.repeat(n);
    const count = (node: CborItem) =>
      JSON.stringify(node.comments ?? {}).split('"text"').length - 1;
    let items = 0;
    let comments = 0;
    for (const node of CBOR.fromCDNSeq(text, { preserveComments: true })) {
      items++;
      comments += count(node);
      if (node instanceof CborArray) comments += count(node.items[0]!);
    }
    expect(items).toBe(n);
    // Those after the last item, on a later line, belong to nothing
    expect(comments).toBeGreaterThanOrEqual(
      item.match(/ [abc]/g)!.length * n - 2
    );
  });

  test.each(['1, "\\q"', '1 "\\q"', '1 # c\n"\\q"', '1 "\\q" @'])(
    'the warnings of the next item come with that item: %s',
    (text) => {
      for (const strict of [true, false]) {
        const warnings: ParseWarning[] = [];
        const items = CBOR.fromCDNSeq(text, {
          strict,
          preserveComments: true,
          onWarning: (w) => warnings.push(w),
        });
        expect(items.next().value?.toJS()).toBe(1);
        expect(warnings).toEqual([]);
        if (strict) expect(() => items.next()).toThrow(/unknown escape/);
        else expect(items.next().value?.toJS()).toBe('q');
        expect(warnings.map((w) => w.offset)).toEqual([text.indexOf('\\')]);
      }
    }
  );

  test.each([
    ['[1"\\q"]', 2],
    ['{"a": 1"\\q": 2}', 7],
    ['["a" "\\q\\v"]', 6],
    ['["\\q" "\\v"]', 2],
    ['1, "\\q\\v', 4],
  ])('strict: what is reported first is thrown: %s', (text, offset) => {
    const { error, warnings } = collect(text, true);
    expect(warnings.map((w) => w.offset)).toEqual([offset]);
    expect(error).toMatchObject({ name: 'CdnSyntaxError', offset });
  });

  test('strict: only the first warning of the next item is kept', () => {
    // Each one would be reported by calling this, and throws in strict mode
    const held = (strict: boolean) => {
      const tokenizer = new Tokenizer('"\\q\\q\\q"', {
        holdWarnings: strict ? 'first' : 'all',
      });
      const offsets: number[] = [];
      tokenizer.onEscapeWarning = (_, offset) => offsets.push(offset);
      tokenizer.peek();
      expect(offsets).toEqual([]);
      tokenizer.consume();
      return offsets;
    };
    expect(held(true)).toEqual([1]);
    expect(held(false)).toEqual([1, 3, 5]);
  });

  test('warnings are reported in the order of the text', () => {
    const { warnings } = collect("ip'x' \"\\q\" 5_ '\\q'", false);
    expect(warnings.map((w) => w.offset)).toEqual([0, 7, 12, 15]);
  });

  // ── RS (0x1E) not corrupting string contents ───────────────────────────────

  test('RS inside string content is NOT silently converted to space', () => {
    // "a\x1eb" is not valid CDN (unescaped control character in text string)
    // With the old global-replace approach it became "a b" (silently valid).
    // With the new per-token approach the tokenizer rejects it.
    expect(() => [...CBOR.fromCDNSeq('"a\x1eb"')]).toThrow();
  });

  test('RS as separator between items still works', () => {
    const text = '\x1e1\x1e2\x1e3';
    const items = [...CBOR.fromCDNSeq(text)];
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.toJS())).toEqual([1, 2, 3]);
  });
});

// ─── fromHexDumpSeq ───────────────────────────────────────────────────────────

describe('CBOR.fromHexDumpSeq', () => {
  test('empty hex dump yields no items', () => {
    expect([...CBOR.fromHexDumpSeq('')]).toHaveLength(0);
  });

  test('single item from hex dump', () => {
    const items = [...CBOR.fromHexDumpSeq('01')];
    expect(items).toHaveLength(1);
    expect(items[0]!.toJS()).toBe(1);
  });

  test('two concatenated items from hex dump', () => {
    const items = [...CBOR.fromHexDumpSeq('01 02')];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('strips -- comments', () => {
    const dump = '01 -- uint 1\n02 -- uint 2';
    const items = [...CBOR.fromHexDumpSeq(dump)];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('strips # comments', () => {
    const dump = '01 # uint 1\n02 # uint 2';
    const items = [...CBOR.fromHexDumpSeq(dump)];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('strips // comments', () => {
    const dump = '01 // uint 1\n02 // uint 2';
    const items = [...CBOR.fromHexDumpSeq(dump)];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.toJS())).toEqual([1, 2]);
  });

  test('longer tokens (multi-byte items)', () => {
    // {"a":1} in CBOR = a1 61 61 01
    const single = CBOR.fromJS({ a: 1 }).toCBOR();
    const hexStr = Array.from(single)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');
    const dump = `${hexStr}\n${hexStr}`;
    const items = [...CBOR.fromHexDumpSeq(dump)];
    expect(items).toHaveLength(2);
    expect(items[0]!.toJS()).toEqual({ a: 1 });
    expect(items[1]!.toJS()).toEqual({ a: 1 });
  });

  test('instance fromHexDumpSeq propagates _defaults', () => {
    const cbor = new CBOR({ silent: true });
    const items = [...cbor.fromHexDumpSeq('01 02')];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item._defaults).toMatchObject({ silent: true });
    }
  });
});

// ─── Instance API ─────────────────────────────────────────────────────────────

describe('CBOR instance fromCBORSeq / fromCDNSeq', () => {
  test('instance fromCBORSeq propagates _defaults', () => {
    const cbor = new CBOR({ silent: true });
    const bytes = hex('01 02');
    const items = [...cbor.fromCBORSeq(bytes)];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item._defaults).toMatchObject({ silent: true });
    }
  });

  test('instance fromCDNSeq propagates _defaults', () => {
    const cbor = new CBOR({ silent: true });
    const items = [...cbor.fromCDNSeq('1, 2')];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item._defaults).toMatchObject({ silent: true });
    }
  });

  test('instance fromCDNSeq applies instance extensions', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const items = [...cbor.fromCDNSeq("DT'2024-01-01T00:00:00Z', 42")];
    expect(items).toHaveLength(2);
    expect(items[0]!.toJS()).toBeInstanceOf(Date);
    expect(items[1]!.toJS()).toBe(42);
  });
});

describe('CBOR.decodeSeq', () => {
  test('empty input yields no values', () => {
    expect([...CBOR.decodeSeq(new Uint8Array())]).toEqual([]);
  });

  test('single item yields one JS value', () => {
    const bytes = CBOR.encode(42);
    expect([...CBOR.decodeSeq(bytes)]).toEqual([42]);
  });

  test('multiple concatenated items yield JS values in order', () => {
    const a = CBOR.encode({ x: 1 });
    const b = CBOR.encode([2, 3]);
    const c = CBOR.encode('hello');
    const seq = new Uint8Array([...a, ...b, ...c]);
    expect([...CBOR.decodeSeq(seq)]).toEqual([{ x: 1 }, [2, 3], 'hello']);
  });

  test('ToJSOptions are forwarded', () => {
    const bytes = CBOR.encode(42n);
    const [val] = [...CBOR.decodeSeq(bytes, { integerAs: 'number' })];
    expect(val).toBe(42);
  });

  test('instance decodeSeq merges defaults', () => {
    const cbor = new CBOR({ integerAs: 'number' });
    const bytes = CBOR.encode(99n);
    const [val] = [...cbor.decodeSeq(bytes)];
    expect(val).toBe(99);
  });

  test('reviver is called once at root per sequence item', () => {
    const a = CBOR.encode({ x: 1 });
    const b = CBOR.encode({ x: 2 });
    const c = CBOR.encode({ x: 3 });
    const roots: unknown[] = [];
    const values = [
      ...CBOR.decodeSeq(new Uint8Array([...a, ...b, ...c]), {
        reviver(key, value) {
          if (key === '') roots.push(value);
          return value;
        },
      }),
    ];
    expect(values).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
    expect(roots).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
  });
});

describe('CBOR.parseSeq', () => {
  test('empty string yields no values', () => {
    expect([...CBOR.parseSeq('')]).toEqual([]);
    expect([...CBOR.parseSeq('  ')]).toEqual([]);
  });

  test('single item yields one JS value', () => {
    expect([...CBOR.parseSeq('42')]).toEqual([42]);
  });

  test('comma-separated items yield JS values in order', () => {
    expect([...CBOR.parseSeq('1, "two", [3]')]).toEqual([1, 'two', [3]]);
  });

  test('newline-separated items (JSONL style)', () => {
    const text = '{"a":1}\n{"b":2}\n{"c":3}';
    expect([...CBOR.parseSeq(text)]).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });

  test('ToJSOptions are forwarded', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const [val] = [...cbor.parseSeq("DT'2024-01-01T00:00:00Z'")];
    expect(val).toBeInstanceOf(Date);
  });

  test('instance parseSeq merges defaults', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const values = [...cbor.parseSeq("DT'2024-01-01T00:00:00Z', 42")];
    expect(values).toHaveLength(2);
    expect(values[0]).toBeInstanceOf(Date);
    expect(values[1]).toBe(42);
  });

  test('reviver is called once at root per sequence item', () => {
    const roots: unknown[] = [];
    const values = [
      ...CBOR.parseSeq('{"x":1}, {"x":2}, {"x":3}', {
        reviver(key, value) {
          if (key === '') roots.push(value);
          return value;
        },
      }),
    ];
    expect(values).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
    expect(roots).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
  });
});

describe('CBOR.compile', () => {
  test('empty string returns empty Uint8Array', () => {
    expect(CBOR.compile('')).toEqual(new Uint8Array());
    expect(CBOR.compile('  ')).toEqual(new Uint8Array());
  });

  test('single item produces the same bytes as encode', () => {
    expect(CBOR.compile('[1, 2, 3]')).toEqual(CBOR.encode([1, 2, 3]));
  });

  test('CDN Sequence produces concatenated CBOR Sequence bytes', () => {
    const result = CBOR.compile('1, "two", [3]');
    const expected = new Uint8Array([
      ...CBOR.encode(1),
      ...CBOR.encode('two'),
      ...CBOR.encode([3]),
    ]);
    expect(result).toEqual(expected);
  });

  test('output round-trips through decodeSeq', () => {
    const bytes = CBOR.compile('{"a":1}\n{"b":2}\n{"c":3}');
    expect([...CBOR.decodeSeq(bytes)]).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });

  test('strict:false and onWarning are forwarded', () => {
    const warnings: string[] = [];
    const bytes = CBOR.compile('1true', {
      strict: false,
      onWarning: (w) => warnings.push(w.message),
    });
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain('separated');
    expect(bytes).toEqual(
      new Uint8Array([...CBOR.encode(1), ...CBOR.encode(true)])
    );
  });

  test('instance compile merges defaults', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const bytes = cbor.compile("DT'2024-01-01T00:00:00Z'");
    expect(bytes).toEqual(
      CBOR.fromCDN("DT'2024-01-01T00:00:00Z'", {
        extensions: [CBOR.dt_as_Date],
      }).toCBOR()
    );
  });
});

describe('CBOR.decompile', () => {
  test('empty input returns empty string', () => {
    expect(CBOR.decompile(new Uint8Array())).toBe('');
  });

  test('single item produces the same CDN as fromCBOR().toCDN()', () => {
    const bytes = CBOR.encode([1, 2, 3]);
    expect(CBOR.decompile(bytes)).toBe(CBOR.fromCBOR(bytes).toCDN());
  });

  test('CBOR Sequence produces newline-joined CDN items', () => {
    const seq = new Uint8Array([
      ...CBOR.encode(1),
      ...CBOR.encode('two'),
      ...CBOR.encode([3]),
    ]);
    expect(CBOR.decompile(seq)).toBe('1\n"two"\n[3]');
  });

  test('output round-trips through compile', () => {
    const original = new Uint8Array([
      ...CBOR.encode({ a: 1 }),
      ...CBOR.encode({ b: 2 }),
    ]);
    const cdn = CBOR.decompile(original);
    expect(CBOR.compile(cdn)).toEqual(original);
  });

  test('toCDN options are forwarded', () => {
    const bytes = CBOR.encode({ x: 1 });
    const result = CBOR.decompile(bytes, { indent: 2 });
    expect(result).toContain('\n');
  });

  test('instance decompile merges defaults', () => {
    const cbor = new CBOR({ indent: 2 });
    const bytes = CBOR.encode({ x: 1 });
    expect(cbor.decompile(bytes)).toContain('\n');
  });
});

describe('CBOR.toHex', () => {
  test('empty input returns empty string', () => {
    expect(CBOR.toHex(new Uint8Array())).toBe('');
  });

  test('single item produces same output as fromCBOR().toHexDump()', () => {
    const bytes = CBOR.encode([1, 2, 3]);
    expect(CBOR.toHex(bytes)).toBe(CBOR.fromCBOR(bytes).toHexDump());
  });

  test('CBOR Sequence produces newline-joined hex dumps', () => {
    const seq = new Uint8Array([...CBOR.encode(1), ...CBOR.encode(2)]);
    const result = CBOR.toHex(seq);
    const parts = result.split('\n');
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain('01');
    expect(parts[1]).toContain('02');
  });

  test('ToHexDumpOptions are forwarded', () => {
    const bytes = CBOR.encode(1);
    const withHash = CBOR.toHex(bytes, { commentStyle: '#' });
    expect(withHash).toContain('#');
  });

  test('instance toHex merges defaults', () => {
    const cbor = new CBOR({ commentStyle: '#' });
    const bytes = CBOR.encode(1);
    expect(cbor.toHex(bytes)).toContain('#');
  });
});

describe('CBOR.fromHex', () => {
  test('empty string returns empty Uint8Array', () => {
    expect(CBOR.fromHex('')).toEqual(new Uint8Array());
  });

  test('single item round-trips through toHex', () => {
    const original = CBOR.encode([1, 2, 3]);
    expect(CBOR.fromHex(CBOR.toHex(original))).toEqual(original);
  });

  test('CBOR Sequence dump round-trips through toHex', () => {
    const original = new Uint8Array([...CBOR.encode(1), ...CBOR.encode('two')]);
    expect(CBOR.fromHex(CBOR.toHex(original))).toEqual(original);
  });

  test('output round-trips through decodeSeq', () => {
    const dump = CBOR.toHex(
      new Uint8Array([...CBOR.encode({ a: 1 }), ...CBOR.encode({ b: 2 })])
    );
    const bytes = CBOR.fromHex(dump);
    expect([...CBOR.decodeSeq(bytes)]).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test('instance fromHex merges defaults', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const bytes = CBOR.fromCDN("DT'2024-01-01T00:00:00Z'", {
      extensions: [CBOR.dt_as_Date],
    }).toCBOR();
    const dump = CBOR.toHex(bytes);
    expect(CBOR.fromHex(dump)).toEqual(bytes);
    expect(cbor.fromHex(dump)).toEqual(bytes);
  });
});

// ─── CBOR.validate ───────────────────────────────────────────────────────────

describe('CBOR.validate', () => {
  test('valid single-item CBOR', () => {
    const result = CBOR.validate(hex('01')); // uint 1
    expect(result).toEqual({ valid: true, count: 1, warnings: [], hints: [] });
  });

  test('valid CBOR Sequence counts every item', () => {
    const bytes = new Uint8Array([...CBOR.encode(1), ...CBOR.encode('two')]);
    const result = CBOR.validate(bytes);
    expect(result.valid).toBe(true);
    expect(result.count).toBe(2);
    expect(result.warnings).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  test('malformed CBOR reports error and no warnings', () => {
    const result = CBOR.validate(hex('830102')); // array of 3, only 2 elements present
    expect(result.valid).toBe(false);
    expect(result.count).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.error).toBeInstanceOf(Error);
  });

  test('well-formed CBOR with a duplicate map key reports a warning', () => {
    // {"a": 1, "a": 2} — duplicate key "a"
    const result = CBOR.validate(hex('a2616101616102'));
    expect(result.valid).toBe(false);
    expect(result.count).toBe(1);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  });

  test('valid CDN text', () => {
    const result = CBOR.validate('{"a": 1}', { type: 'cdn' });
    expect(result).toEqual({ valid: true, count: 1, warnings: [], hints: [] });
  });

  test.each([
    ['[1] -', 4, 5],
    ['[1] 0x', 4, 6],
    ['[1] simple(300)', 11, 14],
  ])('fromCDNSeq() reports the malformed number in %s', (text, start, end) => {
    const position = { offset: start, endOffset: end };
    expect(() => [...CBOR.fromCDNSeq(text)]).toThrow(
      expect.objectContaining({ name: 'CdnSyntaxError', ...position })
    );
    const warnings: ParseWarning[] = [];
    [
      ...CBOR.fromCDNSeq(text, {
        strict: false,
        onWarning: (w) => warnings.push(w),
      }),
    ];
    expect(warnings).toMatchObject([{ fatal: true, ...position }]);
  });

  test('malformed CDN text promotes the fatal syntax warning to error', () => {
    // fromCDNSeq() reports a hard syntax error as a `fatal: true` warning
    // and abandons the rest of the sequence rather than throwing; validate()
    // promotes that into `error` instead of leaving it in `warnings`.
    const result = CBOR.validate('{"a": }', { type: 'cdn' });
    expect(result.valid).toBe(false);
    expect(result.count).toBe(0);
    expect(result.warnings).toEqual([]);
    // The original CdnSyntaxError is promoted as-is, position fields intact.
    expect(result.error).toBeInstanceOf(CdnSyntaxError);
    const error = result.error as CdnSyntaxError;
    expect(error.line).toBe(1);
    expect(error.column).toBeDefined();
  });

  test('unterminated comment reports a CdnSyntaxError with its position', () => {
    const result = CBOR.validate('1 /* dangling', { type: 'cdn' });
    expect(result.valid).toBe(false);
    expect(result.count).toBe(1);
    expect(result.warnings).toEqual([]);
    expect(result.error).toBeInstanceOf(CdnSyntaxError);
    expect((result.error as CdnSyntaxError).offset).toBe(2);
  });

  test('embedded CBOR (tag 24) with invalid inner content reports a warning', () => {
    // 0xff inside the tag-24 byte string is a break code, not a valid CBOR
    // item — the cbordata extension falls back to a plain byte string in
    // non-strict mode, but must still surface the violation, with the
    // offset translated to the payload's position in the outer input (3),
    // not the byte-string header (2) or the inner-buffer-relative position (0).
    const result = CBOR.validate(hex('d81841ff'));
    expect(result.valid).toBe(false);
    expect(result.count).toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.message).toContain('tag 24');
    expect((result.warnings[0] as { offset: number }).offset).toBe(3);
  });

  test('CDN app-string prefix hint for an unregistered optional extension is not a violation', () => {
    // b32'...' resolves fine via the default unresolvedExtension: 'cpa999'
    // handling; the parser's missing-extension hint must not count as one,
    // but it is still surfaced via `hints`.
    const result = CBOR.validate("b32'AA'", { type: 'cdn' });
    expect(result.valid).toBe(true);
    expect(result.count).toBe(1);
    expect(result.warnings).toEqual([]);
    expect(result.hints).toHaveLength(1);
    expect(result.hints[0]!.message).toContain("app-string prefix 'b32'");
  });

  test('valid hex dump text', () => {
    const result = CBOR.validate('01 -- uint 1', { type: 'hex' });
    expect(result).toEqual({ valid: true, count: 1, warnings: [], hints: [] });
  });

  test('instance validate merges defaults', () => {
    const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
    const text = "DT'2024-01-01T00:00:00Z'";
    expect(cbor.validate(text, { type: 'cdn' })).toEqual({
      valid: true,
      count: 1,
      warnings: [],
      hints: [],
    });
  });
});
