/**
 * Position-aware `e'...'` name resolution (draft-ietf-cbor-edn-e-ref), used
 * by both `fromJS()`'s `eRefKeys` direction and `annotateERefKeys()`'s own
 * post-validation labeling — see `js/fromJS.ts` and `extensions/eref.ts`
 * for how each one drives this module.
 *
 * `getERefTables()` (`eref.ts`) builds one flat, whole-schema name table —
 * correct for `e'name'`'s own CDN *parse* direction (`byName`), since a
 * genuinely ambiguous or unreachable name simply fails to parse there. It
 * is **not** enough on its own for either the JS→CBOR (`fromJS()`) or the
 * annotation (`annotateERefKeys()`) direction: `fromJS()` *constructs* the
 * CBOR key from a JS property name before any validation happens, and
 * `annotateERefKeys()`'s own labeling must stay reversible through
 * `fromJS()` for a `toJS()` → `fromJS()` round trip to reproduce the exact
 * same wire bytes — so both directions need a name bound *anywhere* in the
 * schema, even in a rule the value has no structural relationship to,
 * *not* to convert/relabel, or the result silently diverges from the
 * original (a text key rewritten as an unrelated integer key, or vice
 * versa) rather than merely carrying a wrong display label.
 *
 * This module instead tracks which CDDL type actually governs the current
 * position in the value tree being walked — starting from the schema's own
 * root rule (or an explicit `ValidateOptions.rule`) and descending through
 * map types the same way the caller itself descends through nested plain
 * objects/maps — so a name is only ever eRefKeys-eligible at a position the
 * schema's own structure actually reaches. A position whose own type is a
 * `/`/`//` choice between *differently-shaped* alternatives (e.g. a
 * discriminated union) keeps every alternative **separate** rather than
 * merging their entries into one list (as a `Shape`, which doesn't multiply
 * them out — see `shape.ts`) — a name used as a plain text key in
 * one alternative and as an `&(name: value)` binding in another must not be
 * converted, since which alternative the data actually matches isn't known
 * without validating it (something this module deliberately doesn't
 * attempt — see `scopeNameToValue()`'s own doc for exactly how this is
 * decided).
 *
 * *Within* one alternative, though, an open/wildcard member key (e.g. a
 * `* tstr => any` catch-all, RFC 9290's own idiom for "any other field") no
 * longer blocks every name in that same alternative — only a member key at
 * or after it in the alternative's own declared order. `validation/maps.ts`
 * assigns each wire key to a group entry in declaration order — an entry
 * earlier in the source gets first claim on any key it can match, before a
 * later, more permissive one (the wildcard) ever sees it, and only passes
 * the key on where the map wouldn't match otherwise (`mapAssignment.ts`) —
 * so a name declared *before* the wildcard is exactly as safe as if the
 * wildcard weren't there at all, while one declared *after* it isn't (the
 * wildcard could have already claimed that wire key first) — see
 * `isOpenEntry()`'s own doc for the full reasoning. Declaration order
 * alone isn't the whole rule, though: the validator only lets an entry
 * claim a key whose *value* also matches that entry's type, passing it on
 * otherwise. Annotation, which has the decoded data, applies exactly that
 * via the validator's own traced assignment (`traceMapGroup()`, used by
 * `extensions/eref.ts`); the schema-only functions here remain for
 * `fromJS()`, which has no such data before it converts.
 *
 * That declaration-order relaxation is sound only for resolving an
 * *already-typed* wire value — annotating an existing integer key/value
 * with its name (`annotateERefKeys()`), since a text-matching wildcard like
 * `* tstr => any` structurally can't have consumed an *integer* wire key
 * first regardless of where it's declared. It is **not** sound for
 * `fromJS()`'s own forward direction: converting a JS property name —
 * always a string — into an integer key. There, if the wildcard's own key
 * type also matches text, that exact string is just as validly a literal
 * text key claimed by the wildcard as it is the named entry's integer
 * value; declaration order doesn't resolve this, because `fromJS()` is
 * *choosing* which shape the JS property becomes, not discovering it from
 * a value whose wire type is already fixed. Every function below that
 * depends on this distinction therefore takes an optional
 * `respectDeclarationOrder` parameter (default `true`, the relaxed
 * behavior above); `fromJS()` passes `false` for its own string-key
 * conversion and any nested-scope descent driven by it, falling back to
 * the older, blanket "any open entry anywhere in this alternative blocks
 * every name in it" behavior instead.
 *
 * Scope: deliberately conservative, not a full CDDL type resolver. It
 * understands map types (`{...}`), parenthesized types, and references to
 * other rules (including their `/=`/`//=` extensions) — enough for
 * realistic schemas built from named map rules. It also descends through
 * *fixed-shape* array types (`[a, b, c]`, including spliced-in group
 * references like `[Headers, payload]`) positionally, element by element —
 * but only when no array entry carries an occurrence indicator, since
 * `?`/`*`/`+` would make "which entry does element *i* belong to" depend on
 * matching the data (see `ERefArrayScope`'s own doc). It does **not**
 * attempt: generic type arguments (`rule<T>`/`rule<int>`), `~unwrap`, or
 * tagged types. Whenever a type can't be resolved this way, the affected position
 * (and everything nested inside it) simply has no eRefKeys-eligible names
 * at all — never a *wrong* guess, only a missed one; a name that isn't
 * converted here still becomes an ordinary text-string key, exactly like
 * any other property name the schema never named at all.
 */

import type { CddlSchema } from './schema';
import type {
  CddlGroup,
  CddlGroupEntry,
  CddlMemberKey,
  CddlRule,
  CddlType,
  CddlType1,
  CddlType2,
} from './ast';
import type { CborItem } from '../ast/CborItem';
import { getERefTables, literalIntOfType } from './eref';
import { getPreludeRules } from './prelude';
import { itemMatchesType } from './validator';
import { plainTextSpelling } from './validation/mapGroups';
import type { ValidateOptions } from './validation/options';
import { typesOfBody } from './validation/rules';
import {
  GroupShapes,
  alwaysBefore,
  anyOf,
  membersBefore,
  membersByIndex,
  membersOf,
  someMember,
  type Shape,
} from './shape';

/** A group entry with a member key of its own. */
type KeyedEntry = Extract<CddlGroupEntry, { kind: 'entry' }> & {
  readonly memberKey: CddlMemberKey;
};

/**
 * The CDDL type governing one position in a JS value tree — opaque outside
 * this module; obtain one via `resolveRootScope()`, then `resolveNestedScope()`
 * for each property that itself holds a nested object.
 */
