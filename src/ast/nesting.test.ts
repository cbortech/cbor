import { describe, test, expect, vi } from 'vitest';
import { CBOR } from '../cbor';
import { CDDL } from '../cddl/index';
import { CddlMismatchError, CddlSyntaxError } from '../cddl/errors';
import { CdnSyntaxError } from '../cdn/errors';
import { CborAppSeqResult } from './CborAppSeqResult';
import { CborArray } from './CborArray';
import { CborTag } from './CborTag';
import { CborUint } from './CborUint';
import { findTooDeep, isTooDeep } from './nesting';
import type { CborExtension } from '../types';

const LIMIT = 512;
const TOO_DEEP = 'nested more than';

const nest = (open: string, count: number, close: string, inner = '1') =>
  open.repeat(count) + inner + close.repeat(count);
const heads = (count: number, ...head: number[]) =>
  Uint8Array.from([...Array(count).fill(head).flat(), 1]);

function getError(run: () => unknown): Error {
  try {
    run();
  } catch (e) {
    return e as Error;
  }
  throw new Error('nothing was thrown');
}

/** The lowest `maxDepth` that something can be read with. */
function depthOf(read: (maxDepth: number) => unknown): number {
  for (let maxDepth = 0; ; maxDepth++) {
    try {
      read(maxDepth);
      return maxDepth;
    } catch (e) {
      if (!(e as Error).message.includes(TOO_DEEP)) throw e;
    }
  }
}

describe('the default limit', () => {
  test.each([
    ['[', ']'],
    ['[_ ', ']'],
    ['{1: ', '}'],
    ['{', ': 1}'],
    ['1000(', ')'],
    ['<<', '>>'],
  ])('CDN: %s…%s', (open, close) => {
    for (const strict of [true, false]) {
      const read = (count: number) =>
        CBOR.fromCDN(nest(open, count, close), { strict });
      expect(() => read(LIMIT)).not.toThrow();
      const error = getError(() => read(LIMIT + 1));
      expect(error).toBeInstanceOf(CdnSyntaxError);
      expect(error.message).toContain(TOO_DEEP);
      expect(error).toMatchObject({
        offset: open.length * LIMIT,
        line: 1,
        column: open.length * LIMIT + 1,
      });
      // Far more than the call stack could take
      expect(() => read(100_000)).toThrow(CdnSyntaxError);
    }
  });

  test.each([
    ['arrays', [0x81]],
    ['indefinite-length arrays', [0x9f]],
    ['maps', [0xa1, 1]],
    ['map keys', [0xa1]],
    ['tags', [0xc6]],
    ['chunks', [0x5f]],
    ['arrays in chunks', [0x5f, 0x81]],
  ])('CBOR: %s', (_, head) => {
    for (const strict of [true, false]) {
      const error = getError(() =>
        CBOR.fromCBOR(heads(100_000, ...head), { strict })
      );
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.message).toMatch(/^CBOR decode error: /);
    }
  });

  test('CBOR: exactly as many levels', () => {
    expect(() => CBOR.fromCBOR(heads(LIMIT, 0x81))).not.toThrow();
    expect(() => CBOR.fromCBOR(heads(LIMIT + 1, 0x81))).toThrow(TOO_DEEP);
    const hex = '81'.repeat(LIMIT + 1) + '01';
    expect(() => CBOR.fromHexDump(hex)).toThrow(TOO_DEEP);
    expect(() => CBOR.fromHexDump(hex, { maxDepth: 1000 })).not.toThrow();
  });

  test('JavaScript values', () => {
    const value = (count: number): unknown =>
      count === 0 ? 1 : [value(count - 1)];
    expect(() => CBOR.encode(value(LIMIT))).not.toThrow();
    for (const convert of [CBOR.fromJS, CBOR.encode, CBOR.stringify]) {
      const error = getError(() => convert(value(LIMIT + 1)));
      expect(error).toBeInstanceOf(RangeError);
      expect(error.message).toContain(TOO_DEEP);
    }
  });

  test('every operation works at the limit', () => {
    for (const [open, close] of [
      ['[', ']'],
      ['{"a": ', '}'],
      ['1000(', ')'],
    ] as const) {
      const text = nest(open, LIMIT, close);
      const item = CBOR.fromCDN(text, { preserveComments: true });
      const bytes = item.toCBOR();
      expect(CBOR.fromCBOR(bytes).toCBOR()).toEqual(bytes);
      // A JavaScript value can only have one tag
      const value = item.toJS();
      if (open !== '1000(') expect(CBOR.fromJS(value).toCBOR()).toEqual(bytes);
      expect(CBOR.fromHexDump(item.toHexDump()).toCBOR()).toEqual(bytes);
      const formatted = CBOR.format(text, { indent: 1, preserveAll: true });
      expect(CBOR.fromCDN(formatted).toCBOR()).toEqual(bytes);
    }
  });
});

