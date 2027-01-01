import type { FromCBOROptions, FromJSOptions } from '../types';
import { CBOR_OMIT } from '../types';
import type { CborItem } from '../ast/CborItem';
import type { CborExtension } from '../extensions/types';
import {
  isDefaultExtension,
  readsFloatLiterals,
  resolveBuiltinExtensions,
} from '../extensions/builtins';
import { CborUint } from '../ast/CborUint';
import { CborNint } from '../ast/CborNint';
import { CborBigUint, CborBigNint } from '../ast/CborBignum';
import { CborByteString } from '../ast/CborByteString';
import { CborTextString } from '../ast/CborTextString';
import { CborArray } from '../ast/CborArray';
import { CborMap } from '../ast/CborMap';
import { CborFloat } from '../ast/CborFloat';
import { CborSimple } from '../ast/CborSimple';
import { CborTag } from '../ast/CborTag';
import {
  extensionResultsFor,
  type ExtensionResults,
} from '../ast/float-literals';
import {
  isTooDeep,
  maxDepthOf,
  mayBeTooDeep,
  tooDeepMessage,
} from '../ast/nesting';
import cbordata, { parseTagAt } from '../extensions/cbordata';
import { isTooDeepError } from '../cbor/decoder';
import {
  bundledExtensionHint,
  externalExtensionHint,
} from '../cdn/parsing/hints';
import { Tag } from '../tag';
import { Simple } from '../simple';
import { MapEntries } from '../mapEntries';
import { createERefNode } from '../extensions/eref';
import {
  resolveElementPosition,
  resolveNestedPosition,
  resolveRootPosition,
  scopeNameToValue,
  resolvesGloballyTo,
  type ERefPosition,
} from '../cddl/eRefScope';
import { intValueOf, textValue } from '../cddl/nodeValues';
import type { CddlSchema } from '../cddl/schema';
import {
  builtinObjectOf,
  mayBeMap,
  withMethodCache,
  isBoxedBigInt,
  type BuiltinObject,
  type MethodCache,
} from '../utils/builtin-objects';
import {
  replacerSettings,
  withoutReplacer,
  type ReplacerSettings,
} from '../utils/options';
import { setOwn } from '../utils/set-own';

/**
 * `schema` plus the CDDL type currently governing this position in the JS
 * value tree — see `cddl/eRefScope.ts`'s own module doc for why this is
 * position-aware rather than a single flat, whole-schema table the way
 * `toJS()`'s own `ERefTables` is. `undefined` means "no eRefKeys context
 * here" — either `eRefKeys` is off, there's no schema, or this position
 * (or an ancestor of it) couldn't be resolved to a map or fixed-shape array
 * type at all.
 */
interface ActiveERefScope {
  readonly schema: CddlSchema;
  readonly pos: ERefPosition;
}

function activeScope(
  schema: CddlSchema,
  pos: ERefPosition
): ActiveERefScope | undefined {
  return pos.map || pos.array ? { schema, pos } : undefined;
}

/**
 * Extension hooks used by _fromJS, pre-filtered so the per-node loops touch
 * only extensions that actually implement each hook.
 */
interface ResolvedExtensions {
  /** Extensions with a fromJS hook (user extensions first). */
  fromJS: readonly CborExtension[];
  /** Extensions with a parseTag hook (user extensions first). */
  parseTag: readonly CborExtension[];
  /** For what custom ones return, if `float'...'` can't be read. */
  results?: ExtensionResults;
}

/** What is the same for all the values within the one that is converted. */
interface Conversion extends ResolvedExtensions {
  /** The most containers that a value was in. */
  deepest: number;
  /** Whether an extension that isn't a default one may have made a part. */
  hasCustomItems: boolean;
  /** Whether what `failForBuiltin()` is for is converted as an object. */
  readonly allowsAnyObject: boolean;
}

/**
 * The depth of what is directly in a container that is itself within `depth`
 * others. Without a limit, a value that contains itself would go on forever.
 */
function enterContainer(
  depth: number,
  options: { maxDepth?: number } | undefined
): number {
  if (depth >= maxDepthOf(options)) failTooDeep(options);
  return depth + 1;
}

