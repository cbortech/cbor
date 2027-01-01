import { describe, expect, test, vi } from 'vitest';
import { CDDL } from './index';
import { CBOR } from '../index';
import { CborBigUint } from '../ast/CborBignum';

/** Compile-and-validate helper for CDN-text instances. */
const check = (cddl: string, instance: string): boolean =>
  CDDL.compile(cddl).validate(instance).valid;

const expectValid = (cddl: string, instances: string[]): void => {
  for (const i of instances) {
    const result = CDDL.compile(cddl).validate(i);
    expect(
      result.valid,
      `${i} should match\n${cddl}\n${result.errors[0]?.message ?? ''}`
    ).toBe(true);
  }
};

const expectInvalid = (cddl: string, instances: string[]): void => {
  for (const i of instances) {
    const result = CDDL.compile(cddl).validate(i);
    expect(result.valid, `${i} should NOT match\n${cddl}`).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  }
};

describe('validate: basic types and values', () => {
  test('prelude types', () => {
    expectValid('t = uint', ['0', '18446744073709551615']);
    expectInvalid('t = uint', ['-1', '1.0', '"x"', '[1]']);
    expectValid('t = tstr', ['""', '"hello"']);
    expectValid('t = bstr', ["h'BEEF'", "''", '<<1>>']);
    expectValid('t = bool', ['true', 'false']);
    expectInvalid('t = bool', ['null', '0']);
    expectValid('t = nil', ['null']);
    expectValid('t = any', ['{"a": [1, 2]}', 'null', "h''"]);
    expectValid('t = bigint', [
      '18446744073709551616',
      '-18446744073709551617',
    ]);
  });

  test('bignums are tagged items for types, numbers for values', () => {
    // #6.2(bstr)/#6.3(bstr) denote *tagged* data items (RFC 8610 §3.6):
    // an untagged integer never matches them.
    expectInvalid('t = biguint', ['1', '0']);
    expectInvalid('t = bignint', ['-1']);
    expectValid('t = biguint', ['18446744073709551616']);
    // Value comparison is numeric, including bignums — the only wire form
    // of 2^64 is its tag-2 representation.
    expectValid('t = 18446744073709551616', ['18446744073709551616']);
    expectInvalid('t = 18446744073709551616', ['18446744073709551617', '1']);
    expectValid('t = 18446744073709551616..18446744073709551620', [
      '18446744073709551616',
      '18446744073709551620',
    ]);
    expectInvalid('t = 18446744073709551616..18446744073709551620', [
      '18446744073709551621',
      '1',
    ]);
    expectValid('t = integer .gt 18446744073709551615', [
      '18446744073709551616',
    ]);
    expectInvalid('t = integer .gt 18446744073709551615', ['1', '-1']);
  });

  test('literal values are type-strict', () => {
    expectValid('t = 1', ['1']);
    expectInvalid('t = 1', ['1.0', '2', '"1"']);
    expectValid('t = 1.5', ['1.5']);
    expectInvalid('t = 1.5', ['1', '2.5']);
    expectValid('t = "ab"', ['"ab"', `(_ "a", "b")`]);
    expectValid("t = h'0102'", ["h'0102'"]);
    expectInvalid("t = h'0102'", ["h'0103'", '"0102"']);
    expectValid('t = -5', ['-5']);
  });

  test('type choices', () => {
    expectValid('t = int / tstr', ['-3', '"x"']);
    expectInvalid('t = int / tstr', ['1.5', "h''"]);
  });

  test('ranges', () => {
    expectValid('t = 1..10', ['1', '5', '10']);
    expectInvalid('t = 1..10', ['0', '11', '5.0', '"5"']);
    expectValid('t = 1...10', ['9']);
    expectInvalid('t = 1...10', ['10']);
    expectValid('t = -2..2', ['-2', '0']);
    expectValid('t = 0.0..1.0', ['0.5', '1.0']);
    expectInvalid('t = 0.0..1.0', ['1', '1.5']);
    // Named endpoints need spacing (min..max would be a single name).
    expectValid('t = lower .. upper\nlower = 1\nupper = 5', ['3']);
    expectInvalid('t = lower .. upper\nlower = 1\nupper = 5', ['6']);
  });
});

describe('validate: arrays', () => {
  test('fixed and optional elements', () => {
    expectValid('t = [int, tstr]', ['[1, "a"]']);
    expectInvalid('t = [int, tstr]', ['[1]', '[1, "a", 2]', '["a", 1]']);
    expectValid('t = [int, ? tstr]', ['[1]', '[1, "a"]']);
  });

  test('occurrence indicators', () => {
    expectValid('t = [* int]', ['[]', '[1, 2, 3]']);
    expectValid('t = [+ int]', ['[1]', '[1, 2]']);
    expectInvalid('t = [+ int]', ['[]', '["a"]']);
    expectValid('t = [1*3 int]', ['[1]', '[1, 2, 3]']);
    expectInvalid('t = [1*3 int]', ['[]', '[1, 2, 3, 4]']);
    expectValid('t = [* int, tstr]', ['["a"]', '[1, 2, "a"]']);
  });

  test('nested groups and group choices', () => {
    expectValid('t = [(int, tstr) // (tstr, int)]', ['[1, "a"]', '["a", 1]']);
    expectInvalid('t = [(int, tstr) // (tstr, int)]', ['[1, 1]']);
    expectValid('t = [* (int, tstr)]', ['[]', '[1, "a", 2, "b"]']);
    expectInvalid('t = [* (int, tstr)]', ['[1, "a", 2]']);
  });

  test('group rules splice into arrays', () => {
    const cddl = `
      t = [g, tstr]
      g = (int, int)
    `;
    expectValid(cddl, ['[1, 2, "a"]']);
    expectInvalid(cddl, ['[1, "a"]']);
  });

  test('unwrap (RFC 8610 §3.7)', () => {
    const cddl = `
      advanced-header = [~basic-header, field3: bstr]
      basic-header = [field1: int, field2: tstr]
    `;
    expectValid(cddl, [`[1, "a", h'00']`]);
    expectInvalid(cddl, [`[1, "a"]`, `[1, h'00']`]);
  });

  test('unwrapping a tag rule exposes the content type (§3.7)', () => {
    const cddl = 't = ~wrapped\nwrapped = #6.100(int)';
    expectValid(cddl, ['5', '-3']);
    expectInvalid(cddl, ['"x"', '100(5)']);
    // The canonical example: ~uri is the tstr inside tag 32.
    expectValid('t = ~uri', ['"http://example.com"']);
    expectInvalid('t = ~uri', ['32("http://example.com")']);
  });

  test('member keys in arrays are documentation only', () => {
    expectValid('t = [age: int, name: tstr]', ['[5, "x"]']);
  });
});

