import { describe, expect, test } from 'vitest';
import { CBOR, b1, cri, dt, ilts, ip, t1 } from '../index';
import { CDDL } from '../cddl/index';
import { bytesToHex } from './hex';

const extensions = [b1, cri, dt, ilts, ip, t1];
const hex = (text: string, options = {}) =>
  bytesToHex(CBOR.fromCDN(text, { extensions, ...options }).toCBOR());

describe('a byte order mark at the start of a string is part of it', () => {
  // EF BB BF 41 is U+FEFF "A"
  const NOTATIONS = [
    ['"\\uFEFFA"', '64efbbbf41'],
    ['"\uFEFFA"', '64efbbbf41'],
    ["'\\uFEFFA'", '44efbbbf41'],
    ['"A" + h\'efbbbf41\'', '6541efbbbf41'],
    ['"A" + b64\'77u/QQ==\'', '6541efbbbf41'],
    ['"A" + \'\\uFEFFA\'', '6541efbbbf41'],
    ['"" + h\'efbbbf\'', '63efbbbf'],
    ['"a" + ... + h\'efbbbf41\'', 'd90378836161d90378f664efbbbf41'],
    ["t1<<h'efbbbf41'>>", '64efbbbf41'],
    ["t1<<h'ef', h'bbbf41'>>", '64efbbbf41'],
    ['t1<<"\\uFEFFA", "B">>', '65efbbbf4142'],
    ['t1<<"\\uFEFFA", ...>>', 'd903788264efbbbf41d90378f6'],
    ['b1<<"\\uFEFFA">>', '44efbbbf41'],
    ['ilts<<"b", h\'efbbbf41\'>>', '7f616264efbbbf41ff'],
  ];

  test.each(NOTATIONS)('%s', (text, expected) => {
    expect(hex(text)).toBe(expected);
    for (const options of [
      {},
      { preserveAll: true, indent: 2 },
      { preserveConcatenation: true, modernConcat: true, indent: 2 },
    ]) {
      const cdn = CBOR.fromCDN(text, { extensions }).toCDN(options);
      expect(hex(cdn), cdn).toBe(expected);
    }
  });

  test.each([
    ['"A" + h\'efbbbfff\'', '6741efbbbfefbfbd'],
    ["t1<<h'efbbbfff'>>", '66efbbbfefbfbd'],
    ["ilts<<h'efbbbfff'>>", '7f66efbbbfefbfbdff'],
  ])('also when invalid UTF-8 is replaced: %s', (text, expected) => {
    expect(() => hex(text, { silent: true })).toThrow(SyntaxError);
    expect(hex(text, { strict: false, silent: true })).toBe(expected);
  });

  test('read from CBOR', () => {
    expect(CBOR.decode(Uint8Array.of(0x64, 0xef, 0xbb, 0xbf, 0x41))).toBe(
      '\uFEFFA'
    );
  });

  // The same as with a text string, which was never accepted
  test.each([
    ['dt', '2020-01-01T00:00:00Z'],
    ['ip', '1.2.3.4'],
  ])('%s<<...>>', (prefix, value) => {
    const bytes = bytesToHex(new TextEncoder().encode('\uFEFF' + value));
    expect(() => hex(`${prefix}<<"\\uFEFF${value}">>`)).toThrow(SyntaxError);
    expect(() => hex(`${prefix}<<h'${bytes}'>>`)).toThrow(SyntaxError);
    expect(hex(`${prefix}<<h'${bytes.slice(6)}'>>`)).toBe(
      hex(`${prefix}'${value}'`)
    );
  });

  test('.cat', () => {
    const matches = (cddl: string, value: unknown) =>
      CDDL.compile(cddl).validate(CBOR.fromJS(value)).valid;
    const cddl = 't = "" .cat h\'efbbbf41\'';
    expect(matches(cddl, 'A')).toBe(false);
    expect(matches(cddl, '\uFEFFA')).toBe(true);
  });

  test('at the start of a CDN text it is not content', () => {
    expect(hex('\uFEFF"a"')).toBe('6161');
  });
});