export function failTooDeep(options: { maxDepth?: number } | undefined): never {
  // What the engine throws if there is no limit
  throw new RangeError(
    `fromJS: ${tooDeepMessage(maxDepthOf(options))}, or a value contains itself`
  );
}

/**
 * Default resolved builtins (no `builtinExtensions` override) pre-filtered
 * per hook, cached after first use. Lazy (not module-level) because the
 * extensions may not be loaded yet (see `builtins.ts`).
 */
let _defaultResolvedExts: ResolvedExtensions | undefined;
function getBuiltinResolvedExts(
  builtinExtensions: CborExtension[] | false | undefined
): ResolvedExtensions {
  if (builtinExtensions === undefined) {
    if (_defaultResolvedExts) return _defaultResolvedExts;
    const resolved = resolveBuiltinExtensions(undefined);
    return (_defaultResolvedExts = {
      fromJS: resolved.filter((ext) => ext.fromJS !== undefined),
      parseTag: resolved.filter((ext) => ext.parseTag !== undefined),
    });
  }
  const resolved = resolveBuiltinExtensions(builtinExtensions);
  return {
    fromJS: resolved.filter((ext) => ext.fromJS !== undefined),
    parseTag: resolved.filter((ext) => ext.parseTag !== undefined),
  };
}

/**
 * Build the hook lists once per fromJS() entry call — _fromJS recursion is
 * per-node, so rebuilding a spread extension array there is measurably slow.
 */
function resolveExtensions(
  options: FromJSOptions | undefined
): ResolvedExtensions {
  const user = options?.extensions;
  const builtin = getBuiltinResolvedExts(options?.builtinExtensions);
  const results = extensionResultsFor(options);
  if (!user?.length) return results ? { ...builtin, results } : builtin;
  return {
    results,
    fromJS: [
      ...user.filter((ext) => ext.fromJS !== undefined),
      ...builtin.fromJS,
    ],
    parseTag: [
      ...user.filter((ext) => ext.parseTag !== undefined),
      ...builtin.parseTag,
    ],
  };
}

/** Numbers from here on, and below its negative, don't fit major type 0 / 1. */
const TWO_TO_64 = 2 ** 64;

const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

/**
 * Convert a plain JavaScript value to a CborItem AST node.
 *
 * Type dispatch order:
 *   object with [Tag.symbol] symbol       → CborTag (wraps the inner value)
 *   null / undefined / boolean  → CborSimple
 *   bigint                       → CborUint / CborNint / CborBigUint / CborBigNint
 *   number                       → CborFloat, or CborUint/CborNint if it is an
 *                                  integer that fits and encodeIntegerAs='int' (default)
 *   string                       → CborTextString
 *   Number / Boolean / String / BigInt object → unwrapped primitive (recurse)
 *   Tag.Null / Tag.Undefined              → CborSimple.NULL / UNDEFINED
 *   ArrayBuffer / SharedArrayBuffer            → CborByteString
 *   ArrayBufferView (TypedArray, DataView, …)  → CborByteString (Uint8Array respects uint8ArrayAs)
 *   Array                        → CborArray (recursive; a hole is `undefined`)
 *   MapEntries / Map             → CborMap (keys also converted recursively)
 *   Set / Date                   → TypeError, as only an extension can convert it
 *   other object                 → CborMap (string keys → CborTextString)
 */
/**
 * `cddl.schema` is an already-resolved (compiled, and — for string `cddl` —
 * cached) CDDL schema, supplied by `cbor.ts`'s `CBOR.fromJS()` when
 * `options.cddl` is set; this internal entry point never resolves `options.
 * cddl` itself (`cbor.ts` owns the compile-and-cache step, same as it does
 * for `fromCDN()`'s `e'...'` extension registration — see `resolveCddl()`
 * there). Only consulted when `cddl` is defined at all (i.e. `options.
 * cddl` was set) — `options.eRefKeys` defaults to `true` and only an
 * explicit `false` turns this back off — see `FromJSOptions.eRefKeys`.
 * The scope this starts from is the schema's own root rule, or
 * `cddl.rule` (`cddlValidationOptions.rule`) when set — the same rule
 * `assertCddl()`'s own subsequent validation will actually check the
 * result against (see `cddl/eRefScope.ts`'s own module doc).
 *
 * `complete` can still replace nodes, for the tags that the schema implies (see
 * `FromJSOptions.implicitTags`). `makeTag` wraps `inner` in a tag exactly as
 * converting a JS value carrying that tag would (`parseTag()` hooks first, so
 * e.g. tag 1 becomes the `dt` extension's `DT'…'` node).
 *
 * `internals.methodCache` is the one that `_applyReplacer()` has used, if it was
 * called before.
 */