describe('validate: maps', () => {
  test('struct with optional members', () => {
    const cddl = 't = { name: tstr, ? age: uint }';
    expectValid(cddl, ['{"name": "kudo"}', '{"name": "kudo", "age": 42}']);
    expectInvalid(cddl, [
      '{}', // missing required
      '{"name": 1}', // wrong value type
      '{"name": "kudo", "extra": 1}', // entry not in the group
      '["name", "kudo"]', // not a map
    ]);
  });

  test('non-text keys', () => {
    const cddl = 't = { 1: tstr, ? -1: int }';
    expectValid(cddl, ['{1: "a"}', '{1: "a", -1: 5}']);
    expectInvalid(cddl, ['{2: "a"}', '{1: "a", -1: "b"}']);
  });

  test('tables with type1 member keys', () => {
    expectValid('t = { * tstr => int }', ['{}', '{"a": 1, "b": 2}']);
    expectInvalid('t = { * tstr => int }', ['{"a": "b"}', '{1: 1}']);
  });

  test('cut semantics (§3.5.4)', () => {
    // ':' implies a cut: once the key matches, the value must match,
    // even though the wildcard member would otherwise accept the entry.
    const withCut = 't = { ? "opt": int, * tstr => tstr }';
    expectInvalid(withCut, ['{"opt": "hi"}']);
    expectValid(withCut, ['{"opt": 1, "x": "y"}', '{"x": "y"}']);
    // '=>' without '^' has no cut: the entry can fall through.
    const noCut = 't = { ? "opt" => int, * tstr => tstr }';
    expectValid(noCut, ['{"opt": "hi"}']);
    // '^ =>' is an explicit cut.
    const explicit = 't = { ? "opt" ^ => int, * tstr => tstr }';
    expectInvalid(explicit, ['{"opt": "hi"}']);
  });

  test('group choices and nested groups in maps', () => {
    const cddl = 't = { (a: int // b: tstr), c: bool }';
    expectValid(cddl, ['{"a": 1, "c": true}', '{"b": "x", "c": false}']);
    expectInvalid(cddl, ['{"c": true}', '{"a": 1, "b": "x", "c": true}']);
  });

  test('map group rules and //= extensions', () => {
    const cddl = `
      t = { base }
      base = (kind: tstr)
      base //= (kind: tstr, extra: int)
    `;
    expectValid(cddl, ['{"kind": "a"}', '{"kind": "a", "extra": 1}']);
    expectInvalid(cddl, ['{"extra": 1}']);
  });
});

describe('validate: tags, majors, enums, sockets, generics', () => {
  test('tagged types', () => {
    expectValid('t = #6.32(tstr)', ['32("http://example.com")']);
    expectInvalid('t = #6.32(tstr)', ['33("x")', '32(1)', '"x"']);
    expectValid('t = #6(any)', ['0("2026-07-12T00:00:00Z")']);
    expectValid('t = tdate', ['0("2026-07-12T00:00:00Z")']);
    expectValid('t = #6.<tag-nr>(int)\ntag-nr = 100..200', ['150(5)']);
    expectInvalid('t = #6.<tag-nr>(int)\ntag-nr = 100..200', [
      '99(5)',
      '150("x")',
    ]);
  });

  test('major types', () => {
    expectValid('t = #', ['1', '"x"', '{1: 2}']);
    expectValid('t = #0', ['7']);
    expectInvalid('t = #0', ['-1', '1.5']);
    expectValid('t = #7.25', ["float'3C00'"]); // half-precision 1.0
    expectValid('t = float16', ["float'3C00'"]);
    expectInvalid('t = float16', ['1']);
    // A float without a recorded width is judged by the smallest width
    // that represents it losslessly (its preferred serialization).
    expectValid('t = #7.25', ['1.0', '1.5']);
    expectInvalid('t = #7.25', ['1.6']); // needs double precision
  });

  test('enums', () => {
    const cddl = 't = &( fin: 8, syn: 9 )';
    expectValid(cddl, ['8', '9']);
    expectInvalid(cddl, ['10', '"fin"']);
    expectValid('t = &colors\ncolors = (red: 0, green: 1)', ['0', '1']);
  });

  test('sockets', () => {
    // A type socket with no plugs matches nothing.
    expectInvalid('t = $val', ['1', 'null']);
    expectValid('t = $val\n$val /= int\n$val /= tstr', ['1', '"a"']);
    // A group socket is a choice of its plugs: with no plugs it matches
    // nothing, and bare use is required-once — hence the `* $$name` idiom
    // (behavior confirmed against the classic cddl gem).
    expectInvalid('t = { a: int, $$ext }', ['{"a": 1}']);
    expectValid('t = { a: int, * $$ext }', ['{"a": 1}']);
    expectInvalid('t = { a: int, $$ext }\n$$ext //= (b: tstr)', ['{"a": 1}']);
    expectValid('t = { a: int, * $$ext }\n$$ext //= (b: tstr)', [
      '{"a": 1}',
      '{"a": 1, "b": "x"}',
    ]);
  });

  test('generics', () => {
    const cddl = `
      t = message<"reboot", "now">
      message<t, v> = {type: t, value: v}
    `;
    expectValid(cddl, ['{"type": "reboot", "value": "now"}']);
    expectInvalid(cddl, ['{"type": "reboot", "value": "later"}']);
  });

  test.each([
    ['uint .le T', '5', '5', '6'],
    ['1..T', '5', '5', '6'],
    ['bstr .size (0..T)', '5', "h'0102030405'", "h'010203040506'"],
    // (An integer may also be shorter than the size)
    ['uint .size T', '100', '1', '"a"'],
  ])('%s with T = %s handed through many rules', (type, arg, good, bad) => {
    const n = 40;
    const rules = Array.from(
      { length: n },
      (_, i) => `g${i}<T> = g${i + 1}<T>`
    );
    const schema = CDDL.compile(
      [`r = g0<${arg}>`, ...rules, `g${n}<T> = ${type}`].join('\n')
    );
    expect(schema.validate(good).valid).toBe(true);
    expect(schema.validate(bad).valid).toBe(false);
  });

  test('generic parameters bind per definition (extensions may rename)', () => {
    const cddl = 't = g<int>\ng<A> = A\ng<B> /= [B]';
    expectValid(cddl, ['1', '[1]']);
    expectInvalid(cddl, ['"x"', '["x"]']);
    const groups = 't = { g<int> }\ng<A> = (a: A)\ng<B> //= (b: [B])';
    expectValid(groups, ['{"a": 1}', '{"b": [1]}']);
    expectInvalid(groups, ['{"a": "x"}', '{"b": ["x"]}']);
  });
});

