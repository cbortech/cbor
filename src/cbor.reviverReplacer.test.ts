/**
 * Tests for reviver (ToJSOptions.reviver / CBOR.parse 2nd-arg) and
 * replacer (FromJSOptions.replacer / CBOR.stringify 2nd-arg).
 *
 * Both options are honoured at every entry point:
 *   - CborItem.toJS({ reviver })
 *   - CBOR.parse(text, reviver)  /  CBOR.parse(text, { reviver })
 *   - CBOR.decode(bytes, { reviver })
 *   - fromJS(value, { replacer })
 *   - CBOR.stringify(value, replacer)  /  CBOR.stringify(value, { replacer })
 *   - CBOR.encode(value, { replacer })
 */

import { describe, test, expect, vi } from 'vitest';
import { CBOR } from './cbor';
import { fromJS } from './js/fromJS';
import { MapEntries } from './mapEntries';
import { Tag } from './tag';
import type { CborExtension, FromJSOptions } from './types';

// ─── reviver — entry points ───────────────────────────────────────────────────

describe('reviver — entry points', () => {
  const doubleNumbers = (_key: unknown, val: unknown) =>
    typeof val === 'number' ? val * 2 : val;

  test('CBOR.parse(text, reviver) — positional arg', () => {
    expect(CBOR.parse('{"a":1,"b":2}', doubleNumbers)).toEqual({ a: 2, b: 4 });
  });

  test('CBOR.parse(text, { reviver }) — options form', () => {
    expect(CBOR.parse('{"a":1}', { reviver: doubleNumbers })).toEqual({ a: 2 });
  });

  test('CborItem.toJS({ reviver }) — direct call', () => {
    expect(CBOR.fromCDN('{"a":1}').toJS({ reviver: doubleNumbers })).toEqual({
      a: 2,
    });
  });

  test('CBOR.decode(bytes, { reviver })', () => {
    const bytes = CBOR.encode({ a: 1, b: 3 });
    expect(CBOR.decode(bytes, { reviver: doubleNumbers })).toEqual({
      a: 2,
      b: 6,
    });
  });

  test('fromCBOR().toJS({ reviver })', () => {
    const bytes = CBOR.encode([10, 20]);
    expect(CBOR.fromCBOR(bytes).toJS({ reviver: doubleNumbers })).toEqual([
      20, 40,
    ]);
  });
});

// ─── reviver — walk semantics ─────────────────────────────────────────────────

describe('reviver — walk semantics', () => {
  test('bottom-up order: leaves before parent, root last', () => {
    const keys: unknown[] = [];
    CBOR.parse('{"a":[1,2]}', (key, val) => {
      keys.push(key);
      return val;
    });
    expect(keys).toEqual(['0', '1', 'a', '']);
  });

  test('root is called with key "" and full result', () => {
    let rootKey: unknown;
    let rootVal: unknown;
    const result = CBOR.parse('"hello"', function (key, val) {
      rootKey = key;
      rootVal = val;
      return val;
    });
    expect(rootKey).toBe('');
    expect(rootVal).toBe('hello');
    expect(result).toBe('hello');
  });

  test('this inside reviver is the parent holder', () => {
    const holders: object[] = [];
    CBOR.parse('{"x":1}', function (key, val) {
      if (key === 'x') holders.push(this as object);
      return val;
    });
    expect(holders[0]).toEqual({ x: 1 });
  });

  test('reviver can transform nested values', () => {
    const result = CBOR.parse('{"a":{"b":3}}', (_key, val) =>
      typeof val === 'number' ? val + 10 : val
    );
    expect(result).toEqual({ a: { b: 13 } });
  });

  test('reviver can replace container with scalar', () => {
    const result = CBOR.parse('[1,2,3]', (_key, val) =>
      Array.isArray(val) ? val.length : val
    );
    expect(result).toBe(3);
  });

  test('reviver returning undefined removes object key (undefinedOmits: true)', () => {
    const result = CBOR.parse('{"a":1,"b":2,"c":3}', {
      undefinedOmits: true,
      reviver: (key, val) => (key === 'b' ? undefined : val),
    }) as Record<string, unknown>;
    expect(result).toEqual({ a: 1, c: 3 });
    expect(Object.keys(result)).not.toContain('b');
  });

  test('reviver returning undefined removes array element (undefinedOmits: true)', () => {
    const result = CBOR.parse('[10,20,30]', {
      undefinedOmits: true,
      reviver: (key, val) => (key === '1' ? undefined : val),
    });
    // CBOR reviver omits the element; result is a compact array without holes.
    expect(result).toEqual([10, 30]);
    expect((result as unknown[]).length).toBe(2);
  });

  test('reviver works on deeply nested arrays', () => {
    const result = CBOR.parse('[[1,2],[3,4]]', (_key, val) =>
      typeof val === 'number' ? val * 10 : val
    );
    expect(result).toEqual([
      [10, 20],
      [30, 40],
    ]);
  });

  test('reviver combined with integerAs option', () => {
    const result = CBOR.parse('{"n":42}', {
      integerAs: 'bigint',
      reviver: (_key, val) => (typeof val === 'bigint' ? Number(val) + 1 : val),
    });
    expect(result).toEqual({ n: 43 });
  });
});

// ─── reviver — non-string keys (CBOR maps) ───────────────────────────────────

