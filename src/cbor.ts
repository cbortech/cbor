import type { CborItem } from './ast/CborItem';
import type {
  CBOROptions,
  CborExtension,
  DecodeWarning,
  FromCBOROptions,
  FromCBORSeqOptions,
  FromCDNOptions,
  FromCDNSeqOptions,
  FromHexDumpOptions,
  FromJSOptions,
  ParseWarning,
  ToCBOROptions,
  ToCDNOptions,
  ToHexDumpOptions,
  ToJSOptions,
  ValidateOptions,
  ValidateResult,
} from './types';
import { CBOR_OMIT } from './types';
import { decodeCBOR } from './cbor/decoder';
import { parseCDN, parseCDNSeq } from './cdn/parser';
import { CdnSyntaxError } from './cdn/errors';
import { CddlMismatchError } from './cddl/errors';
import { compile as compileCDDL, CddlSchema } from './cddl/schema';
import { validateItem } from './cddl/validator';
import {
  settledCopy,
  type TagTracing,
  type ItemValidateOptions,
  type ValidateOptions as CddlValidateOptions,
} from './cddl/validation/options';
import { inferImplicitTags, markImplicitTags } from './cddl/implicitTags';
import type { CddlValidationError, CddlValidationWarning } from './cddl/errors';
import { annotateERefKeys, createERefExtension } from './extensions/eref';
import { dt_as_Date as _dt_as_Date } from './extensions/dt';
import { fromJS as _fromJS, _applyReplacer, failTooDeep } from './js/fromJS';
import { withMethodCache, type MethodCache } from './utils/builtin-objects';
import { isTooDeep, maxDepthOf } from './ast/nesting';
import { MapEntries as _MapEntries } from './mapEntries';
import { Simple as _Simple } from './simple';
import { CBOR_TAG, Tag as _Tag } from './tag';
import { concatBytes } from './utils/bytes';
import { commentEnd, commentMarkerAt } from './utils/comments';
import {
  OPTION_NAMES,
  ownOptions,
  replacerSettings,
  withDefaults,
  withoutReplacer,
} from './utils/options';

/**
 * Cache for schemas compiled from CDDL source text passed as the `cddl`
 * option, so repeated per-call use of the same string does not recompile.
 * Bounded: the oldest entry is evicted once the cap is reached.
 */
const compiledCddlCache = new Map<string, CddlSchema>();
const COMPILED_CDDL_CACHE_MAX = 64;

/** What the `cddl` and `cddlValidationOptions` options ask for. */
interface ResolvedCddl {
  readonly schema: CddlSchema;
  readonly validateOptions: CddlValidateOptions;
}

/**
 * Resolve the `cddl` option to a compiled schema: pass compiled schemas
 * through, compile (and cache) CDDL source text. If there is a schema, the
 * options to validate with come with it, as they are now.
 *
 * To be called before any input is read: a mistake in the options isn't one of
 * the input, and is an error even if there is nothing to validate.
 */
function resolveCddl(
  options: Pick<FromCBOROptions, 'cddl' | 'cddlValidationOptions'> | undefined
): ResolvedCddl | undefined {
  const cddl = options?.cddl;
  const schema = typeof cddl === 'string' ? compiledCddl(cddl) : cddl;
  if (!schema) return undefined;
  return {
    schema,
    validateOptions: settledCopy(options?.cddlValidationOptions),
  };
}

function compiledCddl(cddl: string): CddlSchema {
  let schema = compiledCddlCache.get(cddl);
  if (!schema) {
    schema = compileCDDL(cddl);
    if (compiledCddlCache.size >= COMPILED_CDDL_CACHE_MAX) {
      compiledCddlCache.delete(compiledCddlCache.keys().next().value!);
    }
    compiledCddlCache.set(cddl, schema);
  }
  return schema;
}

/**
 * Validate an item against the resolved schema (if any) and throw
 * {@link CddlMismatchError} on mismatch. On success, also annotates any map
 * key the schema names via `e'...'` external-reference resolution (see
 * `extensions/eref.ts`'s `annotateERefKeys()`) so the item's own `toCDN()`
 * naturally emits `e'name'` notation and `toJS()` naturally uses `name` as
 * the plain-object key (both by default) — regardless of whether the
 * original CBOR/CDN/JS source spelled `e'...'` at all.
 */
function assertCddl(
  item: CborItem,
  cddl: ResolvedCddl | undefined,
  decodeOptions?: Pick<
    FromCBOROptions,
    'extensions' | 'builtinExtensions' | 'maxDepth'
  >
): CborItem {
  if (cddl) {
    const { schema } = cddl;
    const validateOptions = withItemDepth(cddl, decodeOptions);
    const tracing: TagTracing = { trail: [] };
    const result = validateItem(schema, item, validateOptions, tracing);
    if (!result.valid) {
      throw new CddlMismatchError(result.errors, result.warnings);
    }
    markImplicitTags(schema, item, validateOptions, tracing.trail);
    annotateERefKeys(
      item,
      schema,
      validateOptions,
      decodeOptions,
      tracing.passedOn
    );
  }
  return item;
}

