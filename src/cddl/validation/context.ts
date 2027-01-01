/**
 * The state of one validation: its limits, what has been reported, and the
 * tags on the path that matches.
 */

import type { CborItem } from '../../ast/CborItem';
import type { CborTag } from '../../ast/CborTag';
import { maxUnusedDepthOf } from '../../ast/nesting';
import type { CddlGroupEntry, CddlNodeBase, CddlType, CddlType1 } from '../ast';
import type { CddlValidationError, CddlValidationWarning } from '../errors';
import type { CddlSchema } from '../schema';
import { TypeIds } from '../typeIds';
import type { NestedMatch } from './matchOnce';
import {
  maxStepsOf,
  maxTypeDepthOf,
  type ItemValidateOptions,
  type TagRecord,
  type ValidateOptions,
} from './options';
import type { SeqMatcher } from './rules';

export type PathSeg = string | number;

/**
 * Generic parameter bindings; each binding closes over its defining env.
 *
 * Going from a parameter to what it is bound to doesn't count as a level of
 * recursion: it always leads to an outer env, so it comes to an end. If it
 * did count, a type would be deeper the more rules it has been handed
 * through, and matching it (see `matchOnce()`) could come out differently.
 */
export type Env = Map<string, { type1: CddlType1; env: Env }> | undefined;

/** Opaque generic-parameter bindings in force at some point of a match. */
export type CddlEnv = Env;

/** Ends the validation: whether the item matches will not be known. */
export class LimitExceeded extends Error {
  constructor(
    message: string,
    /** Where it was, if that says more than the message. */
    readonly failure?: Failure
  ) {
    super(message);
  }
}

export type Failure = Omit<CddlValidationError, 'message'> & {
  /** A function if it takes long to make: only one failure is reported. */
  message: string | (() => string);
  depth: number;
  startKey: number;
};

export class Ctx {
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
   * Implicit-tag bookkeeping (see `implicitTags.ts`): when `infer` is set, a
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
    this.maxDepth = maxTypeDepthOf(options);
    this.maxSteps = maxStepsOf(options);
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

export function reportOf(failure: Failure): CddlValidationError {
  const { depth: _d, startKey: _s, message, ...rest } = failure;
  return {
    message: typeof message === 'function' ? message() : message,
    ...rest,
  };
}

export function withCtx<T>(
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

type Match<T> = (
  item: CborItem,
  type: T,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
) => boolean;

/**
 * The functions of `types.ts` that match what is in arrays and maps. The
 * modules for these can't import them, as that would be an import cycle.
 */
export interface TypeMatching {
  readonly matchType: Match<CddlType>;
  readonly matchType1: Match<CddlType1>;
}