describe('reviver — non-string keys', () => {
  test('reviver receives integer keys from CBOR map with int keys', () => {
    const seen: [unknown, unknown][] = [];
    CBOR.parse('{1:"a",2:"b"}', (key, val) => {
      seen.push([key, val]);
      return val;
    });
    // keys 1 and 2 (numbers) from the map entries, then '' for root
    expect(seen.some(([k]) => k === 1)).toBe(true);
    expect(seen.some(([k]) => k === 2)).toBe(true);
    expect(seen.at(-1)![0]).toBe('');
  });

  test('reviver returning undefined removes MapEntries entry (undefinedOmits: true)', () => {
    const result = CBOR.parse('{1:"keep",2:"drop"}', {
      undefinedOmits: true,
      reviver: (key, val) => (key === 2 ? undefined : val),
    }) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    expect(result.length).toBe(1);
    expect(result[0]).toEqual([1, 'keep']);
  });

  test('reviver works on MapEntries produced by mapAs:entries', () => {
    const result = CBOR.parse('{"a":1,"b":2}', {
      mapAs: 'entries',
      reviver: (_key, val) => (typeof val === 'number' ? val * 3 : val),
    }) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    const obj = Object.fromEntries(result as [string, unknown][]);
    expect(obj).toEqual({ a: 3, b: 6 });
  });
});

// ─── replacer — entry points ──────────────────────────────────────────────────

describe('replacer — entry points', () => {
  test('CBOR.stringify(value, fnReplacer) — positional arg', () => {
    const result = CBOR.stringify({ a: 1, b: 2 }, (_key, val) =>
      typeof val === 'number' ? val * 2 : val
    );
    expect(result).toBe('{"a":2,"b":4}');
  });

  test('CBOR.stringify(value, arrayReplacer) — positional arg', () => {
    expect(CBOR.stringify({ a: 1, b: 2, c: 3 }, ['a', 'c'])).toBe(
      '{"a":1,"c":3}'
    );
  });

  test('CBOR.stringify(value, { replacer }) — options form', () => {
    expect(CBOR.stringify({ a: 1, b: 2 }, { replacer: ['a'] })).toBe('{"a":1}');
  });

  test('fromJS(value, { replacer }) — direct call', () => {
    const ast = fromJS({ a: 1, b: 2, c: 3 }, { replacer: ['a', 'c'] });
    expect(ast.toJS()).toEqual({ a: 1, c: 3 });
  });

  test('CBOR.encode(value, { replacer }) — binary round-trip', () => {
    const bytes = CBOR.encode({ a: 1, b: 2 }, { replacer: ['a'] });
    expect(CBOR.decode(bytes)).toEqual({ a: 1 });
  });

  test('CBOR.stringify(value, null, space) — null replacer with indent', () => {
    const result = CBOR.stringify({ a: 1 }, null, 2);
    expect(result).toMatch(/\n/);
    expect(result).toMatch(/"a"/);
  });

  test('CBOR.stringify(value, { replacer, builtinExtensions: false }) — option threads through the replacer path', () => {
    // No default bundled extension implements isJSType/fromJS, so this is
    // equivalent to the default — this test just guards the wiring between
    // CBOR.stringify's options-form replacer path and _applyReplacer.
    const result = CBOR.stringify(
      { a: 1, b: 2 },
      { replacer: ['a'], builtinExtensions: false }
    );
    expect(result).toBe('{"a":1}');
  });
});

// ─── replacer — function replacer semantics ───────────────────────────────────

describe('replacer — function replacer semantics', () => {
  test('function replacer returning undefined omits key (undefinedOmits: true)', () => {
    const result = CBOR.stringify(
      { a: 1, b: 2 },
      {
        undefinedOmits: true,
        replacer: (key, val) => (key === 'b' ? undefined : val),
      }
    );
    expect(result).toBe('{"a":1}');
  });

  test('function replacer returning undefined from array element becomes null (undefinedOmits: true)', () => {
    const result = CBOR.stringify([1, 2, 3], {
      undefinedOmits: true,
      replacer: (key, val) => (key === '1' ? undefined : val),
    });
    // JSON.stringify behaviour: undefined in array → null
    expect(result).toBe('[1,null,3]');
  });

  test('function replacer transforms nested values', () => {
    const result = CBOR.stringify({ a: { b: 5 } }, (_key, val) =>
      typeof val === 'number' ? val + 100 : val
    );
    expect(result).toBe('{"a":{"b":105}}');
  });

  test('function replacer respects toJSON before invocation', () => {
    const obj = {
      a: {
        toJSON() {
          return 99;
        },
      },
    };
    const result = CBOR.stringify(obj, (_key, val) => val);
    expect(result).toBe('{"a":99}');
  });

  test('root value is passed to replacer with key ""', () => {
    const keys: unknown[] = [];
    CBOR.stringify({ x: 1 }, (key, val) => {
      keys.push(key);
      return val;
    });
    expect(keys).toContain('');
  });

  test('this inside function replacer is the parent holder', () => {
    const holders: object[] = [];
    CBOR.stringify({ x: 42 }, function (key, val) {
      if (key === 'x') holders.push(this as object);
      return val;
    });
    expect(holders[0]).toHaveProperty('x', 42);
  });

  test('function replacer combined with indent option', () => {
    const result = CBOR.stringify(
      { a: 1, b: 2 },
      { replacer: (_k, v) => v, indent: 2 }
    );
    expect(result).toMatch(/\n/);
    expect(CBOR.parse(result)).toEqual({ a: 1, b: 2 });
  });
});

// ─── replacer — array replacer semantics ─────────────────────────────────────

