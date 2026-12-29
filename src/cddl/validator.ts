/**
 * CDDL validation engine: matches a CBOR AST (CborItem) against a compiled
 * CDDL schema (CddlSchema).
 *
 * Design notes:
 * - Arrays are matched by backtracking over the group's occurrence
 *   indicators (regex-style over the item sequence), enumerating the
 *   possible end positions of each sub-group.
 * - Maps are matched by consuming entries: group entries are processed in
 *   definition order and consume matching map entries, passing them on to
 *   later group entries that couldn't do without (see `mapAssignment.ts`).
 *   Member keys with cut semantics (`:` and `^ =>`, RFC 8610 §3.5.4) keep
 *   an entry whose key matches from going to a later group entry.
 * - Failures discarded by backtracking are noise; only the failure that
 *   reached furthest into the instance source is reported.
 * - `maxSteps` / `maxDepth` bound pathological backtracking and unbounded
 *   recursion; exceeding them aborts validation with an explanatory error.
 * - A CDN elision (`...`, CborEllipsis) matches any single item or map
 *   entry; container lengths and required counts still apply.
 */

import type { CddlSchema } from './schema';
import { getPreludeRules } from './prelude';
import { CborItem } from '../ast/CborItem';
import { CborUint } from '../ast/CborUint';
import { CborNint } from '../ast/CborNint';
import { CborFloat } from '../ast/CborFloat';
import { CborSimple } from '../ast/CborSimple';
import { CborArray } from '../ast/CborArray';
import { CborMap } from '../ast/CborMap';
import { CborTag } from '../ast/CborTag';
import { CborEllipsis } from '../ast/CborEllipsis';
import { CborAppSeqResult } from '../ast/CborAppSeqResult';
import { maxUnusedDepthOf } from '../ast/nesting';
import { autoSelectFloatPrecision } from '../cbor/encode';
import { textValue, byteValue, intValueOf, describeInt } from './equal';
import { bytesEqual } from '../utils/bytes';
import type {
  CddlValidationError,
  CddlValidationWarning,
  ValidationResult,
} from './errors';
import type {
  CddlGroup,
  CddlGroupEntry,
  CddlMemberKey,
  CddlNodeBase,
  CddlRef,
  CddlRule,
  CddlType,
  CddlType1,
  CddlType2,
  CddlValue,
} from './ast';
import { featureName, getControl, type ControlDeps } from './controls';
import {
  MapAssignment,
  type CutMode,
  type MapEntries,
  type Slot,
} from './mapAssignment';
import { TypeIds } from './typeIds';

export interface ValidateOptions {
  /**
   * Recursion guard for rule references and nested groups (default 256). With
   * a higher value, validation can fail with the error that the JavaScript
   * engine throws when the call stack is used up.
   */
  maxDepth?: number;
  /** Total backtracking step budget (default 1e6). */
  maxSteps?: number;
  /** Feature names accepted by the `.feature` control operator. */
  features?: string[];
  /**
   * Name of the rule to validate against, in place of the schema's root
   * (the first rule in source order — RFC 8610 §3.1 defines only one root
   * per model). Any non-generic rule usable as a type can be selected,
   * defined in the schema or its prelude — e.g. a variant used only as a
   * component elsewhere.
   *
   * An unknown name fails validation (`errors[0].message` is `'<name>' is
   * not defined`) rather than throwing, matching how an unresolved `$ref`
   * inside the schema is reported. A generic rule (`g<T> = ...`) also fails
   * validation rather than throwing: there is no `genericArgs` site to bind
   * its parameters from here, so it cannot be selected directly. Likewise a
   * group-only rule fails with `group rule '<name>' cannot be used as a
   * type`, exactly as when such a rule is referenced in type position.
   */
  rule?: string;
}

/** What the functions here take from the entry points of the library. */
export interface ItemValidateOptions extends ValidateOptions {
  /**
   * The `maxDepth` that items are read with, which is for the item and not for
   * the types. Content of byte strings (`.cbor`) is decoded with it.
   */
  readonly maxItemDepth?: number;
}

/**
 * One tag on a successful match path: `item` is a `CborTag` matched by a
 * `#6.N(type)` with literal tag number `tag`, or — `inferred` — an
 * untagged item that matched only as the content of such a type (see
 * `TagTracing.infer`).
 */
export interface TagRecord {
  readonly item: CborItem;
  readonly tag: bigint;
  readonly inferred: boolean;
  /**
   * For an inferred record, how many inferred tags enclose this one around
   * the same item (0 = outermost): `#6.101(#6.100(int))` records 101 at
   * layer 0 and 100 at layer 1. Re-checking one layer (`.and`, …) repeats
   * its layer; a genuinely nested tag, even of the same number, doesn't.
   * Always 0 for a matched tag.
   */
  readonly layer: number;
}

/** Tag bookkeeping for {@link validateItem}'s internal callers. */
export interface TagTracing {
  /**
   * Let `#6.N(type)` (literal N) accept an untagged item matching `type`,
   * recording it as inferred. Only a fallback: at every type, rule and
   * map-group choice, alternatives are first tried without inference.
   */
  readonly infer?: boolean;
  /** Tags to match as if absent (their content in their place). */
  readonly stripped?: ReadonlySet<CborTag>;
  /** Receives the successful path's records (left empty on failure). */
  readonly trail: TagRecord[];
  /**
   * Set to whether it took passing on map entries to find out that the item
   * matches, or that it doesn't (see `mapAssignment.ts`).
   */
  passedOn?: boolean;
}

// ─── Context ──────────────────────────────────────────────────────────────────

type PathSeg = string | number;

/**
 * Generic parameter bindings; each binding closes over its defining env.
 *
 * Going from a parameter to what it is bound to doesn't count as a level of
 * recursion: it always leads to an outer env, so it comes to an end. If it
 * did count, a type would be deeper the more rules it has been handed
 * through, and matching it (see `matchOnce()`) could come out differently.
 */
type Env = Map<string, { type1: CddlType1; env: Env }> | undefined;

/** Ends the validation: whether the item matches will not be known. */
class LimitExceeded extends Error {
  constructor(
    message: string,
    /** Where it was, if that says more than the message. */
    readonly failure?: Failure
  ) {
    super(message);
  }
}

type Failure = Omit<CddlValidationError, 'message'> & {
  /** A function if it takes long to make: only one failure is reported. */
  message: string | (() => string);
  depth: number;
  startKey: number;
};

class Ctx {
  steps = 0;
  ruleName: string | undefined;
  /** >0 while matching content decoded out of a .cbor/.cborseq byte string,
   *  whose node offsets are relative to the embedded bytes — meaningless in
   *  the outer document, so they are suppressed. */
  embeddedDepth = 0;
  /** >0 while matching inside a prelude rule, whose node offsets point into
   *  the prelude text; errors are anchored to the referencing user node. */
  preludeDepth = 0;
  preludeRef: CddlNodeBase | undefined;
  readonly warnings: CddlValidationWarning[] = [];
  private readonly warned = new Set<string>();
  /**
   * Implicit-tag bookkeeping (see `matchTags()`): when `infer` is set, a
   * `#6.N(type)` with a literal tag number also accepts an *untagged* item
   * matching `type` — as a fallback only, see `strictFirst()`.
   */
  infer = false;
  /** Tags matched as if absent (their content stands in their place). */
  stripped: ReadonlySet<CborTag> | undefined;
  /**
   * Tag matches/inferences on the current match path, when recording.
   * Failing branches truncate it back (`ctx.trail.length = mark`), so on
   * overall success it holds the successful path's records only.
   */
  trail: TagRecord[] | undefined;
  /**
   * Whether map entries may be passed on from the first member that matches
   * them to another (see `mapAssignment.ts`) — as a fallback only, see
   * `simplyFirst()`.
   */
  passOn = true;
  /** Whether that could have made a difference where it wasn't allowed. */
  couldPassOn = false;
  /** The greatest depth so far, of what `matchOnce()` is to remember. */
  deepest = -Infinity;
  /** What nested keys and values came to (see `matchOnce()`). */
  readonly nested = new WeakMap<CborItem, NestedMatch[]>();
  readonly typeIds = new TypeIds();
  private readonly alternatives = new Map<CddlType, readonly CddlType1[]>();
  /** Expansions of the entries outside generic rules (see `expandEntry()`). */
  readonly expanded = new Map<CddlGroupEntry, SeqMatcher>();
  /** The same for generic rules, by the parameter bindings they are in. */
  readonly expandedByEnv = new WeakMap<
    NonNullable<Env>,
    Map<CddlGroupEntry, SeqMatcher>
  >();
  /** Inferred tags currently open around each item (see `TagRecord.layer`). */
  readonly inferLayers = new Map<CborItem, number>();
  best: Failure | undefined;
  readonly maxDepth: number;
  readonly maxSteps: number;
  readonly features: ReadonlySet<string>;
  /** How deep content of byte strings can be nested. */
  readonly maxContentDepth: number;

  constructor(
    readonly schema: CddlSchema,
    options: ItemValidateOptions | undefined
  ) {
    this.maxDepth = options?.maxDepth ?? 256;
    this.maxSteps = options?.maxSteps ?? 1_000_000;
    this.features = new Set(options?.features);
    this.maxContentDepth = maxUnusedDepthOf({
      maxDepth: options?.maxItemDepth,
    });
  }

  /**
   * Run `fn` with inference off first, then (only if that fails) on: at a
   * choice point, an alternative the item matches as-is always wins over
   * one it would match only with an inferred tag (so `time / number`
   * leaves a plain number untagged).
   */
  strictFirst(fn: () => boolean): boolean {
    return this.simplyFirst(() => {
      if (!this.infer) return fn();
      this.infer = false;
      try {
        if (fn()) return true;
      } finally {
        this.infer = true;
      }
      return fn();
    });
  }

  /**
   * Run `fn` without passing on map entries first, then (only if that fails,
   * and possibly for that reason) with: what an item matches the simple way
   * always wins, whichever alternative it is. That goes for everything in
   * the item, so this has to be around all the alternatives there are.
   *
   * This only works for what can't make anything else match by failing: see
   * `conclusively()` for the exception.
   */
  simplyFirst(fn: () => boolean): boolean {
    if (!this.passOn) return fn();
    this.passOn = false;
    this.couldPassOn = false;
    const ok = fn();
    this.passOn = true;
    if (ok || !this.couldPassOn) return ok;
    // What there is to say about mismatches has been reported by now
    const { best } = this;
    const passedOn = fn();
    this.best = best;
    return passedOn;
  }

  /**
   * Run `fn` like `simplyFirst()` at the outermost level, that is, find out
   * now whether it takes passing on map entries. This is for the key of a
   * member with a cut: when that doesn't match, a later member can have the
   * entry, so that a wrong `false` could make an invalid map match.
   */
  conclusively(fn: () => boolean): boolean {
    const { passOn, couldPassOn } = this;
    this.passOn = true;
    const ok = this.simplyFirst(fn);
    this.passOn = passOn;
    this.couldPassOn = couldPassOn;
    return ok;
  }

  step(): void {
    if (++this.steps > this.maxSteps)
      throw new LimitExceeded(
        `validation aborted: step budget of ${this.maxSteps} exceeded (pathological backtracking?)`
      );
  }

