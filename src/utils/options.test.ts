import { describe, expect, test } from 'vitest';
import { CBOR } from '../cbor';
import { CDDL } from '../cddl/index';
import { CborArray } from '../ast/CborArray';
import { OPTION_NAMES, ownOptions, withDefaults } from './options';

describe('ownOptions()', () => {
  test('returns plain objects as they are', () => {
    // Like that of an iframe
    const foreignPrototype = Object.create(null, {
      hasOwnProperty: { value: () => false },
    }) as object;
    for (const options of [
      undefined,
      {},
      { indent: 2 },
      Object.create(null) as object,
      Object.create(foreignPrototype) as object,
    ])
      expect(ownOptions(options, ['indent'])).toBe(options);
  });

  test('getters, methods and fields of a class and its base classes', () => {
    let read = 0;
    class Base {
      get indent() {
        return 4;
      }
      get commas() {
        return 'none';
      }
    }
    class Derived extends Base {
      sqstr = 'string';
      override get indent() {
        read++;
        return 2;
      }
    }
    const names = ['commas', 'indent', 'intFormat'];
    const own = ownOptions(new Derived(), names);
    expect(own).toEqual({ sqstr: 'string', indent: 2, commas: 'none' });
    expect(Object.getPrototypeOf(own)).toBe(Object.prototype);
    expect(read).toBe(1);
    const inherited = Object.create({ indent: 2 }) as { indent: number };
    expect({ ...ownOptions(inherited, names) }).toEqual({ indent: 2 });
  });

  test('a getter of the instance itself', () => {
    let read = 0;
    class Options {
      constructor() {
        const get = () => ++read;
        Object.defineProperty(this, 'indent', { get, enumerable: true });
        Object.defineProperty(this, 'other', { get, enumerable: true });
      }
    }
    expect(ownOptions(new Options(), ['indent'])).toEqual({ indent: 1 });
    expect(read).toBe(1);
  });

  test('methods keep their `this`, except those that are given one', () => {
    class Options {
      #name = 'private';
      onWarning() {
        return this.#name;
      }
      reviver(this: unknown) {
        return this;
      }
    }
    const own = ownOptions(
      new Options(),
      OPTION_NAMES.fromCDN,
      OPTION_NAMES.toJS
    );
    const { onWarning, reviver } = own;
    expect(onWarning()).toBe('private');
    expect(reviver.call('holder')).toBe('holder');
  });

  test('an inherited `undefined` leaves the default', () => {
    class Options {
      get indent(): number | undefined {
        return undefined;
      }
    }
    const merged = withDefaults({ indent: 2 }, new Options(), ['indent']);
    expect(merged).toEqual({ indent: 2 });
  });
});