describe('a value that contains itself', () => {
  const array: unknown[] = [];
  array.push(array);
  const object: Record<string, unknown> = {};
  object['a'] = { b: object };

  test.each([
    ['array', array],
    ['object', object],
  ])('%s', (_, value) => {
    for (const options of [
      undefined,
      { replacer: (_key: unknown, v: unknown) => v },
      { replacer: ['a', 'b'] },
    ])
      for (const convert of [CBOR.fromJS, CBOR.encode, CBOR.stringify])
        // An array of names leaves an array as it is
        expect(() => convert(value, options)).toThrow('contains itself');
  });
});

describe('JavaScript values that go on forever', () => {
  test('toJSON() is only called once for each value', () => {
    const toJSON = vi.fn(function (this: unknown) {
      return this;
    });
    const value = { x: 1, toJSON };
    for (const replacer of [
      ['x'],
      (key: unknown, v: unknown) => (key === 'toJSON' ? undefined : v),
    ]) {
      toJSON.mockClear();
      const options = { replacer, maxDepth: 2, undefinedOmits: true };
      expect(CBOR.stringify(value, options)).toBe('{"x":1}');
      expect(toJSON).toHaveBeenCalledTimes(1);
    }
    const endless = { toJSON: () => ({ x: endless }) };
    expect(() => CBOR.stringify(endless, { replacer: ['x'] })).toThrow(
      TOO_DEEP
    );
  });

  test('a boxed primitive whose valueOf() returns a box', () => {
    for (const box of [
      new Number(1),
      new String('a'),
      new Boolean(true),
      Object(1n) as object,
    ]) {
      expect(() => CBOR.fromJS(box, { maxDepth: 0 })).not.toThrow();
      box.valueOf = () => box as never;
      expect(() => CBOR.fromJS(box)).toThrow(TOO_DEEP);
    }
  });

  test('content of tag 24', () => {
    const value = CBOR.Tag.set(Uint8Array.of(0x81, 1), 24n);
    for (const convert of [CBOR.fromJS, CBOR.encode, CBOR.stringify]) {
      const error = getError(() => convert(value, { maxDepth: 2 }));
      expect(error).toBeInstanceOf(RangeError);
      expect(error.message).toMatch(/^fromJS: .*nested more than 2 levels/);
      expect(() => convert(value, { maxDepth: 3 })).not.toThrow();
    }
    // Other errors stay as they are
    const invalid = CBOR.Tag.set(Uint8Array.of(0x81), 24n);
    expect(getError(() => CBOR.fromJS(invalid)).message).toMatch(
      /^CBOR decode error: /
    );
  });
});

describe('notation that is not a level of the encoding', () => {
  test('has a limit of its own', () => {
    expect(() => CBOR.fromCDN(nest('t1<<', 100, '>>', '"a"'))).not.toThrow();
    for (const count of [1000, 100_000])
      for (const strict of [true, false]) {
        const error = getError(() =>
          CBOR.fromCDN(nest('t1<<', count, '>>', '"a"'), { strict })
        );
        expect(error).toBeInstanceOf(CdnSyntaxError);
        expect(error.message).toContain('notation is nested more than');
      }
  });

  test('fits around and within a value of the greatest depth', () => {
    const deep = (inner: string) => `t1<<${nest('[', LIMIT, ']', inner)}>>`;
    const extensions: CborExtension[] = [
      { appStringPrefixes: ['t1'], parseAppSequence: (_, [item]) => item! },
    ];
    const text = deep(`(_ t1<<t1<<"a">>>>, "b")`);
    expect(() => CBOR.fromCDN(text, { extensions })).not.toThrow();
  });
});