export interface ERefScope {
  /**
   * Every alternative this position's type could resolve to — one per
   * `/`/`//` choice alternative (including every `/=`/`//=` extension of
   * the rule), each being *that* alternative's own complete group entries.
   * Kept separate, not merged into one flat list, so `scopeNameToValue()`
   * can tell "this name means the same thing in every alternative that
   * mentions it, and isn't plain text in any of them" (safe) apart from
   * "different alternatives disagree about it" (unsafe) — see the module
   * doc.
   */
  readonly shape: Shape<KeyedEntry>;
}

/**
 * The scope for the schema's own root rule (or `ruleName`, matching
 * `ValidateOptions.rule` — `fromJS()`'s own eRefKeys resolution should
 * start from the same rule the caller will actually validate against).
 * `undefined` when the named rule doesn't exist, isn't a map type, or
 * can't be resolved this way at all — see the module doc's Scope note.
 */
export function resolveRootScope(
  schema: CddlSchema,
  ruleName?: string
): ERefScope | undefined {
  const name = ruleName ?? schema.root?.name;
  if (!name) return undefined;
  return mapScopeOfType(schema, ruleRefType(name));
}

/**
 * The CDDL type governing an *array* position — the counterpart of
 * `ERefScope` for a value that is a `CborArray`/JS array rather than a
 * map/object. Each alternative in it is one positional list of element types
 * (kept separate, the same way `ERefScope.shape` does). Only produced for arrays whose every entry
 * is exactly one element (no `?`/`*`/`+`), so element *i* of an array of
 * length *n* is governed by entry *i* of every alternative of length *n* —
 * no matching against the data required. An alternative of a different
 * length simply can't be the one the data matched, so it's skipped
 * (`resolveElementPosition()`).
 */
export interface ERefArrayScope {
  readonly shape: Shape<CddlType>;
}

/**
 * Everything known about one position in the value tree: its scope if the
 * value there is a map (`map`), and its positional element types if it's an
 * array (`array`). Both may be set when the governing type is a `/` choice
 * between a map and an array; the walker uses whichever matches the value
 * actually found there.
 */
export interface ERefPosition {
  readonly map?: ERefScope;
  readonly array?: ERefArrayScope;
}

/** A position nothing is known about — no names apply anywhere below it. */
export const NO_POSITION: ERefPosition = {};

/**
 * `resolveRootScope()`'s own counterpart covering an array root too —
 * e.g. `COSE_Sign1 = [protected: …, unprotected: header_map, …]`.
 */
export function resolveRootPosition(
  schema: CddlSchema,
  ruleName?: string
): ERefPosition {
  const name = ruleName ?? schema.root?.name;
  if (!name) return NO_POSITION;
  return positionOfType(schema, ruleRefType(name));
}

/**
 * `resolveNestedScope()`'s own counterpart covering an array value too —
 * the position of `identifier`'s own value within map scope `scope`.
 */
export function resolveNestedPosition(
  schema: CddlSchema,
  scope: ERefScope,
  identifier: string | bigint,
  respectDeclarationOrder = true
): ERefPosition {
  const merged = matchingValueType(
    schema,
    scope,
    identifier,
    respectDeclarationOrder
  );
  return merged ? positionOfType(schema, merged) : NO_POSITION;
}

/**
 * The position of element `index` within an array of `length` elements
 * governed by `arrayScope` — the union of entry `index`'s own type across
 * every alternative of exactly that length (see `ERefArrayScope`'s own
 * doc). `NO_POSITION` when no alternative has that length.
 */
export function resolveElementPosition(
  schema: CddlSchema,
  arrayScope: ERefArrayScope,
  index: number,
  length: number
): ERefPosition {
  const types = elementTypes(arrayScope.shape, length)?.[index];
  return types ? positionOfType(schema, mergeTypes([...types])) : NO_POSITION;
}

/**
 * `membersByIndex()` of an array shape, remembered (also that there is none): it
 * is asked for once per element of the same array.
 */
function elementTypes(
  shape: Shape<CddlType>,
  length: number
): readonly ReadonlySet<CddlType>[] | undefined {
  let byLength = elementTypesOf.get(shape);
  if (!byLength) elementTypesOf.set(shape, (byLength = new Map()));
  if (!byLength.has(length))
    byLength.set(length, membersByIndex(shape, length));
  return byLength.get(length);
}

const elementTypesOf = new WeakMap<
  Shape<CddlType>,
  Map<number, readonly ReadonlySet<CddlType>[] | undefined>
>();

/**
 * The e-ref name a member key gives the integer key `keyValue` it
 * consumed — the member's own `&(name: value)` binding for that value (from
 * a fully literal enum group, the only kind that pins the key down to one
 * named value), or a bare reference to a constant rule with that value.
 * `undefined` for any other member key (a bareword/literal key, a wildcard,
 * a controlled or non-literal key), or when the reference is a generic
 * parameter (`paramBound`), which names no rule at all.
 */
export function memberKeyName(
  schema: CddlSchema,
  mk: CddlMemberKey,
  keyValue: bigint,
  paramBound: (name: string) => boolean
): string | undefined {
  if (mk.kind !== 'type1' || mk.key.op) return undefined;
  const t2 = mk.key.target;
  if (t2.kind === 'enum' && t2.group.kind === 'group') {
    if (!enumGroupIsFullyLiteral(t2.group)) return undefined;
    const names = new Set(
      literalEnumBindings(t2.group)
        .filter(([, v]) => v === keyValue)
        .map(([n]) => n)
    );
    return names.size === 1 ? [...names][0] : undefined;
  }
  if (t2.kind === 'ref' && !t2.genericArgs?.length && !paramBound(t2.name))
    return getERefTables(schema).ruleConstantValues.get(t2.name) === keyValue
      ? t2.name
      : undefined;
  return undefined;
}

/** A type that is just a reference to rule `name` (the validation root). */
export function ruleRefType(name: string): CddlType {
  return {
    kind: 'type',
    start: 0,
    end: 0,
    alternatives: [
      {
        kind: 'type1',
        start: 0,
        end: 0,
        target: { kind: 'ref', name, start: 0, end: 0 },
      },
    ],
  };
}

/**
 * `type`'s own fixed-shape array alternatives (see `ERefArrayScope`), or
 * `undefined` when it may be an array of some other shape.
 */
export function arrayScopeOfType(
  schema: CddlSchema,
  type: CddlType
): ERefArrayScope | undefined {
  const { arrays, arrayShapes } = resolutionsOf(schema);
  const groups = arrays.of(type);
  const shape = groups && arrayShapes.ofAny(groups);
  return shape && { shape };
}

/**
 * For each of a decoded array's `items`, the types governing it in the
 * alternatives of `arrayScopes` that all `items` actually satisfy — same
 * length, and every element matching its own entry's type. An element whose
 * check runs out of budget keeps its alternative (including an extra
 * alternative only ever makes annotation more conservative, never wrong).
 */