describe('replacer — array replacer semantics', () => {
  test('empty array replacer produces empty object', () => {
    expect(CBOR.stringify({ a: 1, b: 2 }, [])).toBe('{}');
  });

  test('array replacer filters keys at every nesting level', () => {
    const result = CBOR.stringify({ a: { x: 1, y: 2 }, b: 3 }, ['a', 'x']);
    expect(result).toBe('{"a":{"x":1}}');
  });

  test('array replacer does not filter array elements', () => {
    expect(CBOR.stringify([1, 2, 3], ['0'])).toBe('[1,2,3]');
  });

  test('array replacer with number entries (converted to string)', () => {
    expect(CBOR.stringify({ 0: 'zero', 1: 'one', 2: 'two' }, [0, 2])).toBe(
      '{"0":"zero","2":"two"}'
    );
  });
});

// ─── replacer — __proto__ key ─────────────────────────────────────────────────

describe('replacer — sparse arrays', () => {
  test('a function gets undefined for a hole', () => {
    const calls: [unknown, unknown][] = [];
    const replacer = (key: unknown, value: unknown) => {
      calls.push([key, value]);
      return value;
    };
    const value = [, 1];
    expect(CBOR.stringify(value, replacer)).toBe('[undefined,1]');
    expect(calls).toStrictEqual([
      ['', value],
      ['0', undefined],
      ['1', 1],
    ]);
    expect(CBOR.stringify(value, { replacer, undefinedOmits: true })).toBe(
      JSON.stringify(value)
    );
  });

  test('a function that changes the length of the array it is in', () => {
    // As for JSON.stringify(), it is the length at the start that counts
    const shrink = function (this: unknown, key: unknown, value: unknown) {
      if (key === '0') (this as unknown[]).length = 1;
      return value;
    };
    const grow = function (this: unknown, key: unknown, value: unknown) {
      if (key !== '') (this as unknown[]).push(0);
      return value;
    };
    expect(CBOR.stringify([1, 2], shrink)).toBe('[1,undefined]');
    expect(CBOR.stringify([1, 2], grow)).toBe('[1,2]');
  });

  test('an array of keys', () => {
    expect(CBOR.stringify([, { a: 1, b: [,] }], ['b'])).toBe(
      '[undefined,{"b":[undefined]}]'
    );
  });
});

describe('replacer — an array of a class that an extension converts', () => {
  class Vector extends Array<number> {}
  const extension: CborExtension = {
    isJSType: (value) => value instanceof Vector,
    fromJS: (value) =>
      value instanceof Vector
        ? CBOR.fromJS(CBOR.Tag.set([...value], 100n))
        : undefined,
  };

  test.each([
    ['none', undefined],
    ['a function', (_: unknown, value: unknown) => value],
    ['an array of keys', ['a']],
  ])('%s', (_, replacer) => {
    const options = { extensions: [extension], replacer };
    const value = new Vector(1, 2);
    expect(CBOR.stringify(value, options)).toBe('100([1,2])');
    expect(CBOR.stringify([{ a: value }], options)).toBe('[{"a":100([1,2])}]');
  });

  test('a function gets it, but not what is in it', () => {
    const value = new Vector(1, 2);
    const keys: unknown[] = [];
    const replacer = (key: unknown, v: unknown) => (keys.push(key), v);
    CBOR.stringify({ a: value }, { extensions: [extension], replacer });
    expect(keys).toEqual(['', 'a']);
  });

  test('also with options that are not enumerable', () => {
    // Or else neither the replacer nor the extension would get 'secret'
    class Names extends Array<string> {}
    const names: CborExtension = {
      isJSType: (value) => value instanceof Names,
      fromJS: (value) =>
        value instanceof Names ? CBOR.fromJS(value.length) : undefined,
    };
    const options: FromJSOptions = Object.defineProperty(
      {
        replacer: (_: unknown, v: unknown) =>
          typeof v === 'string' ? '***' : v,
      },
      'extensions',
      { value: [names] }
    );
    const value = Names.of('secret');
    expect(CBOR.stringify(value, options)).toBe('1');
    expect(CBOR.fromJS(value, options).toCDN()).toBe('1');
    expect([...CBOR.encode(value, options)]).toEqual([1]);
  });

  test('isJSType() is not called for what is converted without it', () => {
    const isJSType = vi.fn(() => false);
    const values = [
      new Uint8Array([1]),
      new ArrayBuffer(1),
      new Number(1),
      Tag.set({ a: 1 }, 100n),
      MapEntries.from([[1, 2]]),
    ];
    for (const replacer of [(_: unknown, v: unknown) => v, ['a']])
      for (const value of values)
        CBOR.stringify(value, { extensions: [{ isJSType }], replacer });
    expect(isJSType).not.toHaveBeenCalled();
  });
});

