import { describe, expect, test } from 'vitest';
import { CBOR } from '../index';
import { MapEntries } from '../mapEntries';
import { builtinObjectOf } from '../utils/builtin-objects';

/** Evaluates `code` where the built-in classes aren't the ones used here. */
const evaluate: (code: string) => unknown = (() => {
  if (typeof document === 'undefined') {
    const vm = process.getBuiltinModule('node:vm');
    const context = vm.createContext();
    return (code) => vm.runInContext(code, context) as unknown;
  }
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const { eval: evalInFrame } = frame.contentWindow as unknown as {
    eval(code: string): unknown;
  };
  return (code) => evalInFrame(code);
})();

const map = evaluate('new Map([[1, 2], ["a", new Map([[3, 4]])]])');
const set = evaluate('new Set([1])');
const date = evaluate('new Date(0)');

test('the values really are from another realm', () => {
  expect(map instanceof Map).toBe(false);
  expect(set instanceof Set).toBe(false);
  expect(date instanceof Date).toBe(false);
});

describe('a Map, Set or Date of another realm', () => {
  test('a Map becomes a map', () => {
    expect(CBOR.stringify(map)).toBe('{1:2,"a":{3:4}}');
    expect(
      CBOR.stringify(evaluate('new (class extends Map {})([[1, 2]])'))
    ).toBe('{1:2}');
  });

  test('a Set or Date needs an extension', () => {
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, ['a']]) {
      const options = { replacer };
      expect(() => CBOR.fromJS({ a: set }, options)).toThrow('a Set requires');
      expect(() => CBOR.fromJS({ a: date }, options)).toThrow(
        'a Date requires'
      );
    }
  });

  test('a replacer is applied to the entries of a Map', () => {
    expect(
      CBOR.stringify(map, (_, v) => (typeof v === 'number' ? v * 2 : v))
    ).toBe('{1:4,"a":{3:8}}');
    expect(
      CBOR.stringify(evaluate('new Map([[1, {a: 1, b: 2}]])'), ['a'])
    ).toBe('{1:{"a":1}}');
  });

  test('dt_as_Date converts a Date', () => {
    const options = { extensions: [CBOR.dt_as_Date] };
    expect(CBOR.stringify(date, options)).toBe(`DT'1970-01-01T00:00:00Z'`);
    expect(CBOR.stringify([date], { ...options, replacer: (_, v) => v })).toBe(
      `[DT'1970-01-01T00:00:00Z']`
    );
  });

  test('dt_as_Date says that a Date is its own', () => {
    expect(CBOR.dt_as_Date.isJSType!(date)).toBe(true);
    expect(CBOR.dt_as_Date.isJSType!(set)).toBe(false);
  });

  test.each(['Mine', 'Object'])('a subclass may be named %s', (name) => {
    const named = (base: string, args: string) =>
      evaluate(`new (class extends ${base} {
        get [Symbol.toStringTag]() { return '${name}'; }
      })(${args})`);
    expect(CBOR.stringify(named('Map', '[[1, 2]]'))).toBe('{1:2}');
    expect(builtinObjectOf(named('Set', ''))?.name).toBe('Set');
    expect(builtinObjectOf(named('Date', '0'))?.name).toBe('Date');
  });

  test('can be a key for JSON.stringify()', () => {
    const entries = MapEntries.from([
      [date, 1],
      [[set], 2],
    ]);
    expect(JSON.stringify(entries)).toBe('{"{}":1,"[{}]":2}');
  });
});

