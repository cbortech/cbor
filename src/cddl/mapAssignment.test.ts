import { describe, expect, test } from 'vitest';
import type { CborArray } from '../ast/CborArray';
import type { CborMap } from '../ast/CborMap';
import { CBOR } from '../index';
import { CDDL } from './index';

const permutations = <T>(items: readonly T[]): T[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((x, i) =>
        permutations(items.filter((_, k) => k !== i)).map((p) => [x, ...p])
      );

/** The verdicts for every order of the entries. */
const verdicts = (type: string, entries: readonly string[]) => {
  const schema = CDDL.compile(`r = {${type}}`);
  return new Set(
    permutations(entries).map(
      (p) => schema.validate(CBOR.fromCDN(`{${p.join(', ')}}`)).valid
    )
  );
};

describe('the order of the entries of a map makes no difference', () => {
  test.each([
    // A wildcard gives back what only a later member can use
    ['* (tstr => int), "x" => int', ['"a": 1', '"x": 1'], true],
    ['? (tstr => int), x: int', ['"a": 1', '"x": 1'], true],
    ['* tstr => int, "x" => int', ['"a": 1', '"x": 1'], true],
    ['* tstr => int, "x" => int', ['"a": 1', '"b": 1'], false],
    ['+ tstr => int, "x" => int', ['"x": 1'], false],
    ['tstr => any, tstr => int', ['"a": 1', '"b": "s"'], true],
    // … also by way of another member
    [
      'tstr => any, ("a" / "b") => any, "a" => any',
      ['"a": 1', '"b": 1', '"c": 1'],
      true,
    ],
    [
      'tstr => any, ("a" / "b") => any, "a" => any',
      ['"a": 1', '"c": 1', '"d": 1'],
      false,
    ],
    // An entry that is left goes where another one makes room for it
    ['2*2 tstr => int, ? "x" => int', ['"a": 1', '"b": 1', '"x": 1'], true],
    [
      '2*2 tstr => int, * (? ("x" / "y") => int)',
      ['"a": 1', '"b": 1', '"x": 1', '"y": 1'],
      true,
    ],
    [
      '2*2 tstr => int, * (? ("x" / "y") => int)',
      ['"a": 1', '"b": 1', '"c": 1', '"x": 1'],
      false,
    ],
    ['2*2 (+ tstr => int)', ['"a": 1', '"b": 1'], true],
    ['3*3 (+ tstr => int)', ['"a": 1', '"b": 1'], false],
    // A cut keeps an entry from later members, but not from earlier ones
    ['? "x": int, * tstr => any', ['"x": "s"', '"a": 1'], false],
    ['? tstr => any, ? "x": int, * tstr => int', ['"x": "s"', '"a": 1'], true],
    // … unless the member has all the entries it can take
    ['? tstr ^ => int, * tstr => any', ['"a": 1', '"b": "s"'], true],
    ['? tstr ^ => int, * tstr => any', ['"a": "s"', '"b": "s"'], false],
    ['* tstr ^ => int, * tstr => any', ['"a": 1', '"b": "s"'], false],
    // Elided entries
    ['* tstr => int, "x" => int', ['"a": 1', '...: ...'], true],
    ['? "x": int, "y": int', ['...: ...'], true],
    [
      '0*2 "b" ^ => 1, ("b" / "c") ^ => 2, 2*2 ("a" / "b") ^ => 1',
      ['"b": 1', '"c": 2', '...: ...', '...: ...'],
      true,
    ],
  ])('{%s} with %j: %s', (type, entries, valid) => {
    expect(verdicts(type, entries)).toEqual(new Set([valid]));
  });
});

// ── Comparison with trying out everything ───────────────────────────────────

interface Member {
  readonly key: string;
  readonly value: string;
  readonly min: number;
  readonly max: number;
  readonly cut: boolean;
}
type Group = readonly (
  | Member
  | { readonly min: number; readonly max: number; readonly choices: Group[] }
)[];

const KEYS: Record<string, string> = {
  tstr: 'abcd',
  '"a"': 'a',
  '"b"': 'b',
  '("a" / "b")': 'ab',
  '("b" / "c")': 'bc',
};
const VALUES: Record<string, string> = { any: '12', '1': '1', '2': '2' };
const OCCURRENCES = [
  ['', 1, 1],
  ['?', 0, 1],
  ['*', 0, Infinity],
  ['+', 1, Infinity],
  ['2*2', 2, 2],
  ['1*2', 1, 2],
] as const;

/** The members in turn of every path through a group. */
function* paths(group: Group, size: number): Generator<Member[]> {
  const [first, ...rest] = group;
  if (!first) return yield [];
  if (!('choices' in first)) {
    for (const p of paths(rest, size)) yield [first, ...p];
    return;
  }
  const most = Math.min(first.max, Math.max(first.min, size + 1));
  for (let count = first.min; count <= most; count++) {
    let heads: Member[][] = [[]];
    for (let i = 0; i < count; i++)
      heads = heads.flatMap((head) =>
        first.choices.flatMap((choice) =>
          [...paths(choice, size)].map((p) => [...head, ...p])
        )
      );
    for (const head of heads)
      for (const p of paths(rest, size)) yield [...head, ...p];
  }
}

/** Whether some way to give each entry to a member is as RFC 8610 has it. */
function matches(group: Group, entries: readonly string[]): boolean {
  const matchesKey = (m: Member, e: string) => KEYS[m.key]!.includes(e[1]!);
  for (const members of paths(group, entries.length)) {
    const counts = members.map(() => 0);
    const at: number[] = [];
    const assign = (n: number): boolean => {
      const entry = entries[n];
      if (entry === undefined)
        return (
          members.every((m, i) => counts[i]! >= m.min) &&
          entries.every((e, j) =>
            members
              .slice(0, at[j])
              .every(
                (m, i) => !m.cut || !matchesKey(m, e) || counts[i] === m.max
              )
          )
        );
      return members.some((m, i) => {
        if (counts[i]! >= m.max || !matchesKey(m, entry)) return false;
        if (!VALUES[m.value]!.includes(entry.at(-1)!)) return false;
        counts[i]!++;
        at[n] = i;
        const ok = assign(n + 1);
        counts[i]!--;
        return ok;
      });
    };
    if (assign(0)) return true;
  }
  return false;
}

test('verdicts are those of trying out everything', () => {
  let seed = 20261226;
  const random = (n: number): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
  const some = <T>(n: number, make: () => T): T[] =>
    Array.from({ length: 1 + random(n) }, make);
  const makeEntry = (nested: boolean): [string, Group[number]] => {
    const [occur, min, max] = pick(OCCURRENCES);
    if (nested && random(3) === 0) {
      const choices = some(2, () => some(2, () => makeEntry(false)));
      const text = choices.map((c) => c.map(([t]) => t).join(', '));
      return [
        `${occur} (${text.join(' // ')})`,
        { min, max, choices: choices.map((c) => c.map(([, g]) => g)) },
      ];
    }
    const key = pick(Object.keys(KEYS));
    const value = pick(Object.keys(VALUES));
    const cut = random(4) === 0;
    return [
      `${occur} ${key} ${cut ? '^ ' : ''}=> ${value}`,
      { key, value, min, max, cut },
    ];
  };

  const wrong: string[] = [];
  let valid = 0;
  for (let i = 0; i < 3000; i++) {
    const made = some(3, () => makeEntry(true));
    const type = made.map(([t]) => t).join(', ');
    const group = made.map(([, g]) => g);
    const entries = [...'abcd']
      .filter(() => random(3))
      .slice(0, 3)
      .map((k) => `"${k}": ${1 + random(2)}`);
    const expected = matches(group, entries);
    if (expected) valid++;
    const found = verdicts(type, entries);
    if (found.size !== 1 || !found.has(expected))
      wrong.push(`{${type}} with {${entries.join(', ')}}: not ${expected}`);
  }
  expect(wrong).toEqual([]);
  expect(valid).toBeGreaterThan(300);
});

describe('large maps', () => {
  const N = 10_000;
  const map = (entries: string[]) => CBOR.fromCDN(`{${entries.join(',')}}`);
  const others = Array.from({ length: N }, (_, i) => `"k${i}": 1`);

  test.each([
    ['* (tstr => int), "x" => int', true],
    ['* tstr => int, "x" => int', true],
    ['* tstr => int, "x" => int, "y" => int', false],
    [`${N}*${N} tstr => int, ? "x" => int`, true],
  ])('{%s}', (type, valid) => {
    const schema = CDDL.compile(`r = {${type}}`);
    for (const entries of [
      ['"x": 1', ...others],
      [...others, '"x": 1'],
    ])
      expect(schema.validate(map(entries)).valid).toBe(valid);
  });

  test('a wildcard gives back many entries one by one', () => {
    const required = Array.from({ length: 3000 }, (_, i) => `"k${i}" => int`);
    const schema = CDDL.compile(`r = {* tstr => int, ${required.join()}}`);
    expect(schema.validate(map(others)).valid).toBe(true);
    expect(schema.validate(map(others.slice(1))).valid).toBe(false);
  });
});

test('nested maps are not matched again for each member they fit', () => {
  const schema = CDDL.compile(
    'r = {* tstr => v, "x" => v, "y" => v}\nv = r / int'
  );
  const nested = (depth: number, inner: string) =>
    CBOR.fromCDN('{"x": 1, "y": '.repeat(depth) + inner + '}'.repeat(depth));
  expect(schema.validate(nested(30, '1')).valid).toBe(true);
  expect(schema.validate(nested(30, '"s"')).valid).toBe(false);
});

test('values are kept apart by the generic arguments of their type', () => {
  const schema = CDDL.compile(
    'r = {g<tstr, int>, g<"x", tstr>}\ng<k, v> = (k => [v])'
  );
  for (const [cdn, valid] of [
    ['{"x": ["s"], "a": [1]}', true],
    ['{"a": [1], "x": ["s"]}', true],
    ['{"x": [1], "a": [1]}', false],
  ] as const)
    expect(schema.validate(CBOR.fromCDN(cdn)).valid).toBe(valid);
});

describe('names and tags follow the member that gets the entry', () => {
  const both = (a: string, b: string) => [`{${a}, ${b}}`, `{${b}, ${a}}`];

  test('names of keys', () => {
    const cddl = CDDL.compile('r = {* int => int, &(title: 1) => int}');
    for (const cdn of both('1: 5', '2: 6'))
      expect(CBOR.fromCDN(cdn, { cddl }).toCDN()).toBe(
        cdn.replace('1:', "e'title':").replaceAll(' ', '')
      );
  });

  test('a member that was the first to match an entry keeps it', () => {
    const cddl = CDDL.compile('r = {? &(title: 1) => int, * int => int}');
    expect(CBOR.fromCDN('{1: 5}', { cddl }).toCDN()).toBe("{e'title':5}");
  });

  test('implicit tags', () => {
    const options = {
      cddl: 'r = {* (tstr => (#6.7(int) / int)), "x" => #6.8(int)}',
      implicitTags: true,
    };
    for (const cdn of both('"a": 1', '"x": 8(2)')) {
      const js = CBOR.fromCDN(cdn).toJS(options);
      expect(CBOR.fromJS(js, options).toCDN()).toBe(cdn.replaceAll(' ', ''));
    }
  });
});

describe('what matches without passing entries on comes out as it always did', () => {
  // The first alternative would match, too, if "x" or 1 were passed on
  test.each([
    'r = {* tstr => int, x: #6.7(int) // x: #6.8(int)}',
    'r = {* tstr => int, x: #6.7(int)} / {x: #6.8(int)}',
    'r = s / {x: #6.8(int)}\ns = {* tstr => int, x: #6.7(int)}',
    'r = {* tstr => int, x: #6.7(int)}\nr /= {x: #6.8(int)}',
  ])('inferred tags: %s', (cddl) => {
    const item = CBOR.fromJS({ x: 2 }, { cddl, implicitTags: true });
    expect(item.toCDN()).toBe('{"x":8(2)}');
  });

  test.each([
    ['{1:2}', 'r = {* int => int, 1 => int // &(title: 1) => int}'],
    ['{1:2}', 'r = {* int => int, 1 => int} / {&(title: 1) => int}'],
    ['[{1:2}]', 'r = [{* int => int, 1 => int} / {&(title: 1) => int}]'],
    ['[{1:2}]', 'r = [{* int => int, 1 => int}] / [{&(title: 1) => int}]'],
    [
      '{"k":{1:2}}',
      'r = {k: {* int => int, 1 => int}} / {k: {&(title: 1) => int}}',
    ],
    [
      '{"k":{1:2}}',
      'r = {k: {* int => int, 1 => int} // k: {&(title: 1) => int}}',
    ],
  ])('names in %s: %s', (cdn, cddl) => {
    expect(CBOR.fromCDN(cdn, { cddl: CDDL.compile(cddl) }).toCDN()).toBe(
      cdn.replace('1:', "e'title':")
    );
  });

  test('errors', () => {
    const { errors } = CDDL.compile(
      'r = {* tstr => int, x: int, y: int}'
    ).validate(CBOR.fromCDN('{"x": 1}'));
    expect(errors[0]!.message).toBe("missing required entry 'x'");
  });
});

describe('implicit tags survive a round trip', () => {
  test.each([
    // The tag of a key is not left off where another member takes the bare key
    ['r = {1 => int // #6.7(1) => int}', '{7(1):2}'],
    ['r = {1: int // #6.7(1) => int}', '{7(1):2}'],
    ['r = {#6.7(1) => int // 1: int}', '{7(1):2}'],
    ['r = {#6.7("x") => int // x: int}', '{7("x"):2}'],
    ['r = {#6.7(1) => int}', '{7(1):2}'],
    ['r = {1 => int, #6.7(1) => int}', '{1:2,7(1):5}'],
    // Nothing is added to what matches as it is
    [
      'r = {* tstr => int, "x" => int} / {* tstr => #6.7(int)}',
      '{"x":1,"y":2}',
    ],
    // Tags in nested keys and values, matched more than once
    [
      'r = {* s => int, any => s}\ns = {* int => t}\nt = {k: #6.7(int)}',
      '{{1:{"k":7(1)}}:2,"a":{2:{"k":7(3)}}}',
    ],
  ])('%s with %s', (cddl, cdn) => {
    const options = { cddl, implicitTags: true };
    const bytes = CBOR.fromCDN(cdn).toCBOR();
    expect(CBOR.encode(CBOR.decode(bytes, options), options)).toEqual(bytes);
  });

  test('the tag of a key is not taken from a member that fails', () => {
    const cddl = 'r = {* #6.7(tstr) => tstr, * tstr => #6.8(int)}';
    const item = CBOR.fromJS({ a: 5 }, { cddl, implicitTags: true });
    expect(item.toCDN()).toBe('{"a":8(5)}');
  });
});

describe('maps as keys of maps', () => {
  const valid = (cddl: string, cdn: string) =>
    CDDL.compile(cddl).validate(CBOR.fromCDN(cdn)).valid;

  test.each([1, 2, 9, 12, 40])('%d levels in either order', (n) => {
    const cddl = 'r = { 2*2 r => int, 1 => int } / int';
    const nested = (first: number, second: number) =>
      `{${first}:0,`.repeat(n) + '2' + `:0,${second}:0}`.repeat(n);
    expect(valid(cddl, nested(0, 1))).toBe(true);
    expect(valid(cddl, nested(1, 0))).toBe(true);
    expect(valid(cddl, nested(0, 3))).toBe(false);
  });

  // A cut applies to every key that matches, whatever it takes to match it
  test.each([
    ['? k ^ => int', '"s"', false],
    ['? k ^ => int', '1', true],
    ['(? k ^ => int)', '"s"', false],
    // (not if the group with it isn't there at all)
    ['* (? k ^ => int)', '"s"', true],
    ['? (k / tstr) ^ => int', '"s"', false],
    ['? {* k ^ => int, * any => any} ^ => int', '"s"', true],
  ])('the cut of a key in {%s, * any => any} for %s: %s', (type, v, ok) => {
    const cddl = `r = {${type}, * any => any}\nk = {? tstr => int, x: int}`;
    // (The last one is for the levels in between)
    const wrap = type.includes('{') ? (k: string) => `{${k}:"s"}` : String;
    for (const k of ['{"a":1,"x":1}', '{"x":1,"a":1}'])
      expect(valid(cddl, `{${wrap(k)}:${v}}`)).toBe(ok);
  });

  test('the member with the cut gets the entry, and its tags', () => {
    const cddl =
      'r = {? k ^ => int, * any => any}\nk = {? tstr => #6.7(int), x: #6.7(int)}';
    const options = { cddl, implicitTags: true };
    for (const cdn of ['{{"a":7(1),"x":7(1)}:1}', '{{"x":7(1),"a":7(1)}:1}']) {
      const bytes = CBOR.fromCDN(cdn).toCBOR();
      const js = CBOR.decode(bytes, options);
      expect(CBOR.fromJS(js, options).toCDN()).toBe(cdn);
    }
  });

  test.each([20, 21, 40, 41])('%d levels of a single entry', (n) => {
    const cddl = 'r = { * r => int, any => int } / int';
    expect(valid(cddl, '{'.repeat(n) + '1' + ':0}'.repeat(n))).toBe(true);
    expect(valid(cddl, '{'.repeat(n) + '1' + ':"s"}'.repeat(n))).toBe(false);
  });

  test('with choices and tags to infer', () => {
    const cddl =
      'r = { * r => int, "x" => #6.7(int) // * r => int, any => int } / int';
    const n = 20;
    const js = CBOR.fromCDN('{'.repeat(n) + '1' + ':0}'.repeat(n)).toJS();
    const item = CBOR.fromJS(js, { cddl, implicitTags: true });
    expect(CDDL.compile(cddl).validate(item).valid).toBe(true);
  });
});

describe('results that are used again', () => {
  test('types with parameters that change places at each level', () => {
    const schema = CDDL.compile(`r = q<int, int>
      q<A, B> = {* q<B, A> => "s", * q<A, A> => "s", * q<B, int> => "s",
                 * q<int, A> => int, 1 => int} / A`);
    const cdn = '{0:0,'.repeat(30) + '2' + ':0,1:0}'.repeat(30);
    expect(schema.validate(CBOR.fromCDN(cdn)).valid).toBe(true);
  });

  test('finding out whether to do so takes no longer for large items', () => {
    const n = 200;
    const schema = CDDL.compile('r = {* (int => int), x: any}');
    const list = `[${'0,'.repeat(1000)}]`;
    const entries = Array.from({ length: n }, (_, i) => `${i}:0`);
    const item = CBOR.fromCDN(`{${entries.join(',')},"x":${list}}`) as CborMap;
    const array = item.entries[n]![1] as CborArray;
    let reads = 0;
    const items = new Proxy(array.items, {
      get(target, key, receiver) {
        reads++;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    Object.defineProperty(array, 'items', { value: items });
    expect(schema.validate(item).valid).toBe(true);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(1000);
  });

  // The members are the same, but not how deep they are in the group
  test.each([
    ['x: v, y: int // ((x: v))', '((x: v)) // x: v, y: int', '{"x":[[0]]}'],
    ['g, ? "x" => v, ((g))', '((g)), ? "x" => v, g', '{"a":[[0]],"x":[[0]]}'],
    // … nor through how many generic rules a type has been handed
    ['x: v, y: int // p<v>', 'p<v> // x: v, y: int', '{"x":[[0]]}'],
    ['x: h<w>, y: int // q<w>', 'q<w> // x: h<w>, y: int', '{"x":[[0]]}'],
  ])('{%s} and {%s} are equally deep', (one, other, cdn) => {
    const item = CBOR.fromCDN(cdn);
    const [first, second] = [one, other].map((group) => {
      const schema = CDDL.compile(
        `r = {${group}}\ng = (tstr => v)\nv = [[int]]\nw = [int]
        p<T> = (x: T)\nq<T> = (x: h<T>)\nh<U> = [U]`
      );
      return Array.from({ length: 20 }, (_, maxDepth) => {
        const { valid, errors } = schema.validate(item, { maxDepth });
        return valid || errors[0]!.message.replace(/\d+/, 'n');
      });
    });
    expect(first).toEqual(second);
    expect(new Set(first)).toEqual(
      new Set([
        'validation aborted: recursion depth n exceeded (cyclic rules without progress?)',
        true,
      ])
    );
  });
});