describe('replacer — own __proto__ key', () => {
  const identity = (_key: unknown, value: unknown): unknown => value;
  const parse = (json: string) => JSON.parse(json) as unknown;

  test.each([
    ['{"__proto__":1,"a":2}'],
    ['{"__proto__":null,"a":2}'],
    ['{"__proto__":{"a":1},"a":{"__proto__":{"a":2}}}'],
    ['[{"__proto__":[1,{"a":2}]}]'],
  ])('is kept by both replacer forms: %s', (json) => {
    for (const replacer of [identity, ['__proto__', 'a']]) {
      expect(CBOR.stringify(parse(json), replacer)).toBe(json);
      expect(CBOR.stringify(parse(json), { replacer })).toBe(json);
      expect(fromJS(parse(json), { replacer }).toCDN()).toBe(json);
      expect(CBOR.encode(parse(json), { replacer })).toEqual(
        CBOR.encode(parse(json))
      );
    }
  });

  test('its value never leaks into the containing object', () => {
    // A tagged value would otherwise tag the object through its prototype
    const value = parse('{"a":1,"__proto__":0}') as object;
    Object.defineProperty(value, '__proto__', {
      value: Tag.set({ z: 1 }, 5n),
      enumerable: true,
    });
    for (const replacer of [identity, ['a', '__proto__']])
      expect(CBOR.stringify(value, replacer)).toBe(
        '{"a":1,"__proto__":5({"z":1})}'
      );
  });

  test('can still be filtered, omitted or replaced', () => {
    const value = parse('{"a":1,"__proto__":{"b":2}}');
    expect(CBOR.stringify(value, ['a'])).toBe('{"a":1}');
    expect(CBOR.stringify({ a: 1 }, ['a', '__proto__'])).toBe('{"a":1}');
    for (const [result, expected] of [
      [CBOR.OMIT, '{"a":1}'],
      ['x', '{"a":1,"__proto__":"x"}'],
    ])
      expect(
        CBOR.stringify(value, (key: unknown, v: unknown) =>
          key === '__proto__' ? result : v
        )
      ).toBe(expected);
  });
});

// ─── replacer — MapEntries ────────────────────────────────────────────────────

describe('replacer — MapEntries', () => {
  test('function replacer transforms values in MapEntries', () => {
    const entries = new MapEntries();
    entries.push([1, 10]);
    entries.push([2, 20]);
    const bytes = CBOR.encode(entries, {
      replacer: (_key, val) =>
        typeof val === 'number' && (_key as number) > 0 ? val * 2 : val,
    });
    const result = CBOR.decode(bytes, { mapAs: 'entries' }) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    // values doubled (keys 1 and 2 are > 0 so val*2 for values 10 and 20)
    const map = new Map(result as [unknown, unknown][]);
    expect(map.get(1)).toBe(20);
    expect(map.get(2)).toBe(40);
  });

  test('function replacer returning undefined removes MapEntries entry', () => {
    const entries = new MapEntries();
    entries.push([1, 'keep']);
    entries.push([2, 'drop']);
    const ast = fromJS(entries, {
      undefinedOmits: true,
      replacer: (key, val) => (key === 2 ? undefined : val),
    });
    const result = ast.toJS({ mapAs: 'entries' }) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    expect(result.length).toBe(1);
    expect(result[0]).toEqual([1, 'keep']);
  });

  test('array replacer keeps all MapEntries entries but filters nested objects', () => {
    const entries = new MapEntries();
    entries.push([1, { a: 1, b: 2 }]);
    const ast = fromJS(entries, { replacer: ['a'] });
    // Default toJS: outer map has int key → MapEntries; inner map has string
    // keys → plain object (mapAs:'auto').
    const result = ast.toJS() as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    expect(result.length).toBe(1);
    expect(result[0][0]).toBe(1);
    // nested object is filtered to allowlist keys only
    expect(result[0][1]).toEqual({ a: 1 });
  });
});

// ─── reviver + replacer combined ─────────────────────────────────────────────

describe('reviver + replacer combined round-trip', () => {
  test('replacer on encode, reviver on decode', () => {
    const original = { secret: 'hidden', name: 'Alice', age: 30 };
    // encode: keep only name and age
    const bytes = CBOR.encode(original, { replacer: ['name', 'age'] });
    // decode: uppercase string values
    const result = CBOR.decode(bytes, {
      reviver: (_key, val) =>
        typeof val === 'string' ? val.toUpperCase() : val,
    });
    expect(result).toEqual({ name: 'ALICE', age: 30 });
  });

  test('CBOR.stringify with replacer and CBOR.parse with reviver', () => {
    const original = { a: 1, b: 2, c: 3 };
    const edn = CBOR.stringify(original, ['a', 'c']);
    const result = CBOR.parse(edn, (_key, val) =>
      typeof val === 'number' ? val * 10 : val
    );
    expect(result).toEqual({ a: 10, c: 30 });
  });
});

// ─── vi.fn() spy — call counts ────────────────────────────────────────────────

