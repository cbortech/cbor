import { describe, expect, test } from 'vitest';
import DefaultCBOR, {
  CBOR,
  CddlMismatchError,
  type CborExtension,
} from './index';
import { CDDL } from './cddl/index';

describe('README examples', () => {
  test('default import exposes the CBOR facade', () => {
    expect(DefaultCBOR).toBe(CBOR);
    expect(DefaultCBOR.stringify({ a: 1 })).toBe('{"a":1}');
  });

  test('JavaScript to CBOR bytes', () => {
    const bytes = CBOR.encode({ hello: 'world', n: 42 });

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(CBOR.decode(bytes)).toEqual({ hello: 'world', n: 42 });
  });

  test('Map to CDN', () => {
    const map = new Map([
      [1, 'one'],
      [2, 'two'],
    ]);
    expect(CBOR.stringify(map)).toBe('{1:"one",2:"two"}');
  });

  test('comments stay inside a tag', () => {
    expect(
      CBOR.format("[IP<<'192.0.2.1'>>, 52(/* gateway */ h'c0000201')]", {
        indent: 2,
        preserveComments: true,
      })
    ).toBe("[\n  IP'192.0.2.1',\n  52(\n    /* gateway */ h'c0000201'\n  )\n]");
  });

  test('CBOR bytes to JavaScript', () => {
    const value = CBOR.decode(
      new Uint8Array([
        0xa2, 0x65, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x65, 0x77, 0x6f, 0x72, 0x6c,
        0x64, 0x61, 0x6e, 0x18, 0x2a,
      ])
    );

    expect(value).toEqual({ hello: 'world', n: 42 });
  });

  test('CBOR bytes to CDN', () => {
    const text = CBOR.fromCBOR(
      new Uint8Array([0x83, 0x01, 0x02, 0x03])
    ).toCDN();

    expect(text).toBe('[1,2,3]');
  });

  test('CDN to CBOR bytes', () => {
    const bytes = CBOR.fromCDN('[1, 2, 3]').toCBOR();

    expect(bytes).toEqual(new Uint8Array([0x83, 0x01, 0x02, 0x03]));
  });

  test('JavaScript to CDN', () => {
    const text = CBOR.stringify({ a: 1, b: true, c: null });

    expect(text).toBe('{"a":1,"b":true,"c":null}');
  });

  test('pretty CDN', () => {
    const text = CBOR.stringify({ items: [1, 2, 3], ok: true }, { indent: 2 });

    expect(text).toBe(
      '{\n' +
        '  "items": [\n' +
        '    1,\n' +
        '    2,\n' +
        '    3\n' +
        '  ],\n' +
        '  "ok": true\n' +
        '}'
    );
  });

  test('CDN to JavaScript', () => {
    const value = CBOR.parse("[1, h'deadbeef', true, null]");

    expect(value).toEqual([
      1,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      true,
      null,
    ]);
  });

  test('normalize CDN', () => {
    const text = CBOR.format('{ "b" : [ 1,2 ], "a" : true }', {
      indent: 2,
    });

    expect(text).toBe(
      '{\n' +
        '  "b": [\n' +
        '    1,\n' +
        '    2\n' +
        '  ],\n' +
        '  "a": true\n' +
        '}'
    );
  });

  test('inlineLeafContainers keeps leaf containers on one line', () => {
    const text = CBOR.format('{"m": [[1,2],[3,4]], "s": (_ "a", "b")}', {
      indent: 2,
      inlineLeafContainers: true,
    });

    expect(text).toBe(
      '{\n' +
        '  "m": [\n' +
        '    [1, 2],\n' +
        '    [3, 4]\n' +
        '  ],\n' +
        '  "s": (_ "a", "b")\n' +
        '}'
    );
  });

  test('inlineLeafContainers: <<...>> is the one exception, inlining a container entry that fits on one line', () => {
    const text = CBOR.format('<<{1: -7}>>', {
      indent: 2,
      inlineLeafContainers: true,
    });

    expect(text).toBe('<<{1: -7}>>');
  });

  test('splitNewline splits text strings at newlines', () => {
    const text = CBOR.format('{"text": "line1\\nline2\\nline3"}', {
      indent: 2,
      splitNewline: true,
    });

    expect(text).toBe(
      '{\n' +
        '  "text": "line1\\n" +\n' +
        '    "line2\\n" +\n' +
        '    "line3"\n' +
        '}'
    );
  });

  test('splitCdn splits text strings containing CDN', () => {
    const text = CBOR.format('{"cdn": "[1,2,3]"}', {
      indent: 2,
      splitCdn: true,
    });

    expect(text).toBe(
      '{\n' +
        '  "cdn": "[" +\n' +
        '      "1," +\n' +
        '      "2," +\n' +
        '      "3" +\n' +
        '    "]"\n' +
        '}'
    );
  });

  test('preserveRawString keeps raw backtick literals', () => {
    expect(CBOR.format('`\\d+`')).toBe('"\\\\d+"');
    expect(CBOR.format('`\\d+`', { preserveRawString: true })).toBe('`\\d+`');
  });

  test('preserveConcatenation keeps + string concatenation', () => {
    expect(CBOR.format('"a" + "b"')).toBe('"ab"');
    expect(
      CBOR.format('"a" + "b"', { indent: 2, preserveConcatenation: true })
    ).toBe('"a" +\n  "b"');
    expect(
      CBOR.format("h'68' + b64'aQ'", {
        indent: 2,
        preserveConcatenation: true,
        preserveByteString: true,
      })
    ).toBe("h'68' +\n  b64'aQ'");
  });

  test('modernConcat / modernStreamSyntax emit t1/b1/ilbs/ilts notation', () => {
    expect(
      CBOR.format('"a" + "b"', {
        indent: 2,
        preserveConcatenation: true,
        modernConcat: true,
      })
    ).toBe('t1<<"a", "b">>');
    expect(CBOR.format('(_ "a", "b")', { modernStreamSyntax: true })).toBe(
      'ilts<<"a","b">>'
    );
  });

  test('preserveTextString keeps double-quoted escape spelling', () => {
    expect(CBOR.format('"caf\\u00e9"')).toBe('"café"');
    expect(CBOR.format('"caf\\u00e9"', { preserveTextString: true })).toBe(
      '"caf\\u00e9"'
    );
  });

  test('preserveNumberFormat keeps original number literal spelling', () => {
    expect(CBOR.format('{"a": 0xff, "b": 1.50}')).toBe('{"a":255,"b":1.5}');
    expect(
      CBOR.format('{"a": 0xff, "b": 1.50}', { preserveNumberFormat: true })
    ).toBe('{"a":0xff,"b":1.50}');
  });

  test('preserveAppPrefix keeps 1(...), DT<<...>>, and DT`...` notation', () => {
    expect(CBOR.format('1(1749772800)')).toBe("DT'2025-06-13T00:00:00Z'");
    expect(CBOR.format('1(1749772800)', { preserveAppPrefix: true })).toBe(
      '1(1749772800)'
    );
    expect(CBOR.format("DT<<'1969-07-21T02:56:16Z'>>")).toBe(
      "DT'1969-07-21T02:56:16Z'"
    );
    expect(
      CBOR.format("DT<<'1969-07-21T02:56:16Z'>>", {
        preserveAppPrefix: true,
      })
    ).toBe("DT<<'1969-07-21T02:56:16Z'>>");
    expect(
      CBOR.format('DT`1969-07-21T02:56:16Z`', { preserveAppPrefix: true })
    ).toBe('DT`1969-07-21T02:56:16Z`');
  });

  test('format with minimal changes (preserveAll)', () => {
    expect(
      CBOR.format('{"a":0xff,"b":1.5_1,"c":b64\'aGk=\'}', {
        indent: 2,
        preserveAll: true,
      })
    ).toBe('{\n  "a": 0xff,\n  "b": 1.5_1,\n  "c": b64\'aGk=\'\n}');
  });

  test('preserveAll needs FromCDNOptions too when calling fromCDN()/toCDN() separately', () => {
    const item = CBOR.fromCDN('1 # hi', { preserveAll: true });
    expect(item.toCDN({ preserveAll: true, indent: 2 })).toBe('1 # hi');
  });

  test('AST item methods', () => {
    const item = CBOR.fromCDN('{ "x": 1 }');

    expect(item.toCBOR()).toBeInstanceOf(Uint8Array);
    expect(item.toCDN()).toBe('{"x":1}');
    expect(item.toJS()).toEqual({ x: 1 });
  });

  test('parse to AST, then serialize', () => {
    const item = CBOR.fromCDN('[_ 1, 2, 3]');

    expect(item.toCDN()).toBe('[_ 1,2,3]');
    expect(item.toCBOR()).toBeInstanceOf(Uint8Array);
  });

  test('decode to AST, then inspect as CDN', () => {
    const item = CBOR.fromCBOR(new Uint8Array([0x83, 0x01, 0x02, 0x03]));

    expect(item.toCDN()).toBe('[1,2,3]');
    expect(item.toJS()).toEqual([1, 2, 3]);
  });

  test('reviver', () => {
    const value = CBOR.parse(
      '{"createdAt": "2026-05-06T00:00:00Z"}',
      (key, value) => {
        if (key === 'createdAt') return new Date(value as string);
        return value;
      }
    ) as { createdAt: Date };

    expect(value.createdAt).toBeInstanceOf(Date);
    expect(value.createdAt.toISOString()).toBe('2026-05-06T00:00:00.000Z');
  });

  test('replacer function', () => {
    const text = CBOR.stringify({ id: 1, password: 'secret' }, (key, value) =>
      key === 'password' ? CBOR.OMIT : value
    );

    expect(text).toBe('{"id":1}');
  });

  test('replacer key list', () => {
    const text = CBOR.stringify(
      { id: 1, name: 'Alice', password: 'secret' },
      ['id', 'name'],
      2
    );

    expect(text).toBe('{\n  "id": 1,\n  "name": "Alice"\n}');
  });

  test('default options', () => {
    const cbor = new CBOR({
      extensions: [CBOR.dt_as_Date],
      indent: 2,
    });

    const value = cbor.parse("DT'2026-05-06T00:00:00Z'");

    expect(value).toBeInstanceOf(Date);
    expect(cbor.stringify({ value })).toBe(
      '{\n  "value": DT\'2026-05-06T00:00:00Z\'\n}'
    );
  });

  test('dates parse with dt_as_Date', () => {
    const value = CBOR.parse("DT'2026-05-06T00:00:00Z'", {
      extensions: [CBOR.dt_as_Date],
    });

    expect(value).toBeInstanceOf(Date);
  });

  test('dates stringify with dt_as_Date', () => {
    const text = CBOR.stringify(new Date('2026-05-06T00:00:00Z'), {
      extensions: [CBOR.dt_as_Date],
    });

    expect(text).toBe("DT'2026-05-06T00:00:00Z'");
  });

  test('itemOptions overrides options for one node and its descendants', () => {
    const item = CBOR.fromCDN(
      `{"date1": DT'2026-08-23T00:00:00Z', "date2": DT'2026-08-23T00:00:00Z'}`
    );

    const value = item.toJS({
      stripTags: true,
      itemOptions: (_node, ctx) =>
        ctx.path.length === 1 && ctx.path[0] === 'date1'
          ? { extensions: [CBOR.dt_as_Date] }
          : undefined,
    }) as { date1: unknown; date2: unknown };

    expect(value.date1).toBeInstanceOf(Date);
    expect(value.date2).toBe(1787443200);
  });

  test('ctx.options builds on the currently effective options', () => {
    const noop: CborExtension = { toJS: () => undefined };
    const item = CBOR.fromCDN("DT'2026-08-23T00:00:00Z'");

    const value = item.toJS({
      extensions: [noop],
      itemOptions: (_node, ctx) => ({
        extensions: [...(ctx.options.extensions ?? []), CBOR.dt_as_Date],
      }),
    });

    expect(value).toBeInstanceOf(Date);
  });

  test('toCDN() itemOptions formats one part of a document differently', () => {
    const item = CBOR.fromCDN('{"raw": 255, "count": 255}');

    const text = item.toCDN({
      itemOptions: (_node, ctx) =>
        ctx.path.length === 1 && ctx.path[0] === 'raw'
          ? { intFormat: 'hex' }
          : undefined,
    });

    expect(text).toBe('{"raw":0xff,"count":255}');
  });

  test('Tag.set() values stringify as CBOR tags', () => {
    const tagged = CBOR.Tag.set('hello', 42n);
    const text = CBOR.stringify(tagged);

    expect(text).toBe('42("hello")');
  });

  test('parsed CBOR tags can be inspected with Tag', () => {
    const value = CBOR.parse('42("hello")');

    expect(CBOR.Tag.get(value)).toBe(42n);
    expect(CBOR.Tag.getValue(value)).toBe('hello');
  });

  test('stripTags removes parsed CBOR tag annotations', () => {
    const value = CBOR.parse('42("hello")', { stripTags: true });

    expect(value).toBe('hello');
    expect(CBOR.Tag.get(value)).toBeUndefined();
  });

  test('Simple values stringify', () => {
    const text = CBOR.stringify(new CBOR.Simple(16));

    expect(text).toBe('simple(16)');
  });

  test('parsed Simple values remain Simple instances', () => {
    const value = CBOR.parse('simple(16)');

    expect(value).toBeInstanceOf(CBOR.Simple);
    expect((value as InstanceType<typeof CBOR.Simple>).value).toBe(16);
  });

  test('maps with text keys become objects by default', () => {
    const value = CBOR.parse('{"a": 1, "b": 2}');

    expect(value).toEqual({ a: 1, b: 2 });
  });

  test("mapAs: 'entries' preserves duplicate keys", () => {
    const entries = CBOR.parse('{1: "one", 1: "uno"}', {
      mapAs: 'entries',
    });

    expect(entries).toBeInstanceOf(CBOR.MapEntries);
    expect(entries).toEqual([
      [1, 'one'],
      [1, 'uno'],
    ]);
  });

  test('MapEntries can be stringified', () => {
    const entries = new CBOR.MapEntries([1, 'one'], [1, 'uno']);

    expect(CBOR.stringify(entries)).toBe('{1:"one",1:"uno"}');
  });

  test('hex dumps can be produced', () => {
    const item = CBOR.fromCDN('[_ 1, [2, 3]]');
    const dump = item.toHexDump();

    expect(dump).toContain('9F        -- Start indefinite-length array');
  });

  test('hex dumps can be parsed', () => {
    const item = CBOR.fromHexDump(`
83        -- Array of length 3
   01     -- 1
   02     -- 2
   03     -- 3
`);

    expect(item.toCDN()).toBe('[1,2,3]');
  });
});