/** `_fromJS()` with the checks for the schema, if there is one. */
function convertJS(
  value: unknown,
  options: FromJSOptions | undefined,
  cddl: ResolvedCddl | undefined,
  methodCache?: MethodCache
): CborItem {
  const internals = { methodCache };
  if (!cddl) return _fromJS(value, options, undefined, undefined, internals);
  const { schema, validateOptions } = cddl;
  const implicitTags = options?.implicitTags;
  // A converted JS value may leave out tags the schema implies (see
  // `cddl/implicitTags.ts`); add them before validating.
  const scope = { schema, rule: validateOptions.rule };
  // Those which the replacer got, if there is one
  let used = options;
  const complete: Parameters<typeof _fromJS>[3] = (item, makeTag, own) => {
    used = own;
    if (implicitTags === false) return item;
    const itemOptions = withItemDepth(cddl, own);
    item = inferImplicitTags(schema, item, itemOptions, makeTag);
    if (isTooDeep(item, maxDepthOf(own))) failTooDeep(own);
    return item;
  };
  const item = _fromJS(value, options, scope, complete, internals);
  return assertCddl(item, cddl, used);
}

/** What the validator needs besides `cddlValidationOptions`. */
function withItemDepth(
  cddl: ResolvedCddl,
  readOptions: { maxDepth?: number } | undefined
): ItemValidateOptions {
  return { ...cddl.validateOptions, maxItemDepth: readOptions?.maxDepth };
}

/**
 * Register the `e'...'` external-reference app-extension (see
 * `extensions/eref.ts`) ahead of any user-supplied `extensions`, so a user
 * override for the same `'e'` prefix still wins — matching the priority
 * order `resolveBuiltinExtensions()` gives the bundled set. A no-op without
 * a resolved schema.
 */
function withERefExtension<T extends { extensions?: CborExtension[] }>(
  options: T | undefined,
  schema: CddlSchema | undefined
): T | undefined {
  if (!schema) return options;
  return {
    ...options,
    extensions: [createERefExtension(schema), ...(options?.extensions ?? [])],
  } as T;
}

/**
 * Main facade class.
 *
 * Provides factory methods for constructing AST nodes from the three
 * supported input formats, and shortcut methods that mirror the
 * `JSON.parse` / `JSON.stringify` API.
 *
 * @example
 * // CBOR binary → AST → CBOR binary
 * const ast = CBOR.fromCBOR(bytes);
 * const reencoded = ast.toCBOR();
 *
 * @example
 * // JS value → CBOR binary (shortcut)
 * const bytes = CBOR.encode({ hello: 'world' });
 *
 * @example
 * // CBOR binary → JS value (shortcut)
 * const value = CBOR.decode(bytes);
 */
export class CBOR {
  /**
   * Sentinel returned from a replacer or reviver to omit the key/element from
   * the output.  Use this instead of `undefined` when `undefinedOmits` is
   * `false` (the default) and you need to drop a specific entry.
   */
  static readonly OMIT: typeof CBOR_OMIT = CBOR_OMIT;

  /** Unique symbol used to attach a CBOR tag number to a JS value. */
  static readonly TAG: typeof CBOR_TAG = CBOR_TAG;

  /** Namespace for CBOR tag annotation utilities. */
  static readonly Tag: typeof _Tag = _Tag;

  /** Wrapper for CBOR simple values other than false/true/null/undefined. */
  static readonly Simple: typeof _Simple = _Simple;

  /** Array subclass used to preserve CBOR map entries, including duplicates. */
  static readonly MapEntries: typeof _MapEntries = _MapEntries;

  /** Extension that maps CDN dt/DT values to JavaScript Date objects. */
  static readonly dt_as_Date: typeof _dt_as_Date = _dt_as_Date;

  // ─── Instance API ───────────────────────────────────────────────────────────

  readonly #defaults: CBOROptions;

  /**
   * Create a reusable instance with default options applied to every method call.
   * Per-call options always override these defaults.
   *
   * @example
   * const cbor = new CBOR({ extensions: [CBOR.dt_as_Date] });
   * const obj  = cbor.parse('{ "dt": DT\'2024-01-01T00:00:00Z\' }');
   * const text = cbor.stringify(obj);
   */
  constructor(defaults?: CBOROptions) {
    this.#defaults = defaults ?? {};
  }