export function fromJS(
  value: unknown,
  options?: FromJSOptions,
  cddl?: SchemaScope,
  complete?: CompleteItem,
  internals: ConversionInternals = {}
): CborItem {
  return withMethodCache(internals.methodCache ?? {}, () =>
    convert(value, options, cddl, complete, internals)
  );
}

interface SchemaScope {
  readonly schema: CddlSchema;
  readonly rule: string | undefined;
}

/** `options` are those of the conversion, without the replacer. */
type CompleteItem = (
  item: CborItem,
  makeTag: (tag: bigint, inner: CborItem) => CborItem,
  options: FromJSOptions | undefined
) => CborItem;

interface ConversionInternals {
  /**
   * For a result that only has to name the value: e.g. a `Set` then is
   * converted by its own properties instead of being an error.
   */
  allowsAnyObject?: boolean;
  methodCache?: MethodCache;
}

function convert(
  value: unknown,
  options: FromJSOptions | undefined,
  cddl: SchemaScope | undefined,
  complete: CompleteItem | undefined,
  { allowsAnyObject = false }: ConversionInternals
): CborItem {
  let isOmitted = false;
  const replacer = options?.replacer;
  if (options && replacer) {
    const settings = replacerSettings(options);
    options = withoutReplacer(options, settings);
    value = _applyReplacer(value, replacer, settings);
    isOmitted = value === CBOR_OMIT;
  }
  const eRefScope: ActiveERefScope | undefined =
    cddl && options?.eRefKeys !== false
      ? resolveActiveScope(cddl.schema, cddl.rule)
      : undefined;
  const conversion = {
    ...resolveExtensions(options),
    deepest: 0,
    hasCustomItems: false,
    allowsAnyObject,
  };
  let item = isOmitted
    ? CborSimple.UNDEFINED
    : _fromJS(value, options, true, conversion, eRefScope, 0);
  if (
    mayBeTooDeep(conversion.deepest, conversion.hasCustomItems, options) &&
    isTooDeep(item, maxDepthOf(options))
  )
    failTooDeep(options);
  const { results } = conversion;
  if (complete)
    item = complete(
      item,
      (tag, inner) => {
        const tagged = _tagged(tag, inner, options, conversion, 1);
        results?.addRead(tagged);
        return tagged;
      },
      options
    );
  return results?.finish(item) ?? item;
}

/** To be called for the `result` that `ext` has returned. */
function addResult(
  result: CborItem,
  ext: CborExtension,
  { results }: ResolvedExtensions
): CborItem {
  if (results && !isDefaultExtension(ext)) results.add(result);
  return result;
}

function _tagged(
  tag: bigint,
  inner: CborItem,
  options: FromJSOptions | undefined,
  exts: ResolvedExtensions,
  depth: number
): CborItem {
  // For what the content of tag 24 is decoded with
  const decodeOptions: FromCBOROptions = {
    extensions: options?.extensions,
    builtinExtensions: options?.builtinExtensions,
    maxDepth: options?.maxDepth,
  };
  for (const ext of exts.parseTag) {
    let result: CborItem | undefined;
    try {
      if (!isDefaultExtension(ext)) exts.results?.expectChanges();
      result = parseTagAt(ext, tag, inner, decodeOptions, depth, exts.results);
    } catch (e) {
      if (ext === cbordata && isTooDeepError(e)) failTooDeep(options);
      throw e;
    }
    if (result !== undefined) return addResult(result, ext, exts);
  }
  return new CborTag(tag, inner);
}

function resolveActiveScope(
  schema: CddlSchema,
  ruleName: string | undefined
): ActiveERefScope | undefined {
  return activeScope(schema, resolveRootPosition(schema, ruleName));
}

