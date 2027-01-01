import { describe, expect, test, vi } from 'vitest';
import { CBOR, CddlMismatchError } from './index';
import type { FromCDNOptions, FromJSOptions } from './index';
import { CborUint } from './ast/index';
import { CDDL, CddlSyntaxError, CddlSemanticError } from './cddl/index';

const PERSON_CDDL = 'person = { name: tstr, ? age: uint }';
const person = CDDL.compile(PERSON_CDDL);

/** What came of `run`: the message of an error, or the result. */
const outcome = (run: () => unknown): string => {
  try {
    return JSON.stringify(run());
  } catch (e) {
    return (e as Error).message;
  }
};

describe('cddl option', () => {
  describe('CBOR.validate()', () => {
    test('valid CBOR input yields empty cddlErrors', () => {
      const bytes = CBOR.encode({ name: 'kudo', age: 42 });
      const result = CBOR.validate(bytes, { cddl: person });
      expect(result.valid).toBe(true);
      expect(result.cddlErrors).toEqual([]);
      expect(result.cddlWarnings).toEqual([]);
    });

    test('mismatching CBOR input collects cddlErrors without throwing', () => {
      const bytes = CBOR.encode({ name: 42 });
      const result = CBOR.validate(bytes, { cddl: person });
      expect(result.valid).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.warnings).toEqual([]);
      expect(result.cddlErrors!.length).toBeGreaterThan(0);
    });

    test('CDN sequence input validates each item individually', () => {
      const result = CBOR.validate('{"name": "kudo"} {"name": 1}', {
        type: 'cdn',
        cddl: person,
      });
      expect(result.count).toBe(2);
      expect(result.valid).toBe(false);
      expect(result.cddlErrors!.length).toBeGreaterThan(0);
    });

    test('hex dump input is validated', () => {
      const hex = CBOR.toHex(CBOR.encode({ name: 'kudo' }));
      const result = CBOR.validate(hex, { type: 'hex', cddl: person });
      expect(result.valid).toBe(true);
      expect(result.cddlErrors).toEqual([]);
    });

    test('cddlErrors/cddlWarnings are absent without the cddl option', () => {
      const result = CBOR.validate(CBOR.encode({ name: 'kudo' }));
      expect('cddlErrors' in result).toBe(false);
      expect('cddlWarnings' in result).toBe(false);
    });

    test('cddl fields are present alongside a decode error', () => {
      const result = CBOR.validate('{"name": "kudo"} {', {
        type: 'cdn',
        cddl: person,
      });
      expect(result.valid).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.cddlErrors).toEqual([]);
    });
  });

  describe('throwing entry points', () => {
    test('CBOR.parse() returns the value when the schema matches', () => {
      expect(CBOR.parse('{"name": "kudo"}', { cddl: person })).toEqual({
        name: 'kudo',
      });
    });

    test('CBOR.parse() throws CddlMismatchError on mismatch', () => {
      expect(() => CBOR.parse('{"name": 1}', { cddl: person })).toThrow(
        CddlMismatchError
      );
      try {
        CBOR.parse('{"name": 1}', { cddl: person });
        expect.unreachable();
      } catch (e) {
        const err = e as CddlMismatchError;
        expect(err.name).toBe('CddlMismatchError');
        expect(err.errors.length).toBeGreaterThan(0);
        expect(err.message).toContain('CDDL validation failed');
      }
    });

    test('CBOR.decode() throws on mismatch and passes on match', () => {
      const good = CBOR.encode({ name: 'kudo' });
      const bad = CBOR.encode({ name: 42 });
      expect(CBOR.decode(good, { cddl: person })).toEqual({ name: 'kudo' });
      expect(() => CBOR.decode(bad, { cddl: person })).toThrow(
        CddlMismatchError
      );
    });

    test('CBOR.fromCDN() / CBOR.fromHexDump() validate the decoded item', () => {
      expect(() => CBOR.fromCDN('[1, 2]', { cddl: person })).toThrow(
        CddlMismatchError
      );
      const hex = CBOR.toHex(CBOR.encode({ name: 'kudo' }));
      expect(CBOR.fromHexDump(hex, { cddl: person }).toCDN()).toBe(
        '{"name":"kudo"}'
      );
    });

    test('sequence generators throw at the mismatching item', () => {
      const values: unknown[] = [];
      const iterate = () => {
        for (const v of CBOR.parseSeq('{"name": "kudo"} {"name": 1}', {
          cddl: person,
        })) {
          values.push(v);
        }
      };
      expect(iterate).toThrow(CddlMismatchError);
      expect(values).toEqual([{ name: 'kudo' }]);
    });

    test('CBOR.encode() / CBOR.stringify() validate the constructed item', () => {
      expect(() => CBOR.encode({ name: 1 }, { cddl: person })).toThrow(
        CddlMismatchError
      );
      expect(CBOR.stringify({ name: 'kudo' }, { cddl: person })).toBe(
        '{"name":"kudo"}'
      );
      expect(() => CBOR.stringify({ name: 1 }, { cddl: person })).toThrow(
        CddlMismatchError
      );
    });
  });

  describe('cddlValidationOptions', () => {
    const gated = CDDL.compile('t = uint .feature "beta"');

    test('features are forwarded to the validator', () => {
      expect(() => CBOR.parse('1', { cddl: gated })).toThrow(CddlMismatchError);
      expect(
        CBOR.parse('1', {
          cddl: gated,
          cddlValidationOptions: { features: ['beta'] },
        })
      ).toBe(1);
    });

    test('validate() forwards the options as well', () => {
      const result = CBOR.validate('1', {
        type: 'cdn',
        cddl: gated,
        cddlValidationOptions: { features: ['beta'] },
      });
      expect(result.valid).toBe(true);
      expect(result.cddlErrors).toEqual([]);
    });

    test('sequence generators forward the options', () => {
      const values = [
        ...CBOR.parseSeq('1 2', {
          cddl: gated,
          cddlValidationOptions: { features: ['beta'] },
        }),
      ];
      expect(values).toEqual([1, 2]);
    });

    test('rule selects a non-root rule to validate against', () => {
      const variants = CDDL.compile(`
        p1 = { name: tstr, ? addr: tstr }
        p2 = { name: tstr, ? age: uint }
      `);

      expect(
        CBOR.parse('{"name": "kudo", "age": 42}', {
          cddl: variants,
          cddlValidationOptions: { rule: 'p2' },
        })
      ).toEqual({ name: 'kudo', age: 42 });

      expect(() =>
        CBOR.parse('{"name": "kudo", "age": 42}', { cddl: variants })
      ).toThrow(CddlMismatchError);
    });
  });

  describe('limits in cddlValidationOptions', () => {
    type Options = FromCDNOptions & FromJSOptions;
    const ONE = Uint8Array.of(1);
    const replacer = (_: unknown, value: unknown) => value;

    /** Every way to validate `1`, and two of them in a sequence. */
    const entries: [string, (options: Options) => unknown][] = [
      ['fromCDN', (o) => CBOR.fromCDN('1', o)],
      ['fromCBOR', (o) => CBOR.fromCBOR(ONE, o)],
      ['fromHexDump', (o) => CBOR.fromHexDump('01', o)],
      ['fromJS', (o) => CBOR.fromJS(1, o)],
      ['stringify', (o) => CBOR.stringify(1, o)],
      ['stringify, replacer', (o) => CBOR.stringify(1, { ...o, replacer })],
      ['format', (o) => CBOR.format('1', o)],
      ['instance', (o) => new CBOR(o).parse('1')],
      ['fromCDNSeq', (o) => [...CBOR.fromCDNSeq('1 1', o)]],
      ['fromCBORSeq', (o) => [...CBOR.fromCBORSeq(Uint8Array.of(1, 1), o)]],
      ['fromHexDumpSeq', (o) => [...CBOR.fromHexDumpSeq('01 01', o)]],
      ['validate, cdn', (o) => CBOR.validate('1 1', { ...o, type: 'cdn' })],
      ['validate, hex', (o) => CBOR.validate('01 01', { ...o, type: 'hex' })],
      ['validate, cbor', (o) => CBOR.validate(Uint8Array.of(1, 1), o)],
    ];

    /** The same for what can't be read, or where there is nothing to read. */
    const unreadable: typeof entries = [
      ['fromCDN', (o) => CBOR.fromCDN('[', o)],
      ['fromCBOR', (o) => CBOR.fromCBOR(new Uint8Array(), o)],
      ['fromHexDump', (o) => CBOR.fromHexDump('zz', o)],
      ['fromJS', (o) => CBOR.fromJS(Symbol(), o)],
      ['fromCDNSeq', (o) => [...CBOR.fromCDNSeq('[', o)]],
      ['fromCBORSeq', (o) => [...CBOR.fromCBORSeq(Uint8Array.of(0x81), o)]],
      ['fromHexDumpSeq', (o) => [...CBOR.fromHexDumpSeq('zz', o)]],
      ['validate, cdn', (o) => CBOR.validate('[', { ...o, type: 'cdn' })],
      ['validate, hex', (o) => CBOR.validate('zz', { ...o, type: 'hex' })],
      ['validate, cbor', (o) => CBOR.validate(Uint8Array.of(0x81), o)],
      ['fromCDNSeq, empty', (o) => [...CBOR.fromCDNSeq('', o)]],
      ['fromCBORSeq, empty', (o) => [...CBOR.fromCBORSeq(new Uint8Array(), o)]],
      ['fromHexDumpSeq, empty', (o) => [...CBOR.fromHexDumpSeq('', o)]],
      ['validate, empty', (o) => CBOR.validate('', { ...o, type: 'cdn' })],
    ];

    test.each([...entries, ...unreadable])(
      'maxDepth has to be a non-negative integer: %s',
      (_, run) => {
        for (const maxDepth of [NaN, 1.5, -1, Infinity, '3', null]) {
          const options = {
            cddl: 'a = b\nb = a',
            cddlValidationOptions: { maxDepth: maxDepth as number },
          };
          expect(() => run(options)).toThrow(RangeError);
          expect(() => run(options)).toThrow(
            /^maxDepth of CDDL validation must be/
          );
        }
      }
    );

    test.each([...entries, ...unreadable])(
      'maxSteps has to be a non-negative integer or Infinity: %s',
      (_, run) => {
        for (const maxSteps of [NaN, 1.5, -1, -Infinity, '3', null]) {
          const options = {
            cddl: 'r = int',
            cddlValidationOptions: { maxSteps: maxSteps as number },
          };
          expect(() => run(options)).toThrow(RangeError);
          expect(() => run(options)).toThrow(
            /^maxSteps of CDDL validation must be/
          );
        }
      }
    );

    test.each(entries)('maxSteps is used: %s', (_, run) => {
      const withSteps = (maxSteps: number) =>
        outcome(() =>
          run({ cddl: 'r = int', cddlValidationOptions: { maxSteps } })
        );
      expect(withSteps(0)).toContain('step budget of 0 exceeded');
      expect(withSteps(Infinity)).toBe(withSteps(1000));
      expect(withSteps(Infinity)).not.toContain('step budget');
    });

    test.each(entries)('is read once: %s', (_, run) => {
      for (const later of [256, NaN]) {
        let reads = 0;
        const next = () => (++reads === 1 ? 0 : later);
        class Inherited {
          get maxDepth() {
            return next();
          }
        }
        const own = {
          get maxDepth() {
            return next();
          },
        };
        for (const cddlValidationOptions of [new Inherited(), own]) {
          reads = 0;
          const message = outcome(() =>
            run({ cddl: 'r = int', cddlValidationOptions })
          );
          expect(message).toContain('recursion depth 0 exceeded');
          expect(reads).toBe(1);
        }
      }
    });

    test.each(entries)('does not have to be enumerable: %s', (_, run) => {
      const cddlValidationOptions = Object.defineProperty({}, 'maxDepth', {
        value: 0,
      });
      expect(
        outcome(() => run({ cddl: 'r = int', cddlValidationOptions }))
      ).toContain('recursion depth 0 exceeded');
    });

    test('extensions are too late to change it', () => {
      const bytes = Uint8Array.of(0xd9, 0x03, 0xe7, 1);
      const inputs: ((options: Options) => unknown)[] = [
        (o) => CBOR.fromCBOR(bytes, o),
        (o) => CBOR.fromHexDump('d9 03e7 01', o),
        (o) => [...CBOR.fromCBORSeq(bytes, o)],
        (o) => [...CBOR.fromHexDumpSeq('d9 03e7 01', o)],
        (o) => CBOR.fromCDN('999(1)', o),
        (o) => CBOR.validate(bytes, o),
      ];
      for (const run of inputs) {
        for (const [maxDepth, calls, message] of [
          [NaN, 0, 'must be a non-negative integer, not NaN'],
          [0, 1, 'recursion depth 0 exceeded'],
        ] as const) {
          const cddlValidationOptions = { maxDepth: maxDepth as number };
          const parseTag = vi.fn(() => {
            cddlValidationOptions.maxDepth = 256;
            return undefined;
          });
          const options = {
            cddl: 'r = #6.999(int)',
            cddlValidationOptions,
            extensions: [{ tagNumbers: [999n], parseTag }],
          };
          expect(outcome(() => run(options))).toContain(message);
          expect(parseTag).toHaveBeenCalledTimes(calls);
        }
      }
    });

    test('is ignored without the cddl option', () => {
      for (const limit of [{ maxDepth: NaN }, { maxSteps: NaN }]) {
        const options = { cddlValidationOptions: limit };
        expect(CBOR.parse('1', options)).toBe(1);
        expect(CBOR.validate(ONE, options).valid).toBe(true);
      }
    });
  });

  describe('options for reading, with the cddl option', () => {
    type Options = FromCDNOptions & FromJSOptions;
    const NESTED = Uint8Array.of(0x81, 1);
    const replacer = (_: unknown, value: unknown) => value;
    const entries: [string, (options: Options) => unknown][] = [
      ['fromCDN', (o) => CBOR.fromCDN('[1]', o)],
      ['fromCBOR', (o) => CBOR.fromCBOR(NESTED, o)],
      ['fromHexDump', (o) => CBOR.fromHexDump('8101', o)],
      ['fromJS', (o) => CBOR.fromJS([1], o)],
      ['fromJS, replacer', (o) => CBOR.fromJS([1], withReplacer(o))],
      ['stringify', (o) => CBOR.stringify([1], o)],
      ['stringify, replacer', (o) => CBOR.stringify([1], withReplacer(o))],
      ['fromCDNSeq', (o) => [...CBOR.fromCDNSeq('[1] [1]', o)]],
      ['fromCBORSeq', (o) => [...CBOR.fromCBORSeq(NESTED, o)]],
      ['fromHexDumpSeq', (o) => [...CBOR.fromHexDumpSeq('81018101', o)]],
      ['validate', (o) => CBOR.validate(NESTED, o)],
    ];

    /** Not a copy, for which the getters would run. */
    const withReplacer = (options: Options) =>
      Object.defineProperty(options, 'replacer', { value: replacer });

    const getError = (run: () => unknown): Error | undefined => {
      try {
        return (run() as { error?: Error }).error;
      } catch (e) {
        return e as Error;
      }
    };

    test('resolving the schema does not read maxDepth', () => {
      for (const run of [
        (o: Options) => CBOR.fromCDN('[1]', o),
        (o: Options) => CBOR.validate(NESTED, o).error!.message,
      ]) {
        let reads = 0;
        const options = {
          cddl: 'r = [int]',
          get maxDepth() {
            return ++reads === 1 ? 0 : 512;
          },
        };
        const result = outcome(() => run(options));
        expect(result).toMatch(/0 levels deep/);
      }
    });

    test('an invalid maxDepth is an error before extensions are called', () => {
      const parseTag = vi.fn(() => undefined);
      let reads = 0;
      const options = {
        cddl: 'r = #6.999(int)',
        extensions: [{ tagNumbers: [999n], parseTag }],
        get maxDepth() {
          return ++reads === 1 ? NaN : 512;
        },
      };
      const bytes = Uint8Array.of(0xd9, 0x03, 0xe7, 1);
      expect(() => CBOR.fromCBOR(bytes, options)).toThrow(RangeError);
      expect(parseTag).not.toHaveBeenCalled();
    });

    test.each(entries.filter(([name]) => !/CDN|Seq|replacer/.test(name)))(
      'cddl is read once: %s',
      (_, run) => {
        let reads = 0;
        const options = {
          get cddl() {
            if (++reads > 1) throw new Error('read twice');
            return 'r = [int]';
          },
        };
        expect(getError(() => run(options))).toBeUndefined();
        expect(reads).toBe(1);
      }
    );

    test('extensions get the options as they were given', () => {
      const seen: unknown[] = [];
      class Options {
        #mine = 1;
        cddl = 'r = any';
        read = function (this: Options) {
          return this.#mine;
        };
        extensions = [
          {
            tagNumbers: [999n],
            parseTag: (_tag: bigint, _value: unknown, options: unknown) => {
              seen.push(options, (options as Options).read());
              return undefined;
            },
          },
        ];
      }
      const options = new Options();
      CBOR.fromCBOR(Uint8Array.of(0xd9, 0x03, 0xe7, 1), options);
      CBOR.fromHexDump('d903e701', options);
      expect(seen[0]).toBe(options);
      expect(seen[2]).toBe(options);
      expect([seen[1], seen[3]]).toEqual([1, 1]);
    });

    describe('extensions have access to options of their own', () => {
      const bytes = Uint8Array.of(0xd9, 0x03, 0xe7, 1);
      /** What an extension finds in `options`, and what it writes to them. */
      const probe = (options: object) => {
        const found: unknown[] = [];
        const all = Object.assign(options, {
          cddl: 'r = any',
          extensions: [
            {
              tagNumbers: [999n],
              parseTag: (_tag: bigint, _value: unknown, given: unknown) => {
                const own = given as { mine: number; method?: () => number };
                found.push(own.mine, 'mine' in own, own.method?.());
                own.mine = 2;
                return undefined;
              },
            },
          ],
        });
        CBOR.fromCBOR(bytes, all);
        CBOR.fromHexDump('d903e701', all);
        return found;
      };

      test('of a class', () => {
        class Options {
          #mine = 1;
          get mine() {
            return this.#mine;
          }
          set mine(value) {
            this.#mine = value;
          }
          method() {
            return this.#mine;
          }
        }
        expect(probe(new Options())).toEqual([1, true, 1, 2, true, 2]);
      });

      test('that are not enumerable', () => {
        const options = Object.defineProperty({}, 'mine', {
          value: 1,
          writable: true,
        });
        const found = [1, true, undefined, 2, true, undefined];
        expect(probe(options)).toEqual(found);
      });

      test('with a getter that only runs if it is used', () => {
        const mine = vi.fn(() => 1);
        const options = {
          get mine() {
            return mine();
          },
          set mine(_) {},
        };
        const unused = Object.defineProperties(
          { cddl: 'r = any', extensions: [{ tagNumbers: [999n] }] },
          Object.getOwnPropertyDescriptors(options)
        );
        CBOR.fromCBOR(bytes, unused);
        expect(mine).not.toHaveBeenCalled();
        expect(probe(options).slice(0, 2)).toEqual([1, true]);
      });
    });

    test('options for something else are not read', () => {
      const unread = vi.fn();
      const options = {
        cddl: 'r = [int]',
        get reviver() {
          unread();
          return undefined;
        },
      };
      CBOR.fromCDN('[1]', { cddl: 'r = [int]' });
      CBOR.fromCBOR(NESTED, options);
      CBOR.fromHexDump('8101', options);
      expect(unread).not.toHaveBeenCalled();
    });

    test('onWarning() is called as a method of the options', () => {
      const options = {
        cddl: 'r = int',
        strict: false,
        count: 0,
        onWarning() {
          this.count++;
        },
      };
      CBOR.fromCBOR(Uint8Array.of(0x01, 0x01), options);
      expect(options.count).toBe(1);
    });
  });

  describe('options of an instance that are not enumerable', () => {
    const hidden = (name: string, value: unknown): object =>
      Object.defineProperty({ cddl: 'r = int' }, name, { value });
    const proxied = (name: string, value: unknown): object =>
      new Proxy(
        { cddl: 'r = int' },
        {
          get: (target, key) =>
            key === name ? value : (Reflect.get(target, key) as unknown),
        }
      );

    test.each([
      ['hidden', hidden],
      ['proxied', proxied],
    ])('limits are checked and used: %s', (_, make) => {
      for (const [maxDepth, message] of [
        [NaN, 'must be a non-negative integer'],
        [0, 'recursion depth 0 exceeded'],
      ] as const) {
        const options = make('cddlValidationOptions', { maxDepth });
        expect(() => CBOR.fromCDN('1', options)).toThrow(message);
        expect(() => new CBOR(options).fromCDN('1')).toThrow(message);
        expect(() => new CBOR().fromCDN('1', options)).toThrow(message);
        expect(() => new CBOR(options).fromJS(1)).toThrow(message);
      }
    });

    test('those of a call still come first', () => {
      const limit = (maxDepth: number) =>
        hidden('cddlValidationOptions', { maxDepth });
      const visible = { cddlValidationOptions: { maxDepth: 0 } };
      for (const cbor of [
        new CBOR(limit(0)),
        new CBOR({ cddl: 'r = int', ...visible }),
      ]) {
        expect(() => cbor.fromCDN('1')).toThrow('depth 0 exceeded');
        for (const options of [
          limit(9),
          { cddlValidationOptions: { maxDepth: 9 } },
          // As with any other option
          { cddlValidationOptions: undefined },
        ])
          expect(() => cbor.fromCDN('1', options)).not.toThrow();
        // Like an option that isn't given
        const none = hidden('cddlValidationOptions', undefined);
        expect(() => cbor.fromCDN('1', none)).toThrow('depth 0 exceeded');
      }
    });

    test('no others are read', () => {
      const unread = vi.fn();
      const options = {};
      for (const name of ['extensions', 'unresolvedExtension', 'reviver'])
        Object.defineProperty(options, name, { get: unread });
      const cbor = new CBOR();
      cbor.parse('1', options);
      cbor.decode(Uint8Array.of(1), options);
      cbor.validate(Uint8Array.of(1), options);
      cbor.validate('01', Object.assign(options, { type: 'hex' as const }));
      expect(unread).not.toHaveBeenCalled();
    });

    test('cddlValidationOptions are only read if they are used', () => {
      const unread = vi.fn();
      const withGetter = (options: object): object =>
        Object.defineProperty(options, 'cddlValidationOptions', {
          get: unread,
        });
      const bytes = Uint8Array.of(1);
      const cddl = 'r = int';
      // There is no schema
      new CBOR().fromCBOR(bytes, withGetter({}));
      new CBOR(withGetter({})).fromCBOR(bytes);
      new CBOR({ cddl }).fromCBOR(bytes, withGetter({ cddl: undefined }));
      // The call has its own
      const own = { cddlValidationOptions: { maxDepth: 9 } };
      const defaults = new CBOR(withGetter({ cddl }));
      defaults.fromCBOR(bytes, own);
      defaults.fromCBOR(bytes, { cddlValidationOptions: undefined });
      defaults.fromCBOR(
        bytes,
        hidden('cddlValidationOptions', own.cddlValidationOptions)
      );
      expect(unread).not.toHaveBeenCalled();
      defaults.fromCBOR(bytes);
      expect(unread).toHaveBeenCalledTimes(1);
    });

    test('a schema that is not enumerable uses them too', () => {
      const schema = Object.defineProperty({}, 'cddl', { value: 'r = int' });
      const limit = Object.defineProperty({}, 'cddlValidationOptions', {
        value: { maxDepth: 0 },
      });
      const message = 'depth 0 exceeded';
      expect(() => new CBOR(schema).fromCDN('1', limit)).toThrow(message);
      expect(() => new CBOR(limit).fromCDN('1', schema)).toThrow(message);
    });
  });

  test('getters of the defaults run before those of a call', () => {
    const bytes = Uint8Array.of(1);
    let reads = 0;
    const limited = {
      cddl: 'r = int',
      get cddlValidationOptions() {
        return { maxDepth: reads++ === 0 ? 256 : 0 };
      },
    };
    expect(new CBOR(limited).validate(bytes, limited).valid).toBe(false);
    expect(reads).toBe(2);

    reads = 0;
    const formatted = {
      get intFormat() {
        return reads++ === 0 ? ('decimal' as const) : ('hex' as const);
      },
    };
    expect(new CBOR(formatted).stringify(10, formatted)).toBe('0xa');
  });

  test('a function can have the options', () => {
    const withOptions = (options: object): object =>
      Object.assign(() => {}, options);
    const cddl = 'r = tstr';
    const mismatch = withOptions({ type: 'cdn', cddl });
    expect(CBOR.validate('1', mismatch).valid).toBe(false);
    expect(new CBOR().validate('1', mismatch).valid).toBe(false);
    expect(() => CBOR.fromCDN('1', mismatch)).toThrow(CddlMismatchError);
    const limit = withOptions({ maxDepth: NaN });
    const options = { cddl, cddlValidationOptions: limit };
    expect(() => CDDL.compile(cddl).validate('"a"', limit)).toThrow(RangeError);
    expect(() => CBOR.fromCDN('"a"', options)).toThrow(RangeError);
  });

  describe('cddlValidationOptions are not taken for a method', () => {
    const makes: [string, (maxDepth: number) => object][] = [
      [
        'field',
        (maxDepth) =>
          new (class {
            cddl = 'r = int';
            cddlValidationOptions = Object.assign(() => {}, { maxDepth });
          })(),
      ],
      [
        'getter',
        (maxDepth) =>
          new (class {
            cddl = 'r = int';
            get cddlValidationOptions() {
              return Object.assign(() => {}, { maxDepth });
            }
          })(),
      ],
    ];
    test.each(makes)('%s of a class', (_, make) => {
      const bytes = Uint8Array.of(1);
      for (const [maxDepth, message] of [
        [NaN, 'must be a non-negative integer'],
        [0, 'recursion depth 0 exceeded'],
      ] as const) {
        const options = make(maxDepth);
        for (const run of [
          () => CBOR.fromCDN('1', options),
          () => CBOR.fromJS(1, options),
          () => CBOR.fromCBOR(bytes, options),
          () => CBOR.stringify(1, options),
          () => [...CBOR.fromCBORSeq(bytes, options)],
          () => new CBOR(options).fromCBOR(bytes),
          () => new CBOR().fromCDN('1', options),
        ])
          expect(run).toThrow(message);
      }
      for (const cbor of [CBOR, new CBOR()]) {
        expect(() => cbor.validate(bytes, make(NaN))).toThrow(RangeError);
        expect(cbor.validate(bytes, make(0)).valid).toBe(false);
      }
    });
  });

  test.each(['maxDepth', 'maxSteps'])(
    '%s is not taken for a method',
    (name) => {
      const limit = Object.assign(() => 1, { bind: () => 256 });
      class Options {
        constructor() {
          Object.assign(this, { [name]: limit });
        }
      }
      const message = /^max.* must be .*, not a function$/;
      expect(() =>
        CDDL.compile('r = int').validate('1', new Options())
      ).toThrow(message);
      const options = { cddl: 'r = int', cddlValidationOptions: new Options() };
      expect(() => CBOR.fromCDN('1', options)).toThrow(message);
    }
  );

  test('maxSteps() of options for something else is a method', () => {
    class Options {
      #budget = 42;
      maxSteps = function (this: Options) {
        return this.#budget;
      };
      extensions = [
        {
          fromJS: (_: unknown, options: unknown) =>
            new CborUint(BigInt((options as Options).maxSteps())),
        },
      ];
    }
    const options = new Options();
    const defaults = new CBOR(options);
    expect(CBOR.fromJS(1, options).toCDN()).toBe('42');
    expect(CBOR.encode(1, options)).toEqual(Uint8Array.of(0x18, 42));
    expect(CBOR.stringify(1, options)).toBe('42');
    expect(defaults.stringify(1)).toBe('42');
    expect(new CBOR().stringify(1, options)).toBe('42');
  });

  test('CBOR.validate() passes maxDepth on as it is given', () => {
    const seen: unknown[] = [];
    const extensions = [
      {
        tagNumbers: [999n],
        parseTag: (_tag: bigint, _value: unknown, options: unknown) => {
          seen.push((options as FromCDNOptions).maxDepth);
          return undefined;
        },
      },
    ];
    const validateAll = (options: object) => {
      const all = { ...options, extensions };
      CBOR.validate('999(1)', { ...all, type: 'cdn' });
      CBOR.validate(Uint8Array.of(0xd9, 0x03, 0xe7, 1), all);
      CBOR.validate('d903e701', { ...all, type: 'hex' });
      return seen.splice(0);
    };
    const none = [undefined, undefined, undefined];
    expect(validateAll({})).toEqual(none);
    expect(validateAll({ cddl: 'r = any' })).toEqual(none);
    expect(validateAll({ maxDepth: 9 })).toEqual([9, 9, 9]);
  });

  test('CBOR.validate() reads options for CDN only for CDN', () => {
    const read = vi.fn();
    const options = (type?: 'cbor' | 'cdn' | 'hex') => ({
      type,
      get unresolvedExtension() {
        read();
        return undefined;
      },
    });
    expect(CBOR.validate(Uint8Array.of(1), options()).valid).toBe(true);
    expect(CBOR.validate('01', options('hex')).valid).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(CBOR.validate('1', options('cdn')).valid).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe('a schema with its own validate()', () => {
    const custom = {
      valid: false,
      errors: [{ path: '/', message: 'custom' }],
    };

    test('CBOR.validate() calls it', () => {
      const own = CDDL.compile('r = int');
      own.validate = vi.fn(() => custom);
      const target = CDDL.compile('r = int');
      const proxy = new Proxy(target, {
        get: (schema, key) =>
          key === 'validate' ? () => custom : Reflect.get(schema, key, schema),
      });
      for (const cddl of [own, proxy]) {
        const result = CBOR.validate('1', { type: 'cdn', cddl });
        expect(result.valid).toBe(false);
        expect(result.cddlErrors).toEqual(custom.errors);
      }
      expect(own.validate).toHaveBeenCalledTimes(1);
    });

    test('it can pass on the options that it gets', () => {
      const depth = 600;
      const cdn = `h'${'81'.repeat(depth)}01'`;
      const cddl = CDDL.compile('a = int\nr = bstr .cbor any');
      const seen: unknown[] = [];
      cddl.validate = function (input, options) {
        seen.push(options);
        // Options that weren't given don't hide these
        const own = { rule: 'r', ...options };
        return Object.getPrototypeOf(this).validate.call(this, input, own);
      };
      const validate = (maxDepth?: number) =>
        CBOR.validate(cdn, {
          type: 'cdn',
          cddl,
          maxDepth,
          cddlValidationOptions: { extra: 1 } as object,
        });
      expect(validate().valid).toBe(false);
      // The limit for reading also goes for the content
      expect(validate(depth).cddlErrors).toEqual([]);
      expect(seen[0]).toMatchObject({ extra: 1 });
    });
  });

  test('one rule is used for converting and validating', () => {
    const cddl = 'a = {x: int}\nx = 1\nb = {y: int}\ny = 2';
    const cddlValidationOptions = { rule: 'a', features: ['f'] };
    const replacer = (_: unknown, value: unknown) => {
      cddlValidationOptions.rule = 'b';
      cddlValidationOptions.features.length = 0;
      return value;
    };
    const item = CBOR.fromJS(
      { x: 5 },
      { cddl, cddlValidationOptions, replacer }
    );
    expect(item.toJS()).toEqual({ x: 5 });
    const settled = { rule: 'f', features: ['f'] };
    const feature = CBOR.fromJS(1, {
      cddl: 'f = int .feature "f"',
      cddlValidationOptions: settled,
      replacer: (_: unknown, value: unknown) => {
        settled.features.length = 0;
        return value;
      },
    });
    expect(feature.toJS()).toBe(1);
  });

  describe('CDDL source text as the cddl option', () => {
    test('a string is compiled and used like a compiled schema', () => {
      expect(CBOR.parse('{"name": "kudo"}', { cddl: PERSON_CDDL })).toEqual({
        name: 'kudo',
      });
      expect(() => CBOR.parse('{"name": 1}', { cddl: PERSON_CDDL })).toThrow(
        CddlMismatchError
      );

      const result = CBOR.validate('{"name": 1}', {
        type: 'cdn',
        cddl: PERSON_CDDL,
      });
      expect(result.valid).toBe(false);
      expect(result.cddlErrors!.length).toBeGreaterThan(0);
    });

    test('repeated use of the same string reuses the compiled schema', () => {
      for (let i = 0; i < 3; i++) {
        expect(
          CBOR.validate('{"name": "kudo"}', { type: 'cdn', cddl: PERSON_CDDL })
            .valid
        ).toBe(true);
      }
    });

    test('invalid CDDL text throws at the call site, even from validate()', () => {
      expect(() => CBOR.parse('1', { cddl: 'person = {' })).toThrow(
        CddlSyntaxError
      );
      expect(() =>
        CBOR.validate('1', { type: 'cdn', cddl: 'person = undefined-name' })
      ).toThrow(CddlSemanticError);
    });

    test('invalid CDDL text throws even for an empty sequence', () => {
      expect(() => CBOR.compile('', { cddl: 'broken = {' })).toThrow(
        CddlSyntaxError
      );
      expect(() => [
        ...CBOR.fromCBORSeq(new Uint8Array(0), { cddl: 'broken = {' }),
      ]).toThrow(CddlSyntaxError);
      expect(() => [...CBOR.fromCDNSeq('', { cddl: 'broken = {' })]).toThrow(
        CddlSyntaxError
      );
    });

    test('a string works as an instance default', () => {
      const cbor = new CBOR({ cddl: PERSON_CDDL });
      expect(cbor.parse('{"name": "kudo"}')).toEqual({ name: 'kudo' });
      expect(() => cbor.parse('{"name": 1}')).toThrow(CddlMismatchError);
    });
  });

  describe('instance defaults', () => {
    test('a schema supplied to the constructor applies to every call', () => {
      const cbor = new CBOR({ cddl: person });
      expect(cbor.parse('{"name": "kudo"}')).toEqual({ name: 'kudo' });
      expect(() => cbor.parse('{"name": 1}')).toThrow(CddlMismatchError);
      const result = cbor.validate(CBOR.encode({ name: 42 }));
      expect(result.valid).toBe(false);
      expect(result.cddlErrors!.length).toBeGreaterThan(0);
    });

    test('per-call options override the instance default', () => {
      const cbor = new CBOR({ cddl: person });
      const anything = CDDL.compile('root = any');
      expect(cbor.parse('{"name": 1}', { cddl: anything })).toEqual({
        name: 1,
      });
    });
  });
});