  /**
   * The alternatives of `type`, with those in parentheses in place of these:
   * `a / (b / (c))` is `a / b / c`. Parentheses don't count for `maxDepth`, so
   * matching what is in them mustn't take nested calls.
   */
  alternativesOf(type: CddlType): readonly CddlType1[] {
    const known = this.alternatives.get(type);
    if (known) return known;
    const flat: CddlType1[] = [];
    const left = [...type.alternatives].reverse();
    for (let t1 = left.pop(); t1; t1 = left.pop()) {
      if (t1.op || t1.target.kind !== 'paren') flat.push(t1);
      else
        for (const inner of [...t1.target.type.alternatives].reverse())
          left.push(inner);
    }
    this.alternatives.set(type, flat);
    return flat;
  }

  checkDepth(depth: number): void {
    if (depth > this.deepest) this.deepest = depth;
    if (depth > this.maxDepth)
      throw new LimitExceeded(
        `validation aborted: recursion depth ${this.maxDepth} exceeded (cyclic rules without progress?)`
      );
  }

  warnOnce(message: string, node?: CddlNodeBase): void {
    const key = `${message}@${node?.start ?? -1}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warnings.push({
      message,
      ...(node ? { schemaStart: node.start, schemaEnd: node.end } : {}),
    });
  }

  /**
   * Record a failure candidate. The failure furthest into the instance
   * source wins (the standard furthest-progress heuristic — sub-failures
   * of ultimately-successful alternatives, e.g. the uint branch of `int`
   * rejecting a negative number, are left behind by later progress);
   * offset ties are broken by the deeper instance path, then recency.
   */
  fail(
    path: readonly PathSeg[],
    item: CborItem | undefined,
    node: CddlNodeBase | undefined,
    message: Failure['message']
  ): false {
    if (this.isBest(this.startKeyOf(item), path.length))
      this.best = this.failureAt(path, item, node, message);
    return false;
  }

  /**
   * End the validation. Unlike with `fail()`, no other alternative can match
   * the item instead.
   */
  abort(
    path: readonly PathSeg[],
    item: CborItem,
    node: CddlNodeBase,
    reason: string
  ): never {
    const message = `validation aborted: ${reason}`;
    throw new LimitExceeded(message, this.failureAt(path, item, node, message));
  }

  private startKeyOf(item: CborItem | undefined): number {
    return this.embeddedDepth > 0 ? -1 : (item?.start ?? -1);
  }

  private failureAt(
    path: readonly PathSeg[],
    item: CborItem | undefined,
    node: CddlNodeBase | undefined,
    message: Failure['message']
  ): Failure {
    const schemaNode = this.preludeDepth > 0 ? this.preludeRef : node;
    return {
      depth: path.length,
      startKey: this.startKeyOf(item),
      message,
      path: path.length === 0 ? '/' : '/' + path.join('/'),
      ...(this.embeddedDepth === 0 && item?.start !== undefined
        ? { start: item.start, end: item.end }
        : {}),
      ...(this.ruleName !== undefined ? { ruleName: this.ruleName } : {}),
      ...(schemaNode
        ? { schemaStart: schemaNode.start, schemaEnd: schemaNode.end }
        : {}),
    };
  }

  /** Record a failure that was the best one of a part of the matching. */
  failAgain(failure: Failure | undefined): void {
    if (failure && this.isBest(failure.startKey, failure.depth))
      this.best = failure;
  }

  private isBest(startKey: number, depth: number): boolean {
    return (
      !this.best ||
      startKey > this.best.startKey ||
      (startKey === this.best.startKey && depth >= this.best.depth)
    );
  }
}

function reportOf(failure: Failure): CddlValidationError {
  const { depth: _d, startKey: _s, message, ...rest } = failure;
  return {
    message: typeof message === 'function' ? message() : message,
    ...rest,
  };
}

// ─── Entry point ──────────────────────────────────────────────────────────────

export function validateItem(
  schema: CddlSchema,
  item: CborItem,
  options?: ValidateOptions,
  tags?: TagTracing
): ValidationResult {
  const ruleName = options?.rule ?? schema.root?.name;
  if (ruleName === undefined)
    return {
      valid: false,
      errors: [
        {
          message: 'schema has no rules (no root to validate against)',
          path: '/',
        },
      ],
    };
  const ctx = new Ctx(schema, options);
  if (tags) {
    ctx.infer = tags.infer ?? false;
    ctx.stripped = tags.stripped;
    ctx.trail = tags.trail;
  }
  // A generic rule's parameters are only ever bound from a referencing
  // site's `genericArgs` (see `bindGenericsForDef`); neither the schema
  // root nor `{ rule }` has one to supply, so selecting a generic rule here
  // would either leave its parameter names unresolved (reported as
  // undefined names, misleadingly) or silently ignore them if unused.
  // Reject it explicitly instead.
  const defs = ruleDefs(ctx, ruleName);
  const genericCount = defs?.[0]?.generics?.length ?? 0;
  if (genericCount > 0)
    return {
      valid: false,
      errors: [
        {
          message: `rule '${ruleName}' takes ${genericCount} generic argument${genericCount === 1 ? '' : 's'} and cannot be used as a validation target directly; reference it with concrete arguments from another rule instead`,
          path: '/',
        },
      ],
    };
  let valid: boolean;
  try {
    let passedOn = false;
    valid = ctx.simplyFirst(() => {
      passedOn = ctx.passOn;
      return matchRuleName(item, ruleName, undefined, [], ctx, 0);
    });
    if (tags) {
      if (!valid) tags.trail.length = 0;
      tags.passedOn = passedOn;
    }
  } catch (e) {
    if (tags) tags.trail.length = 0;
    if (!(e instanceof LimitExceeded)) throw e;
    return {
      valid: false,
      errors: [
        e.failure ? reportOf(e.failure) : { message: e.message, path: '/' },
      ],
      ...(ctx.warnings.length ? { warnings: ctx.warnings } : {}),
    };
  }
  if (valid)
    return {
      valid: true,
      errors: [],
      ...(ctx.warnings.length ? { warnings: ctx.warnings } : {}),
    };
  const errors: CddlValidationError[] = ctx.best
    ? [reportOf(ctx.best)]
    : [
        {
          message: `value does not match rule '${ruleName}'`,
          path: '/',
          ...(item.start !== undefined
            ? { start: item.start, end: item.end }
            : {}),
        },
      ];
  return {
    valid: false,
    errors,
    ...(ctx.warnings.length ? { warnings: ctx.warnings } : {}),
  };
}

function withCtx<T>(
  schema: CddlSchema,
  options: ValidateOptions | undefined,
  run: (ctx: Ctx) => T,
  passOn = true
): T | undefined {
  const ctx = new Ctx(schema, options);
  ctx.passOn = passOn;
  try {
    return run(ctx);
  } catch (e) {
    if (e instanceof LimitExceeded) return undefined;
    throw e;
  }
}

/**
 * Whether `item` matches `type` on its own, exactly as validation would
 * check it at a position of that type (no generic bindings). `undefined`
 * when the step/depth budget runs out.
 */
export function itemMatchesType(
  schema: CddlSchema,
  item: CborItem,
  type: CddlType,
  options?: ValidateOptions,
  passOn?: boolean
): boolean | undefined {
  return withCtx(
    schema,
    options,
    (ctx) =>
      ctx.simplyFirst(() => matchType(item, type, undefined, [], ctx, 0)),
    passOn
  );
}

/** Opaque generic-parameter bindings in force at some point of a match. */
export type CddlEnv = Env;

/**
 * The group member that consumed one map entry on the validator's own
 * successful path — its member key, value type, and the generic bindings
 * in force there.
 */
export interface MapMember {
  readonly memberKey: CddlMemberKey;
  readonly type: CddlType;
  readonly env: CddlEnv;
}

/** One map group a type can denote, with its generic bindings. */
export interface MapGroupTarget {
  readonly group: CddlGroup;
  readonly env: CddlEnv;
}

/**
 * Every map group (`{...}`) any of `types` can denote, following references,
 * parentheses, choices and generic bindings exactly as `matchType()` does —
 * each group once under the same bindings, however many ways lead to it.
 * `undefined` when some alternative could still match a map some *other*
 * way this can't see into — `any`/`#5`, a control operator, `~unwrap`, an
 * `&(...)` type, an undefined name — so no single group's assignment is
 * known to be the one validation used.
 */
export function mapGroupsOfTypes(
  schema: CddlSchema,
  types: readonly { readonly type: CddlType; readonly env: CddlEnv }[]
): MapGroupTarget[] | undefined {
  return withCtx(schema, undefined, (ctx) => collectMapGroups(types, ctx));
}

/**
 * What is left to look at in a search that goes only so deep. (A list, not
 * recursion, because references can go on for longer than the call stack
 * could take.) What is least deep comes first, so that everything is found
 * the shortest way there is: otherwise, whether the limit is reached would
 * depend on the order that alternatives are written in.
 *
 * That means that all there is at one depth is on the list at once. So
 * things should only be expanded when they are taken: many references to a
 * rule of many alternatives would add up otherwise.
 */
class WorkList<T> {
  /** How deep what was taken last is. */
  depth = 0;
  private deeper: T[] = [];

  constructor(private current: T[]) {}

  /** Add something found in what was taken last. */
  add(item: T, isDeeper = false): void {
    (isDeeper ? this.deeper : this.current).push(item);
  }

  take(): T | undefined {
    if (this.current.length === 0) {
      this.current = this.deeper;
      this.deeper = [];
      this.depth++;
    }
    return this.current.pop();
  }
}

/** A type, or a reference to a rule usable as one, that is to be expanded. */
interface Unexpanded {
  readonly node: CddlType | CddlType1 | CddlRef;
  readonly env: Env;
}

/** The alternatives of `node`, with the bindings in force in them. */
function* expandAlternatives(
  { node, env }: Unexpanded,
  ctx: Ctx
): Generator<{ t1: CddlType1; env: Env }> {
  if (node.kind === 'type1') {
    yield { t1: node, env };
  } else if (node.kind === 'type') {
    for (const t1 of node.alternatives) yield { t1, env };
  } else {
    for (const def of ruleDefs(ctx, node.name) ?? []) {
      const defEnv = bindGenericsForDef(def, node.genericArgs, env);
      for (const type of typesOfBody(def.body) ?? [])
        for (const t1 of type.alternatives) yield { t1, env: defEnv };
    }
  }
}

/** How deep references to generic rules in each other's arguments can go. */
const MAX_GENERIC_DEPTH = 64;

/**
 * `mapGroupsOfTypes()`. A reference to the same rule with the same arguments
 * is only followed once: all that matters is which groups there are.
 */
function collectMapGroups(
  types: readonly { readonly type: CddlType; readonly env: Env }[],
  ctx: Ctx
): MapGroupTarget[] | undefined {
  const found: MapGroupTarget[] = [];
  const bindingsFound = new Map<CddlGroup, Set<string>>();
  const visited = new Set<string>();
  // Its depth is the number of references to generic rules
  const left = new WorkList<Unexpanded>(
    types.map(({ type, env }) => ({ node: type, env }))
  );
  const add = (node: Unexpanded['node'], env: Env, isDeeper = false): void => {
    ctx.step();
    left.add({ node, env }, isDeeper);
  };
  for (let next = left.take(); next; next = left.take()) {
    for (const { t1, env } of expandAlternatives(next, ctx)) {
      if (t1.op) return undefined;
      const t2 = t1.target;
      switch (t2.kind) {
        case 'map': {
          const { group } = t2;
          let bindings = bindingsFound.get(group);
          if (!bindings) bindingsFound.set(group, (bindings = new Set()));
          const id = ctx.typeIds.ofBindings(group, env);
          if (bindings.has(id)) break;
          bindings.add(id);
          ctx.step();
          found.push({ group, env });
          break;
        }
        case 'paren':
          add(t2.type, env);
          break;
        case 'ref': {
          const binding = env?.get(t2.name);
          if (binding && !t2.genericArgs) {
            add(binding.type1, binding.env);
            break;
          }
          if (!ruleDefs(ctx, t2.name)) return undefined;
          const id = ctx.typeIds.ofRef(t2, env);
          if (visited.has(id)) break;
          visited.add(id);
          if (left.depth > MAX_GENERIC_DEPTH) return undefined;
          add(t2, env, !!t2.genericArgs);
          break;
        }
        case 'major':
          if (t2.major === 5) return undefined;
          break;
        case 'value':
        case 'array':
        case 'tagged': // requires a tag, never a bare map
          break;
        default:
          return undefined; // any, unwrap, enum
      }
    }
  }
  return found;
}

/**
 * The literal text a member key requires, when it requires exactly one:
 * `name:`, `"name":`, or `"name" =>` (a text-literal key type).
 */
export function plainTextSpelling(mk: CddlMemberKey): string | undefined {
  if (mk.kind === 'bareword') return mk.key;
  if (mk.kind === 'value')
    return mk.key.type === 'text' ? mk.key.value : undefined;
  const t2 = mk.key.target;
  return !mk.key.op && t2.kind === 'value' && t2.type === 'text'
    ? t2.value
    : undefined;
}

/**
 * Every spelling used as a plain text member key anywhere in `target`'s
 * group — `name:`, `"name":`, or a key type that accepts a text literal
 * (`"name" =>`, a rule or `/` choice of such literals, or a generic
 * parameter bound to one, e.g. `K => …` in `G<"name">`) — through inline
 * sub-groups, bare group references and `~unwrap`ped groups, expanded
 * exactly as matching expands them (`expandEntry()`), across every choice
 * and every distinct generic instantiation. `undefined` when the expansion
 * runs out of budget.
 */
export function plainTextMemberKeys(
  schema: CddlSchema,
  target: MapGroupTarget
): ReadonlySet<string> | undefined {
  return withCtx(schema, undefined, (ctx) => {
    const names = new Set<string>();
    // The same group under the same (normalized) bindings can't add
    // anything new; under different bindings — `G<"x">` vs `G<"y">` — it
    // can, so both are part of the key.
    const visited = new Map<GroupChoice['entries'], Set<string>>();
    // Its depth is the number of groups within each other
    const left = new WorkList<readonly GroupChoice[]>([
      plainChoices(target.group, target.env),
    ]);
    for (let choices = left.take(); choices; choices = left.take()) {
      for (const choice of choices) {
        let bindings = visited.get(choice.entries);
        if (!bindings) visited.set(choice.entries, (bindings = new Set()));
        const key = ctx.typeIds.ofBindings(choice.entries, choice.env);
        if (bindings.has(key)) continue;
        bindings.add(key);
        ctx.checkDepth(left.depth);
        for (const entry of choice.entries) {
          ctx.step();
          const m = expandEntry(entry, choice.env, ctx);
          if (m.kind === 'group') {
            left.add(m.choices, true);
          } else if (m.memberKey) {
            const texts = memberKeyTexts(m.memberKey, m.env, ctx);
            if (!texts) return undefined;
            for (const t of texts) names.add(t);
          }
        }
      }
    }
    return names;
  });
}

/**
 * Control operators whose result is always a subset of their target's own
 * values — so on a target of known literals they can only drop some.
 */
const NARROWING_CONTROLS = new Set([
  'size',
  'bits',
  'regexp',
  'pcre',
  'and',
  'within',
  'lt',
  'le',
  'gt',
  'ge',
  'eq',
  'ne',
  'default',
  'feature',
]);

/**
 * The operators a type is the target of: `narrowing` when they only drop
 * some of its values, which could leave one literal of arbitrary text;
 * `any` when they could turn any text into some other.
 */
type Controlled = 'no' | 'narrowing' | 'any';

/**
 * The specific text literals a member key can equal. (One that accepts
 * arbitrary text, e.g. `tstr`/`any`, has no plain spelling, so that is not a
 * label conflict.) `undefined` means *unknown*: it might accept some
 * specific literal this can't see (e.g. a control operator narrowing `tstr`
 * to `"x"`), so no conclusion about any spelling can be drawn.
 */
function memberKeyTexts(
  mk: CddlMemberKey,
  env: Env,
  ctx: Ctx
): ReadonlySet<string> | undefined {
  if (mk.kind === 'bareword') return new Set([mk.key]);
  if (mk.kind === 'value')
    return new Set(mk.key.type === 'text' ? [mk.key.value] : []);

  const literals = new Set<string>();
  // Each reference only needs to be followed once: all that matters is which
  // literals there are.
  const visited = new Set<string>();
  // Its depth is the number of references to generic rules
  const left = new WorkList<Unexpanded & { readonly controlled: Controlled }>([
    { node: mk.key, env, controlled: 'no' },
  ]);
  for (let next = left.take(); next; next = left.take()) {
    for (const { t1, env } of expandAlternatives(next, ctx)) {
      const controlled = controlledBy(t1, next.controlled);
      const add = (
        node: Unexpanded['node'],
        env: Env,
        isDeeper = false
      ): void => {
        ctx.step();
        left.add({ node, env, controlled }, isDeeper);
      };
      /** Whether what `ref` stands for has been added already. */
      const isKnown = (ref: CddlRef, prefix: string): boolean => {
        const id = `${controlled} ${prefix}${ctx.typeIds.ofRef(ref, env)}`;
        if (visited.has(id)) return true;
        visited.add(id);
        ctx.checkDepth(left.depth);
        return false;
      };
      const t2 = t1.target;
      switch (t2.kind) {
        case 'value':
          if (t2.type !== 'text') break;
          if (controlled === 'any') return undefined;
          literals.add(t2.value);
          break;
        case 'paren':
          add(t2.type, env);
          break;
        case 'ref': {
          const binding = env?.get(t2.name);
          if (binding && !t2.genericArgs) {
            add(binding.type1, binding.env);
            break;
          }
          if (!ruleDefs(ctx, t2.name)) return undefined;
          if (!isKnown(t2, '')) add(t2, env, !!t2.genericArgs);
          break;
        }
        case 'enum':
          // `&(a: "x", …)` accepts each entry's own value.
          if (t2.group.kind !== 'group') return undefined;
          for (const entry of t2.group.choices.flat()) {
            if (entry.kind !== 'entry' || !entry.memberKey) return undefined;
            add(entry.value, env);
          }
          break;
        case 'unwrap': {
          const inner = resolveUnwrapTagType(t2.ref, env, ctx, 0);
          if (!inner) return undefined;
          if (!isKnown(t2.ref, '~'))
            add(inner.type, inner.env, !!t2.ref.genericArgs);
          break;
        }
        case 'major':
          if (t2.major === 3 && controlled !== 'no') return undefined;
          break;
        case 'any':
          if (controlled !== 'no') return undefined;
          break;
        // map, array, tagged: never a text string
      }
    }
  }
  return literals;
}

/** What the target of `t1` is controlled by, if `t1` itself is by `outer`. */
function controlledBy({ op }: CddlType1, outer: Controlled): Controlled {
  if (!op || outer === 'any') return outer;
  return op.kind === 'ctl' && NARROWING_CONTROLS.has(op.name)
    ? 'narrowing'
    : 'any';
}

/**
 * Match `map` against one map group exactly as validation does
 * (`matchMapGroup()`), returning which member consumed each of its entries
 * on the successful path (`false` for one left unconsumed, e.g. an elided
 * `...` entry). `null` when it doesn't match; `undefined` when the budget
 * runs out.
 */
export function traceMapGroup(
  schema: CddlSchema,
  map: CborMap,
  target: MapGroupTarget,
  options?: ValidateOptions,
  passOn?: boolean
): readonly (MapMember | false)[] | null | undefined {
  const { group, env } = target;
  return withCtx(
    schema,
    options,
    (ctx) => {
      let owners: readonly (MapMember | false)[] | undefined;
      const ok = matchMapGroup(map, group, env, [], ctx, 0, (c) => {
        owners = c;
      });
      return ok && owners ? owners : null;
    },
    passOn
  );
}

// ─── Rule resolution ──────────────────────────────────────────────────────────

function ruleDefs(ctx: Ctx, name: string): readonly CddlRule[] | undefined {
  const defs = ctx.schema.rules.get(name);
  if (defs) return defs;
  const preludeRule = getPreludeRules().get(name);
  return preludeRule ? [preludeRule] : undefined;
}

function isPlainTypeEntry(
  entry: CddlGroupEntry
): entry is Extract<CddlGroupEntry, { kind: 'entry' }> {
  return entry.kind === 'entry' && !entry.occur && !entry.memberKey;
}

/** The group choices contributed by one rule definition body. */
function choicesOfBody(entry: CddlGroupEntry): CddlGroupEntry[][] {
  if (entry.kind === 'entry-group' && !entry.occur) return entry.group.choices;
  return [[entry]];
}

/**
 * The types a rule body stands for when used as a type, one per choice.
 * Mirrors `matchRuleName()`: a group body is usable as a type only when
 * every choice is a single plain entry; otherwise it never matches.
 */
export function typesOfBody(body: CddlGroupEntry): CddlType[] | undefined {
  const types: CddlType[] = [];
  for (const choice of choicesOfBody(body)) {
    const [entry] = choice;
    if (choice.length !== 1 || !isPlainTypeEntry(entry!)) return undefined;
    types.push(entry.value);
  }
  return types;
}

/** Whether a set of rule definitions can only be used as a group. */
function isGroupLike(defs: readonly CddlRule[]): boolean {
  return defs.some((d) => !isPlainTypeEntry(d.body));
}

/**
 * Bind one definition's own generic parameter names to the reference's
 * arguments. Each `/=` / `//=` extension may name its parameters
 * differently, so binding is per definition, never from `defs[0]` alone.
 */
function bindGenericsForDef(
  def: CddlRule,
  genericArgs: readonly CddlType1[] | undefined,
  callerEnv: Env
): Env {
  const params = def.generics;
  if (!params || !genericArgs) return undefined;
  const bound = new Map<string, { type1: CddlType1; env: Env }>();
  for (let i = 0; i < params.length && i < genericArgs.length; i++)
    bound.set(params[i]!, { type1: genericArgs[i]!, env: callerEnv });
  return bound;
}

function matchRuleName(
  item: CborItem,
  name: string,
  callerEnv: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  refNode?: CddlNodeBase,
  genericArgs?: readonly CddlType1[]
): boolean {
  const defs = ruleDefs(ctx, name);
  if (!defs)
    return ctx.fail(
      path,
      item,
      refNode,
      name.startsWith('$')
        ? `socket '${name}' has no definitions, so nothing matches it`
        : `'${name}' is not defined`
    );
  ctx.checkDepth(depth);
  const prevRule = ctx.ruleName;
  ctx.ruleName = name;
  const fromPrelude = !ctx.schema.rules.has(name);
  if (fromPrelude && ++ctx.preludeDepth === 1) ctx.preludeRef = refNode;
  const tryDefs = (): boolean => {
    for (const def of defs) {
      const env = bindGenericsForDef(def, genericArgs, callerEnv);
      if (isPlainTypeEntry(def.body)) {
        if (matchType(item, def.body.value, env, path, ctx, depth + 1))
          return true;
        continue;
      }
      // A group-bodied definition in type position: usable only when every
      // choice reduces to a single plain entry (a choice-of-types group).
      const choices = choicesOfBody(def.body);
      let usable = true;
      for (const choice of choices) {
        if (choice.length === 1 && isPlainTypeEntry(choice[0]!)) continue;
        usable = false;
        break;
      }
      if (!usable) {
        ctx.fail(
          path,
          item,
          def.body,
          `group rule '${name}' cannot be used as a type`
        );
        continue;
      }
      for (const choice of choices) {
        const only = choice[0]! as Extract<CddlGroupEntry, { kind: 'entry' }>;
        if (matchType(item, only.value, env, path, ctx, depth + 1)) return true;
      }
    }
    return false;
  };
  try {
    return defs.length > 1 || !isPlainTypeEntry(defs[0]!.body)
      ? ctx.strictFirst(tryDefs)
      : tryDefs();
  } finally {
    ctx.ruleName = prevRule;
    if (fromPrelude && --ctx.preludeDepth === 0) ctx.preludeRef = undefined;
  }
}

// ─── Type matching ────────────────────────────────────────────────────────────

/**
 * See through transparent app-string sequence wrappers (`t1<<…>>`,
 * `b1<<…>>`, `ilbs`/`ilts`, `same<<…>>`): the wrapper only preserves the
 * CDN source spelling for re-serialization; the data-model item is its
 * `inner` result, which is what CDDL types describe.
 */
function unwrapAppSeq(item: CborItem): CborItem {
  while (item instanceof CborAppSeqResult) item = item.inner;
  return item;
}

/** `unwrapAppSeq()`, plus seeing through any tag in `ctx.stripped`. */
function viewItem(item: CborItem, ctx: Ctx): CborItem {
  for (;;) {
    item = unwrapAppSeq(item);
    if (!(ctx.stripped && item instanceof CborTag && ctx.stripped.has(item)))
      return item;
    item = item.content;
  }
}

function matchType(
  item: CborItem,
  type: CddlType,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  const alternatives = ctx.alternativesOf(type);
  const run = (): boolean => {
    const mark = ctx.trail?.length ?? 0;
    for (const alt of alternatives) {
      if (matchType1(item, alt, env, path, ctx, depth)) return true;
      if (ctx.trail) ctx.trail.length = mark;
    }
    return false;
  };
  return alternatives.length > 1 ? ctx.strictFirst(run) : run();
}

function matchType1(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  if (!ctx.trail) return matchType1Inner(item, t1, env, path, ctx, depth);
  const mark = ctx.trail.length;
  if (matchType1Inner(item, t1, env, path, ctx, depth)) return true;
  ctx.trail.length = mark;
  return false;
}

function matchType1Inner(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  ctx.step();
  // Unwrapped here (before control handlers see the item) and again in
  // matchType2, which is also entered directly from control plumbing.
  item = viewItem(item, ctx);
  // A CDN elision stands for content that was deliberately left out, so it
  // satisfies ranges and controls as well.
  if (item instanceof CborEllipsis) return true;
  if (!t1.op || !t1.controller)
    return matchType2(item, t1.target, env, path, ctx, depth);
  if (t1.op.kind === 'range')
    return matchRange(item, t1, env, path, ctx, depth);
  // A generic parameter doesn't count, but what it is bound to can have
  // another operator on another parameter, and so on.
  ctx.checkDepth(depth + 1);
  const handler = getControl(t1.op.name);
  const deps = makeControlDeps(env, ctx, depth);
  if (!handler) {
    ctx.warnOnce(
      `control operator .${t1.op.name} is not supported; matching the target only`,
      t1
    );
    return matchType2(item, t1.target, env, path, ctx, depth + 1);
  }
  return handler(deps, item, t1.target, t1.controller, path, t1);
}

function matchType2(
  item: CborItem,
  t2: CddlType2,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  item = viewItem(item, ctx);
  // A CDN elision stands for content that was deliberately left out.
  if (item instanceof CborEllipsis) return true;

  switch (t2.kind) {
    case 'any':
      return true;

    case 'value':
      return matchesLiteral(item, t2)
        ? true
        : ctx.fail(path, item, t2, `expected the value ${t2.raw}`);

    case 'ref': {
      const binding = env?.get(t2.name);
      if (binding && !t2.genericArgs)
        return matchType1(item, binding.type1, binding.env, path, ctx, depth);
      return matchRuleName(
        item,
        t2.name,
        env,
        path,
        ctx,
        depth + 1,
        t2,
        t2.genericArgs
      );
    }

    case 'paren':
      return matchType(item, t2.type, env, path, ctx, depth);

    case 'map':
      if (!(item instanceof CborMap))
        return ctx.fail(path, item, t2, 'expected a map');
      return matchMapGroup(item, t2.group, env, path, ctx, depth + 1);

    case 'array':
      if (!(item instanceof CborArray))
        return ctx.fail(path, item, t2, 'expected an array');
      return matchArrayGroup(item, t2.group, env, path, ctx, depth + 1);

    case 'tagged': {
      // #6.n(type) denotes a *tagged data item* (RFC 8610 §3.6): an untagged
      // integer never matches #6.2/#6.3. (Value-level bignum equivalence
      // lives in literals/ranges/comparisons via intValueOf instead.)
      if (!(item instanceof CborTag)) {
        if (ctx.infer && typeof t2.tag === 'bigint') {
          // This doesn't go into the item, so there is no other end to it
          ctx.checkDepth(depth + 1);
          const mark = ctx.trail?.length ?? 0;
          const layer = ctx.inferLayers.get(item) ?? 0;
          ctx.inferLayers.set(item, layer + 1);
          let ok: boolean;
          try {
            ok = matchType(item, t2.item, env, path, ctx, depth + 1);
          } finally {
            if (layer === 0) ctx.inferLayers.delete(item);
            else ctx.inferLayers.set(item, layer);
          }
          if (ok) {
            ctx.trail?.push({ item, tag: t2.tag, inferred: true, layer });
            return true;
          }
          if (ctx.trail) ctx.trail.length = mark;
        }
        return ctx.fail(path, item, t2, 'expected a tagged item');
      }
      if (typeof t2.tag === 'bigint') {
        if (item.tag !== t2.tag)
          return ctx.fail(
            path,
            item,
            t2,
            `expected tag ${t2.tag}, got ${item.tag}`
          );
      } else if (t2.tag !== undefined) {
        if (
          !matchType(new CborUint(item.tag), t2.tag, env, path, ctx, depth + 1)
        )
          return ctx.fail(
            path,
            item,
            t2,
            `tag number ${item.tag} does not match the head type`
          );
      }
      if (!matchType(item.content, t2.item, env, path, ctx, depth + 1))
        return false;
      if (typeof t2.tag === 'bigint')
        ctx.trail?.push({ item, tag: t2.tag, inferred: false, layer: 0 });
      return true;
    }

    case 'major':
      return matchMajor(item, t2, env, path, ctx, depth);

    case 'unwrap': {
      // Unwrapping a tag rule exposes the tagged content's type
      // (RFC 8610 §3.7, e.g. `my-uri = ~uri` is a tstr).
      const inner = resolveUnwrapTagType(t2.ref, env, ctx, 0);
      if (inner) {
        // Like a reference, `~z` can lead back to itself: `z = #6.1(~z)`
        ctx.checkDepth(depth + 1);
        return matchType(item, inner.type, inner.env, path, ctx, depth + 1);
      }
      // Unwrapping an array/map splices a group into the enclosing
      // array/map; group matching resolves that before type matching, so
      // reaching this point means it was used where only a type can appear.
      ctx.warnOnce(
        `~${t2.ref.name} is used outside of an array/map group context`,
        t2
      );
      return ctx.fail(path, item, t2, `~${t2.ref.name} cannot match here`);
    }

    case 'enum': {
      const choices =
        t2.group.kind === 'ref'
          ? resolveGroupRef(t2.group, env, ctx)
          : plainChoices(t2.group, env);
      if (!choices)
        return ctx.fail(
          path,
          item,
          t2,
          `'&' target does not resolve to a group`
        );
      ctx.checkDepth(depth);
      if (matchEnum(item, choices, path, ctx, depth + 1)) return true;
      return ctx.fail(path, item, t2, 'no enumeration value matches');
    }
  }
}

/** Match an item against the set of entry values of an enum group. */
function matchEnum(
  item: CborItem,
  choices: readonly GroupChoice[],
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  for (const { entries, env } of choices) {
    for (const entry of entries) {
      ctx.step();
      if (entry.kind === 'entry-group') {
        if (
          matchEnum(item, plainChoices(entry.group, env), path, ctx, depth + 1)
        )
          return true;
        continue;
      }
      // Nested group reference inside the enum.
      const groupRef = asBareGroupRef(entry, env, ctx);
      if (groupRef) {
        ctx.checkDepth(depth);
        if (matchEnum(item, groupRef, path, ctx, depth + 1)) return true;
        continue;
      }
      if (matchType(item, entry.value, env, path, ctx, depth + 1)) return true;
    }
  }
  return false;
}

// ─── Literal and numeric matching ─────────────────────────────────────────────

export function matchesLiteral(item: CborItem, v: CddlValue): boolean {
  switch (v.type) {
    case 'int':
      // Value comparison is numeric, including bignums: the only wire form
      // of an integer beyond ±(2^64) is its tag-2/3 representation.
      return intValueOf(item) === BigInt(v.value);
    case 'float':
      return (
        item instanceof CborFloat &&
        (item.value === v.value ||
          (Number.isNaN(item.value) && Number.isNaN(v.value)))
      );
    case 'text':
      return textValue(item) === v.value;
    case 'bytes': {
      const bytes = byteValue(item);
      return bytes !== undefined && bytesEqual(bytes, v.value);
    }
  }
}

/**
 * Resolve a type2 to a literal value, following parentheses, generic
 * bindings, and references to single-alternative value rules. Used for
 * range endpoints and computing control operators (.plus, .cat, …).
 */
function resolveValue(
  t2: CddlType2,
  env: Env,
  ctx: Ctx,
  depth = 0
): CddlValue | undefined {
  if (depth > 32) return undefined;
  if (t2.kind === 'value') return t2;
  if (t2.kind === 'paren') {
    const only =
      t2.type.alternatives.length === 1 ? t2.type.alternatives[0] : undefined;
    if (!only || only.op) return undefined;
    return resolveValue(only.target, env, ctx, depth + 1);
  }
  if (t2.kind !== 'ref') return undefined;
  const binding = env?.get(t2.name);
  if (binding && !t2.genericArgs) {
    if (binding.type1.op) return undefined;
    return resolveValue(binding.type1.target, binding.env, ctx, depth);
  }
  const defs = ruleDefs(ctx, t2.name);
  if (!defs || defs.length !== 1) return undefined;
  const body = defs[0]!.body;
  if (!isPlainTypeEntry(body) || body.value.alternatives.length !== 1)
    return undefined;
  const only = body.value.alternatives[0]!;
  if (only.op) return undefined;
  const newEnv = bindGenericsForDef(defs[0]!, t2.genericArgs, env);
  return resolveValue(only.target, newEnv, ctx, depth + 1);
}

/**
 * Whether some integer ≥ `min` matches the type — i.e. whether the type's
 * integer set intersects [min, ∞). Used by `uint .size N` (which accepts
 * any byte count N ≥ the value's minimal length, with no upper limit on N).
 *
 * Tri-state: `undefined` means the type could not be analyzed structurally
 * (control operators, non-integer constructs, …) and the caller must fall
 * back to another strategy.
 */
function existsIntGE(
  t2: CddlType2,
  min: bigint,
  env: Env,
  ctx: Ctx,
  depth = 0
): boolean | undefined {
  return existsIntInRange(t2, min, undefined, env, ctx, depth);
}

/** Whether an integer in the inclusive interval [min, max] matches t2. */
function existsIntInRange(
  t2: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth = 0
): boolean | undefined {
  const found = findIntInRange(t2, min, max, env, ctx, depth);
  return found === undefined ? undefined : found !== null;
}

/**
 * The first integer in [min, max] matching t2. `null` means the analyzed
 * type has no such integer; `undefined` means it cannot be analyzed.
 */
function findIntInRange(
  t2: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth = 0
): bigint | null | undefined {
  if (max !== undefined && min > max) return null;
  if (depth > 32) return undefined;
  switch (t2.kind) {
    case 'value': {
      if (t2.type === 'int') {
        const value = BigInt(t2.value);
        return value >= min && (max === undefined || value <= max)
          ? value
          : null;
      }
      return null;
    }
    case 'any': {
      const candidate = min > 0n ? min : 0n;
      return max === undefined || candidate <= max ? candidate : null;
    }
    case 'major': {
      if (t2.ai !== undefined) return undefined;
      if (t2.major === 0) {
        const candidate = min > 0n ? min : 0n;
        return candidate <= 0xffff_ffff_ffff_ffffn &&
          (max === undefined || candidate <= max)
          ? candidate
          : null;
      }
      if (t2.major === 1) {
        const candidate =
          min > -0x1_0000_0000_0000_0000n ? min : -0x1_0000_0000_0000_0000n;
        return candidate <= -1n && (max === undefined || candidate <= max)
          ? candidate
          : null;
      }
      return null;
    }
    case 'paren':
      return findIntInRangeType(t2.type, min, max, env, ctx, depth + 1);
    case 'ref': {
      const binding = env?.get(t2.name);
      if (binding && !t2.genericArgs)
        return findIntInRangeType1(
          binding.type1,
          min,
          max,
          binding.env,
          ctx,
          depth
        );
      const defs = ruleDefs(ctx, t2.name);
      if (!defs) return undefined;
      let sawUnknown = false;
      let best: bigint | null = null;
      for (const def of defs) {
        if (!isPlainTypeEntry(def.body)) {
          sawUnknown = true;
          continue;
        }
        const defEnv = bindGenericsForDef(def, t2.genericArgs, env);
        const r = findIntInRangeType(
          def.body.value,
          min,
          max,
          defEnv,
          ctx,
          depth + 1
        );
        if (typeof r === 'bigint' && (best === null || r < best)) best = r;
        if (r === undefined) sawUnknown = true;
      }
      return best ?? (sawUnknown ? undefined : null);
    }
    case 'enum': {
      const choices =
        t2.group.kind === 'ref'
          ? resolveGroupRef(t2.group, env, ctx)
          : plainChoices(t2.group, env);
      if (!choices) return undefined;
      let sawUnknown = false;
      let best: bigint | null = null;
      for (const { entries, env: choiceEnv } of choices) {
        for (const entry of entries) {
          if (entry.kind !== 'entry') {
            sawUnknown = true;
            continue;
          }
          const r = findIntInRangeType(
            entry.value,
            min,
            max,
            choiceEnv,
            ctx,
            depth + 1
          );
          if (typeof r === 'bigint' && (best === null || r < best)) best = r;
          if (r === undefined) sawUnknown = true;
        }
      }
      return best ?? (sawUnknown ? undefined : null);
    }
    default:
      return undefined;
  }
}

function findIntInRangeType(
  type: CddlType,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let sawUnknown = false;
  let best: bigint | null = null;
  for (const alt of type.alternatives) {
    const r = findIntInRangeType1(alt, min, max, env, ctx, depth);
    if (typeof r === 'bigint' && (best === null || r < best)) best = r;
    if (r === undefined) sawUnknown = true;
  }
  return best ?? (sawUnknown ? undefined : null);
}

function findIntInRangeType1(
  t1: CddlType1,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  if (!t1.op) return findIntInRange(t1.target, min, max, env, ctx, depth);
  if (t1.op.kind === 'ctl') {
    if (t1.op.name === 'bits')
      return findBitsIntersection(
        t1.target,
        t1.controller!,
        min,
        max,
        env,
        ctx,
        depth + 1
      );
    if (t1.op.name === 'size') {
      const candidate = findIntInRange(
        t1.target,
        min > 0n ? min : 0n,
        max,
        env,
        ctx,
        depth + 1
      );
      if (candidate === undefined || candidate === null) return candidate;
      const fits = existsIntGE(
        t1.controller!,
        BigInt(uintByteLength(candidate)),
        env,
        ctx,
        depth + 1
      );
      return fits === undefined ? undefined : fits ? candidate : null;
    }
    if (t1.op.name === 'feature') {
      const name = featureName(
        makeControlDeps(env, ctx, depth),
        t1.controller!
      );
      if (name === undefined) return undefined;
      if (!ctx.features.has(name)) {
        ctx.warnOnce(
          `feature "${name}" is not enabled (pass it in options.features to accept it)`,
          t1
        );
        return null;
      }
      return findIntInRange(t1.target, min, max, env, ctx, depth + 1);
    }
    if (t1.op.name === 'and' || t1.op.name === 'within')
      return findIntIntersection(
        t1.target,
        t1.controller!,
        min,
        max,
        env,
        ctx,
        depth + 1
      );
    if (t1.op.name === 'plus') {
      const left = resolveValue(t1.target, env, ctx);
      const right = resolveValue(t1.controller!, env, ctx);
      if (
        !left ||
        !right ||
        left.type === 'text' ||
        left.type === 'bytes' ||
        right.type === 'text' ||
        right.type === 'bytes'
      )
        return undefined;
      // .plus converts the result to the target's numeric type. A float
      // target therefore cannot produce the integer byte count sought here;
      // an integer target floors a mixed float sum (RFC 9165 §2.1).
      if (left.type === 'float') return null;
      const sum =
        right.type === 'int'
          ? BigInt(left.value) + BigInt(right.value)
          : BigInt(Math.floor(Number(left.value) + right.value));
      return sum >= min && (max === undefined || sum <= max) ? sum : null;
    }
    const bound = resolveValue(t1.controller!, env, ctx);
    if (!bound || bound.type !== 'int') return undefined;
    const value = BigInt(bound.value);
    switch (t1.op.name) {
      case 'eq':
        return findIntInRange(
          t1.target,
          value > min ? value : min,
          max === undefined || value < max ? value : max,
          env,
          ctx,
          depth + 1
        );
      case 'ne':
      case 'default': {
        const below = findIntInRange(
          t1.target,
          min,
          max === undefined || value - 1n < max ? value - 1n : max,
          env,
          ctx,
          depth + 1
        );
        if (typeof below === 'bigint') return below;
        const above = findIntInRange(
          t1.target,
          value + 1n > min ? value + 1n : min,
          max,
          env,
          ctx,
          depth + 1
        );
        if (typeof above === 'bigint') return above;
        return below === undefined || above === undefined ? undefined : null;
      }
      case 'lt':
      case 'le': {
        const upper = value - (t1.op.name === 'lt' ? 1n : 0n);
        return findIntInRange(
          t1.target,
          min,
          max === undefined || upper < max ? upper : max,
          env,
          ctx,
          depth + 1
        );
      }
      case 'gt':
      case 'ge': {
        const lower = value + (t1.op.name === 'gt' ? 1n : 0n);
        return findIntInRange(
          t1.target,
          lower > min ? lower : min,
          max,
          env,
          ctx,
          depth + 1
        );
      }
      default:
        return undefined;
    }
  }
  const lo = resolveValue(t1.target, env, ctx);
  const hi = resolveValue(t1.controller!, env, ctx);
  if (!lo || !hi || lo.type !== 'int' || hi.type !== 'int') return undefined;
  const loV = BigInt(lo.value);
  const hiV = BigInt(hi.value) - (t1.op.inclusive ? 0n : 1n);
  const lower = loV > min ? loV : min;
  const upper = max === undefined || hiV < max ? hiV : max;
  return lower <= upper ? lower : null;
}

/** First integer in the intersection of two analyzable integer types. */
function findIntIntersection(
  left: CddlType2,
  right: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let cursor = min;
  // Each iteration advances to a boundary returned by one side. The guard
  // only protects malformed/cyclic analyses; ordinary finite unions
  // converge in at most their combined number of alternatives.
  for (let i = 0; i < 256; i++) {
    const a = findIntInRange(left, cursor, max, env, ctx, depth + 1);
    const b = findIntInRange(right, cursor, max, env, ctx, depth + 1);
    if (a === null || b === null) return null;
    if (a === undefined || b === undefined) return undefined;
    if (a === b) return a;
    cursor = a > b ? a : b;
  }
  return undefined;
}

/** First uint in the target whose set bits are all admitted by controller. */
function findBitsIntersection(
  target: CddlType2,
  controller: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let allowedMask = 0n;
  for (let bit = 0; bit < 64; bit++) {
    const allowed = findIntInRange(
      controller,
      BigInt(bit),
      BigInt(bit),
      env,
      ctx,
      depth + 1
    );
    if (allowed === undefined) return undefined;
    if (allowed !== null) allowedMask |= 1n << BigInt(bit);
  }

  let cursor = min > 0n ? min : 0n;
  const upper =
    max === undefined || max > 0xffff_ffff_ffff_ffffn
      ? 0xffff_ffff_ffff_ffffn
      : max;
  for (let i = 0; i < 256; i++) {
    const fromTarget = findIntInRange(
      target,
      cursor,
      upper,
      env,
      ctx,
      depth + 1
    );
    const fromBits = nextAllowedBitValue(cursor, upper, allowedMask);
    if (fromTarget === undefined) return undefined;
    if (fromTarget === null || fromBits === null) return null;
    if (fromTarget === fromBits) return fromTarget;
    cursor = fromTarget > fromBits ? fromTarget : fromBits;
  }
  return undefined;
}

/** Smallest value >= min, <= max whose one-bits are a subset of mask. */
function nextAllowedBitValue(
  min: bigint,
  max: bigint,
  mask: bigint
): bigint | null {
  if (min < 0n) min = 0n;
  if (min > max) return null;

  const visit = (
    bit: number,
    greater: boolean,
    value: bigint
  ): bigint | null => {
    if (bit < 0) return value <= max ? value : null;
    const minBit = Number((min >> BigInt(bit)) & 1n);
    for (let chosen = 0; chosen <= 1; chosen++) {
      if (chosen === 1 && (mask & (1n << BigInt(bit))) === 0n) continue;
      if (!greater && chosen < minBit) continue;
      const found = visit(
        bit - 1,
        greater || chosen > minBit,
        chosen === 1 ? value | (1n << BigInt(bit)) : value
      );
      if (found !== null) return found;
    }
    return null;
  };
  return visit(63, false, 0n);
}

function uintByteLength(value: bigint): number {
  let bytes = 0;
  for (let v = value; v > 0n; v >>= 8n) bytes++;
  return bytes;
}

function matchRange(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  void depth;
  const op = t1.op as { kind: 'range'; inclusive: boolean };
  const lo = resolveValue(t1.target, env, ctx);
  const hi = resolveValue(t1.controller!, env, ctx);
  if (!lo || !hi) {
    ctx.warnOnce('range endpoints do not resolve to literal values', t1);
    return ctx.fail(path, item, t1, 'unresolvable range');
  }
  if (lo.type === 'int' && hi.type === 'int') {
    // Numeric comparison, including bignums (tags 2/3).
    const v = intValueOf(item);
    if (v === undefined)
      return ctx.fail(
        path,
        item,
        t1,
        `expected an integer in ${rangeText(t1)}`
      );
    const min = BigInt(lo.value);
    const max = BigInt(hi.value);
    if (v >= min && (op.inclusive ? v <= max : v < max)) return true;
    return ctx.fail(
      path,
      item,
      t1,
      `${describeInt(v)} is outside ${rangeText(t1)}`
    );
  }
  if (lo.type === 'float' && hi.type === 'float') {
    if (!(item instanceof CborFloat))
      return ctx.fail(path, item, t1, `expected a float in ${rangeText(t1)}`);
    const v = item.value;
    if (v >= lo.value && (op.inclusive ? v <= hi.value : v < hi.value))
      return true;
    return ctx.fail(path, item, t1, `${v} is outside ${rangeText(t1)}`);
  }
  ctx.warnOnce('range endpoints mix integer and float types', t1);
  return ctx.fail(path, item, t1, 'invalid range');
}

function rangeText(t1: CddlType1): string {
  const op = t1.op as { kind: 'range'; inclusive: boolean };
  return `${sourceText(t1.target)}${op.inclusive ? '..' : '...'}${sourceText(t1.controller!)}`;
}

function sourceText(t2: CddlType2): string {
  if (t2.kind === 'value') return t2.raw;
  if (t2.kind === 'ref') return t2.name;
  return '…';
}

// ─── Major types (#N[.ai]) ────────────────────────────────────────────────────

const FLOAT_AI: Record<string, bigint> = {
  half: 25n,
  single: 26n,
  double: 27n,
};

function matchMajor(
  item: CborItem,
  t2: Extract<CddlType2, { kind: 'major' }>,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  const matchHead = (n: bigint): boolean => {
    if (t2.ai === undefined) return true;
    if (typeof t2.ai === 'bigint') return t2.ai === n;
    return matchType(new CborUint(n), t2.ai, env, path, ctx, depth + 1);
  };
  const failKind = (what: string): false =>
    ctx.fail(path, item, t2, `expected ${what} (#${t2.major})`);

  switch (t2.major) {
    case 0:
      if (!(item instanceof CborUint)) return failKind('an unsigned integer');
      break;
    case 1:
      if (!(item instanceof CborNint)) return failKind('a negative integer');
      break;
    case 2:
      if (byteValue(item) === undefined) return failKind('a byte string');
      break;
    case 3:
      if (textValue(item) === undefined) return failKind('a text string');
      break;
    case 4:
      if (!(item instanceof CborArray)) return failKind('an array');
      break;
    case 5:
      if (!(item instanceof CborMap)) return failKind('a map');
      break;
    case 6: {
      if (!(item instanceof CborTag)) return failKind('a tagged item');
      if (!matchHead(item.tag))
        return ctx.fail(
          path,
          item,
          t2,
          `tag ${item.tag} does not match ${sourceMajor(t2)}`
        );
      return true;
    }
    case 7: {
      if (item instanceof CborSimple) {
        if (matchHead(BigInt(item.value))) return true;
        return ctx.fail(
          path,
          item,
          t2,
          `simple(${item.value}) does not match ${sourceMajor(t2)}`
        );
      }
      if (item instanceof CborFloat) {
        if (t2.ai === undefined) return true;
        // When no width was recorded (e.g. CDN input without an encoding
        // suffix), use the smallest width that represents the value
        // losslessly — its preferred serialization.
        const precision =
          item.precision ?? autoSelectFloatPrecision(item.value);
        if (matchHead(FLOAT_AI[precision]!)) return true;
        return ctx.fail(
          path,
          item,
          t2,
          `float does not match ${sourceMajor(t2)}`
        );
      }
      return failKind('a simple value or float');
    }
    default:
      return ctx.fail(path, item, t2, `#${t2.major} is not a valid major type`);
  }
  // Majors 0–5: an additional-information constraint is about encoding,
  // which Phase 2 does not check.
  if (t2.ai !== undefined && t2.major <= 5)
    ctx.warnOnce(
      `the additional-information constraint ${sourceMajor(t2)} is not checked (encoding-level)`,
      t2
    );
  return true;
}

function sourceMajor(t2: Extract<CddlType2, { kind: 'major' }>): string {
  return t2.raw ?? `#${t2.major}`;
}

// ─── Group matching: shared expansion ─────────────────────────────────────────

interface Occ {
  min: number;
  max: number;
}

/**
 * One group choice with the environment its entries are evaluated in.
 * The env is per choice because `//=` extensions of a generic rule may
 * name their parameters differently per definition.
 */
interface GroupChoice {
  entries: readonly CddlGroupEntry[];
  env: Env;
}

const plainChoices = (group: CddlGroup, env: Env): GroupChoice[] =>
  group.choices.map((entries) => ({ entries, env }));

type SeqMatcher =
  | {
      kind: 'type';
      occur: Occ;
      memberKey?: CddlMemberKey;
      type: CddlType;
      env: Env;
      node: CddlNodeBase;
    }
  | {
      kind: 'group';
      occur: Occ;
      choices: readonly GroupChoice[];
      node: CddlNodeBase;
    };

const ONE: Occ = { min: 1, max: 1 };

function occOf(entry: CddlGroupEntry): Occ {
  const o = entry.occur;
  if (!o) return ONE;
  if (o.marker === '?') return { min: 0, max: 1 };
  if (o.marker === '+') return { min: 1, max: Infinity };
  return { min: o.min ?? 0, max: o.max ?? Infinity };
}

/** Resolve a bare reference to a group-like rule (for splicing). */
function resolveGroupRef(
  ref: CddlRef,
  env: Env,
  ctx: Ctx
): GroupChoice[] | undefined {
  const defs = ruleDefs(ctx, ref.name);
  if (!defs) return undefined;
  if (!isGroupLike(defs)) return undefined;
  const choices: GroupChoice[] = [];
  for (const def of defs) {
    const defEnv = bindGenericsForDef(def, ref.genericArgs, env);
    for (const entries of choicesOfBody(def.body))
      choices.push({ entries, env: defEnv });
  }
  return choices;
}

/**
 * When an entry is a bare single reference, return the group it stands for
 * (group rule or unwrap) — the caller splices it into the sequence.
 */
function asBareGroupRef(
  entry: CddlGroupEntry,
  env: Env,
  ctx: Ctx
): GroupChoice[] | undefined {
  if (entry.kind !== 'entry' || entry.memberKey) return undefined;
  if (entry.value.alternatives.length !== 1) return undefined;
  const t1 = entry.value.alternatives[0]!;
  if (t1.op) return undefined;
  const target = t1.target;
  if (target.kind === 'ref') {
    if (env?.has(target.name) && !target.genericArgs) return undefined;
    const resolved = resolveGroupRef(target, env, ctx);
    if (resolved) return resolved;
    // An unplugged group socket is a choice with zero alternatives: it
    // matches nothing (which is why sockets are used as `* $$name`).
    if (target.name.startsWith('$$') && !ruleDefs(ctx, target.name)) return [];
    return undefined;
  }
  if (target.kind === 'unwrap')
    return resolveUnwrapGroup(target.ref, env, ctx, 0);
  return undefined;
}

/** ~ref: follow references to a map/array type and return its group. */
function resolveUnwrapGroup(
  ref: CddlRef,
  env: Env,
  ctx: Ctx,
  depth: number
): GroupChoice[] | undefined {
  if (depth > 32) return undefined;
  const defs = ruleDefs(ctx, ref.name);
  if (!defs || defs.length !== 1) return undefined;
  const body = defs[0]!.body;
  const newEnv = bindGenericsForDef(defs[0]!, ref.genericArgs, env);
  if (!isPlainTypeEntry(body)) {
    // Unwrapping a group rule: the group itself.
    return choicesOfBody(body).map((entries) => ({ entries, env: newEnv }));
  }
  if (body.value.alternatives.length !== 1) return undefined;
  const t1 = body.value.alternatives[0]!;
  if (t1.op) return undefined;
  if (t1.target.kind === 'map' || t1.target.kind === 'array')
    return plainChoices(t1.target.group, newEnv);
  if (t1.target.kind === 'ref')
    return resolveUnwrapGroup(t1.target, newEnv, ctx, depth + 1);
  return undefined;
}

/**
 * ~ref where the target is a tag rule: unwrapping removes the tag, exposing
 * the content type (RFC 8610 §3.7, e.g. `my-uri = ~uri` is a tstr).
 */
function resolveUnwrapTagType(
  ref: CddlRef,
  env: Env,
  ctx: Ctx,
  depth: number
): { type: CddlType; env: Env } | undefined {
  if (depth > 32) return undefined;
  const defs = ruleDefs(ctx, ref.name);
  if (!defs || defs.length !== 1) return undefined;
  const body = defs[0]!.body;
  if (!isPlainTypeEntry(body) || body.value.alternatives.length !== 1)
    return undefined;
  const t1 = body.value.alternatives[0]!;
  if (t1.op) return undefined;
  const newEnv = bindGenericsForDef(defs[0]!, ref.genericArgs, env);
  if (t1.target.kind === 'tagged') return { type: t1.target.item, env: newEnv };
  if (t1.target.kind === 'ref')
    return resolveUnwrapTagType(t1.target, newEnv, ctx, depth + 1);
  return undefined;
}

/**
 * The matcher for a group entry. It is shared between the occurrences of
 * the entry: a path through a large map holds on to one for each of them,
 * which would add up for a group of many choices. In a generic rule the
 * entry means something else for each reference, but its occurrences within
 * one reference share their `env` too.
 */
function expandEntry(entry: CddlGroupEntry, env: Env, ctx: Ctx): SeqMatcher {
  let expanded = env ? ctx.expandedByEnv.get(env) : ctx.expanded;
  if (!expanded) ctx.expandedByEnv.set(env!, (expanded = new Map()));
  let m = expanded.get(entry);
  if (!m) expanded.set(entry, (m = expandEntryIn(entry, env, ctx)));
  return m;
}

function expandEntryIn(entry: CddlGroupEntry, env: Env, ctx: Ctx): SeqMatcher {
  const occur = occOf(entry);
  if (entry.kind === 'entry-group')
    return {
      kind: 'group',
      occur,
      choices: plainChoices(entry.group, env),
      node: entry,
    };
  const groupRef = asBareGroupRef(entry, env, ctx);
  if (groupRef)
    return {
      kind: 'group',
      occur,
      choices: groupRef,
      node: entry,
    };
  return {
    kind: 'type',
    occur,
    ...(entry.memberKey ? { memberKey: entry.memberKey } : {}),
    type: entry.value,
    env,
    node: entry,
  };
}

// ─── Group matching: arrays (sequences) ───────────────────────────────────────

function matchArrayGroup(
  arr: CborArray,
  group: CddlGroup,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  ctx.checkDepth(depth);
  const ends = seqEnds(
    arr.items,
    0,
    plainChoices(group, env),
    path,
    ctx,
    depth
  );
  if (ends.has(arr.items.length)) {
    if (ctx.trail) appendTrail(ctx.trail, ends.get(arr.items.length));
    return true;
  }
  return ctx.fail(
    path,
    arr,
    group,
    `array of ${arr.items.length} item(s) does not match the group`
  );
}

/**
 * The tag records (see `Ctx.trail`) of a path through a sequence, as a list
 * linked from its last match back to its first. Paths share their common
 * start, so that keeping one per reachable end position doesn't copy the
 * records of the whole array each time. `undefined` is a path without any.
 */
type SeqTrail =
  | {
      readonly prev: SeqTrail;
      /** One occurrence's records, or its own path if it is a group. */
      readonly match: readonly TagRecord[] | NonNullable<SeqTrail>;
    }
  | undefined;

function appendTrail(out: TagRecord[], trail: SeqTrail): void {
  const matches: NonNullable<SeqTrail>['match'][] = [];
  for (let t = trail; t; t = t.prev) matches.push(t.match);
  while (matches.length > 0) {
    const match = matches.pop()!;
    // Recursion is only as deep as the groups are nested (`maxDepth`).
    if ('prev' in match) appendTrail(out, match);
    else for (const record of match) out.push(record);
  }
}

/**
 * All end positions reachable by matching the group's choices at `idx`,
 * each with the tag records of the first path found to reach it.
 * Exploration leaves `ctx.trail` itself unchanged.
 */
function seqEnds(
  items: readonly CborItem[],
  idx: number,
  choices: readonly GroupChoice[],
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): Map<number, SeqTrail> {
  const out = new Map<number, SeqTrail>();
  for (const choice of choices) {
    const matchers = choice.entries.map((e) => expandEntry(e, choice.env, ctx));
    exploreSeq(items, idx, matchers, path, ctx, depth, out);
  }
  return out;
}

/** A point in the depth-first search of `exploreSeq()`. */
interface SeqState {
  /** Index of the current matcher; past the last one, the path is complete. */
  k: number;
  /** Occurrences of it matched so far. */
  count: number;
  /** Position in the array. */
  at: number;
  trail: SeqTrail;
  /** Whether what follows the matcher has been tried from here already. */
  more: boolean;
}

/**
 * Add the end positions reachable by matching all of `ms` at `idx` to `out`.
 * From every state, stopping at the current count is explored in full before
 * matching one more occurrence.
 *
 * The search keeps its own stack: a path is as long as the array, far beyond
 * what the call stack could take.
 */
function exploreSeq(
  items: readonly CborItem[],
  idx: number,
  ms: readonly SeqMatcher[],
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  out: Map<number, SeqTrail>
): void {
  const stack: SeqState[] = [
    { k: 0, count: 0, at: idx, trail: undefined, more: false },
  ];
  while (stack.length > 0) {
    const state = stack.pop()!;
    const { k, count, at, trail } = state;
    if (k === ms.length) {
      if (!out.has(at)) out.set(at, trail);
      continue;
    }
    const m = ms[k]!;

    if (!state.more) {
      ctx.step();
      // Pushed first, so explored last.
      if (count < m.occur.max && at < items.length) {
        state.more = true;
        stack.push(state);
      }
      if (count >= m.occur.min)
        stack.push({ k: k + 1, count: 0, at, trail, more: false });
      continue;
    }

    const ends = matchOnceEnds(items, at, m, path, ctx, depth);
    for (let i = ends.length - 1; i >= 0; i--) {
      const [end, match] = ends[i]!;
      // An empty match makes no progress; repeating it would loop.
      if (end === at) continue;
      stack.push({
        k,
        count: count + 1,
        at: end,
        trail: match ? { prev: trail, match } : trail,
        more: false,
      });
    }
  }
}

/**
 * End positions from matching a single occurrence of `m` at `at`, each
 * with the tag records of that match, if any (not left on `ctx.trail`).
 */
function matchOnceEnds(
  items: readonly CborItem[],
  at: number,
  m: SeqMatcher,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): [number, NonNullable<SeqTrail>['match'] | undefined][] {
  if (m.kind === 'type') {
    const mark = ctx.trail?.length ?? 0;
    // Member keys inside arrays are documentation only (RFC 8610 §3.4).
    if (!matchType(items[at]!, m.type, m.env, [...path, at], ctx, depth))
      return [];
    const records = ctx.trail?.splice(mark);
    return [[at + 1, records?.length ? records : undefined]];
  }
  ctx.checkDepth(depth);
  const ends = seqEnds(items, at, m.choices, path, ctx, depth + 1);
  // Descending order: prefer greedy consumption first.
  return [...ends].sort((a, b) => b[0] - a[0]);
}

// ─── Group matching: maps ─────────────────────────────────────────────────────

function matchMapGroup(
  map: CborMap,
  group: CddlGroup,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  onMatch?: (consumed: readonly (MapMember | false)[]) => void
): boolean {
  ctx.checkDepth(depth);
  const choices = plainChoices(group, env);
  const run = (): boolean => {
    for (const choice of choices) {
      const consumed = exploreMap(map, group, choice, path, ctx, depth);
      if (consumed) {
        onMatch?.(consumed);
        return true;
      }
    }
    return false;
  };
  return choices.length > 1 ? ctx.strictFirst(run) : ctx.simplyFirst(run);
}

/**
 * What is left to match on a path through a map group, linked from the next
 * thing to match to the last. `undefined` is a path with nothing left.
 */
type MapTask =
  | {
      /** Match the entries of a group choice from index `k` on. */
      readonly kind: 'entries';
      readonly entries: readonly CddlGroupEntry[];
      readonly k: number;
      readonly env: Env;
      readonly depth: number;
      /** How to deal with the cut of entry `k`, when that has been decided. */
      readonly mode?: CutMode;
      readonly next: MapTask;
    }
  | {
      /** Match a sub-group again, `count` occurrences having matched. */
      readonly kind: 'repeat';
      readonly m: Extract<SeqMatcher, { kind: 'group' }>;
      readonly count: number;
      /** `MapAssignment.mark` when the last occurrence began. */
      readonly before: number;
      readonly depth: number;
      readonly next: MapTask;
    }
  | undefined;

/**
 * The choices left to try for one occurrence of a sub-group, with the state
 * to go back to for trying them. There can be one per map entry, so it only
 * refers to the choices rather than listing them.
 */
interface MapState {
  /** `undefined` to go on with `next` in another way than before. */
  readonly choices: readonly GroupChoice[] | undefined;
  /** Index of the next choice to try. */
  untried: number;
  readonly depth: number;
  /** What follows the occurrence. */
  readonly next: MapTask;
  /** `MapAssignment.mark` to go back to. */
  readonly mark: number;
}

type MapEntryMatcher = Extract<SeqMatcher, { kind: 'type' }> & {
  memberKey: CddlMemberKey;
};

/**
 * Match all the entries of one group choice against the map: the member
 * that consumed each map entry, or `undefined` when there is no match.
 *
 * Sub-group choices and occurrence counts backtrack when what follows them
 * (or the final completeness check) fails; stopping at the current count is
 * explored in full before matching one more occurrence.
 *
 * Which entry goes to which member isn't tried out like that, but worked
 * out along the way (see `MapAssignment`). A member that comes first in
 * the group has the first choice, but only as far as the others allow.
 *
 * The search keeps its own stack: a path can be as long as the map is
 * large, far beyond what the call stack could take.
 */
function exploreMap(
  map: CborMap,
  group: CddlGroup,
  choice: GroupChoice,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): readonly (MapMember | false)[] | undefined {
  const matches = new MapEntryMatches(map, path, ctx);
  const assignment = new MapAssignment(matches, ctx.passOn);
  if (findPath(map, group, choice, path, ctx, depth, assignment))
    return matches.accept(assignment.owners);
  ctx.couldPassOn ||= assignment.couldPassOn;
  return undefined;
}

/** Whether there is a path through the group, leaving it in `assignment`. */
function findPath(
  map: CborMap,
  group: CddlGroup,
  choice: GroupChoice,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  assignment: MapAssignment<MapEntryMatcher>
): boolean {
  const stack: MapState[] = [
    { choices: [choice], untried: 0, depth, next: undefined, mark: 0 },
  ];
  while (stack.length > 0) {
    const state = stack[stack.length - 1]!;
    assignment.backTo(state.mark);
    // Follow this path until it fails, leaving its alternatives on the stack.
    let task = state.next;
    if (state.choices) {
      const chosen = state.choices[state.untried++];
      if (state.untried >= state.choices.length) stack.pop();
      if (!chosen) continue;
      task = {
        kind: 'entries',
        entries: chosen.entries,
        k: 0,
        env: chosen.env,
        depth: state.depth,
        next: state.next,
      };
    } else {
      stack.pop();
    }
    for (;;) {
      if (!task) {
        const left = assignment.complete();
        if (left < 0) return true;
        const [key, value] = map.entries[left]!;
        ctx.fail(
          [...path, keySeg(key, left)],
          value,
          group,
          () => `entry ${describeItem(key)} is not allowed by the group`
        );
        break;
      }

      if (task.kind === 'entries') {
        const { entries, k, env, depth, mode, next }: typeof task = task;
        if (k === entries.length) {
          task = next;
          continue;
        }
        const m = expandEntry(entries[k]!, env, ctx);
        const rest: MapTask = {
          kind: 'entries',
          entries,
          k: k + 1,
          env,
          depth,
          next,
        };
        if (m.kind === 'group') {
          ctx.checkDepth(depth);
          task = { kind: 'repeat', m, count: 0, before: -1, depth, next: rest };
          continue;
        }
        if (!hasMemberKey(m)) {
          // A bare type as a map entry can only be `any` standing for a whole
          // entry — not expressible; report instead of silently ignoring.
          ctx.fail(
            path,
            map,
            m.node,
            'group entry without a member key cannot match a map entry'
          );
          break;
        }
        const { mark } = assignment;
        const { ok, other } = assignment.add(m, depth, mode);
        if (other)
          stack.push({
            choices: undefined,
            untried: 0,
            depth,
            next: { ...task, mode: other },
            mark,
          });
        if (!ok) {
          ctx.fail(
            path,
            map,
            m.node,
            `missing required entry ${describeKey(m.memberKey)}`
          );
          break;
        }
        task = rest;
        continue;
      }

      const { m, count, before, depth, next }: typeof task = task;
      if (before >= 0 && !assignment.gainedSince(before)) {
        // An iteration that gains nothing cannot help: without it, what
        // follows has been tried before.
        if (assignment.passOn && count > m.occur.min) break;
        if (!assignment.needsMoreSince(before)) {
          // The same goes for all that are still required
          task = next;
          continue;
        }
      }
      ctx.step();
      const { mark } = assignment;
      if (count < m.occur.max)
        stack.push({
          choices: m.choices,
          untried: 0,
          depth: depth + 1,
          next: { ...task, count: count + 1, before: mark },
          mark,
        });
      if (count < m.occur.min) break;
      task = next;
    }
  }
  return false;
}

function hasMemberKey(
  m: Extract<SeqMatcher, { kind: 'type' }>
): m is MapEntryMatcher {
  return m.memberKey !== undefined;
}

/**
 * How the entries of a map match the members of a group, as `MapAssignment`
 * needs to know it.
 *
 * Tag records are not left on `ctx.trail`, but kept by member and entry
 * until it is clear which member gets the entry.
 */
class MapEntryMatches implements MapEntries<MapEntryMatcher> {
  readonly size: number;
  readonly elided: readonly number[];
  private keyRecords: EntryRecords | undefined;
  private valueRecords: EntryRecords | undefined;
  private byKey: Map<string | bigint, number[]> | undefined;

  constructor(
    private readonly map: CborMap,
    private readonly path: readonly PathSeg[],
    private readonly ctx: Ctx
  ) {
    this.size = map.entries.length;
    const elided: number[] = [];
    for (let i = 0; i < this.size; i++)
      if (viewItem(map.entries[i]![0], ctx) instanceof CborEllipsis)
        elided.push(i);
    this.elided = elided;
  }

  keyMatches(m: MapEntryMatcher, index: number, depth: number): boolean {
    const { path, ctx } = this;
    const [key] = this.map.entries[index]!;
    const { trail } = ctx;
    const mark = trail?.length ?? 0;
    const run = (): boolean =>
      keyMatches(m.memberKey, key, m.env, path, ctx, depth);
    const ok = m.memberKey.cut ? ctx.conclusively(run) : run();
    if (trail && trail.length > mark)
      record((this.keyRecords ??= new Map()), m, index, trail.splice(mark));
    return ok;
  }

  valueMatches(m: MapEntryMatcher, index: number, depth: number): boolean {
    const { path, ctx } = this;
    const [key, value] = this.map.entries[index]!;
    const { trail } = ctx;
    const mark = trail?.length ?? 0;
    const valuePath = [...path, keySeg(key, index)];
    const ok = matchOnce(value, m.type, m.env, ctx, depth, () =>
      matchType(value, m.type, m.env, valuePath, ctx, depth + 1)
    );
    if (trail && trail.length > mark)
      record((this.valueRecords ??= new Map()), m, index, trail.splice(mark));
    return ok;
  }

  isLiteral({ memberKey }: MapEntryMatcher): boolean {
    return literalKeyOf(memberKey) !== undefined;
  }

  literalEntries({ memberKey }: MapEntryMatcher): number[] | undefined {
    const key = literalKeyOf(memberKey);
    return key === undefined ? undefined : (this.entriesByKey().get(key) ?? []);
  }

  hasSameKeys(): boolean {
    for (const same of this.entriesByKey().values())
      if (same.length > 1) return true;
    return false;
  }

  /** The entries whose keys are text or integers, by that. */
  private entriesByKey(): Map<string | bigint, number[]> {
    if (this.byKey) return this.byKey;
    this.byKey = new Map();
    for (let i = 0; i < this.size; i++) {
      const key = viewItem(this.map.entries[i]![0], this.ctx);
      const value = textValue(key) ?? intValueOf(key);
      if (value === undefined) continue;
      const same = this.byKey.get(value);
      if (same) same.push(i);
      else this.byKey.set(value, [i]);
    }
    return this.byKey;
  }

  entriesToTry(m: MapEntryMatcher): number[] | undefined {
    return this.elided.length === 0 && this.size > 32
      ? this.literalEntries(m)
      : undefined;
  }

  cutMismatch(m: MapEntryMatcher, index: number): void {
    const [key, value] = this.map.entries[index]!;
    this.ctx.fail(
      [...this.path, keySeg(key, index)],
      value,
      m.node,
      `value for ${describeKey(m.memberKey)} does not match`
    );
  }

  step(): void {
    this.ctx.step();
  }

  /** The members the entries went to, leaving their records on the trail. */
  accept(
    owners: readonly (Slot<MapEntryMatcher> | undefined)[]
  ): (MapMember | false)[] {
    return owners.map((owner, i) => {
      if (!owner) return false;
      const m = owner.member;
      const { trail } = this.ctx;
      if (trail) {
        appendRecords(trail, this.keyRecords?.get(m)?.get(i));
        appendRecords(trail, this.valueRecords?.get(m)?.get(i));
      }
      return m;
    });
  }
}

/**
 * The text or integer a member key stands for, written either way: `1:` or
 * `1 =>`.
 */
function literalKeyOf(mk: CddlMemberKey): string | bigint | undefined {
  if (mk.kind === 'bareword') return mk.key;
  let value: CddlType2;
  if (mk.kind === 'value') value = mk.key;
  else if (mk.key.op) return undefined;
  else value = mk.key.target;
  if (value.kind !== 'value') return undefined;
  if (value.type === 'text') return value.value;
  return value.type === 'int' ? BigInt(value.value) : undefined;
}

type EntryRecords = Map<MapEntryMatcher, Map<number, readonly TagRecord[]>>;

function record(
  to: EntryRecords,
  m: MapEntryMatcher,
  index: number,
  records: readonly TagRecord[]
): void {
  let byIndex = to.get(m);
  if (!byIndex) to.set(m, (byIndex = new Map()));
  byIndex.set(index, records);
}

function appendRecords(
  trail: TagRecord[],
  records: readonly TagRecord[] = NO_RECORDS
): void {
  // Not spread as arguments: there can be too many for that
  for (const r of records) trail.push(r);
}

/** What an item came to when matched with a type. */
interface NestedMatch {
  readonly type: object | string;
  readonly env: Env;
  // The state of the context that makes a difference
  readonly passOn: boolean;
  readonly infer: boolean;
  readonly layer: number;
  // The outcome, and all that is to happen to the context again
  readonly ok: boolean;
  readonly records: readonly TagRecord[];
  readonly failure: Failure | undefined;
  readonly couldPassOn: boolean;
  /** How much deeper than the item it went, for `maxDepth`. */
  readonly levels: number;
}

const NO_RECORDS: readonly TagRecord[] = [];

/** How many of them are kept for one item: only so many types recur. */
const MAX_NESTED_MATCHES = 32;

/**
 * Match a map key or value with `type` by means of `fn`, unless that has been
 * done before: an entry can be matched several times — with one member after
 * another, for different numbers of occurrences, and again when entries may
 * be passed on. That would multiply with each level of nesting.
 *
 * Small items with nothing nested in them are quicker to match than to
 * remember.
 */
function matchOnce(
  item: CborItem,
  type: CddlType | CddlType1,
  env: Env,
  ctx: Ctx,
  depth: number,
  fn: () => boolean
): boolean {
  if (!isWorthRemembering(item)) return fn();
  const id = typeIdentity(type, env, ctx);
  const { passOn, infer, trail } = ctx;
  const layer = ctx.inferLayers.get(item) ?? 0;
  let known = ctx.nested.get(item);
  if (!known) ctx.nested.set(item, (known = []));
  let match = known.find(
    (m) =>
      m.type === id.type &&
      m.env === id.env &&
      m.passOn === passOn &&
      m.infer === infer &&
      m.layer === layer
  );
  if (!match) {
    const { best, couldPassOn, deepest } = ctx;
    const mark = trail?.length ?? 0;
    ctx.best = undefined;
    ctx.couldPassOn = false;
    ctx.deepest = -Infinity;
    const ok = fn();
    match = {
      ...id,
      passOn,
      infer,
      layer,
      ok,
      records: trail && trail.length > mark ? trail.splice(mark) : NO_RECORDS,
      failure: ctx.best,
      couldPassOn: ctx.couldPassOn,
      levels: ctx.deepest - depth,
    };
    known.push(match);
    if (known.length > MAX_NESTED_MATCHES) known.shift();
    ctx.best = best;
    ctx.couldPassOn = couldPassOn;
    ctx.deepest = deepest;
  }
  // It may have been less deep the last time
  ctx.checkDepth(depth + match.levels);
  ctx.failAgain(match.failure);
  ctx.couldPassOn ||= match.couldPassOn;
  if (trail) appendRecords(trail, match.records);
  return match.ok;
}

/** How many entries or tags of an item are looked at to see what is in it. */
const SMALL = 32;

/**
 * Whether an item is a map or array that is large or has another one in it.
 * As this is asked each time the item is matched, it must not take longer
 * for larger items.
 */
function isWorthRemembering(item: CborItem): boolean {
  const content = untagged(item);
  if (content instanceof CborArray)
    return content.items.length > SMALL || content.items.some(isMapOrArray);
  if (content instanceof CborMap)
    return (
      content.entries.length > SMALL ||
      content.entries.some(([k, v]) => isMapOrArray(k) || isMapOrArray(v))
    );
  return content instanceof CborTag;
}

function isMapOrArray(item: CborItem): boolean {
  const content = untagged(item);
  return (
    content instanceof CborMap ||
    content instanceof CborArray ||
    content instanceof CborTag
  );
}

/** What is in the tags around an item, unless there are too many of them. */
function untagged(item: CborItem): CborItem {
  item = unwrapAppSeq(item);
  for (let i = 0; i < SMALL && item instanceof CborTag; i++)
    item = unwrapAppSeq(item.content);
  return item;
}

/** Identifies a type: the same for all references to one of the rules. */
function typeIdentity(
  type: CddlType | CddlType1,
  env: Env,
  ctx: Ctx
): { type: object | string; env: Env } {
  for (;;) {
    let t1: CddlType1;
    if (type.kind === 'type1') t1 = type;
    else if (type.alternatives.length === 1) t1 = type.alternatives[0]!;
    else break;
    const { op, target } = t1;
    if (op || target.kind !== 'ref') break;
    const bound = target.genericArgs ? undefined : env?.get(target.name);
    if (bound) {
      type = bound.type1;
      env = bound.env;
      continue;
    }
    // Failures in a rule of the prelude are those of the reference
    if (!ctx.schema.rules.has(target.name)) break;
    return { type: ctx.typeIds.ofRef(target, env), env: undefined };
  }
  return { type, env };
}

function keyMatches(
  mk: CddlMemberKey,
  key: CborItem,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  const viewed = viewItem(key, ctx);
  if (viewed instanceof CborEllipsis) return true;
  switch (mk.kind) {
    case 'bareword':
      return textValue(viewed) === mk.key;
    case 'value':
      return matchesLiteral(viewed, mk.key);
    case 'type1':
      return matchOnce(key, mk.key, env, ctx, depth, () =>
        matchType1(key, mk.key, env, path, ctx, depth + 1)
      );
  }
}

function describeKey(mk: CddlMemberKey): string {
  switch (mk.kind) {
    case 'bareword':
      return `'${mk.key}'`;
    case 'value':
      return mk.key.raw;
    case 'type1':
      return sourceText(mk.key.target);
  }
}

function keySeg(key: CborItem, index: number): PathSeg {
  const text = textValue(key);
  if (text !== undefined) return text;
  if (key instanceof CborUint || key instanceof CborNint) {
    const v = key.value;
    if (
      v >= BigInt(Number.MIN_SAFE_INTEGER) &&
      v <= BigInt(Number.MAX_SAFE_INTEGER)
    )
      return Number(v);
  }
  return index;
}

function describeItem(item: CborItem): string {
  item = unwrapAppSeq(item);
  const text = textValue(item);
  if (text !== undefined) return JSON.stringify(text);
  const int = intValueOf(item);
  if (int !== undefined) return describeInt(int);
  // Not by the name of the class, which is a different one in a build
  if (item instanceof CborArray) return 'array';
  if (item instanceof CborMap) return 'map';
  if (item instanceof CborFloat) return 'float';
  if (item instanceof CborSimple) return item.toCDN();
  if (item instanceof CborTag) return `tag ${item.tag}`;
  return 'byte string';
}

// ─── Control operator plumbing ────────────────────────────────────────────────

function makeControlDeps(env: Env, ctx: Ctx, depth: number): ControlDeps {
  return {
    matchType2: (item, t2, path) =>
      matchType2(item, t2, env, path, ctx, depth + 1),
    matchEmbedded: (item, t2, path) => {
      ctx.embeddedDepth++;
      try {
        return matchType2(item, t2, env, path, ctx, depth + 1);
      } finally {
        ctx.embeddedDepth--;
      }
    },
    resolveValue: (t2) => resolveValue(t2, env, ctx),
    existsIntGE: (t2, min) => existsIntGE(t2, min, env, ctx),
    matchesLiteral,
    fail: (path, item, node, message) => ctx.fail(path, item, node, message),
    abort: (path, item, node, reason) => ctx.abort(path, item, node, reason),
    warnOnce: (message, node) => ctx.warnOnce(message, node),
    features: ctx.features,
    maxContentDepth: ctx.maxContentDepth,
    uint: (n) => new CborUint(n),
  };
}