describe('reviver / replacer call counts', () => {
  test('reviver called once per value (leaf + container + root)', () => {
    const spy = vi.fn((_key: unknown, val: unknown) => val);
    CBOR.parse('{"a":1,"b":2}', spy);
    // "a"=1, "b"=2 (2 leaves), map itself (key ""), root = 3 calls total
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test('replacer called once per value (root + keys)', () => {
    const spy = vi.fn((_key: unknown, val: unknown) => val);
    CBOR.stringify({ a: 1 }, spy);
    // root ("" → {a:1}), then "a" → 1
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// ─── undefinedOmits: false (default) — undefined preserved ───────────────────

describe('undefinedOmits: false (default) — undefined preserved', () => {
  test('reviver returning undefined keeps the key (default)', () => {
    const bytes = CBOR.encode({ a: 1, b: undefined });
    const result = CBOR.decode(bytes, {
      reviver: (_key, val) => val,
    }) as Record<string, unknown>;
    expect(Object.keys(result)).toContain('b');
    expect(result['b']).toBeUndefined();
  });

  test('reviver returning undefined keeps array element (default)', () => {
    const bytes = CBOR.encode([1, undefined, 3]);
    const result = CBOR.decode(bytes, {
      reviver: (_key, val) => val,
    }) as unknown[];
    expect(result.length).toBe(3);
    expect(result[1]).toBeUndefined();
  });

  test('replacer returning undefined preserves value as CBOR undefined (default)', () => {
    const result = CBOR.stringify(
      { a: undefined },
      {
        replacer: (_key, val) => val,
      }
    );
    // undefined value → CBOR simple(23) → EDN "undefined"
    expect(result).toContain('undefined');
  });

  test('replacer returning undefined keeps object key (default)', () => {
    const ast = fromJS(
      { a: 1, b: undefined },
      {
        replacer: (_key, val) => val,
      }
    );
    const obj = ast.toJS() as Record<string, unknown>;
    expect(Object.keys(obj)).toContain('b');
    expect(obj['b']).toBeUndefined();
  });
});

// ─── CBOR.OMIT sentinel ───────────────────────────────────────────────────────

describe('CBOR.OMIT sentinel — reviver', () => {
  test('reviver returning CBOR.OMIT removes object key', () => {
    const result = CBOR.parse('{"a":1,"b":2}', (key, val) =>
      key === 'b' ? CBOR.OMIT : val
    ) as Record<string, unknown>;
    expect(Object.keys(result)).not.toContain('b');
    expect(result['a']).toBe(1);
  });

  test('reviver returning CBOR.OMIT removes array element (compact)', () => {
    const result = CBOR.parse('[10,20,30]', (key, val) =>
      key === '1' ? CBOR.OMIT : val
    ) as unknown[];
    expect(result).toEqual([10, 30]);
    expect(result.length).toBe(2);
  });

  test('reviver returning CBOR.OMIT removes MapEntries entry', () => {
    const result = CBOR.parse('{1:"keep",2:"drop"}', (key, val) =>
      key === 2 ? CBOR.OMIT : val
    ) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    expect(result.length).toBe(1);
    expect(result[0]).toEqual([1, 'keep']);
  });

  test('root reviver returning CBOR.OMIT yields undefined', () => {
    const result = CBOR.parse('"hello"', (_key, _val) => CBOR.OMIT);
    expect(result).toBeUndefined();
  });
});

describe('CBOR.OMIT sentinel — replacer', () => {
  test('replacer returning CBOR.OMIT omits object key', () => {
    const result = CBOR.stringify({ a: 1, b: 2 }, (key, val) =>
      key === 'b' ? CBOR.OMIT : val
    );
    expect(result).toBe('{"a":1}');
  });

  test('replacer returning CBOR.OMIT in array position → null (JSON compat)', () => {
    const result = CBOR.stringify([1, 2, 3], (key, val) =>
      key === '1' ? CBOR.OMIT : val
    );
    expect(result).toBe('[1,null,3]');
  });

  test('replacer returning CBOR.OMIT removes MapEntries entry', () => {
    const entries = new MapEntries();
    entries.push([1, 'keep']);
    entries.push([2, 'drop']);
    const ast = fromJS(entries, {
      replacer: (key, val) => (key === 2 ? CBOR.OMIT : val),
    });
    const result = ast.toJS({ mapAs: 'entries' }) as MapEntries;
    expect(result).toBeInstanceOf(MapEntries);
    expect(result.length).toBe(1);
    expect(result[0]).toEqual([1, 'keep']);
  });

  test('root replacer returning CBOR.OMIT → stringify returns undefined', () => {
    const result = CBOR.stringify({ a: 1 }, (_key, _val) => CBOR.OMIT);
    expect(result).toBeUndefined();
  });

  test('root replacer returning CBOR.OMIT → encode does not throw', () => {
    const bytes = CBOR.encode(
      { a: 1 },
      { replacer: (_key, _val) => CBOR.OMIT }
    );
    // Root dropped → encoded as CBOR undefined (simple 23 = 0xF7)
    expect(bytes).toEqual(new Uint8Array([0xf7]));
  });

  test('root replacer returning CBOR.OMIT → fromJS does not throw', () => {
    const ast = fromJS({ a: 1 }, { replacer: (_key, _val) => CBOR.OMIT });
    expect(ast.toJS()).toBeUndefined();
  });
});

// ─── replacer: Map / Set / Date ───────────────────────────────────────────────

describe('options that { ...options } loses', () => {
  const identity = (_: unknown, v: unknown) => v;
  const wrappers: [string, (options: object) => object][] = [
    [
      'not enumerable',
      (options) =>
        Object.defineProperties(
          {},
          Object.fromEntries(
            Object.entries(options).map(([key, value]) => [key, { value }])
          )
        ),
    ],
    [
      'only known to a Proxy',
      (options) =>
        new Proxy(
          {},
          { get: (_, key) => Reflect.get(options, key) as unknown }
        ),
    ],
  ];

  test.each(wrappers)('the replacer gets them if they are %s', (_, wrap) => {
    for (const replacer of [identity, ['a']])
      for (const maxDepth of [0, NaN])
        expect(() =>
          CBOR.stringify({ a: 1 }, wrap({ replacer, maxDepth }))
        ).toThrow(RangeError);
    expect(
      CBOR.stringify(
        { a: undefined },
        wrap({ replacer: identity, undefinedOmits: true })
      )
    ).toBe('{}');
    const date = new Date(0);
    expect(
      CBOR.stringify(
        { a: date },
        wrap({
          replacer: (_: unknown, v: unknown) =>
            v instanceof Date ? { time: v.getTime() } : v,
          extensions: [CBOR.dt_as_Date],
        })
      )
    ).toBe('{"a":{"time":0}}');
  });

  test.each(wrappers)('the conversion gets them if they are %s', (_, wrap) => {
    const { dt_as_Date } = CBOR;
    const mapExtension = {
      fromJS: (v: unknown) => (v instanceof Map ? CBOR.fromJS('m') : undefined),
      isJSType: (v: unknown) => v instanceof Map,
    };
    const cases: [value: () => unknown, options: FromJSOptions][] = [
      [() => new Date(0), { extensions: [dt_as_Date] }],
      [() => [new Date(0)], { builtinExtensions: [dt_as_Date] }],
      [() => new Map([[1, 2]]), { extensions: [mapExtension] }],
      [() => new Map([[1, 2]]), { maxDepth: 0 }],
      [() => Tag.set({ a: 1 }, 100n), { maxDepth: 1 }],
      [() => [new Uint8Array([1])], { uint8ArrayAs: 'array' }],
      [() => [5, 5n], { encodeIntegerAs: 'float' }],
      [() => ({ n: 1 }), { cddl: 'm = {&(n: 1) => int}' }],
      [
        () => ({ n: 1 }),
        { cddl: 'm = {&(n: 1) => int} / {n: int}', eRefKeys: false },
      ],
      [() => 1, { cddl: 'm = #6.100(int) / int', implicitTags: false }],
      [() => ({ a: undefined }), { undefinedOmits: true }],
    ];
    const converts = [
      (v: unknown, o: FromJSOptions) => CBOR.stringify(v, o),
      (v: unknown, o: FromJSOptions) => CBOR.fromJS(v, o).toCDN(),
      (v: unknown, o: FromJSOptions) => String(CBOR.encode(v, o)),
    ];
    const resultOf = (action: () => string) => {
      try {
        return action();
      } catch (e) {
        return String(e);
      }
    };
    for (const [create, others] of cases)
      for (const replacer of [identity, ['n', 'a']])
        for (const convert of converts) {
          const options = { replacer, ...others };
          expect(resultOf(() => convert(create(), wrap(options)))).toBe(
            resultOf(() => convert(create(), options))
          );
        }
    const date = wrap({ replacer: identity, extensions: [dt_as_Date] });
    for (const convert of converts.slice(0, 2))
      expect(convert(new Date(0), date)).toBe(`DT'1970-01-01T00:00:00Z'`);
  });

  const converts = [
    (v: unknown, o: FromJSOptions) => CBOR.stringify(v, o),
    (v: unknown, o: FromJSOptions) => CBOR.fromJS(v, o).toCDN(),
    (v: unknown, o: FromJSOptions) =>
      CBOR.decompile(CBOR.encode(v, o), { extensions: [CBOR.dt_as_Date] }),
  ];

  /** Options with getters that count, for the values that `get` returns. */
  const counting = (
    values: Record<string, (reads: number) => unknown>,
    enumerable: boolean
  ) => {
    const reads: Record<string, number> = {};
    const options = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.entries(values).map(([key, get]) => [
          key,
          {
            enumerable,
            get: () => get((reads[key] = (reads[key] ?? 0) + 1)),
          },
        ])
      )
    );
    return { options: options as FromJSOptions, reads };
  };

  test.each([true, false])(
    'the conversion gets what the replacer got (enumerable: %s)',
    (enumerable) => {
      const first = (value: unknown) => (reads: number) =>
        reads === 1 ? value : undefined;
      for (const convert of converts)
        for (const replacer of [identity, ['a']]) {
          for (const name of ['extensions', 'builtinExtensions']) {
            const { options, reads } = counting(
              { replacer: first(replacer), [name]: first([CBOR.dt_as_Date]) },
              enumerable
            );
            expect(convert(new Date(0), options)).toBe(
              `DT'1970-01-01T00:00:00Z'`
            );
            expect(reads).toEqual({ replacer: 1, [name]: 1 });
          }
          const { options, reads } = counting(
            {
              replacer: () => replacer,
              maxDepth: first(1),
              undefinedOmits: () => true,
            },
            enumerable
          );
          expect(() => convert(Tag.set({ a: 1 }, 100n), options)).toThrow(
            RangeError
          );
          expect(reads).toEqual({
            replacer: 1,
            maxDepth: 1,
            undefinedOmits: 1,
          });
        }
    }
  );

  test('a list of extensions can be changed by the replacer', () => {
    const redact: CborExtension = {
      isJSType: (v: unknown): v is Map<unknown, unknown> => v instanceof Map,
      fromJS: (v: unknown) =>
        v instanceof Map ? CBOR.fromJS('redacted') : undefined,
    };
    const value = new Map([['user', { secret: 'hidden', id: 1 }]]);
    for (const convert of converts)
      for (const name of ['extensions', 'builtinExtensions'] as const) {
        const list = [redact];
        const replacer = (key: unknown, v: unknown) => {
          if (key === '') list.length = 0;
          return key === 'secret' ? CBOR.OMIT : v;
        };
        expect(convert(value, { [name]: list, replacer })).toBe('"redacted"');
        // One that is added doesn't get what the replacer was applied to
        const added: CborExtension[] = [];
        const adding = (key: unknown, v: unknown) => {
          if (key === '') added.push(redact);
          return key === 'secret' ? CBOR.OMIT : v;
        };
        expect(convert(value, { [name]: added, replacer: adding })).toBe(
          '{"user":{"id":1}}'
        );
      }
  });

  test('a schema is checked with the options that the replacer got', () => {
    // Content that is decoded to check it. The limit for that is at least the
    // default of 512 levels
    const levels = 600;
    const value = new Uint8Array(levels + 1).fill(0x81);
    value[levels] = 1;
    const expected = CBOR.stringify(value);
    for (const convert of converts) {
      const options: FromJSOptions = {
        cddl: 'm = bytes .cbor any',
        maxDepth: 2 * levels,
        replacer: (_, v) => {
          options.maxDepth = 1;
          return v;
        },
      };
      expect(convert(value, options)).toBe(expected);
      const { options: changing } = counting(
        {
          cddl: () => 'm = bytes .cbor any',
          maxDepth: (reads) => (reads === 1 ? 2 * levels : 1),
          replacer: () => identity,
        },
        true
      );
      expect(convert(value, changing)).toBe(expected);
    }
  });

  test('options that are not needed are not read', () => {
    const unused = [
      'cddlValidationOptions',
      'eRefKeys',
      'encodeIntegerAs',
      'implicitTags',
      'uint8ArrayAs',
    ];
    for (const convert of converts)
      for (const replacer of [identity, []]) {
        const { options, reads } = counting(
          Object.fromEntries(
            ['cddl', ...unused].map((name) => [name, () => undefined])
          ),
          false
        );
        Object.assign(options, { replacer });
        convert('a', options);
        expect(reads).toEqual({ cddl: 1 });
      }
  });

  test('an extension gets the options without the replacer', () => {
    const received: FromJSOptions[] = [];
    const extension: CborExtension = {
      fromJS: (v, options) => {
        received.push(options);
        // Was possible for a copy, so it still is
        options.uint8ArrayAs = 'array';
        return v === 'x'
          ? CBOR.fromJS(new Uint8Array([1]), options)
          : undefined;
      },
    };
    const extensions = [extension];
    for (const convert of converts) {
      received.length = 0;
      expect(
        convert('x', { extensions, maxDepth: 5, replacer: identity })
      ).toBe('[1]');
      expect({ ...received[0] }).toEqual({
        extensions,
        maxDepth: 5,
        uint8ArrayAs: 'array',
      });
      expect(received[0]!.replacer).toBeUndefined();
    }
  });

  test('an extension can check whether an option is given', () => {
    const names = ['encodeIntegerAs', 'maxDepth', 'replacer'];
    for (const given of [{}, { encodeIntegerAs: 'int', maxDepth: 5 } as const])
      for (const replacer of [undefined, identity, []])
        for (const convert of converts) {
          const found = new Set<string>();
          const extension: CborExtension = {
            fromJS: (_, options) => {
              for (const name of names)
                if (Object.hasOwn(options, name) || name in options)
                  found.add(name);
              return undefined;
            },
          };
          const options = { extensions: [extension], ...given };
          convert(1, replacer ? { ...options, replacer } : options);
          expect([...found]).toEqual(Object.keys(given));
        }
  });

  test('an extension can derive options without changing the others', () => {
    const extension: CborExtension = {
      fromJS: (v, options) => {
        if (v !== 1) return undefined;
        const derived = Object.create(options) as FromJSOptions;
        derived.encodeIntegerAs = 'float';
        expect(derived.encodeIntegerAs).toBe('float');
        return CBOR.fromJS('x');
      },
    };
    const hidden = Object.defineProperty({}, 'encodeIntegerAs', {
      get: () => 'int',
    });
    for (const options of [{}, hidden])
      for (const replacer of [identity, []])
        for (const convert of converts)
          expect(
            convert(
              [1, 2],
              Object.assign(options, { extensions: [extension], replacer })
            )
          ).toBe('["x",2]');
  });

  test('are only read for what is needed if the root is dropped', () => {
    const read: string[] = [];
    const options = new Proxy(
      { replacer: () => CBOR.OMIT, indent: 2 },
      {
        get(target, key, receiver) {
          read.push(String(key));
          return Reflect.get(target, key, receiver) as unknown;
        },
      }
    );
    expect(CBOR.stringify(1, options)).toBeUndefined();
    expect(read).toContain('replacer');
    expect(read).not.toContain('indent');
  });
});

describe('replacer with Map / Set / Date', () => {
  test('is called for the entries of a Map, with the Map as `this`', () => {
    const inner = new Map<unknown, unknown>([
      [1, 'a'],
      ['b', 2],
    ]);
    const calls: [unknown, unknown, unknown][] = [];
    const text = CBOR.stringify({ m: inner }, function (key, value) {
      calls.push([this, key, value]);
      return typeof value === 'number' ? value * 2 : value;
    });
    expect(text).toBe('{"m":{1:"a","b":4}}');
    expect(calls.slice(1)).toEqual([
      [{ m: inner }, 'm', inner],
      [inner, 1, 'a'],
      [inner, 'b', 2],
    ]);
    expect(calls[2]![0]).toBe(inner);
    expect(inner.get('b')).toBe(2);
  });

  test('removes entries of a Map', () => {
    const map = new Map<unknown, unknown>([
      [1, 'keep'],
      [2, 'drop'],
      [3, undefined],
    ]);
    const replacer = (_: unknown, value: unknown) =>
      value === 'drop' ? CBOR.OMIT : value;
    expect(CBOR.stringify(map, replacer)).toBe('{1:"keep",3:undefined}');
    expect(CBOR.stringify(map, { replacer, undefinedOmits: true })).toBe(
      '{1:"keep"}'
    );
  });

  test('a list keeps all the entries of a Map but filters the values', () => {
    const map = new Map([[1, { a: 1, b: new Map([[2, { a: 3, c: 4 }]]) }]]);
    expect(CBOR.stringify(map, ['a'])).toBe('{1:{"a":1}}');
    expect(CBOR.stringify(map, ['a', 'b'])).toBe('{1:{"a":1,"b":{2:{"a":3}}}}');
  });

  test('is applied to a Map with a tag, which it keeps', () => {
    const create = () =>
      new Map<unknown, unknown>([
        ['keep', { a: 1, b: 2 }],
        ['skip', 2],
      ]);
    const map = create();
    CBOR.Tag.set(map, 100n);
    const skip = (key: unknown, value: unknown) =>
      key === 'skip' ? CBOR.OMIT : value;
    for (const [replacer, expected] of [
      [skip, '100({"keep":{"a":1,"b":2}})'],
      [['a'], '100({"keep":{"a":1},"skip":2})'],
    ] as const) {
      const options = { replacer: replacer as typeof skip };
      expect(CBOR.stringify(map, options)).toBe(expected);
      expect(CBOR.stringify(map, options.replacer)).toBe(expected);
      expect(CBOR.fromJS(map, options).toCDN()).toBe(expected);
      expect(CBOR.fromCBOR(CBOR.encode([map], options)).toCDN()).toBe(
        `[${expected}]`
      );
    }
    expect([...map]).toEqual([...create()]);

    // An extension still gets the original
    const extension = {
      isJSType: (value: unknown) => value === map,
      fromJS: (value: unknown) =>
        value === map ? CBOR.fromJS('x') : undefined,
    };
    for (const replacer of [skip, ['a']])
      expect(CBOR.stringify([map], { extensions: [extension], replacer })).toBe(
        '["x"]'
      );
  });

  test('isJSType() is not called for other values with a tag', () => {
    const isJSType = vi.fn(() => false);
    const extensions = [{ isJSType, fromJS: () => undefined }];
    const values = [{ x: 1 }, [1], CBOR.MapEntries.from([[1, 2]]), 5n];
    for (const value of values)
      CBOR.stringify(CBOR.Tag.set(value, 100n), {
        extensions,
        replacer: (_, v) => v,
      });
    CBOR.stringify(CBOR.Tag.set({ x: 1 }, 100n), { extensions, replacer: [] });
    expect(isJSType).not.toHaveBeenCalled();
    for (const replacer of [(_: unknown, v: unknown) => v, []])
      CBOR.stringify(CBOR.Tag.set(new Map(), 100n), { extensions, replacer });
    expect(isJSType).toHaveBeenCalledTimes(2);
  });

  test('ends if the Map gets new entries meanwhile', () => {
    /** Moves an entry to the end, where it would be reached again. */
    const move = (map: Map<unknown, unknown>, key: unknown) => {
      if (++moves > 100) throw new Error('goes on forever');
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
    };
    let moves = 0;
    const map = new Map<unknown, unknown>([
      [1, 'a'],
      [2, 'b'],
    ]);
    const text = CBOR.stringify(map, function (key, value) {
      if (this === map) move(map, key);
      return value;
    });
    expect(text).toBe('{1:"a",2:"b"}');
    expect(moves).toBe(2);

    map.clear();
    map.set(1, {
      toJSON() {
        move(map, 1);
        return { a: 1, b: 2 };
      },
    });
    moves = 0;
    expect(CBOR.stringify(map, ['a'])).toBe('{1:{"a":1}}');
    expect(moves).toBe(1);
  });

  test('a Map that contains itself is an error', () => {
    const map = new Map<unknown, unknown>();
    map.set(1, map);
    for (const replacer of [(_: unknown, value: unknown) => value, ['a']])
      expect(() => CBOR.fromJS(map, { replacer })).toThrow(
        'a value contains itself'
      );
  });

  test('can convert a Set or Date, which is an error otherwise', () => {
    const value = { a: new Set([1]), b: new Date(0) };
    expect(
      CBOR.stringify(value, (_, v) =>
        v instanceof Set ? [...v] : v instanceof Date ? v.getTime() : v
      )
    ).toBe('{"a":[1],"b":0}');
    for (const replacer of [(_: unknown, v: unknown) => v, ['a'], ['b']])
      expect(() => CBOR.fromJS(value, { replacer })).toThrow(
        'requires an extension'
      );
    // Not reached
    expect(CBOR.stringify(value, ['c'])).toBe('{}');
  });

  test('a Map, Set or Date is left as it is for an extension', () => {
    const seen: unknown[] = [];
    const values = [new Map([[1, 2]]), new Set([1]), new Date(0)];
    const extension = {
      isJSType: (value: unknown) => values.includes(value as Date),
      fromJS(value: unknown) {
        if (!values.includes(value as Date)) return undefined;
        seen.push(value);
        return CBOR.fromJS('x');
      },
    };
    for (const replacer of [(_: unknown, v: unknown) => v, []]) {
      seen.length = 0;
      expect(
        CBOR.stringify(values, { extensions: [extension], replacer })
      ).toBe('["x","x","x"]');
      expect(seen.every((value, i) => value === values[i])).toBe(true);
    }
  });
});