/**
 * `respectDeclarationOrder` must be `false` whenever `key` is itself a JS
 * string that has not (and will not) also be converted to an integer key
 * this same way — a MapEntries/plain-object string key, preserved or left
 * as literal text — since a same-alternative wildcard whose own key type
 * matches text could equally have claimed that exact string, and resolving
 * the nested scope as if the *named* entry definitely matched instead would
 * make nested content convert inconsistently with the key that governs it
 * staying text. `true` is safe only when `key` was derived from an
 * *already-integer* wire/JS value (see `cddl/eRefScope.ts`'s own module doc
 * on why declaration order only disambiguates an already-typed value).
 */
function nestActiveScope(
  ctx: ActiveERefScope,
  key: string | bigint,
  respectDeclarationOrder: boolean
): ActiveERefScope | undefined {
  if (!ctx.pos.map) return undefined;
  return activeScope(
    ctx.schema,
    resolveNestedPosition(ctx.schema, ctx.pos.map, key, respectDeclarationOrder)
  );
}

/** The scope for element `index` of a JS array of `length` elements. */
function elementActiveScope(
  ctx: ActiveERefScope | undefined,
  index: number,
  length: number
): ActiveERefScope | undefined {
  if (!ctx?.pos.array) return undefined;
  return activeScope(
    ctx.schema,
    resolveElementPosition(ctx.schema, ctx.pos.array, index, length)
  );
}

function _fromJS(
  value: unknown,
  options: FromJSOptions | undefined,
  checkTag: boolean,
  exts: Conversion,
  eRefScope: ActiveERefScope | undefined,
  depth: number
): CborItem {
  const node = _convert(value, options, checkTag, exts, eRefScope, depth);
  exts.results?.addRead(node);
  return node;
}