export function matchingElementTypes(
  schema: CddlSchema,
  arrayScopes: readonly ERefArrayScope[],
  items: readonly CborItem[],
  options?: ValidateOptions,
  passOn?: boolean
): readonly (readonly CddlType[])[] {
  const none = items.map(() => []);
  if (arrayScopes.length === 0) return none;
  const shape = anyOf(arrayScopes.map((scope) => scope.shape));
  // Only match elements against types that can be at their place at all.
  const possible = elementTypes(shape, items.length);
  if (!possible) return none;
  const matching = membersByIndex(
    shape,
    items.length,
    (type, i) =>
      possible[i]!.has(type) &&
      itemMatchesType(schema, items[i]!, type, options, passOn) !== false
  );
  return matching?.map((types) => [...types]) ?? none;
}

/** The position governed by `type` — a map scope, array scope, or both. */
function positionOfType(schema: CddlSchema, type: CddlType): ERefPosition {
  return {
    map: mapScopeOfType(schema, type),
    array: arrayScopeOfType(schema, type),
  };
}

/**
 * `type`'s own `/` alternatives with parentheses and (non-generic) type-rule
 * references expanded in place — including every `/=` extension of a
 * referenced rule — so each result is a `type1` that is neither of those.
 * A controlled alternative (`bstr .cbor T`) is kept whole, never looked
 * into. `undefined` when some alternative can't be expanded this way (a
 * generic reference, a rule defined nowhere, or a group rule referenced as
 * a type). A reference cycle contributes no alternatives of its own.
 */
export function typeAlternatives(
  schema: CddlSchema,
  type: CddlType
): readonly CddlType1[] | undefined {
  return resolutionsOf(schema).alternatives.of(type);
}

/** One `CddlType` whose alternatives are all of `types`' own, combined. */
export function mergeTypes(types: readonly CddlType[]): CddlType {
  if (types.length === 1) return types[0]!;
  return {
    kind: 'type',
    start: types[0]!.start,
    end: types[types.length - 1]!.end,
    alternatives: types.flatMap((t) => t.alternatives),
  };
}

/**
 * Name → value, from every `&(name: value)`/bare-constant-reference entry
 * directly at a member-key position among `scope`'s own alternatives (not
 * entries nested inside a further nested map) — the names `fromJS()` may
 * convert *this* object's own direct property names against.
 *
 * A name is included only when it's *consistently* eRefKeys-eligible
 * across every one of `scope`'s own alternatives: excluded entirely if
 * *any* alternative uses it as a plain bareword/quoted-text member key
 * (that alternative wants a literal text key there, and which alternative
 * the JS value being converted actually corresponds to isn't known without
 * validating it — something this module doesn't attempt), and excluded if
 * the alternatives that *do* bind it via `&(name: value)`/a bare
 * constant-rule reference disagree on the value. An alternative that
 * doesn't mention the name at all is simply silent on it, not a conflict.
 *
 * A `&(name: value)` binding's own value is computed fresh per scope —
 * unlike a bare reference to a constant rule (`? group_mode => bool`),
 * whose value comes from the rule's own, genuinely schema-wide definition,
 * so it's looked up via `getERefTables(schema).ruleConstantValues` — never
 * plain `byName`, which also mixes in any `&(name: value)` enum *label*
 * bound to `name` elsewhere in the schema (irrelevant here: a bare type
 * reference names a *rule*, not "this spelling however it's used
 * anywhere" — see `ruleConstantValues`'s own doc).
 *
 * This *value* is safe to use positionally as-is — it's exactly the
 * integer this position's own schema names, independent of anything
 * elsewhere in the document. Whether the resulting key should also be
 * *labeled* `e'name'` is a separate question `resolvesGloballyTo()`
 * answers — see its own doc for why.
 *
 * `respectDeclarationOrder` (default `true`) controls whether a name
 * declared before a same-alternative wildcard is included per that
 * relaxation — see the module doc's own note on why `fromJS()` must pass
 * `false` here instead, falling back to the plain "any open entry anywhere
 * in this alternative excludes every name in it" behavior.
 */
export function scopeNameToValue(
  schema: CddlSchema,
  scope: ERefScope,
  respectDeclarationOrder = true
): ReadonlyMap<string, bigint> {
  // Asked for once per key of the same map
  const { namesInOrder, namesInAnyOrder } = resolutionsOf(schema);
  const known = respectDeclarationOrder ? namesInOrder : namesInAnyOrder;
  let names = known.get(scope.shape);
  if (!names) {
    names = namesOfShape(schema, scope.shape, respectDeclarationOrder);
    known.set(scope.shape, names);
  }
  return names;
}

/** `scopeNameToValue()`. */
function namesOfShape(
  schema: CddlSchema,
  shape: Shape<KeyedEntry>,
  respectDeclarationOrder: boolean
): ReadonlyMap<string, bigint> {
  const isOpen = (entry: KeyedEntry): boolean => isOpenEntry(schema, entry);
  const anyOpen = someMember(shape, isOpen);
  if (anyOpen && !respectDeclarationOrder) return new Map();

  const values = new Map<string, Set<bigint>>();
  for (const entry of membersBefore(shape, isOpen))
    for (const [name, value] of boundNames(schema, entry)) {
      let vals = values.get(name);
      if (!vals) values.set(name, (vals = new Set()));
      vals.add(value);
    }
  const plainTextNames = new Set<string>();
  for (const entry of membersOf(shape)) {
    const plain = plainTextSpelling(entry.memberKey);
    if (plain !== undefined) plainTextNames.add(plain);
  }

  const result = new Map<string, bigint>();
  for (const [name, vals] of values) {
    if (vals.size !== 1) continue; // conflicting values across alternatives
    if (plainTextNames.has(name)) continue; // plain text in some alternative
    const value = vals.values().next().value!;
    // The data might match any alternative; an open one only resolves a wire
    // key to `name` if it binds `name` itself ahead of its own wildcard
    // (which would otherwise claim that key first, meaning something else).
    // A closed alternative that doesn't mention the name can't hold that key
    // at all, so it stays silent.
    const binds = (entry: KeyedEntry): boolean =>
      boundNames(schema, entry).some(([n, v]) => n === name && v === value);
    if (anyOpen && !alwaysBefore(shape, isOpen, binds)) continue;
    result.set(name, value);
  }
  return result;
}

/** The names `entry`'s member key gives integer keys, with their values. */
function boundNames(
  schema: CddlSchema,
  entry: KeyedEntry
): readonly (readonly [string, bigint])[] {
  const mk = entry.memberKey;
  if (mk.kind !== 'type1') return [];
  const t2 = mk.key.target;
  if (t2.kind === 'enum' && t2.group.kind === 'group')
    return literalEnumBindings(t2.group);
  if (t2.kind === 'ref' && !t2.genericArgs?.length) {
    const value = getERefTables(schema).ruleConstantValues.get(t2.name);
    if (value !== undefined) return [[t2.name, value]];
  }
  return [];
}