describe('validate: control operators', () => {
  test('.size', () => {
    expectValid('t = bstr .size 4', ["h'C0A80101'"]);
    expectInvalid('t = bstr .size 4', ["h'C0A801'"]);
    expectValid('t = tstr .size (1..3)', ['"a"', '"abc"']);
    expectInvalid('t = tstr .size (1..3)', ['""', '"abcd"']);
    expectValid('t = uint .size 2', ['0', '65535']);
    expectInvalid('t = uint .size 2', ['65536']);
    // .size N means 0 ≤ value < 256^N with no upper limit on N.
    expectValid('t = uint .size 20', ['1']);
    expectValid('t = uint .size 100', ['0', '18446744073709551615']);
  });

  test('.size with non-literal controllers intersects [minBytes, ∞)', () => {
    expectValid('t = uint .size (100..200)', ['1', '0']);
    expectValid('t = uint .size large\nlarge = 100..200', ['1']);
    expectValid('t = uint .size (int .ge 100)', ['1']);
    expectValid('t = uint .size (int .eq 1000)', ['1']);
    expectValid('t = uint .size (int .gt 1000)', ['1']);
    expectValid('t = uint .size (int .lt 100)', ['1']);
    expectInvalid('t = uint .size (int .le 0)', ['1']);
    expectValid('t = uint .size (int .ne 1)', ['1']);
    expectValid('t = uint .size ((100..200) .and int)', ['1']);
    expectValid('t = uint .size ((100..200) .within int)', ['1']);
    expectValid('t = uint .size (999 .plus 1)', ['1']);
    expectValid('t = uint .size (999 .plus 1.5)', ['1']);
    const featured = CDDL.compile('t = uint .size (1000 .feature "large")');
    expect(featured.validate('1', { features: ['large'] }).valid).toBe(true);
    expect(featured.validate('1').valid).toBe(false);
    const featuredByParameter = CDDL.compile(
      't = G<"large">\nG<F> = uint .size (1000 .feature F)'
    );
    expect(
      featuredByParameter.validate('1', { features: ['large'] }).valid
    ).toBe(true);
    expect(featuredByParameter.validate('1').valid).toBe(false);
    const featuredWithDetail = CDDL.compile(
      't = uint .size (1000 .feature ["large", "detail"])'
    );
    expect(
      featuredWithDetail.validate('1', { features: ['large'] }).valid
    ).toBe(true);
    expectValid('t = uint .size (1024 .bits 10)', ['1']);
    expectValid('t = uint .size (uint .bits 10)', ['1']);
    expectValid('t = uint .size (1000 .size 2)', ['1']);
    expectValid('t = uint .size (uint .size 2)', ['1']);
    expectInvalid('t = uint .size (0..1)', ['65536']); // needs 3 bytes
    expectValid('t = uint .size (1 / 100)', ['65536']); // 100 ≥ 3
    expectValid('t = uint .size sizes\nsizes = &(a: 0, b: 8)', ['1', '0']);
    expectInvalid('t = uint .size sizes\nsizes = &(a: 0, b: 2)', [
      '4294967296',
    ]);
  });

  test('.bits (RFC 8610 §3.8.2 example)', () => {
    const cddl = 't = uint .bits rwx\nrwx = &(r: 2, w: 1, x: 0)';
    expectValid(cddl, ['0', '5', '7']);
    expectInvalid(cddl, ['8', '9']);
    const flags = `
      tcpflagbytes = bstr .bits flags
      flags = &(fin: 8, syn: 9, rst: 10, psh: 11, ack: 12, urg: 13, ece: 14, cwr: 15, ns: 0) / (4..7)
    `;
    expectValid(flags, ["h'906d'", "h'01fc'", "h''"]);
    expectInvalid(flags, ["h'02'"]); // bit 1 is not among the allowed bits
  });

  test('.regexp (RFC 8610 §3.8.3 example)', () => {
    const cddl = String.raw`nai = tstr .regexp "[A-Za-z0-9]+@[A-Za-z0-9]+(\\.[A-Za-z0-9]+)+"`;
    expectValid(cddl, ['"N1@CH57HF.4Znqe0.dYJRN.igjf"']);
    expectInvalid(cddl, ['"@@"', '"no-at-sign"']);
  });

  test('.cbor / .cborseq', () => {
    expectValid('t = bstr .cbor int', ['<<5>>', "h'05'"]);
    expectInvalid('t = bstr .cbor int', ['<<"x">>', "h'FF'"]);
    expectValid('t = bstr .cborseq [int, tstr]', ['<<1, "a">>']);
    expectInvalid('t = bstr .cborseq [int, tstr]', ['<<1>>']);
  });

  test('.within / .and', () => {
    expectValid('t = (0..10) .and int', ['5']);
    expectInvalid('t = (0..10) .and int', ['11']);
    expectValid('t = uint .within (0..100)', ['50']);
    expectInvalid('t = uint .within (0..100)', ['101']);
  });

  test('.lt .le .gt .ge .eq .ne .default', () => {
    expectValid('t = uint .lt 10', ['9']);
    expectInvalid('t = uint .lt 10', ['10']);
    expectValid('t = uint .ge 10', ['10']);
    expectValid('t = int .eq 5', ['5']);
    expectInvalid('t = int .eq 5', ['6']);
    expectValid('t = tstr .ne "x"', ['"y"']);
    expectInvalid('t = tstr .ne "x"', ['"x"']);
    // .default implies .ne: the default value is not sent over the wire
    // (RFC 8610 §3.8.6).
    expectValid('t = uint .default 7', ['0', '8']);
    expectInvalid('t = uint .default 7', ['7']);
  });

  test('.plus with generics (RFC 9165 §2.1)', () => {
    const cddl = `
      t = { interval<10> }
      interval<BASE> = ( BASE => int, (BASE .plus 1) => int )
    `;
    expectValid(cddl, ['{10: 1, 11: 2}']);
    expectInvalid(cddl, ['{10: 1, 12: 2}']);
  });

  test('.plus stays exact beyond 2^53 with a float controller', () => {
    // floor(int + x) = int + floor(x): the big integer part must not be
    // routed through double precision.
    const cddl = 't = 9007199254740993 .plus 1.0';
    expectValid(cddl, ['9007199254740994']);
    expectInvalid(cddl, ['9007199254740992', '9007199254740993']);
    expectValid('t = 9007199254740993 .plus 1', ['9007199254740994']);
    expectValid('t = 9007199254740993 .plus 1.5', ['9007199254740994']);
    expectValid('t = 9007199254740993 .plus -1.5', ['9007199254740991']);
  });

  test('.cat (RFC 9165 §2.2)', () => {
    expectValid('t = "foo" .cat "bar"', ['"foobar"']);
    expectInvalid('t = "foo" .cat "bar"', ['"foo"', '"barfoo"']);
    expectValid("t = h'01' .cat h'02'", ["h'0102'"]);
  });

  test('.feature (RFC 9165 §5)', () => {
    const schema = CDDL.compile('t = uint .feature "beta"');
    expect(schema.validate('1').valid).toBe(false);
    expect(schema.validate('1').warnings?.[0]?.message).toContain('beta');
    expect(schema.validate('1', { features: ['beta'] }).valid).toBe(true);
  });

  test('.feature accepts parenthesized array controllers', () => {
    // RFC 9165 §5: the controller may be [name, detail] — and either form
    // may be parenthesized.
    for (const cddl of [
      't = uint .feature (["x", "detail"])',
      't = uint .feature ["x", "detail"]',
      't = uint .feature ("x")',
    ]) {
      const schema = CDDL.compile(cddl);
      expect(schema.validate('1', { features: ['x'] }).valid, cddl).toBe(true);
      expect(schema.validate('1').valid, cddl).toBe(false);
      expect(schema.validate('1').errors[0]?.message, cddl).not.toContain(
        'unresolvable'
      );
    }
  });

  test('unsupported operators warn and match the target only', () => {
    const schema = CDDL.compile('t = tstr .abnf "rule = %x61"');
    const result = schema.validate('"anything"');
    expect(result.valid).toBe(true);
    expect(result.warnings?.[0]?.message).toContain('.abnf');
  });
});