function _convert(
  value: unknown,
  options: FromJSOptions | undefined,
  checkTag: boolean,
  exts: Conversion,
  eRefScope: ActiveERefScope | undefined,
  depth: number
): CborItem {
  if (depth > exts.deepest) exts.deepest = depth;

  // ── Extension fromJS hooks ───────────────────────────────────────────────────
  for (const ext of exts.fromJS) {
    const result = ext.fromJS!(value, options ?? {});
    if (result === undefined) continue;
    exts.hasCustomItems ||= !isDefaultExtension(ext);
    return addResult(result, ext, exts);
  }

  // ── CBOR tag annotation (Symbol key) ────────────────────────────────────────
  // checkTag=false on the recursive call to skip this branch and convert the
  // inner value normally, avoiding infinite recursion.
  // After converting the inner value, try parseTag() hooks so that e.g.
  // dt / ip can produce their specialised subclasses without needing
  // a separate fromJS() hook on the extension.
  if (
    checkTag &&
    typeof value === 'object' &&
    value !== null &&
    Tag.symbol in (value as object)
  ) {
    const tag = (value as Record<symbol, bigint>)[Tag.symbol];
    const inner = enterContainer(depth, options);
    if (options?.extensions?.length || options?.builtinExtensions)
      exts.hasCustomItems = true;
    const innerValue = _fromJS(value, options, false, exts, eRefScope, inner);
    return _tagged(tag, innerValue, options, exts, inner);
  }

  // ── Null wrapper (from CborTag.toJS() of tagged null) ───────────────────────
  // Must come AFTER the Tag.symbol check so that Tag.Null (which carries
  // a [Tag.symbol] symbol) is first wrapped in CborTag, then unwrapped as NULL
  // in the recursive checkTag=false call.
  if (value instanceof Tag.Null) return CborSimple.NULL;
  if (value instanceof Tag.Undefined) return CborSimple.UNDEFINED;
  if (value instanceof Simple) return new CborSimple(value.value);

  // ── Primitives ───────────────────────────────────────────────────────────────
  if (value === null) return CborSimple.NULL;
  if (value === undefined) return CborSimple.UNDEFINED;
  if (value === true) return CborSimple.TRUE;
  if (value === false) return CborSimple.FALSE;

  if (typeof value === 'bigint') {
    if (value > 0xffff_ffff_ffff_ffffn) return new CborBigUint(value);
    if (value < -(0xffff_ffff_ffff_ffffn + 1n)) return new CborBigNint(value);
    return value >= 0n ? new CborUint(value) : new CborNint(value);
  }

  if (typeof value === 'number') {
    const integerAs = options?.encodeIntegerAs ?? 'int';
    if (
      integerAs === 'int' &&
      Number.isInteger(value) &&
      !Object.is(value, -0) &&
      value < TWO_TO_64 &&
      value >= -TWO_TO_64
    ) {
      if (value >= 0) return new CborUint(BigInt(value));
      return new CborNint(BigInt(value));
    }
    const node = new CborFloat(value);
    if (Number.isNaN(value) && !readsFloatLiterals(options))
      node._avoidLiteral();
    return node;
  }

  if (typeof value === 'string') return new CborTextString(value);

  // ── Boxed primitives — unwrap and recurse ───────────────────────────────────
  // Same eRefScope: unwrapping a box doesn't change the schema position.
  if (
    value instanceof Number ||
    value instanceof Boolean ||
    value instanceof String ||
    isBoxedBigInt(value)
  ) {
    const primitive = (value as { valueOf(): unknown }).valueOf();
    // An own valueOf() can return anything, also the box itself
    const inner =
      typeof primitive === 'object' && primitive !== null
        ? enterContainer(depth, options)
        : depth;
    return _fromJS(primitive, options, false, exts, eRefScope, inner);
  }

  // ── ArrayBuffer / SharedArrayBuffer ─────────────────────────────────────────
  if (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' &&
      value instanceof SharedArrayBuffer)
  ) {
    return new CborByteString(new Uint8Array(value as ArrayBuffer));
  }

  // ── ArrayBufferView (TypedArray variants, DataView) ─────────────────────────
  if (ArrayBuffer.isView(value)) {
    if (value instanceof Uint8Array && options?.uint8ArrayAs === 'array') {
      enterContainer(depth, options);
      return new CborArray(Array.from(value, (b) => new CborUint(BigInt(b))));
    }
    return new CborByteString(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    );
  }

  // An object that is none of them is a container as well
  const builtin = builtinObjectOf(value, () => enterContainer(depth, options));
  const readEntries =
    value instanceof MapEntries ? () => [...value] : builtin?.readEntries;
  if (readEntries) {
    // Keys are preserved exactly as given — MapEntries round-trips CBOR map
    // entries verbatim, unlike a plain object's own properties below, so a
    // key never gets an eRefScope (isn't looked up as a name at all) and
    // never converts to an e-ref key itself: a MapEntries key isn't
    // necessarily even a string `resolveNestedPosition()` could match against,
    // and preserving entries *exactly* is the whole point of using
    // MapEntries over a plain object in the first place. The same goes for a
    // native `Map`, whose keys can be anything as well. The key still
    // identifies a nested scope for its own *value*, though: a string key
    // by spelling, an integer key by value — whether a schema name spells
    // it (`&(data: 1) => …`) or it's a bare literal key (`1: …`), matched
    // the same way `annotateERefKeys()` matches a decoded integer key — so
    // a map `toJS()` produced as MapEntries (see `annotateERefKeys()`'s own
    // doc) still lets that nested content convert back correctly. Both are
    // taken from the converted key: options and extensions decide what
    // becomes of a JS value.
    const inner = enterContainer(depth, options);
    return new CborMap(
      readEntries().map(([k, v]): [CborItem, CborItem] => {
        const keyItem = _fromJS(k, options, true, exts, undefined, inner);
        const hasScope = eRefScope && v !== null && typeof v === 'object';
        const integer = hasScope ? intValueOf(keyItem) : undefined;
        const name = integer ?? (hasScope ? textValue(keyItem) : undefined);
        // A string key is preserved verbatim (see the doc above) — never
        // converted to an integer the way a plain-object property is — so
        // nested descent from it must use the same strict,
        // non-declaration-order matching `fromJS()`'s own string-key
        // conversion does (see `nestActiveScope()`'s own doc), not the
        // relaxed one a genuinely already-integer key safely gets.
        const nestedScope =
          hasScope && name !== undefined
            ? nestActiveScope(eRefScope, name, integer !== undefined)
            : undefined;
        return [keyItem, _fromJS(v, options, true, exts, nestedScope, inner)];
      })
    );
  }

  if (Array.isArray(value)) {
    // Elements are positioned by index against a fixed-shape array type —
    // the same way `annotateERefKeys()` walks a decoded array, so a
    // `toJS()` → `fromJS()` round trip converts back exactly the names it
    // labeled (see `cddl/eRefScope.ts`'s `ERefArrayScope`).
    const inner = enterContainer(depth, options);
    const length = lengthOf(value);
    const items: CborItem[] = [];
    // Not with `map()`: that leaves holes in the result, which are `undefined`
    // here as for `JSON.stringify()`, and takes more of the stack
    for (let i = 0; i < length; i++) {
      const scope = elementActiveScope(eRefScope, i, length);
      items.push(_fromJS(value[i], options, true, exts, scope, inner));
    }
    return new CborArray(items);
  }

  if (builtin && !exts.allowsAnyObject) failForBuiltin(builtin.name);

  if (typeof value === 'object') {
    const inner = enterContainer(depth, options);
    const entries: [CborItem, CborItem][] = [];
    // `false`: a JS property name is always a string that could equally be
    // preserved as a literal text key by a same-alternative wildcard whose
    // own key type matches text — declaration order alone can't tell which
    // shape the author meant (see `cddl/eRefScope.ts`'s own module doc), so
    // this must use the strict, non-relaxed matching, unlike the annotation
    // direction's own `scopeNameToValue()` calls.
    const localNames = eRefScope?.pos.map
      ? scopeNameToValue(eRefScope.schema, eRefScope.pos.map, false)
      : undefined;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const keyItem =
        eRefKeyItemFor(k, localNames, eRefScope?.schema) ??
        new CborTextString(k);
      const nestedScope =
        eRefScope && v !== null && typeof v === 'object'
          ? nestActiveScope(eRefScope, k, false)
          : undefined;
      entries.push([
        keyItem,
        _fromJS(v, options, true, exts, nestedScope, inner),
      ]);
    }
    return new CborMap(entries);
  }

  throw new TypeError(`fromJS: unsupported value type: ${typeof value}`);
}