/**
 * Whether the member key of `entry` isn't fully pinned down to either a
 * literal text/bareword key or a specific `&(name: value)`/constant-rule
 * binding — e.g. a wildcard `* tstr => any` catch-all, or a key qualified by
 * a range/control operator. An alternative with such an entry is *open*.
 *
 * CDDL map-group matching in this library (`validation/maps.ts`'s own
 * `exploreMap`) assigns each wire key to a group entry *in declaration
 * order*: an earlier entry of an alternative gets first claim on any wire
 * key it can match, before a later, more permissive entry (a wildcard, say)
 * ever gets a chance at it, and only passes the key on where the map
 * wouldn't match otherwise (see `mapAssignment.ts`). So
 * an entry *before* the first open one is safe to resolve exactly as
 * written: no wire key it could match was ever at risk of being consumed by
 * something less specific first. An entry *after* it, though, might never
 * actually be reached — the wire key it names could just as well have
 * already been claimed by the open entry instead, the same "wrong
 * alternative" risk `scopeNameToValue()`'s own doc describes for a
 * `/`-choice, just within one alternative's own declared order rather than
 * across separate ones — so it's excluded the same way an unrecognized/open
 * construct always is throughout this module.
 */
function isOpenEntry(schema: CddlSchema, entry: KeyedEntry): boolean {
  const mk = entry.memberKey;
  if (mk.kind === 'bareword' || mk.kind === 'value') return false;
  if (mk.key.op) return true;
  const t2 = mk.key.target;
  // e.g. `&(raw: tstr)`: not a closed set of literal values
  if (t2.kind === 'enum' && t2.group.kind === 'group')
    return !enumGroupIsFullyLiteral(t2.group);
  // Anything else (`* tstr => any`, a generic ref, …) is open
  return !(
    t2.kind === 'ref' &&
    !t2.genericArgs?.length &&
    getERefTables(schema).ruleConstantValues.has(t2.name)
  );
}

/**
 * Whether `name` labeling `value` here would also resolve the *same* way
 * through `parseAppString()` (`e'name'`'s own parse direction), which
 * consults `getERefTables(schema).byName` — a single, genuinely
 * schema-wide table, unlike `scopeNameToValue()`'s own position-scoped
 * one. A name can be locally unambiguous at one member-key position (safe
 * to use as *this* key's integer value — see `scopeNameToValue()`) while
 * being bound to a *different* value, or ambiguously to more than one, at
 * some other, unrelated member-key position elsewhere in the same schema.
 * Labeling the key `e'name'` in that case would round-trip incorrectly (or
 * not at all) through `fromCDN()` against the very same schema, so
 * `fromJS()` only does so when this returns `true` — otherwise the key
 * still gets the correct integer value, just as a plain, unlabeled
 * integer (see `js/fromJS.ts`'s own use of this).
 */
export function resolvesGloballyTo(
  schema: CddlSchema,
  name: string,
  value: bigint
): boolean {
  return getERefTables(schema).byName.get(name) === value;
}

/**
 * `scopeNameToValue()`'s own result, inverted — dropping any value bound to
 * more than one *different* name at this position, since picking either
 * would be an arbitrary, unjustified choice this position's own schema
 * doesn't actually make (each individual name is still unambiguous on its
 * own — see `scopeNameToValue()`'s own doc — this is only about two
 * *different* names colliding on the same value). Used wherever a caller
 * already has an integer *value* (not a name) — e.g. an already-decoded map
 * key, or a `MapEntries` entry whose key is a plain number rather than a
 * string — and needs to know which name, if any, unambiguously describes
 * it at this position, so it can resolve a nested scope for that entry's
 * own value the same way a literal string key's name would (see
 * `extensions/eref.ts` and `js/fromJS.ts`'s own uses).
 */
export function scopeValueToName(
  schema: CddlSchema,
  scope: ERefScope
): ReadonlyMap<bigint, string> {
  const byValue = new Map<bigint, string>();
  const ambiguous = new Set<bigint>();
  for (const [name, value] of scopeNameToValue(schema, scope)) {
    if (byValue.has(value)) {
      ambiguous.add(value);
      continue;
    }
    byValue.set(value, name);
  }
  for (const value of ambiguous) byValue.delete(value);
  return byValue;
}

/**
 * The scope for `identifier`'s own nested value — matching, across every
 * one of `scope`'s own alternatives, an entry whose member key is either a
 * literal bareword/quoted-text key equal to `identifier` (a `string`), the
 * `&(name: value)`/bare-reference entry that names it (only when
 * `identifier` is itself one of `scope`'s own `scopeNameToValue()` names),
 * *or* a differently-spelled member key that resolves to that exact same
 * integer value — e.g. a literal `1: …` entry in one alternative and
 * `&(data: 1) => …` in another both govern the same wire position, even
 * though only the second one *names* it. Passing `identifier` as a
 * `bigint` instead skips name resolution entirely and matches purely by
 * that integer value — for a wire key with no name of its own at all, e.g.
 * a literal `1: &(AES-CCM-16-64-128: 10)` entry, whose value can still be
 * resolved this way even though the key `1` itself was never eRefKeys
 * -eligible (see `extensions/eref.ts`'s own use of this for exactly this
 * case). Every matching entry's own value type is resolved into the
 * nested scope's own alternatives (kept separate from each other the same
 * way `scope`'s own were — see the module doc); `undefined` when nothing
 * matches `identifier` at all, when what matches doesn't resolve to a map
 * type anywhere, or when an open/wildcard member key (`isOpenEntry()`)
 * at or before the matching entry, *within that same alternative*, could
 * equally claim the same wire key with a shape this resolver can't pin
 * down — see `isOpenEntry()`'s own doc for exactly when that does and
 * doesn't apply. The object being converted might just as well belong to
 * that open entry instead of whichever named one matched literally, so
 * descending as if it definitely doesn't would risk exactly the same
 * "wrong alternative" misconversion `scopeNameToValue()`'s own doc
 * describes for `scope`'s own direct names.
 *
 * `respectDeclarationOrder` (default `true`) — see `scopeNameToValue()`'s
 * own doc; `fromJS()` passes `false` when descending from a JS property
 * name it hasn't (or can't) also convert to an integer key this same way,
 * so the nested scope it resolves stays consistent with that decision.
 */
export function resolveNestedScope(
  schema: CddlSchema,
  scope: ERefScope,
  identifier: string | bigint,
  respectDeclarationOrder = true
): ERefScope | undefined {
  const merged = matchingValueType(
    schema,
    scope,
    identifier,
    respectDeclarationOrder
  );
  return merged && mapScopeOfType(schema, merged);
}