describe('validate: inputs and elision', () => {
  test('accepts CborItem, CBOR bytes, and CDN text', () => {
    const schema = CDDL.compile('t = [1, tstr]');
    const item = CBOR.fromCDN('[1, "a"]');
    expect(schema.validate(item).valid).toBe(true);
    expect(schema.validate(item.toCBOR()).valid).toBe(true);
    expect(schema.validate('[1, "a"]').valid).toBe(true);
    expect(schema.validate(CBOR.fromJS([1, 'a']).toCBOR()).valid).toBe(true);
  });

  test('a CDN elision matches any single item or entry', () => {
    expect(check('t = [int, tstr]', '[1, ...]')).toBe(true);
    expect(check('t = [int, tstr]', '[...]')).toBe(false); // still 2 items
    expect(check('t = {a: int, b: tstr}', '{"a": 1, ...:...}')).toBe(true);
    expect(check('t = {a: int}', '{"a": 1, ...:...}')).toBe(true); // leftover elided
  });
});

describe('validate: app-string sequence results', () => {
  test('t1/b1/ilbs/ilts results match their underlying string types', () => {
    expect(check('t = tstr', 't1<<"Hello ", "world">>')).toBe(true);
    expect(check('t = bstr', "b1<<'Hello ', h'776f726c64'>>")).toBe(true);
    expect(check('t = bstr', "ilbs<<h'0011', h'2233'>>")).toBe(true);
    expect(check('t = tstr', 'ilts<<"chunked ", "text">>')).toBe(true);
    expect(check('t = bstr', 't1<<"Hello ", "world">>')).toBe(false);
  });

  test('control operators see the unwrapped item', () => {
    expect(check('t = tstr .size 11', 't1<<"Hello ", "world">>')).toBe(true);
    expect(check('t = tstr .size 5', 't1<<"Hello ", "world">>')).toBe(false);
  });

  test('a wrapped map key still matches a bareword member key', () => {
    expect(check('t = { key: int }', '{t1<<"k", "ey">>: 1}')).toBe(true);
  });
});