/**
 * There is more than one way to write a `Set` or `Date` in CBOR, so it takes
 * an extension to choose one. As objects they would become `{}`, without what
 * they contain, and so would a `Map` that can't be read.
 */
function failForBuiltin(name: BuiltinObject['name']): never {
  if (name === 'Map')
    throw new TypeError(
      "fromJS: can't read the entries of a Map that is wrapped in a Proxy"
    );
  const hint =
    name === 'Date'
      ? bundledExtensionHint('dt_as_Date')
      : externalExtensionHint('set', '@cbortech/set-map-extensions');
  throw new TypeError(
    `fromJS: a ${name} requires an extension that is not enabled; ${hint}`
  );
}

/**
 * The `length` of `array` as `array.map()` reads it. That of a `Proxy` can be
 * anything, and must not lead to a loop that doesn't end.
 */
function lengthOf(array: readonly unknown[]): number {
  const length = Math.max(Math.trunc(array.length) || 0, 0);
  if (length > MAX_ARRAY_LENGTH) throw new RangeError('Invalid array length');
  return length;
}

/**
 * `FromJSOptions.eRefKeys` support: resolve a plain object's own property
 * name to the integer key it names, via the *current position's own*
 * `scopeNameToValue()` result (see `cddl/eRefScope.ts`) — already
 * restricted to unambiguous, member-key-position names reachable from
 * this exact position, not the whole schema. Returns `undefined` (falling
 * through to the ordinary `CborTextString` key) for a name this scope
 * doesn't know, or when there's no scope in effect at all.
 *
 * The resulting key is only *labeled* `e'name'` (a `CborERefUint`/
 * `CborERefNint`) when `resolvesGloballyTo()` confirms `e'name'` would
 * resolve back to this exact value via `parseAppString()`'s own,
 * genuinely schema-wide table too — otherwise the position-local value is
 * still correct and still used, just as a plain, unlabeled integer (a
 * `CborUint`/`CborNint`), so it always round-trips through `fromCDN()`
 * against the same schema instead of risking `e'name'` notation that
 * fails to re-parse, or re-parses to a different value, there.
 */