describe('the same depth for CBOR, CDN and JavaScript', () => {
  test.each([
    ['1', 0],
    ['(_ "a", "b")', 0],
    ["(_ ip<<'192.0.2.1'>>, 'c')", 0],
    // Whatever an app-sequence stands for
    ['t1<<t1<<t1<<t1<<t1<<"a">>>>>>>>>>', 0],
    ['[t1<<t1<<t1<<..., "a">>>>>>]', 4],
    ['[DT<<"2020-01-01T00:00:00Z">>]', 2],
    ['[]', 1],
    ['[[], {}]', 2],
    ["[{1: 2(h'01')}]", 3],
    // More levels in the encoding than in the notation
    ['...', 1],
    ['["a" + ...]', 4],
    ["[... + IP'192.0.2.0/24']", 5],
    ["[h'01...02']", 4],
    ['[18446744073709551616]', 2],
    ["[DT'2020-01-01T00:00:00Z']", 2],
    ["[IP'192.0.2.0/24']", 3],
    ["[zz'a']", 3],
    ['[zz<<[1], 2>>]', 5],
    // Tag 24 and the content
    ['[24(<<[1]>>)]', 4],
    ["[24(h'8101')]", 4],
  ])('%s: %i', (text, depth) => {
    const options = { silent: true };
    const bytes = CBOR.fromCDN(text, options).toCBOR();
    const read = {
      cdn: depthOf((maxDepth) => CBOR.fromCDN(text, { ...options, maxDepth })),
      sequence: depthOf((maxDepth) => [
        ...CBOR.fromCDNSeq(`1 ${text}`, { ...options, maxDepth }),
      ]),
      cbor: depthOf((maxDepth) => CBOR.fromCBOR(bytes, { maxDepth })),
    };
    expect(read).toEqual({ cdn: depth, sequence: depth, cbor: depth });
  });

  test.each([
    [[], 1],
    [{ a: [1] }, 2],
    [[2n ** 64n], 2],
    [CBOR.MapEntries.from([[[1], 2]]), 2],
    [[CBOR.Tag.set([1], 1000n)], 3],
    [[CBOR.Tag.set(Uint8Array.of(0x81, 1), 24n)], 4],
  ])('JavaScript value %#', (value, depth) => {
    const bytes = CBOR.encode(value);
    expect(depthOf((maxDepth) => CBOR.fromJS(value, { maxDepth }))).toBe(depth);
    expect(depthOf((maxDepth) => CBOR.fromCBOR(bytes, { maxDepth }))).toBe(
      depth
    );
  });

  test('what a custom extension returns', () => {
    const deep: CborExtension = {
      appStringPrefixes: ['deep'],
      parseAppString: () => CBOR.fromCDN(nest('[', 100, ']')),
      fromJS: (value) =>
        value === 'deep' ? CBOR.fromCDN(nest('[', 100, ']')) : undefined,
    };
    const extensions = [deep];
    const read = (maxDepth: number) => () =>
      CBOR.fromCDN("[1,\n [deep'']]", { extensions, maxDepth });
    expect(read(102)).not.toThrow();
    expect(getError(read(101))).toMatchObject({
      offset: 6,
      line: 2,
      column: 3,
    });
    const convert = (maxDepth: number) => () =>
      CBOR.fromJS([['deep']], { extensions, maxDepth });
    expect(convert(102)).not.toThrow();
    expect(convert(101)).toThrow(TOO_DEEP);
  });

  test('the arguments that a custom extension leaves out', () => {
    const none: CborExtension = {
      appStringPrefixes: ['none'],
      parseAppSequence: () => new CborUint(0n),
    };
    expect(
      CBOR.fromCDN('none<<[[1]], {1: [2]}>>', {
        extensions: [none],
        maxDepth: 0,
      }).toCDN()
    ).toBe('0');
  });

  test('what a custom extension makes of a tag', () => {
    const ext: CborExtension = {
      tagNumbers: [100n],
      parseTag: (tag) =>
        tag === 100n ? CBOR.fromCDN('[[[[[1]]]]]') : undefined,
    };
    // Also as a replacement of the default extensions
    for (const option of [
      { extensions: [ext] },
      { builtinExtensions: [ext] },
    ]) {
      const value = CBOR.Tag.set(1, 100n);
      const depths = [
        depthOf((maxDepth) =>
          CBOR.fromCDN('[100(1)]', { ...option, maxDepth })
        ),
        depthOf((maxDepth) =>
          CBOR.fromCBOR(Uint8Array.of(0x81, 0xd8, 100, 1), {
            ...option,
            maxDepth,
          })
        ),
        depthOf((maxDepth) => CBOR.fromJS([value], { ...option, maxDepth })),
        // Within tag 24
        depthOf((maxDepth) =>
          CBOR.fromCBOR(Uint8Array.of(0xd8, 24, 0x43, 0xd8, 100, 1), {
            ...option,
            maxDepth,
          })
        ),
      ];
      expect(depths).toEqual([6, 6, 6, 7]);
      const error = getError(() =>
        CBOR.fromCDN('[1, 100(1)]', { ...option, maxDepth: 5 })
      );
      expect(error).toMatchObject({ offset: 4, line: 1, column: 5 });
    }
  });

  test('content of a byte string in arguments that are left out', () => {
    const none: CborExtension = {
      appStringPrefixes: ['none'],
      parseAppSequence: () => new CborUint(0n),
    };
    const read = (text: string, maxDepth: number) =>
      CBOR.fromCDN(text, { extensions: [none], maxDepth });
    for (const content of ['<<[1]>>', "h'8101'", "h'd818428101'"])
      expect(read(`none<<24(${content})>>`, 0).toCDN()).toBe('0');
    // The call stack is still protected
    const deep = `none<<24(h'${'81'.repeat(100_000)}01')>>`;
    expect(getError(() => read(deep, 0))).toBeInstanceOf(CdnSyntaxError);
  });

  test('content of a byte string in arguments', () => {
    const same: CborExtension = {
      appStringPrefixes: ['last'],
      parseAppSequence: (_, items) => items.at(-1)!,
    };
    const extensions = [same];
    const read = (maxDepth: number) => () =>
      CBOR.fromCDN("[1, last<<0, 24(h'818101')>>]", { extensions, maxDepth });
    expect(read(5)).not.toThrow();
    expect(getError(read(4))).toMatchObject({ offset: 4 });
  });
});