describe('README examples: CDDL', () => {
  test('compile a data model', () => {
    const schema = CDDL.compile(`
      person = { name: tstr, ? age: uint }
    `);

    expect(schema.root?.name).toBe('person');
  });

  test('strict: false collects semantic warnings', () => {
    const schema = CDDL.compile('a = missing-name', { strict: false });

    expect(schema.warnings?.[0]?.code).toBe('undefined-name');
    expect(schema.warnings?.[0]).toMatchObject({ start: 4, end: 16 });
  });

  test('format normalizes spacing and keeps literal spelling', () => {
    const text = CDDL.compile('a=0x10\nb   = { x :  tstr }').format();

    expect(text).toBe('a = 0x10\nb = {x: tstr}\n');
  });

  test('format supports indent and preserveComments', () => {
    const text = CDDL.compile(
      '; a person\nperson = {name: tstr, ? age: uint}'
    ).format({ indent: 2, preserveComments: true });

    expect(text).toBe(
      '; a person\nperson = {\n  name: tstr,\n  ? age: uint\n}\n'
    );
  });

  test('validate CDN text against a schema', () => {
    const schema = CDDL.compile(`
      person = { name: tstr, ? age: uint }
    `);

    expect(schema.validate('{"name": "kudo", "age": 42}').valid).toBe(true);
  });

  test('validation failures report the deepest mismatch', () => {
    const schema = CDDL.compile('person = { name: tstr, ? age: uint }');
    const result = schema.validate('{"name": "kudo", "age": "x"}');

    expect(result.valid).toBe(false);
    expect(result.errors[0]?.path).toBe('/age');
  });

  test('the rule option validates against a non-root rule', () => {
    const schema = CDDL.compile(`
      p1 = { name: tstr, ? addr: tstr }
      p2 = { name: tstr, ? age: uint }
    `);

    expect(
      schema.validate('{"name": "kudo", "age": 42}', { rule: 'p2' }).valid
    ).toBe(true);
  });

  test('cddl option on the CBOR facade throws on mismatch', () => {
    const value = CBOR.parse('{"name": "kudo"}', {
      cddl: 'person = { name: tstr, ? age: uint }',
    });

    expect(value).toEqual({ name: 'kudo' });
    expect(() =>
      CBOR.parse('{"name": 1}', {
        cddl: 'person = { name: tstr, ? age: uint }',
      })
    ).toThrow(CddlMismatchError);
  });

  test('cddl option on CBOR.validate collects mismatches per item', () => {
    const schema = CDDL.compile('person = { name: tstr, ? age: uint }');
    const result = CBOR.validate('{"name": "kudo"} {"name": 1}', {
      type: 'cdn',
      cddl: schema,
    });

    expect(result.valid).toBe(false);
    expect(result.cddlErrors?.[0]?.path).toBe('/name');
  });

  test('cddl option works as an instance default', () => {
    const cbor = new CBOR({ cddl: 'person = { name: tstr, ? age: uint }' });

    expect(cbor.parse('{"name": "kudo"}')).toEqual({ name: 'kudo' });
    expect(() => cbor.parse('{"name": 1}')).toThrow(CddlMismatchError);
  });
});