function eRefKeyItemFor(
  name: string,
  localNames: ReadonlyMap<string, bigint> | undefined,
  schema: CddlSchema | undefined
): CborItem | undefined {
  const value = localNames?.get(name);
  if (value === undefined) return undefined;
  if (schema && resolvesGloballyTo(schema, name, value))
    return createERefNode(value, name);
  return value >= 0n ? new CborUint(value) : new CborNint(value);
}

// ─── Replacer helper ────────────────────────────────────────────────────────

type _FnReplacer = (this: unknown, key: unknown, value: unknown) => unknown;
type _Replacer = _FnReplacer | (string | number)[];

/**
 * True for values that _fromJS handles via a dedicated branch (not
 * Object.entries), except those that contain other values and what
 * `builtinObjectOf()` recognises.
 */
function _isNativelyHandled(v: object): boolean {
  return (
    ArrayBuffer.isView(v) ||
    v instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' &&
      v instanceof SharedArrayBuffer) ||
    v instanceof Number ||
    v instanceof Boolean ||
    v instanceof String ||
    isBoxedBigInt(v) ||
    v instanceof Tag.Null ||
    v instanceof Tag.Undefined ||
    v instanceof Simple
  );
}

/** As in `_fromJS()`, where a tag is a container as well. */
function enterMap(
  isTagged: boolean,
  depth: number,
  limit: { maxDepth?: number }
): number {
  return enterContainer(isTagged ? enterContainer(depth, limit) : depth, limit);
}

function withTagOf(source: object, result: object): object {
  if (Tag.symbol in source)
    (result as Record<symbol, unknown>)[Tag.symbol] = source[Tag.symbol];
  return result;
}