describe('an item in more than one place', () => {
  const one = new CborUint(1n);

  test('is only looked at once', () => {
    let count = 0;
    const twice: CborExtension = {
      appStringPrefixes: ['twice'],
      parseAppSequence: (_, [item]) => {
        const array = new CborArray([]);
        const get = () => {
          count++;
          return [item!, item!];
        };
        return Object.defineProperty(array, 'items', { get });
      },
    };
    const extensions = [twice];
    const read = (levels: number, maxDepth: number) => () =>
      CBOR.fromCDN(nest('twice<<', levels, '>>'), { extensions, maxDepth });
    expect(read(100, 100)).not.toThrow();
    expect(count).toBe(100);
    count = 0;
    expect(read(100, 99)).toThrow(TOO_DEEP);
    expect(count).toBeLessThan(400);
  });

  test('counts where it is deepest', () => {
    const shared = new CborArray([new CborArray([one])]);
    const deeper = new CborTag(1n, new CborTag(2n, shared));
    shared.start = 5;
    deeper.start = 7;
    for (const items of [
      [shared, deeper],
      [deeper, shared],
      [shared, deeper, shared],
    ]) {
      const root = new CborArray(items);
      root.start = 0;
      expect(isTooDeep(root, 5)).toBe(false);
      expect(isTooDeep(root, 4)).toBe(true);
      expect(findTooDeep(root, 4, [])).toBe(5);
      expect(findTooDeep(root, 4, [deeper])).toBe(7);
      expect(findTooDeep(root, 1, [])).toBe(items[0]!.start);
    }
  });

  test('is too deep within itself', () => {
    const array = new CborArray([one]);
    array.items.push(new CborTag(1n, array));
    for (const item of [array, new CborArray([new CborArray([]), array])]) {
      expect(isTooDeep(item, 1_000_000)).toBe(true);
      expect(findTooDeep(item, 1000, [])).toBeUndefined();
    }
    // However high the limit is: from 2 ** 53 on, `n - 1` can be `n`
    let count = 0;
    const counted = new CborArray([]);
    const get = () => {
      count++;
      return [one, new CborTag(1n, counted)];
    };
    Object.defineProperty(counted, 'items', { get });
    counted.start = 3;
    const root = new CborArray([one, counted]);
    root.start = 0;
    for (const maxDepth of [10, 1_000_000, 2 ** 54]) {
      count = 0;
      expect(findTooDeep(root, maxDepth, [])).toBe(3);
      expect(count).toBeLessThan(5);
    }
    const self: CborExtension = {
      appStringPrefixes: ['self'],
      parseAppString: () => array,
    };
    expect(() => CBOR.fromCDN("self''", { extensions: [self] })).toThrow(
      TOO_DEEP
    );
  });
  test('wrappers within themselves take linear time', () => {
    const readsFor = (size: number, maxDepth: number) => {
      let reads = 0;
      const wrappers = Array.from(
        { length: size },
        () => new CborAppSeqResult(one, 'x')
      );
      wrappers.forEach((wrapper, i) => {
        const get = () => {
          reads++;
          return wrappers[(i + 1) % size];
        };
        Object.defineProperty(wrapper, 'inner', { get });
      });
      wrappers[0]!.start = 3;
      const root = new CborArray([new CborArray([one]), ...wrappers]);
      root.start = 0;
      expect(isTooDeep(wrappers[0]!, maxDepth)).toBe(true);
      expect(isTooDeep(root, maxDepth)).toBe(true);
      expect(findTooDeep(root, maxDepth, [])).toBe(3);
      return reads;
    };
    for (const maxDepth of [3, 512, 2 ** 54]) {
      const reads = readsFor(100, maxDepth);
      expect(reads).toBeLessThan(1000);
      expect(readsFor(400, maxDepth)).toBe(4 * reads);
    }
  });
});

