/**
 * Options given as an instance of a class.
 *
 * A copy like `{ ...options, indent: 2 }` only has the own properties of
 * `options`, not the getters and methods that an instance inherits from its
 * class. So whoever copies options takes them from here first.
 */

import type { ValidateOptions as CddlValidateOptions } from '../cddl/validation/options';
import type { CddlFormatOptions } from '../cddl/writer';
import type {
  FromCBOROptions,
  FromCBORSeqOptions,
  FromCDNOptions,
  FromCDNSeqOptions,
  FromHexDumpOptions,
  FromJSOptions,
  ToCDNOptions,
  ToHexDumpOptions,
  ToJSNodeOptions,
  ToJSOptions,
  ValidateOptions,
} from '../types';

// ─── Names ────────────────────────────────────────────────────────────────────

/** `names`, if these are the options of `T`: no one missing, no other one. */
const namesOf =
  <T>() =>
  <N extends Record<keyof T, true>>(
    names: N & Record<Exclude<keyof N, keyof T>, never>
  ): readonly string[] =>
    Object.keys(names);

const READING = {
  builtinExtensions: true,
  cddl: true,
  cddlValidationOptions: true,
  extensions: true,
  maxDepth: true,
} as const;

const FROM_CBOR_SEQ = {
  ...READING,
  onWarning: true,
  silent: true,
  strict: true,
} as const;

const FROM_CDN_SEQ = {
  ...FROM_CBOR_SEQ,
  allowInvalidUtf8: true,
  comments: true,
  preserveAll: true,
  preserveComments: true,
  unresolvedExtension: true,
} as const;

const ONE_ITEM = { allowTrailing: true, offset: true } as const;

const TO_JS_NODE = {
  eRefKeys: true,
  extensions: true,
  implicitTags: true,
  integerAs: true,
  itemOptions: true,
  mapAs: true,
  stripTags: true,
  undefinedOmits: true,
} as const;

/**
 * The options that each operation has. Only their getters run, as another one
 * may have side effects, or throw if what it is for isn't set up.
 */
export const OPTION_NAMES = {
  fromCBOR: namesOf<FromCBOROptions>()({ ...FROM_CBOR_SEQ, ...ONE_ITEM }),
  fromCBORSeq: namesOf<FromCBORSeqOptions>()(FROM_CBOR_SEQ),
  fromCDN: namesOf<FromCDNOptions>()({ ...FROM_CDN_SEQ, ...ONE_ITEM }),
  fromCDNSeq: namesOf<FromCDNSeqOptions>()(FROM_CDN_SEQ),
  fromHexDump: namesOf<FromHexDumpOptions>()(FROM_CBOR_SEQ),
  fromJS: namesOf<FromJSOptions>()({
    ...READING,
    eRefKeys: true,
    encodeIntegerAs: true,
    implicitTags: true,
    replacer: true,
    uint8ArrayAs: true,
    undefinedOmits: true,
  }),
  toCDN: namesOf<ToCDNOptions>()({
    appPrefix: true,
    appStrings: true,
    bstrEncoding: true,
    commas: true,
    comments: true,
    encodingIndicators: true,
    floatFormat: true,
    indent: true,
    inlineLeafContainers: true,
    intFormat: true,
    itemOptions: true,
    modernConcat: true,
    modernStreamSyntax: true,
    preserveAll: true,
    preserveAppPrefix: true,
    preserveAppSequence: true,
    preserveBlankLines: true,
    preserveByteString: true,
    preserveComments: true,
    preserveConcatenation: true,
    preserveNumberFormat: true,
    preserveRawString: true,
    preserveTextString: true,
    splitCdn: true,
    splitNewline: true,
    sqstr: true,
    textStringFormat: true,
  }),
  toHexDump: namesOf<ToHexDumpOptions>()({ commentStyle: true, indent: true }),
  toJS: namesOf<ToJSOptions>()({ ...TO_JS_NODE, reviver: true }),
  /** What `itemOptions` can return for `toJS()`. */
  toJSNode: namesOf<ToJSNodeOptions>()(TO_JS_NODE),
  validate: namesOf<ValidateOptions>()({
    ...READING,
    type: true,
    unresolvedExtension: true,
  }),
  cddlValidate: namesOf<CddlValidateOptions>()({
    features: true,
    maxDepth: true,
    maxSteps: true,
    rule: true,
  }),
  cddlFormat: namesOf<CddlFormatOptions>()({
    indent: true,
    preserveComments: true,
  }),
};

// ─── Copying ──────────────────────────────────────────────────────────────────

/**
 * Functions that aren't methods of the options, so they stay as they are: some
 * are called with another `this`, as with `JSON`. The others are values, and
 * `bind()` would lose the properties of a function.
 */
const NOT_METHODS = new Set([
  'reviver',
  'replacer',
  'maxDepth',
  'cddlValidationOptions',
]);

/** Whether `proto` is the end of a prototype chain: also that of an iframe. */
function isObjectPrototype(proto: object): boolean {
  return (
    proto === Object.prototype ||
    (Object.getPrototypeOf(proto) === null &&
      Object.prototype.hasOwnProperty.call(proto, 'hasOwnProperty'))
  );
}

/**
 * `options` as a plain object, which can be copied. One that is plain already
 * is returned as it is.
 *
 * Of an instance of a class, it has the options called `names`, for which the
 * getters are read once, here, and all other own properties without a getter.
 * Methods keep the instance as their `this`.
 */