/**
 * `identifier`'s own entries' value types, matched and merged across every
 * one of `scope`'s own alternatives the same way `resolveNestedScope()`'s
 * own doc describes (literal spelling, a named `&(name: value)`/bare-
 * reference entry, or a differently-spelled entry resolving to the same
 * integer value). A `bigint` identifier matches purely by value, skipping
 * name resolution entirely (see `resolveNestedScope()`'s own doc) — one
 * combined `CddlType` representing every alternative's own value type for
 * this position. Within one alternative, only an entry *before* that
 * alternative's own first open/wildcard one is matched — a later entry might
 * never actually be reached for a given wire key (see `isOpenEntry()`'s own
 * doc), so it's excluded the same
 * way an unrecognized construct always is. `undefined` when nothing
 * matches `identifier` at all this way. Shared by `resolveNestedScope()`
 * (resolved further into a nested map type) and `resolveValueEnumName()`
 * (resolved into a closed set of named integer constants instead — see its
 * own doc).
 */
function matchingValueType(
  schema: CddlSchema,
  scope: ERefScope,
  identifier: string | bigint,
  respectDeclarationOrder = true
): CddlType | undefined {
  const key = typeof identifier === 'string' ? identifier : undefined;
  const targetValue =
    typeof identifier === 'bigint'
      ? identifier
      : scopeNameToValue(schema, scope, respectDeclarationOrder).get(
          identifier
        );
  const { shape } = scope;
  const isOpen = (entry: KeyedEntry): boolean => isOpenEntry(schema, entry);
  const matches = (entry: KeyedEntry): boolean =>
    memberKeyMatches(schema, entry.memberKey, key, targetValue);
  // An open alternative that doesn't claim this key ahead of its own
  // wildcard could hand it to the wildcard instead — a value of some other,
  // unknown shape — so nothing can be said about it at all (the same rule
  // `scopeNameToValue()` applies to names). A closed one that doesn't
  // mention the key can't be what the data matched.
  if (
    respectDeclarationOrder
      ? !alwaysBefore(shape, isOpen, matches)
      : someMember(shape, isOpen)
  )
    return undefined;
  const entries = [...membersBefore(shape, isOpen)].filter(matches);
  return entries.length === 0
    ? undefined
    : mergeTypes(entries.map((entry) => entry.value));
}

/**
 * The name safely labeling `value` when it's the value of `identifier`'s
 * own entry within `scope` — resolving that entry's own value type
 * (`matchingValueType()`, the same position-aware matching
 * `resolveNestedScope()` uses) via `enumNamesOf()`. Symmetric with
 * `resolveNestedScope()`, but for a value whose *type* is (or resolves to)
 * a closed `&(name: value)` choice of named integer constants — e.g.
 * `? &(gp_enc_alg: -4) => &(AES-CCM-16-64-128: 10, …)` — rather than a
 * nested map. `identifier` may be a `bigint` to match purely by the key's
 * own value when it has no name of its own at all (see
 * `resolveNestedScope()`'s own doc). `undefined` when no matching entry's
 * value type names `value` this way, when any matching entry's value type
 * can't be confidently resolved (see `enumNamesOf()`'s own doc), or
 * when `scope` has an open/wildcard member key. Always uses the relaxed,
 * declaration-order-aware matching (see `scopeNameToValue()`'s own doc) —
 * every caller is on the annotation side, resolving an already-decoded
 * wire value, never `fromJS()`'s own forward conversion.
 */
export function resolveValueEnumName(
  schema: CddlSchema,
  scope: ERefScope,
  identifier: string | bigint,
  value: bigint
): string | undefined {
  const merged = matchingValueType(schema, scope, identifier);
  return merged ? enumNameOfType(schema, merged, value) : undefined;
}

/**
 * The name `type` — a value's own type, e.g. the merged types of the members that consumed it —
 * safely gives integer `value`: resolved via `enumNamesOf()`, so any
 * choice accepting the same integer under no name blocks it.
 */
export function enumNameOfType(
  schema: CddlSchema,
  type: CddlType,
  value: bigint
): string | undefined {
  return resolutionsOf(schema).enumNames.of(type)?.get(value) ?? undefined;
}

/**
 * Whether `mk` governs the same wire position as `key`/`targetValue` —
 * either by literal spelling (a bareword/quoted-text key equal to `key`,
 * matched regardless of `targetValue`, only possible when `key` is
 * defined) or, when `targetValue` is defined, by *value*: a literal
 * integer key equal to `targetValue`, an `&(name: value)`/enum entry
 * naming `targetValue` (whether or not that entry's own name is `key` —
 * two different names can both resolve to the same value, and either one
 * governs this same position), or a bare constant-rule reference whose
 * value is `targetValue`. Without this, an alternative that spells the
 * *same* wire key a different way (e.g. a literal `1: …` where another
 * alternative uses `&(data: 1) => …`) would be missed entirely, silently
 * omitting a shape that could equally apply — see `resolveNestedScope()`'s
 * own doc. `key` is `undefined` when the caller only has a raw integer
 * value and no name at all — value-based matching still applies, just
 * never the literal-spelling branches.
 */
function memberKeyMatches(
  schema: CddlSchema,
  mk: CddlMemberKey,
  key: string | undefined,
  targetValue: bigint | undefined
): boolean {
  if (mk.kind === 'bareword') return key !== undefined && mk.key === key;
  if (mk.kind === 'value') {
    if (mk.key.type === 'text')
      return key !== undefined && mk.key.value === key;
    if (mk.key.type === 'int' && targetValue !== undefined) {
      const v =
        typeof mk.key.value === 'bigint' ? mk.key.value : BigInt(mk.key.value);
      return v === targetValue;
    }
    return false;
  }
  // kind === 'type1'
  if (targetValue === undefined || mk.key.op) return false;
  const t2 = mk.key.target;
  if (t2.kind === 'enum' && t2.group.kind === 'group') {
    return literalEnumBindings(t2.group).some(
      ([name, value]) =>
        (key !== undefined && name === key) || value === targetValue
    );
  }
  if (t2.kind === 'ref' && !t2.genericArgs?.length) {
    if (key !== undefined && t2.name === key) return true;
    return (
      getERefTables(schema).ruleConstantValues.get(t2.name) === targetValue
    );
  }
  return false;
}

/** Every `name: <int literal>` entry directly in one `&(...)` literal group. */
function literalEnumBindings(group: CddlGroup): [string, bigint][] {
  const result: [string, bigint][] = [];
  for (const choice of group.choices) {
    for (const entry of choice) {
      const binding = literalEnumBinding(entry);
      if (binding) result.push(binding);
    }
  }
  return result;
}

