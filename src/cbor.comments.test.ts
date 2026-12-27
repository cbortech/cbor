import { describe, expect, it, vi } from 'vitest';
import { CBOR } from './index';
import type { FromCDNOptions, ToCDNOptions } from './types';
import { b1, t1 } from './extensions/concat';
import { cri } from './extensions/cri';
import { dt } from './extensions/dt';
import { ilbs } from './extensions/ilstrings';
import { ip } from './extensions/ip';
import { same } from './extensions/same';
import type { CborAppSeqResult } from './ast/CborAppSeqResult';
import type { CborArray, CborByteString, CborItem, CborTag } from './ast';

const parseOptions: FromCDNOptions = {
  preserveComments: true,
  extensions: [dt, ip, cri, b1, t1, ilbs],
  unresolvedExtension: 'cpa999',
  strict: false,
  silent: true,
};

/** Format, and check that the result is stable and has the same data. */
function format(text: string, options?: ToCDNOptions): string {
  const toOptions: ToCDNOptions = {
    indent: 2,
    preserveComments: true,
    ...options,
  };
  const node = CBOR.fromCDN(text, parseOptions);
  const out = node.toCDN(toOptions);
  const again = CBOR.fromCDN(out, parseOptions);
  expect(again.toCDN(toOptions)).toBe(out);
  expect(again.toCBOR()).toEqual(node.toCBOR());
  return out;
}

function lines(...parts: string[]): string {
  return parts.join('\n');
}

describe('comments stay in the brackets they were written in', () => {
  it.each([
    [
      'an empty array after an item on the same line',
      '[1, [ /* c */ ]]',
      lines('[', '  1,', '  [', '    /* c */', '  ]', ']'),
    ],
    [
      'an empty map after an item on the same line',
      '[1, { /* c */ }]',
      lines('[', '  1,', '  {', '    /* c */', '  }', ']'),
    ],
    [
      'an empty map as a map value',
      '{"a": { # c\n}}',
      lines('{', '  "a": {', '    # c', '  }', '}'),
    ],
    [
      'an empty embedded sequence',
      '[1, << /* c */ >>]',
      lines('[', '  1,', '  <<', '    /* c */', '  >>', ']'),
    ],
  ])('%s', (_name, text, expected) => {
    expect(format(text)).toBe(expected);
  });
});