describe('options from a class', () => {
  class Never {
    get encodingIndicators() {
      return 'never' as const;
    }
  }

  test('toCDN() with options that lead to a copy', () => {
    class All extends Never {
      preserveAll = true;
    }
    class Raw extends Never {
      preserveAppPrefix = true;
      preserveNumberFormat = false;
    }
    class PerItem extends Never {
      #format = 'hex' as const;
      itemOptions() {
        return { intFormat: this.#format };
      }
    }
    // The generic notation of a time, and of a CRI in the notation it had
    expect(CBOR.fromCDN('1(2_1)').toCDN(new Never())).toBe('1(2)');
    expect(CBOR.fromCDN('99([-0x4_1])').toCDN(new Raw())).toBe('99([-4])');
    expect(CBOR.fromCDN('[0x1_1]').toCDN(new All())).toBe('[0x1]');
    expect(CBOR.fromCDN('[10_1]').toCDN(new PerItem())).toBe('[0xa]');
  });

  test('an instance of a class returned by itemOptions', () => {
    const node = CBOR.fromCDN('[10_1]');
    expect(node.toCDN({ itemOptions: () => new Never() })).toBe('[10]');
    class BigInts {
      get integerAs() {
        return 'bigint' as const;
      }
    }
    expect(node.toJS({ itemOptions: () => new BigInts() })).toEqual([10n]);
    // The reviver is that of the whole call, not one for an item
    class WithReviver extends BigInts {
      reviver() {
        throw new Error('not an option here');
      }
    }
    expect(
      CBOR.fromCDN('[1, 2]').toJS({ itemOptions: () => new WithReviver() })
    ).toEqual([1n, 2n]);
  });

  test('toHexDump()', () => {
    class Options {
      get commentStyle() {
        return '#' as const;
      }
      get indent() {
        return 1;
      }
    }
    const node = new CBOR({ intFormat: 'hex' }).fromCDN('[10]');
    expect(node.toHexDump(new Options())).toBe(
      node.toHexDump({ commentStyle: '#', indent: 1 })
    );
    expect(node.toHexDump(new Options())).toContain('# 0xa');
    // The defaults of an instance also have options for the CDN in the comments
    class Hex {
      get intFormat() {
        return 'hex' as const;
      }
    }
    const cbor = new CBOR(new Hex());
    expect(cbor.fromCDN('[10]').toHexDump()).toContain('-- 0xa');
    expect(cbor.toHex(new Uint8Array([10]))).toContain('-- 0xa');
  });

  test('toJS() with a reviver, which gets the holder as `this`', () => {
    const holders: unknown[] = [];
    class Options {
      get integerAs() {
        return 'bigint' as const;
      }
      itemOptions() {
        return {};
      }
      reviver(this: unknown, _key: unknown, value: unknown) {
        holders.push(this);
        return value;
      }
    }
    expect(CBOR.fromCDN('[1]').toJS(new Options())).toEqual([1n]);
    expect(holders).toEqual([[1n], { '': [1n] }]);
  });

  test('new CBOR()', () => {
    const cbor = new CBOR(new Never());
    expect(cbor.fromCDN('10_1').toCDN()).toBe('10');
    expect(cbor.format('10_1', { intFormat: 'hex' })).toBe('0xa');
    const hex = new CBOR({ intFormat: 'hex' });
    expect(hex.fromCDN('10_1').toCDN(new Never())).toBe('0xa');
  });

  test('a getter of a private field that is not set', () => {
    class Options {
      #indent?: number;
      get indent() {
        return this.#indent;
      }
    }
    expect(CBOR.fromCDN('[1]').toCDN(new Options())).toBe('[1]');
  });

  test('getters run only for the options of what is called', () => {
    class Options {
      indent = 0;
      get cddl(): string {
        throw new Error('schema not loaded');
      }
      get unknown(): number {
        throw new Error('not an option');
      }
    }
    const options = new Options();
    expect(CBOR.fromCDN('1(2)').toCDN(options)).toBe(
      "DT'1970-01-01T00:00:02Z'"
    );
    // … but their errors are not hidden
    const read = 'schema not loaded';
    expect(() => new CBOR(options).fromCDN('1')).toThrow(read);
    expect(() => CBOR.fromCDN('1', options)).toThrow(read);
    expect(() => [...CBOR.fromCBORSeq(new Uint8Array(1), options)]).toThrow(
      read
    );
  });

  describe('no getter runs that is not an option of what is called', () => {
    const N = OPTION_NAMES;
    const bytes = new Uint8Array([1]);
    const node = CBOR.fromCDN('1');
    const all = (items: Iterable<unknown>) => [...items];

    type Api = Pick<
      CBOR,
      | 'fromCBOR'
      | 'fromCBORSeq'
      | 'fromCDN'
      | 'fromCDNSeq'
      | 'fromHexDump'
      | 'fromHexDumpSeq'
      | 'fromJS'
      | 'decode'
      | 'decodeSeq'
      | 'parse'
      | 'parseSeq'
      | 'encode'
      | 'compile'
      | 'decompile'
      | 'toHex'
      | 'fromHex'
      | 'validate'
      | 'stringify'
      | 'format'
      | 'cborToCdn'
    >;
    type Call = (api: Api, options: object) => unknown;
    const calls: [string, Call, ...(readonly string[])[]][] = [
      ['fromCBOR', (c, o) => c.fromCBOR(bytes, o), N.fromCBOR],
      ['fromCBORSeq', (c, o) => all(c.fromCBORSeq(bytes, o)), N.fromCBORSeq],
      ['fromCDN', (c, o) => c.fromCDN('1', o), N.fromCDN],
      ['fromCDNSeq', (c, o) => all(c.fromCDNSeq('1', o)), N.fromCDNSeq],
      // The static method also reads `offset` and `allowTrailing`
      ['fromHexDump', (c, o) => c.fromHexDump('01', o), N.fromCBOR],
      [
        'fromHexDumpSeq',
        (c, o) => all(c.fromHexDumpSeq('01', o)),
        N.fromHexDump,
      ],
      ['fromJS', (c, o) => c.fromJS([1], o), N.fromJS],
      ['decode', (c, o) => c.decode(bytes, o), N.fromCBOR, N.toJS],
      [
        'decodeSeq',
        (c, o) => all(c.decodeSeq(bytes, o)),
        N.fromCBORSeq,
        N.toJS,
      ],
      ['parse', (c, o) => c.parse('1', o), N.fromCDN, N.toJS],
      ['parseSeq', (c, o) => all(c.parseSeq('1', o)), N.fromCDNSeq, N.toJS],
      ['encode', (c, o) => c.encode([1], o), N.fromJS],
      ['compile', (c, o) => c.compile('1', o), N.fromCDNSeq],
      ['decompile', (c, o) => c.decompile(bytes, o), N.fromCBORSeq, N.toCDN],
      ['toHex', (c, o) => c.toHex(bytes, o), N.fromCBORSeq, N.toHexDump],
      ['fromHex', (c, o) => c.fromHex('01', o), N.fromHexDump],
      ['validate', (c, o) => c.validate(bytes, o), N.validate],
      ['stringify', (c, o) => c.stringify([1], o), N.fromJS, N.toCDN],
      ['format', (c, o) => c.format('1', o), N.fromCDN, N.toCDN],
      ['cborToCdn', (c, o) => c.cborToCdn(bytes, o), N.fromCBOR, N.toCDN],
      ['toCDN() of a node', (_, o) => node.toCDN(o), N.toCDN],
      ['toJS() of a node', (_, o) => node.toJS(o), N.toJS],
      ['toHexDump() of a node', (_, o) => node.toHexDump(o), N.toHexDump],
      ['toCBOR() of a node', (_, o) => node.toCBOR(o)],
    ];

    test.each(calls)('%s', (_name, call, ...names) => {
      const ran = new Set<string>();
      class Options {}
      for (const name of [...new Set(Object.values(N).flat())])
        Object.defineProperty(Options.prototype, name, {
          get: () => void ran.add(name),
        });
      const allowed = new Set(names.flat());
      for (const api of [CBOR as unknown as Api, new CBOR()]) {
        ran.clear();
        call(api, new Options());
        expect([...ran].filter((name) => !allowed.has(name))).toEqual([]);
        expect(ran.size > 0).toBe(allowed.size > 0);
      }
    });
  });

  test('the names are those of the type', () => {
    expect(OPTION_NAMES.fromCDN).not.toContain('type');
    for (const names of [OPTION_NAMES.fromCDNSeq, OPTION_NAMES.fromCBORSeq])
      expect(names).not.toContain('offset');
    expect(OPTION_NAMES.toHexDump).not.toContain('intFormat');
    expect(OPTION_NAMES.toJSNode).not.toContain('reviver');
  });

  test('options from a Proxy', () => {
    class Options {
      maxDepth = 99;
    }
    // One with another value, and one with a value that `Options` hasn't got
    for (const target of [new Options(), new (class {})()]) {
      const options = new Proxy(target, {
        get: (object, key, receiver): unknown =>
          key === 'maxDepth' ? 1 : Reflect.get(object, key, receiver),
      });
      const error = 'nested more than 1 levels deep';
      expect(() => CBOR.fromCDN('[[1]]', options)).toThrow(error);
      expect(() => new CBOR(options).fromCDN('[[1]]')).toThrow(error);
      expect(() => CBOR.fromJS([[1]], options)).toThrow(error);
    }
  });

  test('getters are read once for a whole sequence', () => {
    let read = 0;
    class Options {
      cddl = 'r = any';
      get maxDepth() {
        read++;
        return 5;
      }
    }
    expect([
      ...CBOR.fromCBORSeq(new Uint8Array(3), new Options()),
    ]).toHaveLength(3);
    expect(read).toBe(1);
    expect([...CBOR.fromCDNSeq('1 2', new Options())]).toHaveLength(2);
    expect(read).toBe(2);
    CBOR.fromCDN('1', new Options());
    expect(read).toBe(3);
  });

  test('getters of options in several lists are read once', () => {
    // `undefined`, so there is nothing in the copy that tells it was read
    const reads: string[] = [];
    class Options {}
    for (const name of new Set(Object.values(OPTION_NAMES).flat()))
      Object.defineProperty(Options.prototype, name, {
        get: () => void reads.push(name),
      });
    const options = new Options();
    const bytes = new Uint8Array([1]);
    const calls: ((cbor: CBOR, options: object) => unknown)[] = [
      (cbor, o) => cbor.parse('1', o),
      (cbor, o) => cbor.decode(bytes, o),
      (cbor, o) => cbor.format('1', o),
      (cbor, o) => cbor.toHex(bytes, o),
      (cbor, o) => cbor.stringify(1, o),
    ];
    for (const call of calls) {
      reads.length = 0;
      call(new CBOR(), options);
      expect(reads).not.toHaveLength(0);
      expect(reads).toEqual([...new Set(reads)]);
    }
    reads.length = 0;
    ownOptions(options, ...Object.values(OPTION_NAMES));
    expect(reads).toEqual([...new Set(reads)]);
  });

  describe('limits and leniency are not dropped', () => {
    class Shallow {
      get maxDepth() {
        return 1;
      }
    }
    class ShallowWithCddl extends Shallow {
      cddl = 'r = any';
    }
    const nested = CBOR.fromCDN('[[1]]').toCBOR();
    const all = (items: Iterable<unknown>) => [...items];

    test.each([
      ['fromCDN()', () => CBOR.fromCDN('[[1]]', new ShallowWithCddl())],
      [
        'fromCDNSeq()',
        () => all(CBOR.fromCDNSeq('[[1]]', new ShallowWithCddl())),
      ],
      ['fromCBORSeq()', () => all(CBOR.fromCBORSeq(nested, new Shallow()))],
      [
        'fromHexDumpSeq()',
        () => all(CBOR.fromHexDumpSeq('818101', new Shallow())),
      ],
      ['new CBOR()', () => new CBOR(new Shallow()).fromCBOR(nested)],
    ])('maxDepth: %s', (_name, read) => {
      expect(read).toThrow('nested more than 1 levels deep');
    });

    test('maxDepth: stringify() of an instance', () => {
      const cbor = new CBOR(new Shallow());
      const error = 'nested more than 1 levels deep';
      expect(() => cbor.stringify([[1]])).toThrow(error);
      expect(() => cbor.stringify([[1]], null)).toThrow(error);
      expect(() => cbor.stringify([[1]], (_key, v) => v)).toThrow(error);
      expect(() => cbor.stringify([[1]], [0])).toThrow(error);
      expect(() => cbor.stringify([[1]], null, 2)).toThrow(error);
      expect(cbor.stringify([1], null, 2)).toBe('[\n  1\n]');
    });

    test('maxDepth and uint8ArrayAs: with a replacer', () => {
      class Options extends Shallow {
        get uint8ArrayAs() {
          return 'array' as const;
        }
        replacer(_key: unknown, value: unknown) {
          return value;
        }
      }
      const options = new Options();
      const error = 'nested more than 1 levels deep';
      expect(() => CBOR.fromJS([[1]], options)).toThrow(error);
      expect(() => CBOR.encode([[1]], options)).toThrow(error);
      expect(() => new CBOR(options).encode([[1]])).toThrow(error);
      expect(() => new CBOR().encode([[1]], options)).toThrow(error);
      const { replacer } = options;
      expect(CBOR.fromJS(new Uint8Array([1]), options).toCDN()).toBe(
        CBOR.fromJS(new Uint8Array([1]), {
          uint8ArrayAs: 'array',
          replacer,
        }).toCDN()
      );
    });

    test('strict: false and onWarning', () => {
      class Lenient {
        #count = 0;
        cddl = 'r = any';
        get strict() {
          return false;
        }
        get count() {
          return this.#count;
        }
        onWarning() {
          this.#count++;
        }
      }
      const options = new Lenient();
      expect(CBOR.fromCDN("'\\q'", options).toCDN()).toBe("'q'");
      const invalidText = new Uint8Array([0x61, 0xff]);
      expect(all(CBOR.fromCBORSeq(invalidText, options))).toHaveLength(1);
      expect(options.count).toBe(2);
    });
  });

  test('stringify() with a replacer', () => {
    class Options {
      get extensions() {
        return [CBOR.dt_as_Date];
      }
      replacer(key: unknown, value: unknown) {
        return key === 'x' ? CBOR.OMIT : value;
      }
    }
    expect(CBOR.stringify({ d: new Date(0), x: 1 }, new Options())).toBe(
      `{"d":DT'1970-01-01T00:00:00Z'}`
    );
  });

  test('options for CDDL', () => {
    class Rule {
      get rule() {
        return 'b';
      }
    }
    class Indent {
      get indent() {
        return 2;
      }
    }
    const schema = CDDL.compile('a = tstr\nb = {x: int, ? y: int}');
    const item = CBOR.fromCDN('{"x": 1}', {
      cddl: schema,
      cddlValidationOptions: new Rule(),
    });
    expect(item).not.toBeInstanceOf(CborArray);
    expect(schema.format(new Indent())).toBe(schema.format({ indent: 2 }));
    expect(schema.format(new Indent())).not.toBe(schema.format());
  });
});
