import { describe, test, expect } from 'vitest';
import { CBOR } from '../cbor';
import { b32, h32 } from '../extensions/b32';
import { bytesToHex } from '../utils/hex';
import { CdnSyntaxError } from './errors';
import type { ToCDNOptions } from '../types';

// Whatever reads, leaves out or takes out the comments in a byte literal has to
// agree on where they are. `String.raw` shows the source as it is.
const { raw } = String;
const extensions = [b32, h32];
// `... + 888_2(null)` is an error otherwise
const lenient = { strict: false, silent: true };
const hex = (text: string) =>
  bytesToHex(CBOR.fromCDN(text, { extensions, ...lenient }).toCBOR());
const format = (text: string, options: ToCDNOptions) =>
  CBOR.format(text, { extensions, ...lenient, ...options });

describe('leaving out the comments in a preserved literal', () => {
  test.each([
    // The newline after a backslash still ends a line comment
    [raw`h'01 # a\ ⏎ 02'`, "h'01 \n 02'"],
    [raw`h'01 // a\ ⏎ 02'`, "h'01 \n 02'"],
    [raw`h'01 # a\ ⏎ ... 02'`, "h'01 \n ... 02'"],
    [raw`b64'AQ # a\ ⏎ ID'`, "b64'AQ \n ID'"],
    // An escaped quote or slash doesn't end a comment
    [raw`h'01 / it\'s \/ / 02 # it\'s'`, "h'01  02 '"],
    // In a raw literal, a backslash is like any other character
    ['h`01 /a\\/ 02`', 'h`01  02`'],
    ['h`01 /a\\/ ... 02`', 'h`01  ... 02`'],
    ['h`01 # a\\⏎ 02`', 'h`01 \n 02`'],
    ['b32`AE /a\\/ BA`', 'b32`AE  BA`'],
    // It has any number of backticks as delimiters
    ['h``01 # a``', 'h``01 ``'],
    ['h``01 # ` ⏎ 02``', 'h``01 \n 02``'],
    ['b64``AQ== # a``', 'b64``AQ== ``'],
    // It can have adjacent `...`, but can't be empty
    ['h`01.../a/...02`', 'h`01... ...02`'],
    ['h`# a`', "''"],
    ['h`/a/ ⏎`', "''"],
    // Comments in the value of a string end at an escaped newline
    [raw`b32'AE # a\nBA'`, "b32'AEBA'"],
    [raw`b32'AE // a\u000aBA'`, "b32'AEBA'"],
    [raw`h32'04 # a\u{a}10'`, "h32'0410'"],
    [raw`b32'AE / it\'s \\/ BA'`, "b32'AE  BA'"],
  ])('%s', (source, expected) => {
    const text = source.replace(/ ?⏎/, '\n');
    const formatted = format(text, { preserveByteString: true, indent: 2 });
    expect(formatted).toBe(expected);
    expect(hex(formatted)).toBe(hex(text));
  });
});

describe('writing the comments in a literal outside of it', () => {
  const PREFIX = '... + 888_2(null) + ';

  test.each([
    [raw`h'01 ... # a\ ⏎ 12'`, ["h'01',", '...,', '# a\\', "h'12'"]],
    [raw`h'01 ... // a\ ⏎ 12'`, ["h'01',", '...,', '// a\\', "h'12'"]],
    [raw`h'01 / it\'s \/ / ...'`, ["h'01',", raw`/ it's \/ / ...`]],
    // The backslash would escape the slash
    ['h`01 /a\\/ ...02`', ["h'01',", '/*a\\*/ ...,', "h'02'"]],
    ['h`01 /a\\\\/ ...02`', ["h'01',", '/a\\\\/ ...,', "h'02'"]],
    ['h`01 # a\\⏎ ...02`', ["h'01',", '# a\\', '...,', "h'02'"]],
    ['h``01 ... # a ` b``', ["h'01',", '... # a ` b']],
    ['h`01 ... ... /a/ 02`', ["h'01',", '...,', '...,', "/a/ h'02'"]],
  ])('%s', (source, items) => {
    const text = PREFIX + source.replace(/ ?⏎/, '\n');
    const options = { preserveAll: true, indent: 2 };
    const formatted = format(text, options);
    expect(formatted).toBe(
      `888([\n  ...,\n  888_2(null),\n  ${items.join('\n  ')}\n])`
    );
    expect(hex(formatted)).toBe(hex(text));
    for (const comments of ['c-style', 'cdn-style'] as const)
      expect(hex(format(text, { ...options, comments }))).toBe(hex(text));
  });
});

test('a raw literal with adjacent `...` keeps its comments', () => {
  const text = "h'00' + h`01.../a/...02`";
  expect(format(text, { preserveAll: true, indent: 2 })).toBe(text);
});

test('a comment with an incomplete escape ends at the quote', () => {
  expect(hex("[h'01 # \\u{12', 2]")).toBe('82410102');
  expect(() => CBOR.fromCDN("h'01 # \\u{d800}'")).toThrow('surrogate');
  expect(() => CBOR.fromCDN("[h'01 /* a', 2]")).toThrow(
    'unterminated block comment'
  );
});

describe('a block comment that is not closed', () => {
  test.each([
    'h`01 /* a`',
    'h`01 /*`',
    'h`01 /*/`',
    'h`01 /* a *`',
    'h`01 /* a * /`',
    'h``01 /* ` ``',
    'h`/* a`',
    'h`01 /* a */ /* b`',
    'h`01 /* a\n02`',
    'h`01 ... /* a`',
    'h`01 /* ... 02`',
    'h`01 / a`',
    'h`01 /`',
    "h'01 /* a'",
    "h'01 / a'",
  ])('%j is an error', (literal) => {
    for (const strict of [true, false]) {
      const read = () => CBOR.fromCDN(`[1, ${literal}, 2]`, { strict });
      expect(read).toThrow(CdnSyntaxError);
      expect(read).toThrow('unterminated block comment');
    }
  });

  test('has the position of the raw literal', () => {
    let error: unknown;
    try {
      CBOR.fromCDN('[1,\n  h`01 /* a`]');
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ offset: 6, line: 2, column: 3 });
  });

  test.each([
    ['h`01 /* a */`', '4101'],
    ['h`01 /**/ 02`', '420102'],
    ['h`01 /* / */ 02`', '420102'],
    ['h`/* a */`', '40'],
    ['h``01 /* ` */``', '4101'],
    // A line comment, or no comment at all
    ['h`01 # /* a`', '4101'],
    ['h`01 // /* a`', '4101'],
    ['b64`AQ== # /* a`', '4101'],
  ])('%s is not one', (literal, expected) => {
    expect(hex(literal)).toBe(expected);
  });
});

test('many comments take time in proportion to their number', () => {
  // Minutes if each one goes through all that is before it
  const n = 200_000;
  const text = `... + 888_2(null) + h'${'01 /a/ '.repeat(n)}...'`;
  const count = (options: ToCDNOptions) =>
    format(text, options).split('/a/').length - 1;
  expect(count({ preserveByteString: true })).toBe(0);
  expect(count({ preserveAll: true, indent: 2 })).toBe(n);
});