  /** The options for a call; `names` are those that the called method has. */
  #merge<T extends object>(
    perCall: T | undefined,
    ...names: (readonly string[])[]
  ): CBOROptions & T {
    return withDefaults(this.#defaults, perCall, ...names) as CBOROptions & T;
  }

  fromCBOR(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions
  ): CborItem {
    const node = CBOR.fromCBOR(
      input,
      this.#merge(options, OPTION_NAMES.fromCBOR)
    );
    node._defaults = this.#defaults;
    return node;
  }

  fromCDN(text: string, options?: FromCDNOptions): CborItem {
    const node = CBOR.fromCDN(text, this.#merge(options, OPTION_NAMES.fromCDN));
    node._defaults = this.#defaults;
    return node;
  }

  /** @deprecated Use `fromCDN()` instead. */
  fromEDN(text: string, options?: FromCDNOptions): CborItem {
    return this.fromCDN(text, options);
  }

  fromJS(value: unknown, options?: FromJSOptions): CborItem {
    const node = CBOR.fromJS(value, this.#merge(options, OPTION_NAMES.fromJS));
    node._defaults = this.#defaults;
    return node;
  }

  fromHexDump(text: string, options?: FromHexDumpOptions): CborItem {
    const node = CBOR.fromHexDump(
      text,
      this.#merge(options, OPTION_NAMES.fromHexDump)
    );
    node._defaults = this.#defaults;
    return node;
  }

  *fromCBORSeq(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions
  ): Generator<CborItem> {
    for (const item of CBOR.fromCBORSeq(
      input,
      this.#merge(options, OPTION_NAMES.fromCBORSeq)
    )) {
      item._defaults = this.#defaults;
      yield item;
    }
  }

  *fromCDNSeq(text: string, options?: FromCDNSeqOptions): Generator<CborItem> {
    for (const item of CBOR.fromCDNSeq(
      text,
      this.#merge(options, OPTION_NAMES.fromCDNSeq)
    )) {
      item._defaults = this.#defaults;
      yield item;
    }
  }

  *fromHexDumpSeq(
    text: string,
    options?: FromHexDumpOptions
  ): Generator<CborItem> {
    for (const item of CBOR.fromHexDumpSeq(
      text,
      this.#merge(options, OPTION_NAMES.fromHexDump)
    )) {
      item._defaults = this.#defaults;
      yield item;
    }
  }

  decode(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToJSOptions
  ): unknown {
    return CBOR.decode(
      input,
      this.#merge(options, OPTION_NAMES.fromCBOR, OPTION_NAMES.toJS)
    );
  }

  *decodeSeq(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToJSOptions
  ): Generator<unknown> {
    yield* CBOR.decodeSeq(
      input,
      this.#merge(options, OPTION_NAMES.fromCBORSeq, OPTION_NAMES.toJS)
    );
  }

  *parseSeq(
    text: string,
    options?: FromCDNSeqOptions & ToJSOptions
  ): Generator<unknown> {
    yield* CBOR.parseSeq(
      text,
      this.#merge(options, OPTION_NAMES.fromCDNSeq, OPTION_NAMES.toJS)
    );
  }

  encode(value: unknown, options?: FromJSOptions & ToCBOROptions): Uint8Array {
    return CBOR.encode(value, this.#merge(options, OPTION_NAMES.fromJS));
  }

  compile(
    text: string,
    options?: FromCDNSeqOptions & ToCBOROptions
  ): Uint8Array {
    return CBOR.compile(text, this.#merge(options, OPTION_NAMES.fromCDNSeq));
  }

  decompile(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToCDNOptions
  ): string {
    return CBOR.decompile(
      input,
      this.#merge(options, OPTION_NAMES.fromCBORSeq, OPTION_NAMES.toCDN)
    );
  }

  toHex(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToHexDumpOptions
  ): string {
    return CBOR.toHex(
      input,
      this.#merge(
        ownOptions(options, OPTION_NAMES.fromCBORSeq, OPTION_NAMES.toHexDump),
        OPTION_NAMES.fromCBORSeq,
        OPTION_NAMES.toHexDump,
        // For the CDN in the comments
        OPTION_NAMES.toCDN
      )
    );
  }

  fromHex(
    text: string,
    options?: FromHexDumpOptions & ToCBOROptions
  ): Uint8Array {
    return CBOR.fromHex(text, this.#merge(options, OPTION_NAMES.fromHexDump));
  }

  /**
   * Check CBOR / CDN / hex dump input for well-formedness and validity,
   * without throwing.
   */
  validate(
    input: ArrayBufferView | ArrayBufferLike | string,
    options?: ValidateOptions
  ): ValidateResult {
    return CBOR.validate(input, this.#merge(options, OPTION_NAMES.validate));
  }

  /** @deprecated Use `decompile()` instead. */
  cborToCborEdn(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToCDNOptions
  ): string {
    return this.cborToCdn(input, options);
  }

  /** @deprecated Use `decompile()` instead. */
  cborToCdn(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToCDNOptions
  ): string {
    const merged = this.#merge(
      options,
      OPTION_NAMES.fromCBOR,
      OPTION_NAMES.toCDN
    );
    const node = CBOR.fromCBOR(input, merged);
    node._defaults = this.#defaults;
    return node.toCDN(merged);
  }

  /** @deprecated Use `compile()` instead. */
  cborEdnToCbor(
    text: string,
    options?: FromCDNOptions & ToCBOROptions
  ): Uint8Array {
    return this.cdnToCbor(text, options);
  }

  /** @deprecated Use `compile()` instead. */
  cdnToCbor(
    text: string,
    options?: FromCDNOptions & ToCBOROptions
  ): Uint8Array {
    const merged = this.#merge(options, OPTION_NAMES.fromCDN);
    return CBOR.fromCDN(text, merged).toCBOR(merged);
  }

  parse(text: string): unknown;
  parse(
    text: string,
    reviver: (this: unknown, key: unknown, value: unknown) => unknown
  ): unknown;
  parse(text: string, options: FromCDNOptions & ToJSOptions): unknown;
  parse(
    text: string,
    arg2?:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (FromCDNOptions & ToJSOptions)
  ): unknown {
    if (typeof arg2 === 'function') {
      const merged = this.#merge<ToJSOptions>(
        { reviver: arg2 },
        OPTION_NAMES.fromCDN,
        OPTION_NAMES.toJS
      );
      return CBOR.fromCDN(text, merged).toJS(merged);
    }
    const merged = this.#merge(arg2, OPTION_NAMES.fromCDN, OPTION_NAMES.toJS);
    return CBOR.fromCDN(text, merged).toJS(merged);
  }

  stringify(value: unknown): string;
  stringify(
    value: unknown,
    replacer:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (string | number)[]
      | null,
    space?: string | number
  ): string;
  stringify(value: unknown, options: FromJSOptions & ToCDNOptions): string;
  stringify(
    value: unknown,
    arg2?:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (string | number)[]
      | null
      | (FromJSOptions & ToCDNOptions),
    arg3?: string | number
  ): string {
    if (
      typeof arg2 === 'function' ||
      Array.isArray(arg2) ||
      arg2 === null ||
      (arg2 === undefined && arg3 !== undefined)
    ) {
      const opts: FromJSOptions & ToCDNOptions = this.#merge(
        undefined,
        OPTION_NAMES.fromJS,
        OPTION_NAMES.toCDN
      );
      if (arg2 === null) {
        opts.replacer = undefined;
      } else if (typeof arg2 === 'function' || Array.isArray(arg2)) {
        opts.replacer = arg2;
      }
      if (arg3 !== undefined) opts.indent = resolveSpace(arg3);
      return CBOR.stringify(value, opts);
    }
    return CBOR.stringify(
      value,
      this.#merge(arg2 ?? undefined, OPTION_NAMES.fromJS, OPTION_NAMES.toCDN)
    );
  }

  format(text: string, options?: FromCDNOptions & ToCDNOptions): string {
    return CBOR.format(
      text,
      this.#merge(options, OPTION_NAMES.fromCDN, OPTION_NAMES.toCDN)
    );
  }

  // ─── Factory methods ────────────────────────────────────────────────────────

  /** Decode CBOR binary data into an AST node. */
  static fromCBOR(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions
  ): CborItem {
    const cddl = resolveCddl(options);
    return assertCddl(decodeCBOR(input, options), cddl, options);
  }

  /** Parse a CDN text string into an AST node. */
  static fromCDN(text: string, options?: FromCDNOptions): CborItem {
    const own = ownOptions(options, OPTION_NAMES.fromCDN);
    const cddl = resolveCddl(own);
    const item = parseCDN(text, withERefExtension(own, cddl?.schema));
    return assertCddl(item, cddl, own);
  }

  /**
   * Parse a CDN text string into an AST node.
   *
   * @deprecated Use `fromCDN()` instead.
   */
  static fromEDN(text: string, options?: FromCDNOptions): CborItem {
    return CBOR.fromCDN(text, options);
  }

  /** アノテーション付き hex dump テキストから CBOR Sequence を item ごとにデコードするジェネレータ。 */
  static *fromHexDumpSeq(
    text: string,
    options?: FromHexDumpOptions
  ): Generator<CborItem> {
    const own = ownOptions(options, OPTION_NAMES.fromCBORSeq);
    const cddl = resolveCddl(own);
    const bytes: number[] = [];
    const uncommented = stripHexDumpComments(text);
    const tokens = uncommented.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (/^[0-9A-Fa-f]{2}$/.test(token)) {
        bytes.push(parseInt(token, 16));
      } else if (/^[0-9A-Fa-f]+$/.test(token) && token.length % 2 === 0) {
        for (let i = 0; i < token.length; i += 2)
          bytes.push(parseInt(token.slice(i, i + 2), 16));
      } else {
        throw new SyntaxError(
          `Invalid hex token in dump: ${JSON.stringify(token)}`
        );
      }
    }
    maxDepthOf(own);
    yield* decodeSeqItems(new Uint8Array(bytes), own, cddl);
  }

  /** CBOR Sequence (RFC 8742) を item ごとにデコードするジェネレータ。 */
  static *fromCBORSeq(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions
  ): Generator<CborItem> {
    // Check the options up front so that invalid ones (e.g. CDDL source text)
    // throw even when the sequence turns out to be empty.
    const own = ownOptions(options, OPTION_NAMES.fromCBORSeq);
    const cddl = resolveCddl(own);
    maxDepthOf(own);
    const bytes =
      input instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== 'undefined' &&
        input instanceof SharedArrayBuffer)
        ? new Uint8Array(input)
        : new Uint8Array(
            (input as ArrayBufferView).buffer,
            (input as ArrayBufferView).byteOffset,
            (input as ArrayBufferView).byteLength
          );
    yield* decodeSeqItems(bytes, own, cddl);
  }

  /**
   * CDN テキストの複数 item を 1 つずつパースするジェネレータ。
   *
   * `preserveComments` が有効な場合、item 間のコメントは次の item の
   * leading コメントとして、item と同じ行にあるコメントはその item の
   * trailing コメントとして付与される(カンマの後ろにあるものも含む)。最後の item より後の行にある
   * コメントは、最後の item の trailing コメント(`sameLine: false`)として付与される。
   */
  static *fromCDNSeq(
    text: string,
    options?: FromCDNSeqOptions
  ): Generator<CborItem> {
    // Resolve up front so invalid CDDL source text throws even when the
    // sequence turns out to be empty.
    const own = ownOptions(options, OPTION_NAMES.fromCDNSeq);
    const cddl = resolveCddl(own);
    const items = parseCDNSeq(
      text,
      withERefExtension(own, cddl?.schema) ?? {},
      (warning) => emitCDNSeqWarning(warning, own)
    );
    for (const item of items) yield assertCddl(item, cddl, own);
  }

  /** Convert a JavaScript value into an AST node. */
  static fromJS(value: unknown, options?: FromJSOptions): CborItem {
    const own = ownOptions(options, OPTION_NAMES.fromJS);
    // `options.eRefKeys` needs the schema during conversion itself — see
    // `_fromJS()`'s own doc in `js/fromJS.ts`.
    return convertJS(value, own, resolveCddl(own));
  }

  /**
   * Parse an annotated hex dump (as produced by {@link CborItem#toHexDump})
   * into an AST node.
   *
   * Each line is expected to have the form:
   *   `[whitespace] HH [HH …]  -- comment`
   *   `[whitespace] HH [HH …]  # comment`
   *   `[whitespace] HH [HH …]  // comment`
   * Block comments may also be written as `/ comment /` or `/* comment *\/`.
   * Lines with no hex content before the comment marker are ignored.
   */
  static fromHexDump(text: string, options?: FromHexDumpOptions): CborItem {
    const cddl = resolveCddl(options);
    const bytes: number[] = [];
    const uncommented = stripHexDumpComments(text);
    const tokens = uncommented.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (/^[0-9A-Fa-f]{2}$/.test(token)) {
        bytes.push(parseInt(token, 16));
      } else if (/^[0-9A-Fa-f]+$/.test(token) && token.length % 2 === 0) {
        for (let i = 0; i < token.length; i += 2)
          bytes.push(parseInt(token.slice(i, i + 2), 16));
      } else {
        throw new SyntaxError(
          `Invalid hex token in dump: ${JSON.stringify(token)}`
        );
      }
    }
    const item = decodeCBOR(new Uint8Array(bytes), options);
    return assertCddl(item, cddl, options);
  }

  // ─── Shortcut API ───────────────────────────────────────────────────────────

  /** Decode CBOR binary data directly to a JavaScript value. */
  static decode(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToJSOptions
  ): unknown {
    return CBOR.fromCBOR(input, options).toJS(options);
  }

  /** Decode a CBOR Sequence (RFC 8742), yielding each item as a JavaScript value. */
  static *decodeSeq(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToJSOptions
  ): Generator<unknown> {
    for (const item of CBOR.fromCBORSeq(input, options)) {
      yield item.toJS(options);
    }
  }

  /** Parse a CDN Sequence text string, yielding each item as a JavaScript value. */
  static *parseSeq(
    text: string,
    options?: FromCDNSeqOptions & ToJSOptions
  ): Generator<unknown> {
    for (const item of CBOR.fromCDNSeq(text, options)) {
      yield item.toJS(options);
    }
  }

  /** Encode a JavaScript value directly to CBOR binary data. */
  static encode(
    value: unknown,
    options?: FromJSOptions & ToCBOROptions
  ): Uint8Array {
    return CBOR.fromJS(value, options).toCBOR(options);
  }

  /**
   * Compile a CDN text string to CBOR binary data.
   * Multi-item CDN Sequences produce a CBOR Sequence (RFC 8742): concatenated items.
   */
  static compile(
    text: string,
    options?: FromCDNSeqOptions & ToCBOROptions
  ): Uint8Array {
    const byteArrays = [...CBOR.fromCDNSeq(text, options)].map((item) =>
      item.toCBOR(options)
    );
    return concatBytes(byteArrays);
  }

  /**
   * Decompile CBOR binary data to a CDN text string.
   * CBOR Sequences (RFC 8742) produce multi-item CDN output, with items separated by newlines.
   */
  static decompile(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToCDNOptions
  ): string {
    return [...CBOR.fromCBORSeq(input, options)]
      .map((item) => item.toCDN(options))
      .join('\n');
  }

  /**
   * Convert CBOR binary data to an annotated hex dump string.
   * CBOR Sequences (RFC 8742) produce one dump per item, separated by newlines.
   */
  static toHex(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBORSeqOptions & ToHexDumpOptions
  ): string {
    return [...CBOR.fromCBORSeq(input, options)]
      .map((item) => item.toHexDump(options))
      .join('\n');
  }

  /**
   * Parse an annotated hex dump string to CBOR binary data.
   * Multi-item dumps produce a CBOR Sequence (RFC 8742): concatenated items.
   */
  static fromHex(
    text: string,
    options?: FromHexDumpOptions & ToCBOROptions
  ): Uint8Array {
    const byteArrays = [...CBOR.fromHexDumpSeq(text, options)].map((item) =>
      item.toCBOR(options)
    );
    return concatBytes(byteArrays);
  }

  /**
   * Check CBOR / CDN / hex dump input for well-formedness and validity,
   * without throwing.
   *
   * Decodes/parses the input as a sequence (CBOR Sequence per RFC 8742, or a
   * CDN Sequence) in non-strict mode: recoverable violations are collected
   * into `warnings` instead of stopping decoding, while malformed input
   * (e.g. truncated data, hard syntax errors — including a CDN Sequence
   * abandoned after a hard syntax error) is reported via `error`.
   * Informational hints, such as about optional extensions that aren't
   * registered (`ParseWarning.hint`), are not treated as violations; they are
   * collected separately into `hints`.
   *
   * @example
   * const result = CBOR.validate(bytes);
   * if (!result.valid) {
   *   if (result.error) console.error(`invalid: ${result.error.message}`);
   *   for (const w of result.warnings) console.warn(w.message);
   * }
   *
   * @example
   * // CDN text input
   * CBOR.validate('{"a": 1}', { type: 'cdn' });
   *
   * @example
   * // Schema validation with a compiled CDDL schema
   * import { CDDL } from '@cbortech/cbor/cddl';
   * const schema = CDDL.compile('person = { name: tstr, ? age: uint }');
   * const result = CBOR.validate('{"name": "kudo"}', { type: 'cdn', cddl: schema });
   * result.valid;      // true
   * result.cddlErrors; // []
   */
  static validate(
    input: ArrayBufferView | ArrayBufferLike | string,
    options?: ValidateOptions
  ): ValidateResult {
    const warnings: (DecodeWarning | ParseWarning)[] = [];
    const hints: ParseWarning[] = [];
    let fatal: ParseWarning | undefined;
    // A mistake in the options isn't one of the input. Extensions get the
    // `maxDepth` as it was given, without the default.
    const maxDepth = options?.maxDepth;
    maxDepthOf({ maxDepth });
    const cddl = resolveCddl(options);
    const schema = cddl?.schema;
    // `cddl` is deliberately not forwarded to the Seq generators (a mismatch
    // must be collected below, not thrown from inside the generator), but
    // `e'...'` still needs to parse as CDN text when a schema is given — see
    // `withERefExtension()`.
    const seqOptions = {
      strict: false,
      extensions: schema
        ? [createERefExtension(schema), ...(options?.extensions ?? [])]
        : options?.extensions,
      builtinExtensions: options?.builtinExtensions,
      maxDepth,
      onWarning: (w: DecodeWarning | ParseWarning) => {
        if ('hint' in w && w.hint) {
          hints.push(w);
          return;
        }
        if ('fatal' in w && w.fatal) {
          fatal = w;
          return;
        }
        warnings.push(w);
      },
    };
    const cddlErrors: CddlValidationError[] = [];
    const cddlWarnings: CddlValidationWarning[] = [];
    const validateOptions = cddl && withItemDepth(cddl, { maxDepth });
    const checkItem = (item: CborItem) => {
      if (!cddl) return;
      // Not `validateItem()`: the schema can have a `validate()` of its own
      const result = cddl.schema.validate(item, validateOptions);
      cddlErrors.push(...result.errors);
      if (result.warnings) cddlWarnings.push(...result.warnings);
    };
    const cddlFields = schema ? { cddlErrors, cddlWarnings } : {};
    let count = 0;
    try {
      const type = options?.type ?? 'cbor';
      if (type === 'cdn') {
        const cdnOptions: FromCDNSeqOptions = {
          ...seqOptions,
          unresolvedExtension: options?.unresolvedExtension,
        };
        for (const item of CBOR.fromCDNSeq(input as string, cdnOptions)) {
          count++;
          checkItem(item);
        }
      } else if (type === 'hex') {
        for (const item of CBOR.fromHexDumpSeq(input as string, seqOptions)) {
          count++;
          checkItem(item);
        }
      } else {
        for (const item of CBOR.fromCBORSeq(
          input as ArrayBufferView | ArrayBufferLike,
          seqOptions
        )) {
          count++;
          checkItem(item);
        }
      }
    } catch (err) {
      return {
        valid: false,
        count,
        warnings,
        hints,
        error: err instanceof Error ? err : new Error(String(err)),
        ...cddlFields,
      };
    }
    if (fatal) {
      // Prefer the original syntax error (position fields intact); the
      // unterminated-comment fatals are emitted without one, so rebuild a
      // CdnSyntaxError carrying at least the warning's offset.
      const error =
        fatal.cause instanceof Error
          ? fatal.cause
          : new CdnSyntaxError(fatal.message, { offset: fatal.offset });
      return { valid: false, count, warnings, hints, error, ...cddlFields };
    }
    return {
      valid: warnings.length === 0 && cddlErrors.length === 0,
      count,
      warnings,
      hints,
      ...cddlFields,
    };
  }

  /**
   * Convert CBOR binary data directly to a CDN text string.
   *
   * @deprecated Use `CBOR.decompile()` instead.
   */
  static cborToCdn(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToCDNOptions
  ): string {
    return CBOR.fromCBOR(input, options).toCDN(options);
  }

  /** @deprecated Use `CBOR.decompile()` instead. */
  static cborToCborEdn(
    input: ArrayBufferView | ArrayBufferLike,
    options?: FromCBOROptions & ToCDNOptions
  ): string {
    return CBOR.fromCBOR(input, options).toCDN(options);
  }

  /**
   * Convert a CDN text string directly to CBOR binary data.
   *
   * @deprecated Use `CBOR.compile()` instead.
   */
  static cdnToCbor(
    text: string,
    options?: FromCDNOptions & ToCBOROptions
  ): Uint8Array {
    return CBOR.fromCDN(text, options).toCBOR(options);
  }

  /** @deprecated Use `CBOR.compile()` instead. */
  static cborEdnToCbor(
    text: string,
    options?: FromCDNOptions & ToCBOROptions
  ): Uint8Array {
    return CBOR.fromCDN(text, options).toCBOR(options);
  }

  /**
   * Parse a CDN text string directly to a JavaScript value.
   *
   * Accepts either a JSON-compatible `reviver` function as the second argument,
   * or a plain options object (existing API).
   *
   * When a `reviver` is supplied it is applied bottom-up after the CDN text has
   * been parsed and converted to a JS value, matching the semantics of
   * `JSON.parse(text, reviver)`.
   *
   * Note: CBOR-specific value types such as `bigint` are passed to the reviver
   * as-is; the reviver is responsible for handling them.
   */
  static parse(text: string): unknown;
  static parse(
    text: string,
    reviver: (this: unknown, key: unknown, value: unknown) => unknown
  ): unknown;
  static parse(text: string, options: FromCDNOptions & ToJSOptions): unknown;
  static parse(
    text: string,
    arg2?:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (FromCDNOptions & ToJSOptions)
  ): unknown {
    if (typeof arg2 === 'function') {
      return CBOR.fromCDN(text).toJS({ reviver: arg2 });
    }
    return CBOR.fromCDN(text, arg2).toJS(arg2);
  }

  /**
   * Serialize a JavaScript value directly to a CDN text string.
   *
   * Accepts either JSON-compatible `replacer` + `space` arguments, or a plain
   * options object (existing API).
   *
   * - `replacer` may be a function (transforms each key/value before encoding)
   *   or an array of strings/numbers (allowlist of object keys to include).
   *   Pass `null` to skip filtering.
   * - `space` controls indentation, mapping to `ToCDNOptions.indent`.
   *   Numbers are clamped to `[0, 10]`; strings are truncated to 10 characters.
   */
  static stringify(value: unknown): string;
  static stringify(
    value: unknown,
    replacer:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (string | number)[]
      | null,
    space?: string | number
  ): string;
  static stringify(
    value: unknown,
    options: FromJSOptions & ToCDNOptions
  ): string;
  static stringify(
    value: unknown,
    arg2?:
      | ((this: unknown, key: unknown, value: unknown) => unknown)
      | (string | number)[]
      | null
      | (FromJSOptions & ToCDNOptions),
    arg3?: string | number
  ): string {
    if (
      typeof arg2 === 'function' ||
      Array.isArray(arg2) ||
      arg2 === null ||
      (arg2 === undefined && arg3 !== undefined)
    ) {
      const replacer =
        typeof arg2 === 'function' || Array.isArray(arg2) ? arg2 : undefined;
      const indent = resolveSpace(arg3);
      if (replacer) {
        // Mirror JSON.stringify: if the replacer drops the root, return undefined.
        const methodCache: MethodCache = {};
        const replaced = withMethodCache(methodCache, () =>
          _applyReplacer(value, replacer)
        );
        if (replaced === undefined || replaced === CBOR_OMIT)
          return undefined as unknown as string;
        return convertJS(replaced, undefined, undefined, methodCache).toCDN(
          indent !== undefined ? { indent } : undefined
        );
      }
      return _fromJS(value).toCDN(
        indent !== undefined ? { indent } : undefined
      );
    }
    // Options form: also mirror JSON.stringify root-drop semantics.
    const opts = ownOptions(
      arg2 as (FromJSOptions & ToCDNOptions) | undefined,
      OPTION_NAMES.fromJS,
      OPTION_NAMES.toCDN
    );
    const cddl = resolveCddl(opts);
    const replacer = opts?.replacer;
    if (opts && replacer) {
      const settings = replacerSettings(opts);
      const methodCache: MethodCache = {};
      const replaced = withMethodCache(methodCache, () =>
        _applyReplacer(value, replacer, settings)
      );
      if (replaced === undefined || replaced === CBOR_OMIT)
        return undefined as unknown as string;
      const rest = withoutReplacer(opts, settings);
      return convertJS(replaced, rest, cddl, methodCache).toCDN(opts);
    }
    return convertJS(value, opts, cddl).toCDN(opts);
  }

  /** Normalize a CDN text string by parsing and re-serializing it. */
  static format(text: string, options?: FromCDNOptions & ToCDNOptions): string {
    return CBOR.fromCDN(text, options).toCDN(options);
  }
}