/** To be called with `withMethodCache()`, for which see `fromJS()`. */
export function _applyReplacer(
  value: unknown,
  replacer: _Replacer,
  settings: ReplacerSettings = {}
): unknown {
  const { extensions, undefinedOmits, builtinExtensions, maxDepth } = settings;
  const limit = { maxDepth };
  maxDepthOf(limit);
  // Only isJSType hooks are consulted below; filter once, not per node.
  const jsTypeExts: readonly CborExtension[] = [
    ...(extensions ?? []),
    ...resolveBuiltinExtensions(builtinExtensions),
  ].filter((ext) => ext.isJSType !== undefined);

  /** True for a value that the `fromJS()` of an extension converts. */
  function isExtensionOwned(v: unknown): boolean {
    return jsTypeExts.some((ext) => ext.isJSType!(v));
  }

  /** True when a replacer/reviver result should cause the entry to be dropped. */
  function _omits(v: unknown): boolean {
    return v === CBOR_OMIT || (undefinedOmits === true && v === undefined);
  }

  if (Array.isArray(replacer)) {
    const allowed = (replacer as (string | number)[]).map(String);
    function filterKeys(
      v: unknown,
      depth: number,
      callsToJSON = true
    ): unknown {
      if (v === null || typeof v !== 'object') return v;
      if (v instanceof MapEntries) {
        const inner = enterContainer(depth, limit);
        return MapEntries.from(
          v,
          ([k, val]) => [k, filterKeys(val, inner)] as [unknown, unknown]
        );
      }
      if (Array.isArray(v)) {
        // Also an array can be of a class that an extension converts
        if (isExtensionOwned(v)) return v;
        const inner = enterContainer(depth, limit);
        const length = lengthOf(v);
        const result: unknown[] = [];
        // Not with `map()`, which leaves holes in the result
        for (let i = 0; i < length; i++) result.push(filterKeys(v[i], inner));
        return result;
      }
      // Tagged objects, except for a Map, pass through so fromJS can encode the
      // tag natively.
      const isTagged = Tag.symbol in (v as object);
      if (isTagged && !mayBeMap(v)) return v;
      // Built-in types pass through so fromJS can handle them natively.
      if (_isNativelyHandled(v as object)) return v;
      // Extension-owned values pass through so fromJS can handle them natively.
      if (isExtensionOwned(v)) return v;
      const enter = () => enterMap(isTagged, depth, limit);
      const builtin = builtinObjectOf(v, enter);
      if (builtin?.readEntries) {
        const inner = enter();
        return withTagOf(
          v,
          new Map(
            builtin.readEntries().map(([k, val]) => [k, filterKeys(val, inner)])
          )
        );
      }
      // An error in fromJS, or as above
      if (builtin || isTagged) return v;
      // Plain objects only: honor toJSON() first (matches JSON.stringify semantics).
      const proto = Object.getPrototypeOf(v as object) as unknown;
      if (proto === Object.prototype || proto === null) {
        const toJSON = (v as Record<string, unknown>)['toJSON'];
        // Only once for each value, as JSON.stringify does
        if (callsToJSON && typeof toJSON === 'function')
          return filterKeys((toJSON as () => unknown).call(v), depth, false);
      }
      const inner = enterContainer(depth, limit);
      const result: Record<string, unknown> = {};
      for (const k of allowed) {
        if (Object.prototype.hasOwnProperty.call(v, k))
          setOwn(
            result,
            k,
            filterKeys((v as Record<string, unknown>)[k], inner)
          );
      }
      return result;
    }
    return filterKeys(value, 0);
  }

  const fn = replacer as _FnReplacer;
  function applyFn(
    val: unknown,
    key: unknown,
    holder: unknown,
    depth: number
  ): unknown {
    // Call toJSON() only on plain objects (proto === Object.prototype or null).
    // Non-plain objects (Date, TypedArray, extension-backed classes…) pass
    // through so fromJS extensions can handle them; MapEntries is also skipped
    // so its integer keys and structure are preserved for CBOR encoding.
    if (
      val !== null &&
      typeof val === 'object' &&
      !(val instanceof MapEntries)
    ) {
      const proto = Object.getPrototypeOf(val as object) as unknown;
      if (proto === Object.prototype || proto === null) {
        const toJSON = (val as Record<string, unknown>)['toJSON'];
        if (typeof toJSON === 'function')
          val = (toJSON as (k: unknown) => unknown).call(val, key);
      }
    }
    val = fn.call(holder, key, val);
    if (val !== null && typeof val === 'object') {
      // Tagged objects, except for a Map, pass through so fromJS can encode the
      // tag natively.
      const isTagged = Tag.symbol in (val as object);
      if (isTagged && !mayBeMap(val)) return val;
      if (val instanceof MapEntries) {
        const inner = enterContainer(depth, limit);
        const result = new MapEntries();
        for (const [k, v] of val) {
          const newV = applyFn(v, k, val, inner);
          if (!_omits(newV)) result.push([k, newV]);
        }
        return result;
      }
      if (Array.isArray(val)) {
        // Also an array can be of a class that an extension converts
        if (isExtensionOwned(val)) return val;
        const inner = enterContainer(depth, limit);
        const length = lengthOf(val);
        const result: unknown[] = [];
        // Not with `map()`, which leaves out holes: `fn` gets `undefined` for them
        for (let i = 0; i < length; i++) {
          const child = applyFn(val[i], String(i), val, inner);
          // CBOR.OMIT / undefined-omits in arrays → null (matches JSON.stringify).
          result.push(_omits(child) ? null : child);
        }
        return result;
      }
      // Built-in types pass through to fromJS unchanged.
      if (_isNativelyHandled(val as object)) return val;
      // Extension-owned values pass through so fromJS can handle them natively.
      if (isExtensionOwned(val)) return val;
      const enter = () => enterMap(isTagged, depth, limit);
      const builtin = builtinObjectOf(val, enter);
      if (builtin?.readEntries) {
        const inner = enter();
        const result = new Map<unknown, unknown>();
        for (const [k, v] of builtin.readEntries()) {
          const newV = applyFn(v, k, val, inner);
          if (!_omits(newV)) result.set(k, newV);
        }
        return withTagOf(val as object, result);
      }
      // An error in fromJS, or as above
      if (builtin || isTagged) return val;
      const inner = enterContainer(depth, limit);
      const result: Record<string, unknown> = {};
      for (const k of Object.keys(val as object)) {
        const child = applyFn(
          (val as Record<string, unknown>)[k],
          k,
          val,
          inner
        );
        if (!_omits(child)) setOwn(result, k, child);
      }
      return result;
    }
    return val;
  }
  return applyFn(value, '', { '': value }, 0);
}