describe('comments inside a tag that has a shorter notation', () => {
  it.each([
    ['epoch time', '1( /* c */ 5)'],
    ['IP address', "52( /* c */ h'01020304')"],
    ['IP address', "52(h'01020304' // c\n)"],
    ['IP prefix', "52([24, /* c */ h'c00002'])"],
    ['CRI', "99([-1, /* c */ h'01020304'])"],
    ['bignum', "2( /* c */ h'010000000000000000')"],
    ['bignum', "3(h'010000000000000000' # c\n)"],
  ])('%s: %s', (_name, text) => {
    const out = format(text);
    expect(out).toMatch(/\bc\b/);
    expect(out).toMatch(/^\d+\(/);
  });

  it('uses the shorter notation when there is no comment', () => {
    expect(format("52( h'01020304' )")).toBe("IP'1.2.3.4'");
    expect(format("2( h'010000000000000000' )")).toBe('18446744073709551616');
  });

  it('uses the shorter notation when comments are not written', () => {
    const node = CBOR.fromCDN("52( /* c */ h'01020304')", parseOptions);
    expect(node.toCDN({ indent: 2 })).toBe("IP'1.2.3.4'");
    expect(node.toCDN({ preserveComments: true })).toBe("IP'1.2.3.4'");
  });

  it.each(["ip<<'1.2.3.4' /* c */>>", "DT<< # c\n'2020-01-01T00:00:00Z'>>"])(
    'keeps the app-sequence %s',
    (text) => {
      expect(format(text)).toBe(text);
    }
  );

  it('keeps an app-sequence nested in a tag that is no CRI', () => {
    expect(format("99([ilbs<< // c\nh'01', h'02'>>])")).toContain(
      "ilbs<< // c\nh'01', h'02'>>"
    );
  });

  it('keeps comments in an unknown app-sequence', () => {
    expect(format('zz<<1, # c\n2>>')).toBe(
      lines('zz<<', '  1, # c', '  2', '>>')
    );
  });

  it('keeps comments in 888(...)', () => {
    expect(format('888(null /* c */)')).toContain('/* c */');
    expect(format('888( /* c */ null)')).toContain('/* c */');
    expect(format('888(["a", /* c */ ...])')).toContain('/* c */');
  });
});

describe('comments between concatenated parts', () => {
  it.each([
    '"a" + # c\n"b"',
    '"a" /* c */ + "b"',
    "h'01' + # c\nh'02'",
    "h'01' /* c */ + h'02'",
    '"a" + # c\n... + "b"',
    "h'01' + # c\n... + h'02'",
  ])('are kept without preserveConcatenation: %s', (text) => {
    const out = format(text);
    expect(out).toMatch(/(#|\/\*) c\b/);
    expect(out).toContain('+');
  });

  it('still joins the parts if there is no comment', () => {
    expect(format('"a" + "b" # c')).toBe('"ab" # c');
    expect(format("h'01' + h'02'")).toBe("h'0102'");
  });
});

describe('comments between a map key and its value', () => {
  it('come after the entry if possible', () => {
    expect(format('{"a" /* x */ : /* y */ 1, "b": 2}')).toBe(
      lines('{', '  "a": 1, /* x */ /* y */', '  "b": 2', '}')
    );
  });

  it('go above the entry if a line comment would swallow the next one', () => {
    expect(format('{"a": # x\n1, /* y */\n"b": 2}')).toBe(
      lines('{', '  # x', '  "a": 1, /* y */', '  "b": 2', '}')
    );
  });
});

describe('comments after the last item', () => {
  it('belong to the item in fromCDN()', () => {
    expect(format('1 # a\n# b\n\n/* c */ // d\n')).toBe(
      lines('1 # a', '# b', '/* c */', '// d')
    );
    expect(format('[1]\n# end')).toBe(lines('[', '  1', ']', '# end'));
  });

  it('belong to the last item in fromCDNSeq()', () => {
    const items = [...CBOR.fromCDNSeq('1 # a\n# b\n2\n# c\n# d', parseOptions)];
    const options: ToCDNOptions = { indent: 2, preserveComments: true };
    expect(items.map((item) => item.toCDN(options))).toEqual([
      '1 # a',
      lines('# b', '2', '# c', '# d'),
    ]);
  });

  it('are told apart from comments on the same line', () => {
    const { comments } = CBOR.fromCDN('1 # a\n# b', parseOptions);
    expect(comments?.trailing?.map((c) => [c.text, c.sameLine])).toEqual([
      ['# a', undefined],
      ['# b', false],
    ]);
  });

  it('are left to the next item if there is one', () => {
    const first = (text: string) =>
      CBOR.fromCDN(text, { ...parseOptions, allowTrailing: true });
    const texts = (text: string) =>
      first(text).comments?.trailing?.map((c) => c.text);
    expect(texts('1 # a\n# b\n2')).toEqual(['# a']);
    expect(texts('1 # a\n# b\n')).toEqual(['# a', '# b']);
  });

  it('are kept with the comments of an elision', () => {
    const out = format('"a" + ... # x\n# y');
    expect(out).toMatch(/# x\n# y$/);
  });
});

describe('comments that the notation has no place for', () => {
  it.each([
    ['[1, "a" /* c */ _1]', '"a"_1 /* c */'],
    ["[1, h'01' /* c */ _1]", "h'01'_1 /* c */"],
    ['[1, <<1>> /* c */ _1]', '<<1>>_1 /* c */'],
    ['[1, 5 /* c */ _1]', '5_1 /* c */'],
    ["[1, IP'1.2.3.4' /* c */ _1]", "IP'1.2.3.4'_1 /* c */"],
    ["[1, ip<<'1.2.3.4'>> /* c */ _1]", "ip'1.2.3.4'_1 /* c */"],
  ])('go after the encoding indicator: %s', (text, expected) => {
    expect(format(text)).toBe(lines('[', '  1,', `  ${expected}`, ']'));
  });

  it('go after the encoding indicator within a tag', () => {
    expect(format('1(1 /* c */ _1)')).toBe(lines('1(', '  1_1 /* c */', ')'));
  });

  it('are written once if the source of an app-sequence is kept', () => {
    expect(
      format("ip<<'1.2.3.4' /* a */>> /* b */ _1", { preserveAll: true })
    ).toBe("ip<<'1.2.3.4' /* a */>>_1 /* b */");
  });

  it.each<[string, ToCDNOptions, string]>([
    [
      "b1<<h'01', /* c */ h'02'>>",
      { encodingIndicators: 'always' },
      "h'0102'_i /* c */",
    ],
    ['same<<1, /* c */ 1>>', { encodingIndicators: 'never' }, '1 /* c */'],
    ['same<<1, /* c */ 1>>', { appPrefix: false }, '1 /* c */'],
    ["ip<<'1.2.3.4' /* c */>>", { appPrefix: false }, "h'01020304' /* c */"],
    ["float<</* c */ h'3e00'>>", { floatFormat: 'decimal' }, '1.5 /* c */'],
    ["(_ 'a', /* c */ 'b')", { encodingIndicators: 'never' }, "'ab' /* c */"],
  ])(
    'follow a value whose notation is not kept: %s, %j',
    (text, options, expected) => {
      const parse = {
        ...parseOptions,
        extensions: [...parseOptions.extensions!, same],
      };
      const toOptions = { indent: 2, preserveComments: true, ...options };
      expect(CBOR.fromCDN(text, parse).toCDN(toOptions)).toBe(expected);
      // Also where another node has to make place for them
      expect(
        CBOR.fromCDN(`[1, 1000(${text})]`, parse).toCDN(toOptions)
      ).toContain(
        lines('1000(', `    ${expected}`, '  )').replace(
          '1000(',
          options.encodingIndicators === 'always' ? '1000_1(' : '1000('
        )
      );
    }
  );

  it.each(["ip<<'1.2.3.4' /* c */>>", "IP<<'1.2.3.4' /* c */>>"])(
    'keep %s even if its content is to be rewritten',
    (text) => {
      expect(
        format(text, { preserveAppPrefix: true, preserveByteString: false })
      ).toBe(text);
    }
  );

  it.each([
    "dt<< /* c */ '2020-01-01T00:00:00Z'>>",
    "float<< /* c */ h'3e00'>>",
  ])('stay in the tag around %s', (text) => {
    expect(format(`[1, 1(${text})]`)).toMatch(
      /^\[\n {2}1,\n {2}1\(\n {4}[\d.]+ \/\* c \*\/\n {2}\)\n\]$/
    );
  });

  it('follow an app-sequence that an itemOptions callback changed', () => {
    const node = CBOR.fromCDN("[b1<<h'01', /* c */ h'02'>>]", parseOptions);
    const write = (options: ToCDNOptions | undefined) =>
      node.toCDN({
        indent: 2,
        preserveComments: true,
        itemOptions: (item) => (item === node ? undefined : options),
      });
    expect(write(undefined)).toBe(
      lines('[', "  b1<<h'01', /* c */ h'02'>>", ']')
    );
    expect(write({ bstrEncoding: 'base64', sqstr: 'none' })).toBe(
      lines('[', "  b64'AQI' /* c */", ']')
    );
  });

  it('are kept if the value was changed', () => {
    const node = CBOR.fromCDN(
      "[ip<<'1.2.3.4' /* a */>>, IP<<'1.2.3.4' /* b */>>, b1<<h'01', /* c */ h'02'>>]",
      parseOptions
    ) as CborArray;
    (node.items[0] as CborByteString).value[0] = 9;
    ((node.items[1] as CborTag).content as CborByteString).value[0] = 9;
    ((node.items[2] as CborAppSeqResult).inner as CborByteString).value[0] = 9;
    const out = node.toCDN({ indent: 2, preserveComments: true });
    for (const c of ['a', 'b', 'c']) expect(out).toContain(`/* ${c} */`);
    expect(CBOR.fromCDN(out, parseOptions).toCBOR()).toEqual(node.toCBOR());
  });

  it('get lines of their own after a line comment', () => {
    expect(format('1(5 # a\n/* b */ /* c */ _1)')).toBe(
      lines('1(', '  5_1 # a', '  /* b */', '  /* c */', ')')
    );
  });
});

describe('comments in simple(...)', () => {
  it.each([
    ['simple(/* c */ 99)', lines('simple(', '  /* c */ 99', ')')],
    ['simple(99 # c\n)', lines('simple(', '  99 # c', ')')],
    [
      'simple(# a\n/* b */ 20 /* c */)',
      lines('simple(', '  # a', '  /* b */ 20 /* c */', ')'),
    ],
  ])('%s', (text, expected) => {
    expect(format(text)).toBe(expected);
  });

  it('keep the spelling of the number if asked to', () => {
    expect(format('simple(0x63 /* c */)', { preserveNumberFormat: true })).toBe(
      lines('simple(', '  0x63 /* c */', ')')
    );
  });
});

describe('comments at the end of an elision', () => {
  it('stay in 888([...])', () => {
    expect(format("888([h'01', ... /* c */]) # d")).toBe(
      lines('888([', "  h'01',", '  ... /* c */', ']) # d')
    );
  });

  it('follow a `+` chain', () => {
    expect(format("h'01' + ... /* c */ # d")).toBe("h'01...' /* c */ # d");
  });
});

describe('many comments in an app-sequence', () => {
  const count = 1000;
  const text = `ip<<${'/* c */ '.repeat(count)}'1.2.3.4'>>`;

  /** The length of all strings that are cut out while writing `node`. */
  function slicedLength(node: CborItem, options: ToCDNOptions): number {
    let total = 0;
    const slice = vi
      .spyOn(String.prototype, 'slice')
      .mockImplementation(function (this: string, start?, end?) {
        const result = this.substring(
          Math.max(0, start! < 0 ? this.length + start! : (start ?? 0)),
          end === undefined ? this.length : end < 0 ? this.length + end : end
        );
        total += result.length;
        return result;
      });
    try {
      node.toCDN(options);
    } finally {
      slice.mockRestore();
    }
    return total;
  }

  it.each<ToCDNOptions>([
    { preserveComments: true },
    { comments: 'cdn-style' },
    { preserveAppPrefix: true, comments: 'strip' },
  ])('are not copied again for each comment: %j', (options) => {
    const node = CBOR.fromCDN(text, parseOptions);
    expect(slicedLength(node, { indent: 2, ...options })).toBeLessThan(
      20 * text.length
    );
  });

  it('are converted, or removed, all of them', () => {
    const node = CBOR.fromCDN(
      "ip<</* a */ /* b */'1.2.3.4'// c\n>>",
      parseOptions
    );
    expect(node.toCDN({ indent: 2, comments: 'cdn-style' })).toBe(
      "ip<</ a / / b /'1.2.3.4'# c\n>>"
    );
    expect(
      node.toCDN({ indent: 2, preserveAppPrefix: true, comments: 'strip' })
    ).toBe("ip<< '1.2.3.4'\n>>");
  });
});

describe('comments within a value that its parent shows in another way', () => {
  const all: FromCDNOptions = { ...parseOptions, extensions: [same] };

  it.each([
    ['(_ "a" + /* c */ "b")', '"ab" /* c */'],
    ["(_ h'01' + /* c */ h'02')", "h'0102' /* c */"],
    ["(_ ip<<'1.2.3.4' /* c */>>)", "h'01020304' /* c */"],
    [
      "(_ /* a */ 'a' /* b */, /* c */ 'b' + /* d */ 'c' /* e */)",
      "'abc' /* a */ /* b */ /* c */ /* d */ /* e */",
    ],
  ])('follow the joined chunks: %s', (text, expected) => {
    const node = CBOR.fromCDN(text, parseOptions);
    expect(
      node.toCDN({
        indent: 2,
        preserveComments: true,
        encodingIndicators: 'never',
      })
    ).toBe(expected);
  });

  it.each<ToCDNOptions>([
    {},
    { preserveAll: true },
    { modernConcat: true },
    { preserveConcatenation: true },
  ])('keep the notation of an elided part: %j', (options) => {
    expect(format("... + ip<<'1.2.3.4' /* c */>>", options)).toBe(
      lines('888([', '  ...,', "  ip<<'1.2.3.4' /* c */>>", '])')
    );
  });

  it('are written once if an extension results in one of its items', () => {
    const write = (text: string, options?: ToCDNOptions) =>
      CBOR.fromCDN(text, all).toCDN({
        indent: 2,
        preserveComments: true,
        ...options,
      });
    const always: ToCDNOptions = { encodingIndicators: 'always' };
    expect(write("same<<ip<<'1.2.3.4' /* c */>>>>", always)).toBe(
      "ip<<'1.2.3.4' /* c */>>_i"
    );
    expect(
      write("same<<ip<<'1.2.3.4' /* a */>>, /* b */ h'01020304'>>", always)
    ).toBe("ip<<'1.2.3.4' /* a */>>_i /* b */");
    expect(write("same<</* a */ float'3e00', /* b */ 1.5>>")).toBe(
      "/* a */ float'3e00' /* b */"
    );
    expect(write("same<<float<<h'3e00' /* a */>>, /* b */ float'3e00'>>")).toBe(
      "float<<h'3e00' /* a */>> /* b */"
    );
    expect(write('same<<[1, /* a */ 2] /* b */>>', always)).toBe(
      lines('[_i ', '  1_i, /* a */', '  2_i', '] /* b */')
    );
  });

  it('are kept by an extension that returns an item as it is', () => {
    const pick = {
      appStringPrefixes: ['pick'],
      parseAppSequence: (_prefix: string, items: CborItem[]) => items[0]!,
    };
    const options = { ...parseOptions, extensions: [pick, dt, same] };
    const toOptions = {
      indent: 2,
      preserveComments: true,
      preserveAppPrefix: true,
    };
    const write = (text: string) =>
      CBOR.fromCDN(text, options).toCDN(toOptions);
    expect(write('pick<</* a */ 1(5 /* b */), /* c */ 2>>')).toBe(
      '/* a */ 1(5 /* b */) /* c */'
    );
    expect(write('pick<</* a */ same<<1 /* b */>> /* c */, 2>>')).toBe(
      '/* a */ same<<1 /* b */>> /* c */'
    );
  });
});

describe('the output for a node', () => {
  it.each([
    "... + b1<<h'01', /* c */ h'02'>>",
    "[1, b1<<h'01', /* c */ h'02'>>]",
    "1000(b1<<h'01' /* c */, h'02'>>)",
    "zz<<b1<<h'01' /* c */, h'02'>>, 2>>",
    "{1: b1<<h'01', # c\n h'02'>>}",
  ])('does not depend on what was written before: %s', (text) => {
    const base: ToCDNOptions = { indent: 2, preserveComments: true };
    const variants: ToCDNOptions[] = [
      base,
      { ...base, encodingIndicators: 'always' },
      { ...base, inlineLeafContainers: true },
      {
        ...base,
        inlineLeafContainers: true,
        encodingIndicators: 'always',
      },
      { ...base, itemOptions: () => undefined },
      { ...base, itemOptions: () => ({ encodingIndicators: 'always' }) },
    ];
    const fresh = variants.map((options) =>
      CBOR.fromCDN(text, parseOptions).toCDN(options)
    );
    const node = CBOR.fromCDN(text, parseOptions);
    for (const order of [
      [0, 0, 1, 1, 0, 2, 3, 2],
      [5, 4, 5, 3, 0, 4, 1, 2],
    ])
      for (const i of order) expect(node.toCDN(variants[i])).toBe(fresh[i]);
    for (const out of fresh)
      expect(out.match(/\/\* c \*\/|# c/g)).toHaveLength(1);
  });

  it('is not changed by an itemOptions callback without an effect', () => {
    const text = "... + b1<<h'01', /* c */ h'02'>>";
    expect(format(text)).toBe(text);
    expect(format(text, { itemOptions: () => undefined })).toBe(text);
  });
});

it('chunks are not written as t1<<...>> within (_ ...)', () => {
  expect(format('(_ "a" + /* c */ "b", "c")', { modernConcat: true })).toBe(
    lines('(_ ', '  "a" +', '    /* c */', '    "b",', '  "c"', ')')
  );
});

it('nested app-sequences with comments are rendered once each', () => {
  const depth = 40;
  let calls = 0;
  const text =
    '... + same<<['.repeat(depth) + '1' + '] /* c */>>'.repeat(depth);
  const node = CBOR.fromCDN(text, { ...parseOptions, extensions: [same] });
  const out = node.toCDN({
    indent: 2,
    preserveComments: true,
    itemOptions: () => {
      calls++;
      return { encodingIndicators: 'never' };
    },
  });
  expect(out.match(/\/\* c \*\//g)).toHaveLength(depth);
  expect(calls).toBeLessThan(20 * depth);
});

describe('comments in an unknown app-sequence', () => {
  const options: FromCDNOptions = { ...parseOptions, extensions: [same] };
  const withoutPrefixInside: ToCDNOptions = {
    itemOptions: (_, ctx) => (ctx.parent ? { appPrefix: false } : undefined),
  };
  const write = (text: string, toOptions?: ToCDNOptions) =>
    CBOR.fromCDN(text, options).toCDN({
      indent: 2,
      preserveComments: true,
      ...toOptions,
    });

  it('keep a single text string one, also with modernConcat', () => {
    expect(format('zz<<"a" + /* c */ "b">>', { modernConcat: true })).toBe(
      lines('zz<<', '  "a" +', '    /* c */', '    "b"', '>>')
    );
  });

  it.each([
    [
      "zz<<... + b1<<h'01', /* c */ h'02'>>>>",
      lines('zz<<', "  ... + h'0102' /* c */", '>>'),
    ],
    [
      "zz<<same<<ip<<'1.2.3.4' /* c */>>>>>>",
      lines('zz<<', "  h'01020304' /* c */", '>>'),
    ],
    [
      "zz<<[1], same<<ip<<'1.2.3.4' /* c */>>>>>>",
      lines('zz<<', '  [', '    1', '  ],', "  h'01020304' /* c */", '>>'),
    ],
  ])('are kept if an itemOptions callback changes: %s', (text, expected) => {
    expect(write(text, withoutPrefixInside)).toBe(expected);
    // Without an effect, nothing changes
    expect(write(text, { itemOptions: () => undefined })).toBe(write(text));
  });

  it('are kept within a tag, too', () => {
    expect(
      write("1000(same<<ip<<'1.2.3.4' /* c */>>>>)", withoutPrefixInside)
    ).toBe(lines('1000(', "  h'01020304' /* c */", ')'));
  });
});

describe('an unknown app-sequence keeps its value', () => {
  it.each<[string, ToCDNOptions]>([
    ['zz<<t1<<"a", "b">>>>', { encodingIndicators: 'always' }],
    ['zz<<t1<<"a",\n "b">>>>', {}],
    ['zz<<t1<<"a",\n "b">>>>', { indent: 2, appPrefix: false }],
    ['zz<<"a"_1>>', {}],
    ['zz<<"a"_1>>', { encodingIndicators: 'always' }],
    ['zz<<"a" + "b">>', { indent: 2, modernConcat: true }],
    ['zz<<""_>>', {}],
    ['zz<<"a" + ...>>', {}],
  ])('%s with %j', (text, options) => {
    const node = CBOR.fromCDN(text, parseOptions);
    const again = CBOR.fromCDN(node.toCDN(options), parseOptions);
    expect(again.toCBOR()).toEqual(node.toCBOR());
  });

  it.each([
    ['zz<<(_ "a", "b")>>', '999(["zz",["ab"]])'],
    ['zz<<ilts<<"a", "b">>>>', '999(["zz",["ab"]])'],
    ['zz<<""_>>', '999(["zz",[""]])'],
    // Not a single text string
    ["zz<<(_ 'a', 'b')>>", "zz<<'ab'>>"],
    ['zz<<(_ "a", "b"), 1>>', 'zz<<"ab", 1>>'],
    ['zz<<"a" + ...>>', 'zz<<"a" + ...>>'],
  ])('%s without encoding indicators', (text, expected) => {
    const options: ToCDNOptions = { encodingIndicators: 'never' };
    expect(CBOR.format(text, options)).toBe(expected);
    expect(CBOR.format(expected, options)).toBe(expected);
  });

  it('keeps the comments if it has to be written as a tag', () => {
    expect(
      CBOR.format('zz<<(_ "a", /* c */ "b")>>', {
        indent: 2,
        preserveComments: true,
        encodingIndicators: 'never',
      })
    ).toBe(lines('999([', '  "zz",', '  [', '    "ab" /* c */', '  ]', '])'));
  });

  it("uses prefix'...' where possible", () => {
    expect(CBOR.format('zz<<"a">>')).toBe("zz'a'");
    expect(CBOR.format('zz<<"a"_1>>')).toBe('zz<<"a"_1>>');
    expect(CBOR.format('zz<<"a"_1>>', { encodingIndicators: 'never' })).toBe(
      "zz'a'"
    );
  });
});

describe("comments around h'xx...yy' in a chain", () => {
  it.each([
    [
      "h'01' + /* c */ h'02...04'",
      lines("h'01' +", '  /* c */', "  h'02...04'"),
    ],
    [
      "h'01...02' + /* c */ h'03'",
      lines("h'01...02' +", '  /* c */', "  h'03'"),
    ],
    [
      "h'01...02' /* c */ + # d\nh'03...04'",
      lines("h'01...02' +", '  /* c */', '  # d', "  h'03...04'"),
    ],
    [
      "h'01...02' + h'03...' +\n# c\nh'...04' // d\n+ h'05'",
      lines(
        "h'01...02' +",
        "  h'03...' +",
        '  # c',
        "  h'...04' +",
        '  // d',
        "  h'05'"
      ),
    ],
    [
      "h'01' + ...\n/* c */ + h'02...03' + h'04' /* d */",
      lines(
        "h'01' +",
        '  ... +',
        '  /* c */',
        "  h'02...03' +",
        "  h'04' /* d */"
      ),
    ],
  ])('stay at their place: %s', (text, expected) => {
    expect(format(text)).toBe(expected);
    expect(format(text, { preserveAll: true })).toBe(expected);
    expect(
      format(text, { modernConcat: true }).match(/\/\* c \*\/|# c/g)
    ).toHaveLength(1);
  });

  it('are kept if a part was changed', () => {
    const node = CBOR.fromCDN("h'01' + /* c */ ... + h'02'", parseOptions);
    const { items } = (node as CborTag).content as CborArray;
    items[2] = CBOR.fromCDN("h'03'");
    expect(node.toCDN({ indent: 2, preserveComments: true })).toContain(
      '/* c */'
    );
  });
});

describe('a tag with an app-sequence that results in an array', () => {
  it.each([
    [
      "52(ip<<'192.0.2.0/24' /* c */>>)",
      "52_0(ip<<'192.0.2.0/24' /* c */>>_i)",
    ],
    ["52(ip<<'192.0.2.0/24'>>_1)", "52_0(ip<<'192.0.2.0/24'>>_1)"],
    ["99(cri<<'https://a/'>>)", "99_0(cri<<'https://a/'>>_i)"],
  ])(
    'gets the encoding indicators in the right place: %s',
    (text, expected) => {
      const options: ToCDNOptions = { indent: 2, preserveAll: true };
      const collapse = (cdn: string) => cdn.replace(/\n\s*/g, '');
      expect(
        collapse(
          CBOR.format(text, { ...options, encodingIndicators: 'always' })
        )
      ).toBe(expected);
      expect(
        collapse(CBOR.format(text, { ...options, encodingIndicators: 'never' }))
      ).toBe(text.replace(/_1/, ''));
      expect(CBOR.format(text, options)).toBe(text);
      expect(CBOR.fromCDN(expected).toCBOR()).toEqual(
        CBOR.fromCDN(text).toCBOR()
      );
    }
  );
});

it.each([
  ["52(ip<<'192.0.2.0/24'_1 /* c */>>_1)", "52(ip<<'192.0.2.0/24' /* c */>>)"],
  ["52(ip<<'192.0.2.1'_1, >>)", "52(ip<<'192.0.2.1', >>)"],
  ["52([24_0, ip<<'192.0.2.0'_0>>_0])", "52([24, ip<<'192.0.2.0'>>])"],
  ["99(cri<<'https://a/'_1 /* c */>>_1)", "99(cri<<'https://a/' /* c */>>)"],
  [
    "1(dt<<'2020-01-01T00:00:00Z'_1 /* c */>>_3)",
    "1(dt<<'2020-01-01T00:00:00Z' /* c */>>)",
  ],
])('all encoding indicators within a tag are removed: %s', (text, expected) => {
  const options: ToCDNOptions = { indent: 2, preserveAll: true };
  const never: ToCDNOptions = { ...options, encodingIndicators: 'never' };
  expect(CBOR.format(text, never)).toBe(expected);
  expect(CBOR.format(expected, never)).toBe(expected);
  // The one of the inner item stays otherwise
  expect(CBOR.format(text, options)).toBe(text);
  const always = CBOR.format(text, {
    ...options,
    encodingIndicators: 'always',
  });
  expect(always).toMatch(/'_[01]/);
  expect(CBOR.fromCDN(always).toCBOR()).toEqual(CBOR.fromCDN(text).toCBOR());
});