describe.each([
  ['this realm', (code: string) => (0, eval)(code) as unknown],
  ['another realm', evaluate],
])('in %s', (_, evaluate) => {
  test('other objects are not taken for a Map, Set or Date', () => {
    const codes = [
      '({a: 1})',
      'Object.create(null)',
      'Object.create({a: 1})',
      '[1]',
      'new (class A { constructor() { this.a = 1; } })()',
      'new WeakMap()',
      'new Uint8Array(1)',
      '({[Symbol.toStringTag]: "Map"})',
      'new (class { get [Symbol.toStringTag]() { return "Set"; } })()',
      'new (class { getTime() { return 0; } })()',
      `new (class Date {
        [Symbol.toPrimitive]() { return 1; }
        getTime() { return 0; }
      })()`,
      `(() => {
        class Map { entries() { return [[1, 2]].values(); } }
        Map.prototype[Symbol.toStringTag] = 'Map';
        return new Map();
      })()`,
    ];
    for (const code of codes)
      expect(builtinObjectOf(evaluate(code)), code).toBeUndefined();
  });

  test.each(['Map', 'Set', 'Date'])(
    'an object that only inherits from %s has no contents',
    (name) => {
      const empty = evaluate(`Object.create(${name}.prototype)`);
      expect(CBOR.stringify(empty)).toBe('{}');
      const value = evaluate(
        `Object.assign(Object.create(${name}.prototype), {a: 1, b: 2})`
      );
      expect(CBOR.stringify(value)).toBe('{"a":1,"b":2}');
      expect(CBOR.stringify(value, (_, v) => v)).toBe('{"a":1,"b":2}');
      expect(CBOR.stringify(value, ['a'])).toBe('{"a":1}');
    }
  );

  test.each([
    ['new Map([[1, 2]])', 'entries of a Map that is wrapped in a Proxy'],
    ['new Set([1])', 'a Set requires an extension'],
    ['new Date(0)', 'a Date requires an extension'],
  ])('a Proxy of %s is an error without access to it', (code, message) => {
    for (const target of [code, `Object.assign(${code}, {a: 1})`]) {
      const proxy = evaluate(`new Proxy(${target}, {})`);
      for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
        expect(() => CBOR.fromJS([proxy], { replacer })).toThrow(message);
    }
    // Only names the key
    const entries = MapEntries.from([[evaluate(`new Proxy(${code}, {})`), 1]]);
    expect(JSON.stringify(entries)).toBe('{"{}":1}');
  });

  test('a Proxy whose methods work is converted', () => {
    const wrap = (code: string) =>
      evaluate(`new Proxy(Object.assign(${code}, {a: 1}), {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })`);
    const map = wrap('new Map([[1, 2]])');
    expect(CBOR.stringify(map)).toBe('{1:2}');
    expect(CBOR.stringify(map, (_, v) => v)).toBe('{1:2}');
    expect(() => CBOR.fromJS(wrap('new Set([1])'))).toThrow('a Set requires');
    const date = wrap('new Date(0)');
    expect(() => CBOR.fromJS(date)).toThrow('a Date requires');
    expect(CBOR.stringify(date, { extensions: [CBOR.dt_as_Date] })).toBe(
      `DT'1970-01-01T00:00:00Z'`
    );
  });

  test('no getter is called to recognise a value', () => {
    const create = (name: string, fails = false) =>
      evaluate(`(() => {
        let calls = 0;
        const counter = { get x() { return ++calls; } };
        return Object.create(${name}.prototype, {
          ...Object.getOwnPropertyDescriptors(counter),
          nested: { enumerable: true, value: counter },
          ...(${fails} && Object.getOwnPropertyDescriptors({
            get y() { throw new Error('called'); },
          })),
        });
      })()`);
    for (const name of ['Map', 'Set', 'Date']) {
      const expected = '{"x":1,"nested":{"x":2}}';
      expect(CBOR.stringify(create(name))).toBe(expected);
      expect(CBOR.stringify(create(name), (_, v) => v)).toBe(expected);
      expect(CBOR.stringify(create(name, true), ['x'])).toBe('{"x":1}');
      expect(() => CBOR.stringify(create(name, true))).toThrow(/^called$/);
    }
    expect(
      CBOR.stringify(create('Map'), { extensions: [CBOR.dt_as_Date] })
    ).toBe('{"x":1,"nested":{"x":2}}');
  });

  test.each(['Map', 'Set', 'Date'])(
    'an object that only inherits from a subclass of %s has no contents',
    (name) => {
      for (const body of [
        'return super[key](...a);',
        'return [[1, 2]].values();',
      ])
        for (const key of ['entries', 'values', 'getTime', 'Symbol.iterator']) {
          const property = key === 'Symbol.iterator' ? key : `'${key}'`;
          const value = evaluate(`(() => {
            const key = ${property};
            class M extends ${name} { [key](...a) { ${body} } }
            return Object.assign(Object.create(M.prototype), { x: 1, y: 2 });
          })()`);
          expect(CBOR.stringify(value)).toBe('{"x":1,"y":2}');
          expect(CBOR.stringify(value, (_, v) => v)).toBe('{"x":1,"y":2}');
          expect(CBOR.stringify(value, ['x'])).toBe('{"x":1}');
          // Can't be cloned without calling getters
          const nested = Object.assign(value as object, { y: { z: 1 } });
          expect(CBOR.stringify(nested)).toBe('{"x":1,"y":{"z":1}}');
        }
    }
  );

  test('Symbol.toStringTag makes no difference', () => {
    const tags = [
      `{ value: 'BigInt' }`,
      `{ get() { throw new Error('called'); } }`,
    ];
    for (const tag of tags) {
      const create = (code: string) =>
        evaluate(`Object.defineProperty(${code}, Symbol.toStringTag, ${tag})`);
      for (const replacer of [
        undefined,
        (_: unknown, v: unknown) => v,
        ['a'],
      ]) {
        const options = { replacer };
        expect(CBOR.stringify(create('new Map([[1, 2]])'), options)).toBe(
          '{1:2}'
        );
        expect(CBOR.stringify(create('({a: 1})'), options)).toBe('{"a":1}');
        expect(() => CBOR.fromJS(create('new Set([1])'), options)).toThrow(
          'a Set requires'
        );
        expect(() => CBOR.fromJS(create('new Date(0)'), options)).toThrow(
          'a Date requires'
        );
        expect(CBOR.stringify(create('Object(5n)'), options)).toBe('5');
      }
      const date = create('new Date(0)');
      expect(CBOR.Tag.getValue(date)).toBe(date);
      expect(CBOR.Tag.remove(date)).toBe(date);
    }
    const big = evaluate('Object(5n)');
    expect(CBOR.stringify([big], (_, v) => v)).toBe('[5]');
    expect(CBOR.stringify(CBOR.Tag.set(big, 100n))).toBe('100(5)');
    expect(CBOR.Tag.getValue(big)).toBe(5n);
  });

  test('a Proxy is found by its methods if it has nested objects', () => {
    const wrap = (code: string) =>
      evaluate(`new Proxy(Object.assign(${code}, { nested: {} }), {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })`);
    expect(CBOR.stringify(wrap('new Map([[1, 2]])'))).toBe('{1:2}');
    expect(() => CBOR.fromJS(wrap('new Set([1])'))).toThrow('a Set requires');
    expect(() => CBOR.fromJS(wrap('new Date(0)'))).toThrow('a Date requires');
  });

  test('a Proxy of a subclass can have methods that work by themselves', () => {
    const proxy = evaluate(`(() => {
      const contents = new Map([[1, 2]]);
      class M extends Map { entries() { return contents.entries(); } }
      return new Proxy(new M(), {});
    })()`);
    expect(CBOR.stringify(proxy)).toBe('{1:2}');
  });

  test('a Proxy of a boxed bigint is one if its valueOf() works', () => {
    const wrap = (body: string) =>
      evaluate(`new Proxy(Object.assign(Object(5n), { nested: {} }), {
        get(target, key) {
          if (key === 'valueOf') ${body}
          return Reflect.get(target, key);
        },
      })`);
    const works = wrap('return target.valueOf.bind(target);');
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(CBOR.stringify([works], { replacer })).toBe('[5]');
    expect(CBOR.Tag.getValue(works)).toBe(5n);
    expect(CBOR.Tag.remove(works)).toBe(5n);
    CBOR.Tag.set(works, 100n);
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(CBOR.stringify(works, { replacer })).toBe('100(5)');

    const fails = evaluate('new Proxy(Object(5n), {})');
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(() => CBOR.fromJS(fails, { replacer })).toThrow();
    expect(() => CBOR.Tag.getValue(fails)).toThrow();
  });

  test('an object that only inherits from BigInt has no value', () => {
    const value = evaluate('Object.create(BigInt.prototype, {})') as object;
    Object.assign(value, { a: 1 });
    expect(CBOR.stringify(value)).toBe('{"a":1}');
    expect(CBOR.stringify(value, (_, v) => v)).toBe('{"a":1}');
  });

  test('the contents of a Proxy are read once', () => {
    const create = () =>
      evaluate(`(() => {
        let dates = 0;
        let maps = 0;
        const wrap = (target, key, method) => new Proxy(target, {
          get: (_, k) => k === key ? method : Reflect.get(target, k, target),
        });
        return [
          wrap(new Date(0), 'getTime', () => 1000 * dates++),
          wrap(new Map(), Symbol.iterator, () =>
            (maps++ ? [] : [[1, 2]])[Symbol.iterator]()),
        ];
      })()`);
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(
        CBOR.stringify(create(), { extensions: [CBOR.dt_as_Date], replacer })
      ).toBe(`[DT'1970-01-01T00:00:00Z',{1:2}]`);
  });

  /** Evaluates to `[value, gets]`; `gets` lists the watched keys as read. */
  const watch = (target: string, body: string) =>
    evaluate(`(() => {
      const gets = [];
      const target = ${target};
      const value = new Proxy(target, {
        get(_, key) {
          const watched = ['entries', 'values', 'getTime', 'valueOf'];
          if (watched.includes(key) || key === Symbol.iterator)
            gets.push(String(key));
          const value = Reflect.get(target, key, target);
          const n = gets.length;
          ${body}
        },
      });
      return [value, gets];
    })()`) as [object, string[]];
  const bound = `return typeof value === 'function' ? value.bind(target) : value;`;

  test('a method is got once, also if dt_as_Date is enabled', () => {
    const extensions = [CBOR.dt_as_Date];
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      for (const nested of ['{}', '{ nested: {} }']) {
        const assigned = (code: string) => `Object.assign(${code}, ${nested})`;
        for (const options of [{ replacer }, { replacer, extensions }]) {
          const [map, mapGets] = watch(
            assigned('new Map([[1, 2]])'),
            `if (key === 'entries' && n > 1) return () => [].values(); ${bound}`
          );
          expect(CBOR.stringify(map, options)).toBe('{1:2}');
          expect(mapGets).toEqual(['entries']);

          const [big, bigGets] = watch(
            assigned('Object(5n)'),
            `return key === 'valueOf' ? () => (n === 1 ? 5n : 9n) : value;`
          );
          expect(CBOR.stringify([big], options)).toBe('[5]');
          expect(bigGets).toEqual(['valueOf']);
        }
        const [date, dateGets] = watch(assigned('new Date(0)'), bound);
        expect(CBOR.stringify(date, { replacer, extensions })).toBe(
          `DT'1970-01-01T00:00:00Z'`
        );
        expect(dateGets).toEqual(['getTime']);
      }
  });

  /** Its time is 0 for the first `getTime` that is got, and then `later`. */
  const changingDate = (later: string) =>
    watch(
      'Object.assign(new Date(0), { meta: {} })',
      `if (key !== 'getTime') return value;
       return n === 1 ? value.bind(target) : ${later};`
    );
  const identity = (_: unknown, v: unknown) => v;

  test('getTime() that was got for a replacer is used to convert', () => {
    const { dt_as_Date } = CBOR;
    const expected = `DT'1970-01-01T00:00:00Z'`;
    for (const later of ['() => 123000', 'Date.prototype.getTime'])
      for (const replacer of [undefined, identity, []]) {
        const options = { extensions: [dt_as_Date], replacer };
        const create = () => changingDate(later)[0];
        expect(CBOR.stringify(create(), options)).toBe(expected);
        expect(CBOR.fromJS(create(), options).toCDN()).toBe(expected);
        expect(CBOR.encode(create(), options)).toEqual(
          CBOR.encode(new Date(0), options)
        );
        const cbor = new CBOR({ extensions: [dt_as_Date] });
        expect(cbor.stringify(create(), replacer ?? null)).toBe(expected);
      }
  });

  test('a Date without an extension is recognised only once', () => {
    for (const replacer of [identity, []]) {
      const create = () => changingDate('Date.prototype.getTime');
      for (const convert of [
        (value: unknown) => CBOR.stringify(value, replacer),
        (value: unknown) => CBOR.stringify(value, { replacer }),
        (value: unknown) => CBOR.fromJS(value, { replacer }),
      ]) {
        const [value, gets] = create();
        expect(() => convert(value)).toThrow('a Date requires');
        expect(gets).toEqual(['getTime']);
      }
    }
  });

  test('another conversion gets the methods again', () => {
    // A Date of this realm always is one, without getting getTime() for it
    const isOwn = (evaluate('new Date(0)') as object) instanceof Date;
    const create = () =>
      watch(
        'Object.assign(new Date(0), { meta: {} })',
        `return key === 'getTime' ? () => n * 1000 : value;`
      );
    const extensions = [CBOR.dt_as_Date];
    const second = (n: number) => `DT'1970-01-01T00:00:0${n}Z'`;
    for (const replacer of [undefined, identity, []]) {
      const [value] = create();
      for (const n of [1, 2])
        expect(CBOR.stringify(value, { extensions, replacer })).toBe(second(n));
      // Also after an error
      const fails = [value, Symbol('unsupported')];
      expect(() => CBOR.fromJS(fails, { extensions, replacer })).toThrow();
      expect(CBOR.stringify(value, { extensions, replacer })).toBe(second(4));
    }
    // One that is started by a replacer, which doesn't end the cache of this one
    const [value] = create();
    const inner: string[] = [];
    const replacer = (key: unknown, v: unknown) => {
      if (key === 'b') inner.push(CBOR.stringify(value, { extensions }));
      return v;
    };
    const outer = CBOR.stringify({ a: value, b: 0 }, { extensions, replacer });
    expect(inner).toEqual([second(isOwn ? 1 : 2)]);
    expect(outer).toBe(`{"a":${second(isOwn ? 2 : 1)},"b":0}`);
  });

  test('a conversion keeps its methods while another one runs', () => {
    const extensions = [CBOR.dt_as_Date];
    const isOwn = (evaluate('new Date(0)') as object) instanceof Date;
    const [value, gets] = watch(
      'Object.assign(new Date(0), { meta: {} })',
      bound
    );
    const replacer = (key: unknown, v: unknown) => {
      if (key === 'b') CBOR.fromJS([1], { extensions });
      return v;
    };
    CBOR.fromJS({ a: value, b: 0, c: value }, { extensions, replacer });
    expect(gets.length).toBe(isOwn ? 2 : 1);
    // Nothing is kept afterwards
    gets.length = 0;
    for (let i = 0; i < 2; i++) CBOR.dt_as_Date.isJSType!(value);
    expect(gets.length).toBe(isOwn ? 0 : 2);
  });

  test('a value stays what it is if a replacer changes its properties', () => {
    const { dt_as_Date } = CBOR;
    const date = `DT'1970-01-01T00:00:00Z'`;
    // What can't be cloned at first can be later, or the other way round
    for (const change of ['delete target.meta;', 'target.meta = {};']) {
      const create = (code: string, body: string) =>
        evaluate(`(() => {
          const gets = [];
          const target = ${code};
          ${change.startsWith('delete') ? 'target.meta = {};' : ''}
          const value = new Proxy(target, {
            get(_, key) {
              const value = Reflect.get(target, key, target);
              if (!['getTime', 'values'].includes(key)) return value;
              const n = gets.push(key);
              ${body}
            },
          });
          return [value, gets, () => { ${change} }];
        })()`) as [object, string[], () => void];
      const replacerFor = (run: () => void) => (key: unknown, v: unknown) => {
        if (key === 'b') run();
        return v;
      };
      const extensions = [dt_as_Date];
      for (const convert of [
        (v: unknown, replacer: () => unknown) =>
          CBOR.stringify(v, { extensions, replacer }),
        (v: unknown, replacer: () => unknown) =>
          CBOR.fromJS(v, { extensions, replacer }).toCDN(),
        (v: unknown, replacer: () => unknown) =>
          CBOR.decompile(CBOR.encode(v, { extensions, replacer }), {
            extensions,
          }),
      ]) {
        const [value, gets, run] = create(
          'new Date(0)',
          'return n === 1 ? value.bind(target) : () => 123000;'
        );
        const replacer = replacerFor(run) as () => unknown;
        expect(convert({ a: value, b: 1 }, replacer)).toBe(
          `{"a":${date},"b":1}`
        );
        expect(gets).toEqual(['getTime']);
      }
      for (const [code, message] of [
        ['new Set([1])', 'a Set requires'],
        ['new Date(0)', 'a Date requires'],
      ] as const) {
        const [value, , run] = create(
          code,
          'return n === 1 ? value.bind(target) : value;'
        );
        const replacer = replacerFor(run);
        expect(() => CBOR.fromJS({ a: value, b: 1 }, { replacer })).toThrow(
          message
        );
      }
    }
  });

  test('a method is not used for another class', () => {
    const [value, change] = evaluate(`(() => {
      // Not a real Date, which stays one
      const target = Object.assign(Object.create(Date.prototype), { meta: {} });
      const value = new Proxy(target, {
        get(_, key) {
          if (key === 'getTime') return () => 0;
          if (key === 'entries') return () => [[1, 2]].values();
          return Reflect.get(target, key, target);
        },
      });
      return [value, () => Object.setPrototypeOf(target, Map.prototype)];
    })()`) as [object, () => void];
    const replacer = (key: unknown, v: unknown) => {
      if (key === 'b') change();
      return v;
    };
    expect(
      CBOR.stringify(
        { a: value, b: 1 },
        { extensions: [CBOR.dt_as_Date], replacer }
      )
    ).toBe('{"a":{1:2},"b":1}');
  });

  test('no method of a Map is got if it is too deep', () => {
    const [value, gets] = watch(
      'Object.assign(new Map([[1, 2]]), { meta: {} })',
      `if (key === 'entries') throw new Error('got'); ${bound}`
    );
    const isSimple = watch(
      'new Map([[1, 2]])',
      `if (key === 'entries') throw new Error('got'); ${bound}`
    );
    for (const [map, mapGets] of [[value, gets] as const, isSimple])
      for (const replacer of [undefined, identity, []])
        for (const [wrapped, maxDepth] of [
          [() => map, 0],
          [() => [map], 1],
          [() => CBOR.MapEntries.from([['a', map]]), 1],
          [() => new Map([['a', map]]), 1],
        ] as const) {
          expect(() => CBOR.fromJS(wrapped(), { replacer, maxDepth })).toThrow(
            RangeError
          );
          expect(mapGets).toEqual([]);
          expect(() =>
            CBOR.fromJS(wrapped(), { replacer, maxDepth: maxDepth + 1 })
          ).toThrow(/^got$/);
          mapGets.length = 0;
        }
    for (const [map, mapGets] of [[value, gets] as const, isSimple]) {
      CBOR.Tag.set(map, 100n);
      for (const replacer of [undefined, identity, []]) {
        for (const maxDepth of [0, 1])
          expect(() => CBOR.fromJS(map, { replacer, maxDepth })).toThrow(
            RangeError
          );
        expect(mapGets).toEqual([]);
        expect(() => CBOR.fromJS(map, { replacer, maxDepth: 2 })).toThrow(
          /^got$/
        );
        mapGets.length = 0;
      }
    }
  });

  test('valueOf() of a tagged boxed bigint is got once', () => {
    const create = () => {
      const [value, gets] = watch(
        'Object(5n)',
        `return key === 'valueOf' ? () => (n === 1 ? 5n : 9n) : value;`
      );
      return [CBOR.Tag.set(value, 100n), gets] as const;
    };
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []]) {
      const [value, gets] = create();
      expect(CBOR.stringify(value, { replacer })).toBe('100(5)');
      expect(gets).toEqual(['valueOf']);
    }
    for (const read of [CBOR.Tag.getValue, CBOR.Tag.remove]) {
      const [value, gets] = create();
      expect(read(value)).toBe(5n);
      expect(gets).toEqual(['valueOf']);
    }
  });

  test('what inherits from BigInt can have a valueOf() of its own', () => {
    const codes = [
      `(() => {
        const box = Object.assign(Object(5n), { meta: {} });
        box.valueOf = box.valueOf.bind(box);
        return new Proxy(box, {});
      })()`,
      `Object.assign(Object.create(BigInt.prototype), {
        meta: {},
        valueOf: () => 5n,
      })`,
      `Object.create(BigInt.prototype, { valueOf: { get: () => () => 5n } })`,
    ];
    for (const code of codes) {
      for (const replacer of [undefined, (_: unknown, v: unknown) => v, []]) {
        const value = evaluate(code);
        expect(CBOR.stringify([value], { replacer })).toBe('[5]');
        const tagged = CBOR.Tag.set(value, 100n);
        expect(CBOR.stringify(tagged, { replacer })).toBe('100(5)');
      }
      expect(CBOR.Tag.getValue(evaluate(code))).toBe(5n);
      expect(CBOR.Tag.remove(evaluate(code))).toBe(5n);
    }
  });

  test('a possible Proxy of a boxed bigint without a value is an error', () => {
    for (const code of [
      'new Proxy(Object.assign(Object(5n), { meta: {} }), {})',
      'Object.assign(Object.create(BigInt.prototype), { meta: {} })',
    ])
      for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
        expect(() => CBOR.fromJS(evaluate(code), { replacer })).toThrow();
  });

  test('no method is got of a tagged Map that an extension converts', () => {
    const [value, gets] = watch('new Map()', `return value;`);
    const map = CBOR.Tag.set(value, 100n);
    const extension = {
      isJSType: (v: unknown) => v === map,
      fromJS: (v: unknown) => (v === map ? CBOR.fromJS('x') : undefined),
    };
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(CBOR.stringify(map, { extensions: [extension], replacer })).toBe(
        '"x"'
      );
    expect(gets).toEqual([]);
  });

  test('a replacer skips a tagged object that only inherits from Map', () => {
    for (const nested of ['1', '{ b: 1 }'])
      for (const replacer of [() => CBOR.OMIT, []]) {
        const value = evaluate(
          `Object.assign(Object.create(Map.prototype), { a: ${nested} })`
        );
        const tagged = CBOR.Tag.set(value, 100n);
        expect(
          CBOR.stringify(tagged, {
            replacer: Array.isArray(replacer)
              ? replacer
              : (k: unknown, v: unknown) => (k === '' ? v : replacer()),
          })
        ).toBe(nested === '1' ? '100({"a":1})' : '100({"a":{"b":1}})');
      }
  });

  test('isJSType() is only called for a tagged value if it may be a Map', () => {
    const calls: unknown[] = [];
    const isJSType = (v: unknown): v is never => {
      calls.push(v);
      return false;
    };
    for (const replacer of [(_: unknown, v: unknown) => v, []]) {
      for (const code of [
        '({})',
        'new Date(0)',
        'Object(5n)',
        'new Set()',
        'Object.create(Map.prototype)',
      ]) {
        const value = CBOR.Tag.set(evaluate(code), 100n);
        const extension = { isJSType, fromJS: () => CBOR.fromJS(1) };
        CBOR.fromJS(value, { extensions: [extension], replacer });
      }
      expect(calls).toEqual([]);
    }
  });

  test('only what inherits from the built-in Date is one for dt_as_Date', () => {
    const clock = evaluate(`new (class Clock {
      x = 9;
      [Symbol.toPrimitive]() { return 1; }
      getTime() { return 0; }
    })()`);
    const { dt_as_Date } = CBOR;
    expect(dt_as_Date.isJSType!(clock)).toBe(false);
    expect(dt_as_Date.isJSType!(evaluate('new Date(0)'))).toBe(true);
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, ['x']])
      expect(
        CBOR.stringify(clock, { extensions: [dt_as_Date], replacer })
      ).toBe('{"x":9}');
  });

  test('getters in place of the methods are not called', () => {
    const keys = { Map: 'Symbol.iterator', Set: 'Symbol.iterator', Date: '' };
    for (const [name, key] of Object.entries(keys)) {
      const create = (body: string) =>
        evaluate(`(() => {
          let calls = 0;
          const getter = { enumerable: ${!key}, get() { ${body} } };
          return Object.create(${name}.prototype, {
            [${key || "'getTime'"}]: getter,
            entries: { ...getter, enumerable: false },
            values: { ...getter, enumerable: false },
            a: { enumerable: true, get: () => ++calls },
          });
        })()`);
      const failing = () => create(`throw new Error('called');`);
      expect(CBOR.stringify(failing(), ['a'])).toBe('{"a":1}');
      const counting = () => create('calls++;');
      expect(CBOR.stringify(counting(), ['a'])).toBe('{"a":1}');
      if (!key) continue;
      expect(CBOR.stringify(counting())).toBe('{"a":1}');
      expect(CBOR.stringify(counting(), (_, v) => v)).toBe('{"a":1}');
    }
  });

  test('a Proxy of a subclass of Map gives the entries or an error', () => {
    const create = (methods: string, skipped = '') =>
      evaluate(`(() => {
        const map = new (class extends Map { ${methods} })([
          [1, 'abc'],
          [2, 'ade'],
        ]);
        return new Proxy(map, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' && key !== '${skipped}'
              ? value.bind(target)
              : value;
          },
        });
      })()`);
    const iterator = '[Symbol.iterator]() { return this.values(); }';
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []]) {
      expect(CBOR.stringify(create(iterator), { replacer })).toBe(
        '{1:"abc",2:"ade"}'
      );
      // The iterator is used if entries() doesn't work
      expect(CBOR.stringify(create('', 'entries'), { replacer })).toBe(
        '{1:"abc",2:"ade"}'
      );
      for (const map of [
        create(iterator, 'entries'),
        create('entries() { return [[1]].values(); }'),
      ])
        expect(() => CBOR.fromJS(map, { replacer })).toThrow(
          'something other than [key, value]'
        );
    }
  });

  test('a subclass of Map can iterate over something else', () => {
    const map = evaluate(`new (class extends Map {
      [Symbol.iterator]() { return this.values(); }
      entries() { return this.keys(); }
    })([[1, 'abc']])`);
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
      expect(CBOR.stringify(map, { replacer })).toBe('{1:"abc"}');
  });

  test('a class is recognised whatever its prototype says', () => {
    const codes = [
      `(() => {
        class S extends Set {}
        Object.defineProperty(S.prototype, Symbol.toStringTag, {
          value: 'Map',
        });
        return new S(['abc']);
      })()`,
      `Object.setPrototypeOf(new Set(['abc']), Map.prototype)`,
    ];
    for (const code of codes)
      for (const replacer of [undefined, (_: unknown, v: unknown) => v, []])
        expect(() => CBOR.fromJS(evaluate(code), { replacer })).toThrow(
          'a Set requires'
        );
  });
});