export function ownOptions<T extends object | undefined>(
  options: T,
  ...names: (readonly string[])[]
): T {
  if (typeof options !== 'object' || options === null) return options;
  const proto: object | null = Object.getPrototypeOf(options);
  if (proto === null || isObjectPrototype(proto)) return options;

  // Elsewhere, `maxSteps` isn't an option, but can be a method for extensions
  const hasMaxSteps = names.includes(OPTION_NAMES.cddlValidate);
  const isMethod = (key: PropertyKey) =>
    !NOT_METHODS.has(key as string) && !(hasMaxSteps && key === 'maxSteps');
  const own: Record<PropertyKey, unknown> = {};
  const add = (key: PropertyKey, value: unknown) => {
    own[key] =
      typeof value === 'function' && isMethod(key)
        ? value.bind(options)
        : value;
  };
  for (const key of Reflect.ownKeys(options)) {
    const property = Object.getOwnPropertyDescriptor(options, key);
    // Not `property.value`: a `Proxy` may have another one
    if (property?.enumerable && 'value' in property)
      add(key, Reflect.get(options, key));
  }
  // An option in several lists is read once, also if it is `undefined`
  const distinct = names.length === 1 ? names[0]! : new Set(names.flat());
  for (const name of distinct) {
    if (name in own) continue;
    const value: unknown = Reflect.get(options, name);
    // Like an option that isn't given, so it doesn't hide a default
    if (value !== undefined) add(name, value);
  }
  return own as T;
}

/** The options that both a replacer and the conversion after it need. */
export type ReplacerSettings = Pick<
  FromJSOptions,
  'extensions' | 'undefinedOmits' | 'builtinExtensions' | 'maxDepth'
>;

/**
 * Reads them once, for both. The lists are copies: if the replacer changed one,
 * the conversion would lack the extension that a value was left to.
 */
export function replacerSettings(options: FromJSOptions): ReplacerSettings {
  const copyOf = <T>(list: T): T =>
    Array.isArray(list) ? ([...(list as unknown[])] as T) : list;
  return {
    extensions: copyOf(options.extensions),
    undefinedOmits: options.undefinedOmits,
    builtinExtensions: copyOf(options.builtinExtensions),
    maxDepth: options.maxDepth,
  };
}

/**
 * The options for the conversion after the replacer, with `settings` as they
 * were for it. A mere `{ ...options }` would lack those which aren't
 * enumerable, or which only the `get()` of a `Proxy` knows. They aren't
 * enumerable here either, and only read when they are needed, as it is without
 * a replacer.
 */
export function withoutReplacer<T extends FromJSOptions>(
  options: T,
  settings: ReplacerSettings
): Omit<T, 'replacer'> {
  const rest = {};
  const define = (name: PropertyKey, property: PropertyDescriptor) =>
    Object.defineProperty(rest, name, { configurable: true, ...property });
  for (const key of Reflect.ownKeys(options)) {
    if (key === 'replacer') continue;
    if (!Object.getOwnPropertyDescriptor(options, key)?.enumerable) continue;
    const from = hasOwn(settings, key) ? settings : options;
    const value: unknown = Reflect.get(from, key);
    define(key, { value, writable: true, enumerable: true });
  }
  for (const name of OPTION_NAMES.fromJS) {
    if (name === 'replacer' || hasOwn(rest, name)) continue;
    const isShared = hasOwn(settings, name);
    const read = () =>
      Reflect.get(isShared ? settings : options, name) as unknown;
    // Not given: an extension can check that. Only a `Proxy` can still know it
    if (!(name in options) && read() === undefined) continue;
    if (isShared) define(name, { value: read(), writable: true });
    else
      define(name, {
        get: read,
        // An extension may change the options that it gets, or an object that
        // inherits from them
        set(this: object, value: unknown) {
          Object.defineProperty(this, name, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        },
      });
  }
  return rest as Omit<T, 'replacer'>;
}

function hasOwn(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** `options` with `defaults` for those that aren't given. */
export function withDefaults<D extends object, T extends object>(
  defaults: D | undefined,
  options: T | undefined,
  ...names: (readonly string[])[]
): (D & T) | T | undefined {
  const own = ownOptions(options, ...names);
  if (!defaults) return own;
  const ownDefaults = ownOptions(defaults, ...names);
  // The defaults are copied first: this is the order in which getters run
  const base = { ...ownDefaults };
  const given = { ...own };
  const merged = { ...base, ...given } as Record<string, unknown>;
  // Whether and how items are validated must not get lost without notice. So
  // these are also taken if they aren't enumerable, or if only the `get` trap
  // of a `Proxy` knows them, but not read if they have no effect.
  const addHidden = (name: string) => {
    if (name in given) return;
    let value = hidden(own, name);
    if (value === undefined && !(name in merged))
      value = hidden(ownDefaults, name);
    if (value !== undefined) merged[name] = value;
  };
  if (names.some((list) => list.includes('cddl'))) {
    addHidden('cddl');
    if (merged.cddl) addHidden('cddlValidationOptions');
  }
  return merged as D & T;
}

/** The option `name`, which a copy of `options` doesn't have. */
function hidden(options: object | undefined, name: string): unknown {
  return (options as Record<string, unknown> | undefined)?.[name];
}
