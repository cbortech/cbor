import { describe, expect, test } from 'vitest';
import { CBOR } from '../index';
import { Tokenizer } from '../cdn/tokenizer';
import { commentEnd, commentMarkerAt, type CommentRules } from './comments';

/** The comment that `text` starts with. */
function commentOf(text: string, rules?: CommentRules): string | undefined {
  const end = commentEnd(text, 0, commentMarkerAt(text, 0)!, rules);
  return end === -1 ? undefined : text.slice(0, end);
}

describe('commentEnd()', () => {
  test.each([
    ['/a\\/b/c/', '/a\\/'],
    ['/a\\\\/b/', '/a\\\\/'],
    ['/a', undefined],
    ['/a\\', undefined],
    ['/*/', undefined],
    ['/**/1', '/**/'],
    ['/*a\\*/1', '/*a\\*/'],
    ['//a\\\n1', '//a\\'],
    ['#a', '#a'],
  ])('%j without escapes', (text, expected) => {
    expect(commentOf(text)).toBe(expected);
  });

  test.each([
    ['/a\\/b/c/', '/a\\/b/'],
    ['/a\\\\/b/', '/a\\\\/'],
    ['/a\\', undefined],
    ['/a\\/', undefined],
    // These have no escapes in any case
    ['/*a\\*/1', '/*a\\*/'],
    ['//a\\\n1', '//a\\'],
    ['#a\\', '#a\\'],
  ])('%j with escapes', (text, expected) => {
    expect(commentOf(text, { escapes: true })).toBe(expected);
  });

  test.each([undefined, "'"])('starts at the comment (quote: %j)', (quote) => {
    const text = '#a\n1 // b\n2 # c';
    expect(commentEnd(text, 5, '//', { quote })).toBe(9);
    expect(commentEnd(text, 12, '#', { quote })).toBe(text.length);
  });

  test('a quote ends a line comment, and turns on the escapes', () => {
    expect(commentOf("#a'1", { quote: "'" })).toBe('#a');
    expect(commentOf("#a\\'b'1", { quote: "'" })).toBe("#a\\'b");
    expect(commentOf("/a'\\/b/1", { quote: "'" })).toBe("/a'\\/b/");
  });
});

describe('comments between tokens', () => {
  test('have a position, like the token after them', () => {
    const tokenizer = new Tokenizer('1 /a\\/\nb/ # c\n  /*\n\n*/ // d\r\n 2');
    tokenizer.consume();
    const { line, col, offset } = tokenizer.peek();
    expect([line, col, offset]).toEqual([6, 2, 30]);
    expect(
      tokenizer.comments.map((c) => [c.marker, c.kind, c.text, c.line, c.col])
    ).toEqual([
      ['/', 'block', '/a\\/\nb/', 1, 3],
      ['#', 'line', '# c', 2, 4],
      ['/*', 'block', '/*\n\n*/', 3, 3],
      ['//', 'line', '// d\r', 5, 4],
    ]);
  });

  test.each(['/ a \n', '/* a \n', '/ a \\/', '/ a \\'])(
    'are an error at their start if not closed: %j',
    (comment) => {
      const text = `[1,\n 2 ${comment}`;
      expect(() => CBOR.fromCDN(text)).toThrow(
        expect.objectContaining({
          message: expect.stringContaining('unterminated block comment'),
          offset: 7,
          line: 2,
          column: 4,
          endOffset: text.length,
        })
      );
    }
  );
});

describe('comments in a hex dump', () => {
  test.each([
    ['01 -- 02\n03', '0103'],
    ['01 — 02\n03', '0103'],
    ['01 # 02\n03', '0103'],
    ['01 // 02\n03', '0103'],
    ['01 /* 02\n*/ 03', '0103'],
    // No escapes
    ['01 / \\/ 03 // 02', '0103'],
    ['01 -- \\\n03', '0103'],
    ['01--02', '01'],
    ['01—02', '01'],
  ])('%j', (text, hex) => {
    const read = [...CBOR.fromHexDumpSeq(text)].map((item) => item.toCDN());
    expect(read).toEqual(hex.match(/../g)!.map((byte) => `${+byte}`));
  });

  test.each(['01 / 02', '01 /* 02 /'])('%j is not closed', (text) => {
    expect(() => [...CBOR.fromHexDumpSeq(text)]).toThrow(
      'Unterminated comment in hex dump'
    );
  });
});