describe('with a CDDL schema', () => {
  test('implicit tags count', () => {
    const cddl = 'root = [#6.1(int)]';
    for (const convert of [CBOR.fromJS, CBOR.encode, CBOR.stringify]) {
      expect(depthOf((maxDepth) => convert([1], { cddl, maxDepth }))).toBe(2);
      expect(() => convert([1], { cddl, maxDepth: 1 })).toThrow(RangeError);
    }
    const options = { cddl, maxDepth: 1, implicitTags: false };
    expect(() => CBOR.fromJS([1], options)).toThrow(CddlMismatchError);
  });

  test.each([
    ['r = [bstr .cbor [int]]', "[h'8101']", '[<<[1]>>]', 3],
    ['r = [bstr .cborseq [int, [int]]]', "[h'018102']", '[<<1,[2]>>]', 3],
    ['r = [bstr .cborseq []]', "['']", '[<<>>]', 2],
    [
      'r = {a: bstr .cbor {1: bstr .cbor int}}',
      `{"a": h'a1014101'}`,
      '{"a":<<{1:<<1>>}>>}',
      4,
    ],
  ])(
    '%s: bytes are only decoded within the limit',
    (cddl, text, cdn, depth) => {
      const bytes = CBOR.fromCDN(text).toCBOR();
      for (let maxDepth = 0; maxDepth <= depth + 1; maxDepth++) {
        const read = [
          () => CBOR.fromCDN(text, { cddl, maxDepth }),
          () => CBOR.fromCBOR(bytes, { cddl, maxDepth }),
        ];
        const minimum = depthOf((max) =>
          CBOR.fromCBOR(bytes, { maxDepth: max })
        );
        for (const run of read) {
          if (maxDepth < minimum) {
            expect(run).toThrow(TOO_DEEP);
            continue;
          }
          const item = run();
          expect(item.toCBOR()).toEqual(bytes);
          const result = item.toCDN();
          if (maxDepth >= depth) expect(result).toBe(cdn);
          else expect(result).not.toBe(cdn);
          // It can be read again with the same limit
          expect(() => CBOR.fromCDN(result, { maxDepth })).not.toThrow();
        }
      }
    }
  );
});