/** `entry`'s own `name: <int literal>` binding, if it is exactly that. */
function literalEnumBinding(
  entry: CddlGroupEntry
): [string, bigint] | undefined {
  if (entry.kind !== 'entry' || !entry.memberKey) return undefined;
  const mk = entry.memberKey;
  const name =
    mk.kind === 'bareword'
      ? mk.key
      : mk.kind === 'value' && mk.key.type === 'text'
        ? mk.key.value
        : undefined;
  if (name === undefined) return undefined;
  const value = literalIntOfType(entry.value);
  return value === undefined ? undefined : [name, value];
}

/**
 * Whether every entry in `group` (an `&(...)` literal enum group used at a
 * member-key position) has a literal bareword/text name bound to a literal
 * integer value — `literalEnumBindings()`'s own contract, just checked for
 * completeness by comparing its result's length against the group's own
 * entry count. A group with even one entry that doesn't (a non-literal
 * value like `raw: tstr`, a missing/non-text member key, a nested group
 * reference, …) doesn't actually pin the key down to a closed set of
 * literal values the way `&(name: value)` normally does — effectively an
 * open/wildcard key, the same class of risk a `* tstr => any` catch-all is
 * — see `isOpenEntry()`'s own use of this.
 */
function enumGroupIsFullyLiteral(group: CddlGroup): boolean {
  let total = 0;
  for (const choice of group.choices) total += choice.length;
  return literalEnumBindings(group).length === total;
}

/** What stands for a group: a literal one, or a rule body of one entry. */
type GroupNode = CddlGroup | CddlGroupEntry;

function groupOfRule({ body }: CddlRule): GroupNode {
  return body.kind === 'entry-group' ? body.group : body;
}

function choicesOf(group: GroupNode): readonly (readonly CddlGroupEntry[])[] {
  return group.kind === 'group' ? group.choices : [[group]];
}

/** What is known about types, each only worked out once. */
class PerType<T> {
  private readonly known = new WeakMap<CddlType, { readonly result: T }>();
  constructor(private readonly compute: (type: CddlType) => T) {}

  of(type: CddlType): T {
    let known = this.known.get(type);
    if (!known) this.known.set(type, (known = { result: this.compute(type) }));
    return known.result;
  }
}

type ShapeNames = WeakMap<Shape<KeyedEntry>, ReadonlyMap<string, bigint>>;

/** What has been worked out about one schema. */
class Resolutions {
  readonly alternatives: PerType<readonly CddlType1[] | undefined>;
  readonly maps: PerType<readonly GroupNode[] | undefined>;
  readonly arrays: PerType<readonly GroupNode[] | undefined>;
  readonly enumNames: PerType<ReadonlyMap<bigint, string | null> | undefined>;
  readonly mapShapes: GroupShapes<GroupNode, CddlGroupEntry, KeyedEntry>;
  readonly arrayShapes: GroupShapes<GroupNode, CddlGroupEntry, CddlType>;
  /** `scopeNameToValue()`, with and without regard to declaration order. */
  readonly namesInOrder: ShapeNames = new WeakMap();
  readonly namesInAnyOrder: ShapeNames = new WeakMap();

  constructor(schema: CddlSchema) {
    this.alternatives = new PerType((type) => plainAlternatives(schema, type));
    this.maps = new PerType((type) => mapGroupsOf(schema, type));
    this.arrays = new PerType((type) => arrayGroupsOf(schema, type));
    this.enumNames = new PerType((type) => enumNamesOf(schema, type));
    this.mapShapes = new GroupShapes(choicesOf, (entry) =>
      mapEntryPart(schema, entry)
    );
    this.arrayShapes = new GroupShapes(choicesOf, (entry) =>
      arrayEntryPart(schema, entry)
    );
  }
}

const resolutions = new WeakMap<CddlSchema, Resolutions>();

function resolutionsOf(schema: CddlSchema): Resolutions {
  let r = resolutions.get(schema);
  if (!r) resolutions.set(schema, (r = new Resolutions(schema)));
  return r;
}

/**
 * What the alternatives of `types` come down to, in order, with parentheses
 * and references to type rules expanded in place: every `type1` that is
 * neither of those (or is controlled, and so kept whole), and every
 * group-shaped rule definition referenced, which is one `typesOfRule()` has no
 * answer for. `undefined` when a reference can't be expanded: a generic one,
 * or one `definitionsOf()` has no answer for.
 *
 * A choice is the same however often something is among it, so each rule is
 * only expanded once. That takes care of reference cycles, too. And it is a
 * loop because references can go on for longer than the call stack could
 * take.
 */
function expandTypes(
  types: readonly CddlType[],
  definitionsOf: (name: string) => readonly CddlRule[] | undefined,
  typesOfRule: (rule: CddlRule) => readonly CddlType[] | undefined
): readonly (CddlType1 | CddlRule)[] | undefined {
  const found = new Set<CddlType1 | CddlRule>();
  const expanded = new Set<string>();
  // What is left to expand, the next one last
  const left: (CddlType1 | CddlRule)[] = [];
  const add = (nodes: readonly (CddlType1 | CddlRule)[]): void => {
    for (let i = nodes.length - 1; i >= 0; i--) left.push(nodes[i]!);
  };
  add(types.flatMap((type) => type.alternatives));
  for (let node = left.pop(); node; node = left.pop()) {
    if (node.kind === 'rule') {
      const types = typesOfRule(node);
      if (types) add(types.flatMap((type) => type.alternatives));
      else found.add(node);
      continue;
    }
    const t2 = node.target;
    if (node.op || (t2.kind !== 'paren' && t2.kind !== 'ref')) {
      found.add(node);
    } else if (t2.kind === 'paren') {
      add(t2.type.alternatives);
    } else {
      const definitions = t2.genericArgs?.length
        ? undefined
        : definitionsOf(t2.name);
      if (!definitions) return undefined;
      if (expanded.has(t2.name)) continue;
      expanded.add(t2.name);
      add(definitions);
    }
  }
  return [...found];
}

/** `typeAlternatives()`. */
function plainAlternatives(
  schema: CddlSchema,
  type: CddlType
): readonly CddlType1[] | undefined {
  const nodes = expandTypes(
    [type],
    (name) => ruleDefinitions(schema, name),
    typeOfRule
  );
  return nodes?.every((node) => node.kind === 'type1') ? nodes : undefined;
}

/**
 * The definitions of `name` that may make it a map: none when it isn't
 * defined at all, or is one of the CDDL prelude's names (which are no maps).
 * `undefined` for the prelude's own `any`, which *might* be a map, or for a
 * name only ever defined generically (`box<T> = …` referenced as plain
 * `box`, missing its own type argument) — generics aren't attempted here
 * (see the module doc's Scope note), so what such a reference stands for is
 * unknown, not ruled out.
 */