describe('validate: rule option', () => {
  const schema = CDDL.compile(`
    p1 = { name: tstr, ? addr: tstr }
    p2 = { name: tstr, ? age: uint }
  `);

  test('defaults to the root (first) rule', () => {
    expect(schema.validate('{"name": "kudo", "addr": "home"}').valid).toBe(
      true
    );
    expect(schema.validate('{"name": "kudo", "age": 42}').valid).toBe(false);
  });

  test('{ rule } selects a different named rule', () => {
    const result = schema.validate('{"name": "kudo", "age": 42}', {
      rule: 'p2',
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test('a mismatch against the selected rule is reported normally', () => {
    const result = schema.validate('{"name": "kudo", "age": "x"}', {
      rule: 'p2',
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.path).toBe('/age');
    expect(result.errors[0]!.ruleName).toBe('p2');
  });

  test('an unknown rule name fails validation instead of throwing', () => {
    const result = schema.validate('{"name": "kudo"}', { rule: 'missing' });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.message).toBe("'missing' is not defined");
  });

  test('a prelude name can be selected too', () => {
    expect(schema.validate('42', { rule: 'uint' }).valid).toBe(true);
    expect(schema.validate('"x"', { rule: 'uint' }).valid).toBe(false);
  });

  test('an empty string is treated as a (missing) rule name, not "no root"', () => {
    const result = schema.validate('{"name": "kudo"}', { rule: '' });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.message).toBe("'' is not defined");
  });

  test('a group-only rule cannot be selected directly', () => {
    const withGroup = CDDL.compile('t = { g }\ng = ( a: int, b: tstr )');
    const result = withGroup.validate('{"a": 1, "b": "x"}', { rule: 'g' });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.message).toBe(
      "group rule 'g' cannot be used as a type"
    );
  });

  test('a generic rule cannot be selected directly', () => {
    const generic = CDDL.compile('t = int\ng<A> = A');

    const result = generic.validate('1', { rule: 'g' });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.message).toContain("rule 'g' takes 1 generic");

    // A generic parameter that goes unused would otherwise validate
    // "successfully" without ever checking anything meaningful.
    const unused = CDDL.compile('t = int\ng<A> = int');
    expect(unused.validate('1', { rule: 'g' }).valid).toBe(false);
  });
});

describe('validate: error reporting', () => {
  test('reports path, instance offsets, and schema offsets', () => {
    const cddl = 'person = { name: tstr, ? age: uint }';
    const instance = '{"name": "kudo", "age": "x"}';
    const result = CDDL.compile(cddl).validate(instance);
    expect(result.valid).toBe(false);
    const err = result.errors[0]!;
    expect(err.path).toBe('/age');
    expect(err.ruleName).toBe('person');
    // Instance offsets point at the offending "x".
    expect(instance.slice(err.start!, err.end!)).toBe('"x"');
    // Schema offsets point into the CDDL source.
    expect(cddl.slice(err.schemaStart!, err.schemaEnd!)).toContain('uint');
  });

  test('CBOR input yields byte offsets', () => {
    const schema = CDDL.compile('t = [uint, tstr]');
    const bytes = CBOR.fromCDN('[1, 2]').toCBOR(); // 0x82 0x01 0x02
    const result = schema.validate(bytes);
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.path).toBe('/1');
    expect(result.errors[0]!.start).toBe(2);
  });

  test('deepest failure wins over backtracked ones', () => {
    const result = CDDL.compile('t = { a: [int, int] }').validate(
      '{"a": [1, "x"]}'
    );
    expect(result.errors[0]!.path).toBe('/a/1');
  });

  test('at equal depth, the failure furthest into the instance wins', () => {
    // Matching -7 against `label` records a uint sub-failure before the
    // nint branch succeeds; the real error (42 is not a bstr) is later in
    // the instance and must win the report.
    const cddl = 't = [label, bstr]\nlabel = int / tstr';
    const instance = '[-7, 42]';
    const result = CDDL.compile(cddl).validate(instance);
    expect(result.errors[0]!.path).toBe('/1');
    expect(
      instance.slice(result.errors[0]!.start!, result.errors[0]!.end!)
    ).toBe('42');
  });

  test('errors inside prelude rules anchor to the referencing schema node', () => {
    const cddl = 't = [uint]';
    const result = CDDL.compile(cddl).validate('[-1]');
    const err = result.errors[0]!;
    expect(cddl.slice(err.schemaStart!, err.schemaEnd!)).toBe('uint');
  });

  test('.cbor content errors point at the carrying byte string', () => {
    // Offsets of items decoded out of an embedded byte string are relative
    // to the embedded bytes and are suppressed; the report anchors to the
    // byte string in the outer document instead.
    const instance = '<<["x"]>>';
    const result = CDDL.compile('t = bstr .cbor [int]').validate(instance);
    expect(result.valid).toBe(false);
    const err = result.errors[0]!;
    expect(err.message).toContain('embedded CBOR');
    expect(instance.slice(err.start!, err.end!)).toBe(instance);
  });

  test('step budget aborts pathological backtracking', () => {
    const schema = CDDL.compile('t = [* ((int) // (int, int))]');
    const good = schema.validate('[1, 2, 3, 4]');
    expect(good.valid).toBe(true);
    const result = schema.validate('[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, "x"]', {
      maxSteps: 50,
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.message).toContain('step budget');
  });

  test('recursive schemas validate and terminate', () => {
    const cddl = 'tree = [* tree] / int';
    expect(check(cddl, '[[1, [2]], 3]')).toBe(true);
    expect(check(cddl, '[[1, ["x"]]]')).toBe(false);
  });
});

describe('validate: large arrays', () => {
  const N = 30_000;
  const list = (n: number, item: (i: number) => string) =>
    CBOR.fromCDN(`[${Array.from({ length: n }, (_, i) => item(i)).join(',')}]`);
  const ints = list(N, String);
  const tagged = list(N, (i) => `1(${i})`);
  const pairs = list(N, (i) => (i % 2 ? '"a"' : '1'));

  test.each([
    ['[* int]', ints],
    ['[+ int]', ints],
    [`[${N}*${N} int]`, ints],
    // The star has to give one item back
    ['[* int, int]', ints],
    ['[int, * int, int, int]', ints],
    ['[* (int / tstr)]', pairs],
    ['[* (int, tstr)]', pairs],
    ['[* (int // tstr)]', pairs],
    ['[(* int)]', ints],
    ['[* #6.1(int)]', tagged],
    ['[(* #6.1(int)), #6.1(int)]', tagged],
  ])('%s', (type, item) => {
    const schema = CDDL.compile(`a = ${type}`);
    // maxDepth is about nesting, not about the number of items
    expect(schema.validate(item, { maxDepth: 8 })).toEqual({
      valid: true,
      errors: [],
    });
  });

  test('a mismatch at the end is reported at its position', () => {
    const { valid, errors } = CDDL.compile('a = [* int, tstr]').validate(ints);
    expect(valid).toBe(false);
    expect(errors[0]!.path).toBe(`/${N - 1}`);
    expect(errors[0]!.message).toMatch(/expected a text string/);
  });

  test('maxSteps still limits the work', () => {
    const { valid, errors } = CDDL.compile('a = [* int]').validate(ints, {
      maxSteps: N,
    });
    expect(valid).toBe(false);
    expect(errors[0]!.message).toMatch(/step budget of 30000 exceeded/);
  });

  test('implicit tags are left off and restored', () => {
    const options = { cddl: 'a = [* #6.1(int)]', implicitTags: true };
    const bytes = tagged.toCBOR();
    const js = CBOR.decode(bytes, options) as number[];
    expect(js.length).toBe(N);
    expect(js[N - 1]).toBe(N - 1);
    expect(CBOR.encode(js, options)).toEqual(bytes);
  });
});

describe('validate: tags along the matched path of an array', () => {
  test.each([
    // [schema, JS value, CDN with the tags it implies]
    ['[* #6.9(int), int]', [1, 2, 3], '[9(1),9(2),3]'],
    [
      '[* (#6.9(int), tstr), int]',
      [1, 'a', 2, 'b', 3],
      '[9(1),"a",9(2),"b",3]',
    ],
    [
      '[* (* #6.8(tstr), #6.9(int))]',
      ['a', 'b', 1, 2],
      '[8("a"),8("b"),9(1),9(2)]',
    ],
    ['[#6.9([* #6.8(int)]), int]', [[1, 2], 3], '[9([8(1),8(2)]),3]'],
    ['[(#6.9(int), int // int, #6.8(int)), tstr]', [1, 2, 'a'], '[9(1),2,"a"]'],
  ])('%s', (type, value, cdn) => {
    const options = { cddl: `a = ${type}`, implicitTags: true };
    const item = CBOR.fromJS(value, options);
    expect(item.toCDN()).toBe(cdn);
    expect(CBOR.decode(item.toCBOR(), options)).toEqual(value);
  });
});

describe('validate: large maps', () => {
  const N = 30_000;
  const map = (n: number, entry: (i: number) => string) =>
    CBOR.fromCDN(
      `{${Array.from({ length: n }, (_, i) => entry(i)).join(',')}}`
    );
  const ints = map(N, (i) => `${i}: 1`);
  const mixed = map(N, (i) => (i % 2 ? `"k${i}": 1` : `${i}: "a"`));
  const tagged = map(N, (i) => `${i}: 1(1)`);

  test.each([
    ['{* int => int}', ints],
    ['{* (int => int)}', ints],
    ['{+ (int => int)}', ints],
    [`{${N}*${N} (int => int)}`, ints],
    ['{* g}\ng = (int => int)', ints],
    ['{* (* (int => int))}', ints],
    ['{* (int => int // tstr => int)}', ints],
    ['{* (int => tstr, tstr => int)}', mixed],
    ['{* (int => #6.1(int))}', tagged],
  ])('%s', (type, item) => {
    const schema = CDDL.compile(`a = ${type}`);
    // maxDepth is about nesting, not about the number of entries
    expect(schema.validate(item, { maxDepth: 8 })).toEqual({
      valid: true,
      errors: [],
    });
  });

  test.each([
    ['choices', (choices: string) => `{* (${choices})}`],
    ['choices of a nested group', (choices: string) => `{* ((${choices}))}`],
    [
      'choices of a generic group',
      (choices: string) => `{* h<int>}\nh<t> = (g<t>)\ng<t> = (${choices})`,
    ],
  ])('many %s left untried take no memory per entry', (_, type) => {
    const choices = Array.from({ length: 5000 }, (_, i) => `k${i}: int`);
    const schema = CDDL.compile(
      `a = ${type(['int => int', ...choices].join(' // '))}`
    );
    // 150 million alternatives: run out of time or memory if kept one by one
    expect(schema.validate(ints).valid).toBe(true);
  });

  test('an entry that does not match is reported at its position', () => {
    const item = map(N, (i) => (i === N - 1 ? '"x": 1' : `${i}: 1`));
    const { valid, errors } = CDDL.compile('a = {* (int => int)}').validate(
      item
    );
    expect(valid).toBe(false);
    expect(errors[0]!.path).toBe('/x');
  });

  test('maxSteps still limits the work', () => {
    const { valid, errors } = CDDL.compile('a = {* (int => int)}').validate(
      ints,
      { maxSteps: N }
    );
    expect(valid).toBe(false);
    expect(errors[0]!.message).toMatch(/step budget of 30000 exceeded/);
  });

  test('implicit tags are left off and restored', () => {
    const options = { cddl: 'a = {* (int => #6.1(int))}', implicitTags: true };
    const bytes = tagged.toCBOR();
    const js = CBOR.decode(bytes, options);
    expect(CBOR.fromJS(js, options).toCBOR()).toEqual(bytes);
  });
});

describe('validate: references to one generic group are kept apart', () => {
  test.each([
    ['{a: 1, b: "x"}', true],
    ['{a: "x", b: 1}', false],
    ['{a: 1, b: 2}', false],
  ])('in a map: %s', (cdn, valid) => {
    const schema = CDDL.compile(
      'r = {g<"a", int>, g<"b", tstr>}\ng<k, v> = (h<k, v>)\nh<k, v> = (k => v)'
    );
    const item = CBOR.fromCDN(cdn.replace(/([ab]):/g, '"$1":'));
    expect(schema.validate(item).valid).toBe(valid);
  });

  test.each([
    ['[1, 2, "x", "y"]', true],
    ['["x", 1]', false],
    ['[1, 2, 3]', false],
  ])('in an array: %s', (cdn, valid) => {
    const schema = CDDL.compile(
      'r = [+ g<int>, + g<tstr>]\ng<t> = (h<t>)\nh<t> = (t)'
    );
    expect(schema.validate(CBOR.fromCDN(cdn)).valid).toBe(valid);
  });
});

describe('validate: map entries are given back when a path fails', () => {
  test.each([
    // Leaving the optional group out consumes "x", but not "y"
    ['{? (y: int), x: int}', '{"x": 1, "y": 1}', true],
    ['{? g, x: int}\ng = (y: int)', '{"x": 1, "y": 1}', true],
    ['{* (tstr => int), "x" => int}', '{"a": 1, "x": 1}', true],
    ['{? (y: int), x: int}', '{"x": 1}', true],
    ['{? (y: int), x: int}', '{"y": 1}', false],
    // Only one entry besides "a" is allowed
    ['{? (a: int), tstr => int}', '{"x": 1, "a": 1}', true],
    ['{? (a: int), tstr => int}', '{"x": 1, "y": 1, "a": 1}', false],
    ['{? (a: int), ? tstr => int}', '{"x": 1, "y": 1, "a": 1}', false],
  ])('%s with %s', (type, cdn, valid) => {
    const schema = CDDL.compile(`a = ${type}`);
    expect(schema.validate(CBOR.fromCDN(cdn)).valid).toBe(valid);
  });
});

describe('validate: `~` and generic parameters', () => {
  // There is also a rule named like the parameter
  test.each(['T', '(T)', '((T))'])('a rule that is %s', (body) => {
    const rule = `r<T> = ${body}\nT = `;
    const array = `t = [~r<[int]>]\n${rule}[tstr]`;
    expectValid(array, ['[5]']);
    expectInvalid(array, ['["x"]', '[[5]]']);
    const map = `t = {~r<{a: int}>}\n${rule}{a: tstr}`;
    expectValid(map, ['{"a": 5}']);
    expectInvalid(map, ['{"a": "x"}']);
    const tag = `t = ~r<#6.100(int)>\n${rule}#6.100(tstr)`;
    expectValid(tag, ['5']);
    expectInvalid(tag, ['"x"', '100(5)']);
  });

  test('a parameter itself', () => {
    const cddl = 't = r<[int]>\nr<T> = [~T, bool]\nT = [tstr]';
    expectValid(cddl, ['[5, true]']);
    expectInvalid(cddl, ['["x", true]']);
  });

  test('parameters bound to parameters, rules, and groups', () => {
    const rules = 'r<T> = s<T>\ns<U> = [~U]\nlist = ([int])\ng = (a: int)';
    for (const arg of ['[int]', '([int])', 'list', 'g'])
      expectValid(`t = r<${arg}>\n${rules}`, ['[5]']);
  });

  test('each reference is matched with its own arguments', () => {
    const big = `[${'1, '.repeat(40)}1]`;
    const cddl =
      't = [r<#6.1([* tstr])> / r<#6.1([* int])>]\nr<T> = s<~T>\ns<U> = U';
    expectValid(cddl, [`[${big}]`]);
    expectInvalid(cddl, ['[[true]]']);
  });
});

describe('validate: `~` that leads back to itself', () => {
  test.each([
    ['z = #6.1(~z)', '1(1)'],
    ['y = ~z\nz = #6.1(~z)', '1'],
    ['y = x\nx = ~z / int\nz = #6.1(~z)', '1'],
    ['y = ~z<int>\nz<T> = #6.1(~z<[T]>)', '1'],
    ['y = [* ~z]\nz = #6.1(~z)', '[1]'],
    ['y = {* ~z => int}\nz = #6.1(~z)', '{1: 1}'],
    ['y = int .and ~z\nz = #6.1(~z)', '1'],
    ['y = #6.<~z>(int)\nz = #6.1(~z)', '1(1)'],
    ['y = ~z\nz = #6.1(((((((~z)))))))', '1'],
    ['y = ~z\nz = #6.1((((((~z / int) / int) / int) / int) / int))', '"x"'],
    ['y = ~z\nz = #6.1((tstr / (tstr / (tstr / (tstr / (~z))))))', '1'],
    ['y = ~z<int>\nz<T> = #6.1(((((((~z<[T]>)))))))', '1'],
  ])('%s', (cddl, instance) => {
    const { valid, errors } = CDDL.compile(cddl).validate(instance);
    expect(valid).toBe(false);
    expect(errors[0]!.message).toContain('recursion depth 256 exceeded');
  });

  // The argument grows by 12 operators in every round
  test.each([
    ['(', ' .and 1)'],
    ['(1 .and ', ')'],
    ['(', ' .within 1)'],
    ['(', ' .ne 5)'],
    ['(', ' .default 5)'],
    ['(', ' .unknown 5)'],
    ['((', ' .and 1) / 2)'],
  ])('with operators in a generic argument: %sT%s', (open, close) => {
    const arg = open.repeat(12) + 'T' + close.repeat(12);
    const schema = CDDL.compile(`y = ~z<0>\nz<T> = #6.1(T / ~z<${arg}>)`);
    const { valid, errors } = schema.validate('1');
    expect(valid).toBe(false);
    expect(errors[0]!.message).toContain('recursion depth 256 exceeded');
    // Tags are inferred here, which takes other paths
    expect(() => CBOR.fromJS(1, { cddl: schema, implicitTags: true })).toThrow(
      'recursion depth 256 exceeded'
    );
  });

  test('with tags to infer in a generic argument', () => {
    const arg = '#6.1('.repeat(40) + 'T' + ')'.repeat(40);
    const schema = CDDL.compile(`y = z<0>\nz<T> = &(a: T, b: z<${arg}>)`);
    expect(() => CBOR.fromJS(1, { cddl: schema, implicitTags: true })).toThrow(
      'recursion depth 256 exceeded'
    );
  });

  test('is fine if it goes into the item', () => {
    const cddl = 't = ~u\nu = #6.1([* ~u])';
    const nested = (n: number) => '['.repeat(n) + ']'.repeat(n);
    expectValid(cddl, ['[]', '[[], [[]]]', nested(50)]);
    expectInvalid(cddl, ['1', '[[1]]', '1([])']);
  });
});

describe('validate: maxDepth', () => {
  test.each([
    ...[NaN, 1.5, -1, Infinity, -Infinity].map((n) => [String(n), n]),
    ['"3"', '3'],
    ['null', null],
    ['false', false],
    ['an object', Object.create(null)],
  ] as [string, number][])(
    'has to be a non-negative integer, not %s',
    (shown, maxDepth) => {
      const message = `maxDepth of CDDL validation must be a non-negative integer, not ${shown}`;
      for (const cddl of ['a = b\nb = a', 'a = int']) {
        const schema = CDDL.compile(cddl);
        // Also if the input is invalid
        for (const input of ['1', '[', Uint8Array.of(1), Uint8Array.of(0x81)]) {
          const run = () => schema.validate(input, { maxDepth });
          expect(run).toThrow(RangeError);
          expect(run).toThrow(message);
        }
      }
    }
  );

  test('is read once', () => {
    let reads = 0;
    class Options {
      get maxDepth() {
        return ++reads === 1 ? 0 : 256;
      }
    }
    const { errors } = CDDL.compile('r = int').validate('1', new Options());
    expect(errors[0]!.message).toContain('recursion depth 0 exceeded');
    expect(reads).toBe(1);
  });

  test('any other limit is still possible', () => {
    const cyclic = CDDL.compile('a = b\nb = a');
    for (const maxDepth of [0, 1, 300]) {
      const { valid, errors } = cyclic.validate('1', { maxDepth });
      expect(valid).toBe(false);
      expect(errors[0]!.message).toContain(
        `recursion depth ${maxDepth} exceeded`
      );
    }
    const { errors } = cyclic.validate('1', { maxDepth: undefined });
    expect(errors[0]!.message).toContain('recursion depth 256 exceeded');
  });
});

describe('validate: maxSteps', () => {
  test.each([
    ...[NaN, 1.5, -1, -Infinity].map((n) => [String(n), n]),
    ['"3"', '3'],
    ['"Infinity"', 'Infinity'],
    ['null', null],
    ['false', false],
    ['3n', 3n],
    ['an object', Object.create(null)],
  ] as [string, number][])(
    'has to be a non-negative integer or Infinity, not %s',
    (shown, maxSteps) => {
      const message = `maxSteps of CDDL validation must be a non-negative integer or Infinity, not ${shown}`;
      const schema = CDDL.compile('a = int');
      // Also if the input is invalid
      for (const input of ['1', '[', Uint8Array.of(1), Uint8Array.of(0x81)]) {
        const run = () => schema.validate(input, { maxSteps });
        expect(run).toThrow(RangeError);
        expect(run).toThrow(message);
      }
    }
  );

  test('is read once', () => {
    let reads = 0;
    class Options {
      get maxSteps() {
        return ++reads === 1 ? 0 : 256;
      }
    }
    const { errors } = CDDL.compile('r = int').validate('1', new Options());
    expect(errors[0]!.message).toContain('step budget of 0 exceeded');
    expect(reads).toBe(1);
  });

  test('any other limit is still possible', () => {
    const schema = CDDL.compile('a = [* int]');
    for (const maxSteps of [0, 1, 5]) {
      const { valid, errors } = schema.validate('[1, 2, 3, 4, 5, 6]', {
        maxSteps,
      });
      expect(valid).toBe(false);
      expect(errors[0]!.message).toContain(
        `step budget of ${maxSteps} exceeded`
      );
    }
  });

  test('is 1,000,000 by default, and Infinity is no limit', () => {
    const ones = Array.from({ length: 400_000 }, () => 1);
    const item = CBOR.fromCDN(`[${ones.join(',')}]`);
    const schema = CDDL.compile('a = [* int]');
    for (const options of [undefined, {}, { maxSteps: undefined }]) {
      const { errors } = schema.validate(item, options);
      expect(errors[0]!.message).toContain('step budget of 1000000 exceeded');
    }
    expect(schema.validate(item, { maxSteps: Infinity }).valid).toBe(true);
  });
});

describe('validate: types in parentheses', () => {
  const parens = (n: number, type: string, choice = '') =>
    '('.repeat(n) + type + `${choice})`.repeat(n);

  test.each([
    ['plain', parens(200, 'a')],
    ['with choices', parens(200, 'a', ' / int')],
  ])('a cycle through many: %s', (_, type) => {
    const { valid, errors } = CDDL.compile(
      `t = a\na = tstr / ${type}`
    ).validate('1.5');
    expect(valid).toBe(false);
    expect(errors[0]!.message).toContain('recursion depth 256 exceeded');
  });

  test('many around what is in nested data', () => {
    const cddl = `t = [* ${parens(100, 't', ' / int')}]`;
    const nested = (content: string) =>
      '['.repeat(60) + content + ']'.repeat(60);
    expectValid(cddl, [nested(''), nested('1')]);
    expectInvalid(cddl, [nested('"x"')]);
  });

  test('match like the same without them', () => {
    const cddl = 't = [* (1 / (tstr / (2..4)) / ((bstr .size 1)))]';
    expectValid(cddl, ['[1, "x", 2, 4, h\'00\']']);
    expectInvalid(cddl, ['[0]', '[5]', "[h'']", '[1.5]']);
  });

  test('an operator applies to all that is in them', () => {
    const cddl = 't = [* (int / (tstr / bstr)) .size 1]';
    expectValid(cddl, ['[1, "x", h\'00\']']);
    expectInvalid(cddl, ['[256]', '["xy"]', "[h'0000']"]);
  });

  test('around a member key', () => {
    const cddl = 't = {* ((int / tstr)) => 1}';
    expectValid(cddl, ['{}', '{5: 1, "x": 1}']);
    expectInvalid(cddl, ['{5: 2}', "{h'': 1}"]);
  });

  test.each([1, 2, 3])('around the body of a rule: %i', (n) => {
    const p = (type: string) => parens(n, type);
    expectValid(`t = ${p('int')}`, ['5']);
    expectInvalid(`t = ${p('int')}`, ['"x"']);
    expectValid(`t = r / tstr\nr = ${p('int')}`, ['5', '"x"']);
    expectValid(`t = {r => 1}\nr = ${p('int')}`, ['{5: 1}']);
    expectValid(`t = r<int>\nr<T> = ${p('T')}`, ['5']);
    expectValid(`t = 1..r\nr = ${p('5')}`, ['5']);
    expectInvalid(`t = 1..r\nr = ${p('5')}`, ['6']);
    expectValid(`t = uint .size r\nr = ${p('1..2')}`, ['256']);
    expectValid(`t = [~r]\nr = ${p('[int]')}`, ['[5]']);
    expectInvalid(`t = [~r]\nr = ${p('[int]')}`, ['[[5]]']);
    expectValid(`t = ~r\nr = ${p('#6.1(int)')}`, ['5']);
    expectValid(`t = [r]\nr = ${p('g')}\ng = (int, int)`, ['[5, 5]']);
  });

  test.each([
    '((a: int))',
    '((? int))',
    '((int, int))',
    '((int // tstr))',
    '((int,))',
    '((int),)',
    '((int) // (tstr))',
  ])('a group in or around them is still no type: %s', (group) => {
    const schema = CDDL.compile(`t = [r]\nr = ${group}`);
    const { valid, errors } = schema.validate('5', { rule: 'r' });
    expect(valid).toBe(false);
    expect(errors[0]!.message).toBe("group rule 'r' cannot be used as a type");
    expect(schema.validate('[5]').valid).toBe(!group.includes('int, int'));
  });

  test.each([32, 33, 400])("don't count in looking for a value: %i", (n) => {
    const p = (type: string, choice = '') => parens(n, type, choice);
    expectValid(`t = ${p('1')}..${p('5')}`, ['3']);
    expectInvalid(`t = ${p('1')}..${p('5')}`, ['6']);
    expectValid(`t = 1..r\nr /= ${p('5')}`, ['3']);
    expectValid(`t = r<${p('5')}>\nr<T> = 1..T`, ['3']);
    for (const size of [p('1..2'), p('2', ' / 1')]) {
      expectValid(`t = uint .size ${size}`, ['256']);
      expectInvalid(`t = uint .size ${size}`, ['65536']);
    }
    expectValid(`t = [~r<${p('[int]')}>]\nr<T> = T`, ['[5]']);
  });

  test('a cycle of rules is still none of a value', () => {
    expectInvalid('t = 1..a\na = ((b))\nb = ((a))', ['1']);
    expectInvalid('t = [~a]\na = ((b))\nb = ((a))', ['[1]']);
  });

  test('a choice without a tag to infer comes first, however nested', () => {
    const schema = CDDL.compile('t = #6.1(int) / ((#6.2(int) / (int)))');
    expect(CBOR.fromJS(1, { cddl: schema, implicitTags: true }).toCDN()).toBe(
      '1'
    );
  });
});

describe('validate: an elision satisfies any type', () => {
  test.each([
    'int',
    '1..3',
    '(1..3)',
    'tstr .size 3',
    '(tstr .size 3)',
    'bstr .cbor int',
    'int .and uint',
    '#6.1(1..3)',
  ])('%s', (type) => {
    expectValid(`t = [${type}]`, ['[...]']);
    expectValid(`t = {1 => ${type}}`, ['{1: ...}']);
    expectValid(`t = #6.2(${type})`, ['2(...)']);
  });
});

describe('validate: map entries that are not allowed', () => {
  test.each([
    ['1', '1'],
    ['-1', '-1'],
    ['18446744073709551616', '18446744073709551616'],
    ['"a"', '"a"'],
    ["h'01'", 'byte string'],
    ['1.5', 'float'],
    ['true', 'true'],
    ['simple(99)', 'simple(99)'],
    ['[1]', 'array'],
    ['{1: 2}', 'map'],
    ['5(1)', 'tag 5'],
    ["dt'1970-01-01T00:00:01Z'", '1'],
    [`2(h'${'ff'.repeat(16)}')`, `${(1n << 128n) - 1n}`],
    [`3(h'${'ff'.repeat(16)}')`, `${-(1n << 128n)}`],
    [`2(h'01${'00'.repeat(16)}')`, 'tag 2'],
    [`3(h'01${'00'.repeat(16)}')`, 'tag 3'],
  ])('%s', (key, name) => {
    const { errors } = CDDL.compile('t = {}').validate(`{${key}: 0}`);
    expect(errors[0]!.message).toBe(
      `entry ${name} is not allowed by the group`
    );
  });
});

describe('validate: big integers in messages', () => {
  const big = `h'${'ff'.repeat(1000)}'`;
  test.each([
    ['1..3', 'tag 2 is outside 1..3', `2(${big})`],
    ['1..3', 'tag 3 is outside 1..3', `3(${big})`],
    ['1..3', '18446744073709551616 is outside 1..3', '18446744073709551616'],
    ['any .lt 5', 'tag 2 does not satisfy .lt 5', `2(${big})`],
    ['any .gt 5', 'tag 3 does not satisfy .gt 5', `3(${big})`],
    ['any .lt 5', '7.5 does not satisfy .lt 5', '7.5'],
  ])('%s: %s', (type, message, instance) => {
    const { errors } = CDDL.compile(`t = ${type}`).validate(instance);
    expect(errors[0]!.message).toBe(message);
  });

  test.each([
    ['tag 2', `2(${big})`],
    ['18446744073709551616', `2(h'${'00'.repeat(1000)}010000000000000000')`],
  ])('an entry is described once, not on every path: %s', (name, key) => {
    // 2 ** 8 paths, all of which leave the entry over
    const groups = [...'abcdefgh'].map((c) => `(? ${c}: int // ? ${c}2: int)`);
    const schema = CDDL.compile(`t = {${groups.join(', ')}}`);
    const item = CBOR.fromCDN(`{${key}: 0}`);
    const toInteger = vi.spyOn(CborBigUint.prototype, 'bigValue', 'get');
    try {
      const { errors } = schema.validate(item);
      expect(errors[0]!.message).toBe(
        `entry ${name} is not allowed by the group`
      );
      expect(toInteger.mock.calls.length).toBeLessThan(5);
    } finally {
      toInteger.mockRestore();
    }
  });
});