describe('content of byte strings that a CDDL schema describes', () => {
  test.each(['.cbor', '.cborseq'])('%s', (control) => {
    const cddl = `r = bstr ${control} any`;
    const outcome = (levels: number, maxDepth?: number) => {
      const text = `h'${'81'.repeat(levels)}01'`;
      const bytes = CBOR.fromCDN(text).toCBOR();
      const options = { cddl, ...(maxDepth !== undefined && { maxDepth }) };
      const { valid } = CBOR.validate(bytes, options);
      const cdn = { ...options, type: 'cdn' as const };
      expect(CBOR.validate(text, cdn).valid).toBe(valid);
      const reads = [
        () => CBOR.fromCDN(text, options),
        () => CBOR.fromCBOR(bytes, options),
        () => CBOR.fromJS(CBOR.decode(bytes), options),
        () => [...CBOR.fromCDNSeq(text, options)],
      ];
      for (const read of reads)
        if (valid) expect(read).not.toThrow();
        else {
          expect(read).toThrow(CddlMismatchError);
          expect(read).toThrow(TOO_DEEP);
        }
      return valid;
    };
    expect(outcome(LIMIT)).toBe(true);
    expect(outcome(LIMIT + 1)).toBe(false);
    expect(outcome(600, 600)).toBe(true);
    expect(outcome(601, 600)).toBe(false);
    // The content isn't a part of the item, so a lower limit isn't for it
    expect(outcome(3, 0)).toBe(true);
    expect(outcome(LIMIT, 2)).toBe(true);
    expect(outcome(LIMIT + 1, 2)).toBe(false);
  });

  test.each(['.cbor', '.cborseq'])(
    '%s: nothing else accepts what is too deep',
    (control) => {
      const type = `bstr ${control} any`;
      const outcome = (
        cddl: string,
        text: string,
        maxDepth: number | undefined
      ) => {
        const { valid, error, cddlErrors } = CBOR.validate(text, {
          type: 'cdn',
          cddl,
          ...(maxDepth !== undefined && { maxDepth }),
        });
        expect(valid).toBe(false);
        return error ?? cddlErrors![0]!;
      };
      const bytes = (levels: number) => `h'${'81'.repeat(levels)}01'`;
      // The member with the cut is the only one for all of these keys
      const map = `r = {* (${type}) ^ => tstr, * bstr => int}`;
      for (const [levels, maxDepth] of [
        [LIMIT, undefined],
        [LIMIT + 1, 600],
      ] as const)
        expect(
          outcome(map, `{${bytes(levels)}: 2}`, maxDepth).message
        ).not.toContain(TOO_DEEP);
      const deep = bytes(LIMIT + 1);
      expect(outcome(map, `{${deep}: 2}`, undefined)).toMatchObject({
        message: expect.stringContaining(
          `validation aborted: in the content of a byte string, items are ${TOO_DEEP} ${LIMIT} levels`
        ) as string,
        start: 1,
      });
      expect(
        outcome(`r = [* (${type} / bstr)]`, `[1, ${deep}]`, undefined)
      ).toMatchObject({ path: '/0' });
      expect(
        outcome(`r = [int, ${type} / bstr]`, `[1, ${deep}]`, undefined)
      ).toMatchObject({ path: '/1', start: 4, end: 4 + deep.length });
      // The same if the limit is so high that the call stack is used up
      // (a `RangeError`, but an `InternalError` in Firefox)
      const error = outcome(map, `{${bytes(100_000)}: 2}`, 200_000);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/call stack|recursion/);
    }
  );

  test('invalid content is still an ordinary mismatch', () => {
    const cddl = 'r = {* (bstr .cbor any) ^ => tstr, * bstr => int}';
    expect(CBOR.validate("{h'81': 2}", { type: 'cdn', cddl }).valid).toBe(true);
  });

  test('invalid content is still reported as such', () => {
    expect(() =>
      CBOR.fromCDN("h'81'", { cddl: 'r = bstr .cbor any', maxDepth: 1 })
    ).toThrow('does not contain valid CBOR');
  });
});