function mapDefinitions(
  schema: CddlSchema,
  name: string
): readonly CddlRule[] | undefined {
  const named = schema.rules.get(name) ?? [];
  const definitions = named.filter((r) => !r.generics?.length);
  return definitions.length === 0 && (name === 'any' || named.length > 0)
    ? undefined
    : definitions;
}

/**
 * The groups of all the maps `type` can be: those of its map types, and the
 * group-shaped rules it references (from a `//=` group-choice extension,
 * say). None when it definitely does **not** describe a map (a literal
 * value, an array, …) and so safely contributes nothing to a merge;
 * `undefined` (*open*) when it might *still* describe a map this can't see —
 * `any` (including the bare `#` token and an unshadowed reference to the
 * CDDL prelude's own `any = #`), and `~unwrap`/tagged types, which aren't
 * looked inside (see the module doc's Scope note). The distinction matters
 * when merging several alternatives: silently treating an open one like one
 * that is no map would let a name from some *other*, resolvable alternative
 * through even though this alternative could equally apply to the value
 * being converted.
 */
function mapGroupsOf(
  schema: CddlSchema,
  type: CddlType
): readonly GroupNode[] | undefined {
  const nodes = expandTypes(
    [type],
    (name) => mapDefinitions(schema, name),
    // `x = ({ … } / y)` is a group, too, going by its syntax
    ({ body }) => typesOfBody(body)
  );
  if (!nodes) return undefined;
  const groups: GroupNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'rule') {
      groups.push(groupOfRule(node));
      continue;
    }
    // range/control operator: shape unknown, not ruled out
    if (node.op) return undefined;
    const t2 = node.target;
    switch (t2.kind) {
      case 'map':
        groups.push(t2.group);
        break;
      case 'any':
        return undefined;
      case 'unwrap':
      case 'tagged':
        // Wraps further content this doesn't look inside — see the module
        // doc's Scope note — so, unlike a type we're sure can never be a
        // map, this can't be ruled out either.
        return undefined;
      case 'major':
        // `#5[...]` denotes any item of major type 5 — a map, unconstrained
        // — so, like `any`, it can't be ruled out; every other major number
        // (array, text/byte string, integers, tag, simple/float) never is
        // one.
        if (t2.major === 5) return undefined;
        break;
      case 'enum':
        // `&(group)` used as a bare *type* (not at a member-key position) is
        // a choice over the group's own entries' *value* types — e.g.
        // `&(raw: { * tstr => any })` reduces to that one entry's map type.
        // This doesn't attempt to look inside and resolve those value types
        // individually (see the module doc's Scope note), so — unlike a
        // `value`/`array`, which can never be a map regardless of what's
        // inside them — this can't be ruled out either.
        return undefined;
      // value/array: never a map
    }
  }
  return groups;
}

/** The map alternatives of `type`; `undefined` if there are none or it is open. */
function mapScopeOfType(
  schema: CddlSchema,
  type: CddlType
): ERefScope | undefined {
  const { maps, mapShapes } = resolutionsOf(schema);
  const groups = maps.of(type);
  const shape = groups && mapShapes.ofAny(groups);
  return shape && { shape };
}

/**
 * What an entry of a map group contributes to it (see `GroupShapes`): itself,
 * if it has a member key; for any bare group reference (`{ name }`) or
 * inline parenthesized group entry (`{ (a: 1 // b: 2) }`), the entries it
 * stands for — CDDL group inclusion splices the referenced group's own
 * entries in at that point (see `CddlEntryValue`'s own doc: "grpent … also
 * covers bare group references"), and — for a `//`-choice, whether from a
 * named rule's own `//=` extensions or an inline group — each choice is an
 * alternative of its own, the same way any other `/`/`//` choice is (see the
 * module doc). Without this, a spliced-in entry (e.g. a plain bareword key
 * the referenced group names) would silently vanish from every consumer that
 * only recognizes an entry with its own `memberKey` — exactly the same
 * "silently drop what we can't immediately classify" mistake `any`/wildcard
 * handling elsewhere in this module guards against.
 *
 * `undefined` (open) when any such reference can't be confidently resolved
 * this way (an unresolvable name, a generic, `any`, a controlled type, a
 * group that includes itself, …) — everything it is part of must then be
 * treated as unsafe, not silently missing just the one entry.
 */
function mapEntryPart(
  schema: CddlSchema,
  entry: CddlGroupEntry
): { member: KeyedEntry } | { groups: readonly GroupNode[] } | undefined {
  if (entry.kind === 'entry-group') return { groups: [entry.group] };
  if (entry.memberKey) return { member: entry as KeyedEntry };
  const groups = resolutionsOf(schema).maps.of(entry.value);
  return groups && { groups };
}

/**
 * `name`'s own definitions (user rules first, else the prelude's) —
 * `undefined` when defined nowhere, or only generically.
 */
function ruleDefinitions(
  schema: CddlSchema,
  name: string
): readonly CddlRule[] | undefined {
  const preludeRule = getPreludeRules().get(name);
  const defs = schema.rules.get(name) ?? (preludeRule && [preludeRule]);
  return defs?.some((r) => r.generics?.length) ? undefined : defs;
}

/** Whether `def`'s body is a plain type rather than a group. */
function isTypeRule(def: CddlRule): boolean {
  return typeOfRule(def) !== undefined;
}

/** The type that is `def`'s body, if it is one rather than a group. */
function typeOfRule({ body }: CddlRule): readonly CddlType[] | undefined {
  return body.kind === 'entry' && !body.occur && !body.memberKey
    ? [body.value]
    : undefined;
}

/**
 * The groups of all the arrays `type` can be: none when it definitely isn't
 * an array (a map, a literal value, a scalar prelude type, …); `undefined`
 * (*open*) when it might still be one this can't see (`any`, `#4`, a
 * generic, a controlled/tagged/unwrapped type, a group-shaped rule
 * referenced as a type, …). Same three-way contract as `mapGroupsOf()`: an
 * open alternative poisons the whole merge rather than being silently
 * skipped.
 */
function arrayGroupsOf(
  schema: CddlSchema,
  type: CddlType
): readonly GroupNode[] | undefined {
  const groups: GroupNode[] = [];
  const nodes = resolutionsOf(schema).alternatives.of(type);
  if (!nodes) return undefined;
  for (const { op, target: t2 } of nodes) {
    if (op) return undefined;
    switch (t2.kind) {
      case 'array':
        groups.push(t2.group);
        break;
      case 'major':
        if (t2.major === 4) return undefined;
        break;
      case 'map':
      case 'value':
        break;
      default:
        // any/unwrap/tagged/enum: might still be an array, shape unknown.
        return undefined;
    }
  }
  return groups;
}