test('the entries of a map are not read if it is too deep', () => {
  const fail = () => {
    throw new Error('read');
  };
  const entries = MapEntries.from([['x', 1]]);
  entries[Symbol.iterator] = fail;
  const proxyGet = (target: object, key: PropertyKey): unknown =>
    key === 'entries' ? fail : Reflect.get(target, key, target);
  const proxy = new Proxy(new Map(), { get: proxyGet });
  const nested = new Map([[1, { toJSON: fail }]]);
  const tagged = [
    // The tag takes the place of the array below
    CBOR.Tag.set(nested, 100n),
    CBOR.Tag.set(new Proxy(new Map(), { get: proxyGet }), 100n),
  ];
  for (const replacer of [(_: unknown, v: unknown) => v, []])
    for (const map of tagged) {
      const convert = (maxDepth: number) => () =>
        CBOR.fromJS(map, { replacer, maxDepth });
      expect(convert(1)).toThrow(RangeError);
      expect(convert(2)).toThrow(/^read$/);
    }
  for (const map of [entries, proxy])
    for (const replacer of [undefined, (_: unknown, v: unknown) => v, []]) {
      expect(() => CBOR.fromJS([map], { replacer, maxDepth: 1 })).toThrow(
        RangeError
      );
      expect(() => CBOR.fromJS([map], { replacer, maxDepth: 2 })).toThrow(
        /^read$/
      );
    }
});

test('dt_as_Date leaves an object that only inherits from another Date', () => {
  const options = { extensions: [CBOR.dt_as_Date] };
  const value = evaluate(`Object.create(Date.prototype, {
    a: { enumerable: true, value: 1 },
    getTime: { get() { throw new Error('called'); } },
  })`);
  expect(CBOR.dt_as_Date.isJSType!(value)).toBe(false);
  for (const replacer of [undefined, (_: unknown, v: unknown) => v, ['a']])
    expect(CBOR.stringify(value, { ...options, replacer })).toBe('{"a":1}');
});

test('primitives are no instance of a class', () => {
  for (const value of [null, undefined, 1, 'a', true, 1n])
    expect(builtinObjectOf(value)).toBeUndefined();
});