/** The items of a CBOR Sequence, for options that have been checked. */
function* decodeSeqItems(
  bytes: Uint8Array,
  options: FromCBORSeqOptions | undefined,
  cddl: ResolvedCddl | undefined
): Generator<CborItem> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const item = decodeCBOR(bytes, { ...options, offset, allowTrailing: true });
    yield assertCddl(item, cddl, options);
    offset = item.end!;
  }
}

/** The comments of CDN, without escapes, and what starts with a dash. */
function stripHexDumpComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const isDash = text[i] === '—' || text.startsWith('--', i);
    // Whatever starts a line comment, it ends like one with `#`
    const marker = isDash ? '#' : commentMarkerAt(text, i);
    if (marker === undefined) {
      out += text[i++];
      continue;
    }
    const end = commentEnd(text, i, marker);
    if (end === -1) throw new SyntaxError('Unterminated comment in hex dump');
    const isLine = marker === '#' || marker === '//';
    out += isLine ? ' ' : whitespaceLike(text.slice(i, end));
    i = end;
  }
  return out;
}

function whitespaceLike(text: string): string {
  return text.replace(/[^\r\n]/g, ' ');
}

// ─── Module-scope helper ─────────────────────────────────────────────────────

function emitCDNSeqWarning(
  warning: ParseWarning,
  options: FromCDNSeqOptions | undefined
): void {
  if (options?.onWarning) options.onWarning(warning);
  else if (!options?.silent)
    console.warn(
      `CDN sequence warning at offset ${warning.offset}: ${warning.message}`
    );
}

/** Map JSON.stringify `space` argument to ToCDNOptions.indent. */
function resolveSpace(
  space: string | number | undefined
): string | number | undefined {
  if (typeof space === 'number') {
    const n = Math.floor(Math.min(10, Math.max(0, space)));
    return n === 0 ? undefined : n;
  }
  if (typeof space === 'string') {
    const s = space.slice(0, 10);
    return s || undefined;
  }
  return undefined;
}