describe('maxDepth', () => {
  test.each([
    ...[NaN, 1.5, -1, Infinity, -Infinity].map((n) => [String(n), n]),
    ['"3"', '3'],
    ['null', null],
    ['false', false],
    ['3n', 3n],
    ['an object', Object.create(null)],
    ['a function', () => 3],
  ] as [string, number][])(
    'has to be a non-negative integer, not %s',
    (shown, maxDepth) => {
      const options = { maxDepth, strict: false, silent: true };
      const replacer = () => CBOR.OMIT;
      const none = new Uint8Array();
      for (const run of [
        () => CBOR.fromCDN('1', options),
        () => CBOR.fromCBOR(Uint8Array.of(1), options),
        () => CBOR.fromHexDump('01', options),
        () => CBOR.fromJS(1, options),
        () => CBOR.stringify(1, options),
        () => CBOR.stringify(1, { ...options, replacer }),
        () => CBOR.format('1', options),
        // Also if there is nothing to read
        () => [...CBOR.fromCDNSeq('', options)],
        () => [...CBOR.fromCBORSeq(none, options)],
        () => [...CBOR.fromHexDumpSeq('', options)],
        () => CBOR.validate('', { maxDepth, type: 'cdn' }),
        () => CBOR.validate(none, { maxDepth }),
      ]) {
        const error = getError(run);
        expect(error).toBeInstanceOf(RangeError);
        expect(error.message).toBe(
          `maxDepth must be a non-negative integer, not ${shown}`
        );
      }
    }
  );

  test('can be set for an instance', () => {
    const cbor = new CBOR({ maxDepth: 1 });
    expect(cbor.parse('[1]')).toEqual([1]);
    expect(() => cbor.parse('[[1]]')).toThrow(TOO_DEEP);
    expect(() => cbor.decode(heads(2, 0x81))).toThrow(TOO_DEEP);
    expect(() => cbor.encode([[1]])).toThrow(TOO_DEEP);
    expect(cbor.parse('[[1]]', { maxDepth: 2 })).toEqual([[1]]);
  });

  test('CBOR.validate() reports it as an error', () => {
    for (const [input, type] of [
      ['[[1]]', 'cdn'],
      ['81 81 01', 'hex'],
      [heads(2, 0x81), 'cbor'],
    ] as const) {
      expect(CBOR.validate(input, { type }).valid).toBe(true);
      const result = CBOR.validate(input, { type, maxDepth: 1 });
      expect(result.valid).toBe(false);
      expect(result.error!.message).toContain(TOO_DEEP);
    }
  });

  test('tag 24 content is an error, not kept as bytes', () => {
    const content = `24(h'${'81'.repeat(LIMIT)}01')`;
    const options = { strict: false, silent: true };
    const error = getError(() => CBOR.fromCDN(` ${content}`, options));
    expect(error).toBeInstanceOf(CdnSyntaxError);
    expect(error.message).toContain(TOO_DEEP);
    expect(error).toMatchObject({ offset: 1 });
    const bytes = CBOR.fromCDN(content, { maxDepth: LIMIT + 2 }).toCBOR();
    expect(() => CBOR.fromCBOR(bytes, options)).toThrow(TOO_DEEP);
  });

  test('it starts over with each item of a sequence', () => {
    const options = { maxDepth: 1 };
    expect([...CBOR.fromCDNSeq('[1] [2] {3: 4}', options)]).toHaveLength(3);
    expect([
      ...CBOR.fromCBORSeq(Uint8Array.of(0x81, 1, 0x81, 1), options),
    ]).toHaveLength(2);
  });

  test('strict: false: a sequence ends with a fatal warning', () => {
    const onWarning = vi.fn();
    const items = [
      ...CBOR.fromCDNSeq('[1] [[2]] [3]', {
        strict: false,
        onWarning,
        maxDepth: 1,
      }),
    ];
    expect(items.map((item) => item.toCDN())).toEqual(['[1]']);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0]![0]).toMatchObject({
      message: expect.stringContaining(TOO_DEEP) as string,
      offset: 5,
      fatal: true,
    });
  });

  test('items made without reading them are not limited', () => {
    const item = CBOR.fromJS([[1]]);
    expect(item.toCDN()).toBe('[[1]]');
    expect(new CborUint(1n).toCDN()).toBe('1');
  });
});

describe('CDDL', () => {
  test.each([
    ['(', ')'],
    ['[', ']'],
    ['{a: ', '}'],
    ['g<', '>'],
    ['#6.1(', ')'],
    ['#6.<', '>(int)'],
    ['&(a: ', ')'],
    ['[(', ')]'],
  ])('%s…%s', (open, close) => {
    const levels = open === '[(' ? 2 : 1;
    const compile = (count: number) =>
      CDDL.compile(`a = ${nest(open, count, close, 'int')}\ng<T> = [T]`);
    expect(() => compile(LIMIT / levels)).not.toThrow();
    for (const count of [LIMIT / levels + 1, 20_000]) {
      const error = getError(() => compile(count));
      expect(error).toBeInstanceOf(CddlSyntaxError);
      expect(error.message).toContain(TOO_DEEP);
      expect((error as CddlSyntaxError).line).toBe(1);
    }
  });

  test('many brackets next to each other', () => {
    const types = Array(LIMIT * 2).fill('[(int), {a: g<int>}]');
    expect(() =>
      CDDL.compile(`a = ${types.join(' / ')}\ng<T> = [T]`)
    ).not.toThrow();
  });
});