/**
 * What an entry of an array group contributes to it (see `GroupShapes`): the
 * type of one element, or — for an inline `( … )` group or a bare group
 * reference (`[Headers, payload]` with `Headers = (protected: …, …)`) — the
 * elements it stands for. `undefined` when it carries an occurrence
 * indicator (element positions would then depend on the data), uses a
 * `type1 =>` member key, or references a group this can't expand.
 */
function arrayEntryPart(
  schema: CddlSchema,
  entry: CddlGroupEntry
): { member: CddlType } | { groups: readonly GroupNode[] } | undefined {
  if (entry.occur) return undefined;
  if (entry.kind === 'entry-group') return { groups: [entry.group] };
  // `label: type` in an array just names the element.
  if (entry.memberKey)
    return entry.memberKey.kind === 'type1'
      ? undefined
      : { member: entry.value };
  const groupName = groupReferenceName(schema, entry.value);
  if (groupName === undefined) return { member: entry.value };
  if (groupName === null) return undefined;
  return { groups: ruleDefinitions(schema, groupName)!.map(groupOfRule) };
}

/**
 * When `type` (a member-keyless array entry's own type) is a bare reference
 * to a group-shaped rule — one to splice in, not a single element — that
 * rule's name; `undefined` when it's an ordinary element type; `null` when
 * it can't be told apart safely (a rule mixing group- and type-shaped
 * definitions, or a generic group reference).
 */
function groupReferenceName(
  schema: CddlSchema,
  type: CddlType
): string | null | undefined {
  if (type.alternatives.length !== 1) return undefined;
  const t1 = type.alternatives[0]!;
  if (t1.op || t1.target.kind !== 'ref') return undefined;
  const name = t1.target.name;
  if (
    t1.target.genericArgs?.length ||
    schema.rules.get(name)?.some((r) => r.generics?.length)
  )
    return null; // could be a generic group: element count unknown
  const defs = ruleDefinitions(schema, name);
  if (!defs) return undefined; // resolved (as open) by the element's own type
  const groupShaped = defs.filter((d) => !isTypeRule(d)).length;
  if (groupShaped === 0) return undefined;
  return groupShaped === defs.length ? name : null;
}

/**
 * The closed set of named integer constants `type` could represent: the name
 * of each value named by an `&(name: value)` literal enum used as a bare
 * *type*, not at a member-key position. `null` for a value that has no name
 * after all: two *different* names claim it, or some alternative accepts it
 * under no name (an unnamed integer literal). That doesn't cast doubt on any
 * *other*, unrelated value this same type also names unambiguously, since
 * (unlike a member-key merge) the value being labeled is already known, not
 * being guessed at.
 *
 * A type that never even structurally holds a bare integer (a map, array, or
 * a prelude type like `bool`/`tstr`, none of which a decoded
 * `CborUint`/`CborNint` could ever be an instance of) names nothing.
 * `undefined` (*open*), on the other hand, when some alternative *could*
 * explain any integer under no name at all — `any`, a prelude integer type
 * (`uint`/`nint`/`int`/`number`/`integer`/…), an unconstrained `#0`/`#1`
 * major-type constraint, a range or other controlled type (including one
 * inside the `&(...)` group itself, e.g. `reserved: 0..10`), a generic
 * instantiation, `~unwrap`/tagged content this doesn't look inside, … —
 * labeling the value would then be misleading (it might just be an
 * ordinary, unrelated integer here, the same concern `annotateERefKeys()`'s
 * own doc raises for a value that merely *coincides* with some unrelated
 * name elsewhere).
 */
function enumNamesOf(
  schema: CddlSchema,
  type: CddlType
): ReadonlyMap<bigint, string | null> | undefined {
  const names = new Map<bigint, string | null>();
  const add = (value: bigint, name: string | null): void => {
    const existing = names.get(value);
    names.set(value, existing === undefined || existing === name ? name : null);
  };
  // The types of `&(...)` entries that aren't a plain `name: value`
  const left: CddlType[] = [type];
  const visited = new Set<CddlType1>();
  while (left.length > 0) {
    // A name with no user definition falls back to the prelude's own (user
    // rules shadow it), resolved the same way as any other rule: `uint =
    // #0`, `int = uint / nint`, `number`, `integer`, `any = #`, … all come
    // out open (they accept a bare integer under no name), while
    // `bool`/`tstr`/`float`/… name nothing (they never hold one). A name
    // defined nowhere at all is open too — its shape is unknown, not ruled
    // out.
    const nodes = expandTypes(
      left.splice(0),
      (name) => ruleDefinitions(schema, name),
      typeOfRule
    );
    if (!nodes) return undefined;
    for (const node of nodes) {
      // an unusual rule-body shape: not attempted
      if (node.kind === 'rule' || node.op) return undefined;
      if (visited.has(node)) continue;
      visited.add(node);
      const t2 = node.target;
      switch (t2.kind) {
        case 'enum':
          // `&groupname<genericarg>` (a reference, not a literal group):
          // group-reference resolution isn't attempted here.
          if (t2.group.kind !== 'group') return undefined;
          // Every entry is one choice of the enum's own value set. A
          // `name: <int literal>` entry names its value; any other entry (a
          // range like `reserved: 0..10`, a `uint`-typed one, an unnamed
          // literal, …) is resolved as a type in its own right, so one that
          // could accept the same integer under no name poisons the result
          // exactly as a sibling `/` alternative would.
          for (const entry of t2.group.choices.flat()) {
            if (entry.kind !== 'entry') return undefined;
            const binding = literalEnumBinding(entry);
            if (binding) add(binding[1], binding[0]);
            else left.push(entry.value);
          }
          break;
        case 'any':
        case 'unwrap':
        case 'tagged':
          // `any` (the bare `#` token) structurally accepts *any* value
          // under no name; `unwrap`/tagged wrap further content this
          // doesn't look inside (see the module doc's Scope note) — none of
          // these can be ruled out the way a type we're sure never even
          // structurally holds an integer safely is.
          return undefined;
        case 'major':
          // `#0[...]`/`#1[...]` denote any item of major type 0/1 — an
          // unsigned/negative integer, unconstrained, the same "could be any
          // integer under no name" risk as `any` itself; every other major
          // number (bytes/text/array/map/tag/simple) can never even
          // structurally be the bare integer being named.
          if (t2.major === 0 || t2.major === 1) return undefined;
          break;
        case 'value': {
          // An integer literal accepts exactly that one integer, under no
          // name. Any other literal (text/bytes/float) never matches a bare
          // integer at all.
          const v = literalIntOfType2(t2);
          if (v !== undefined) add(v, null);
          break;
        }
        // map/array: never structurally the bare integer being named
      }
    }
  }
  return names;
}

function literalIntOfType2(
  t2: Extract<CddlType2, { kind: 'value' }>
): bigint | undefined {
  if (t2.type !== 'int') return undefined;
  return typeof t2.value === 'bigint' ? t2.value : BigInt(t2.value);
}
