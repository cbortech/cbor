/**
 * What a validation takes, and what it tells about tags.
 */

import type { CborItem } from '../../ast/CborItem';
import type { CborTag } from '../../ast/CborTag';
import { checkedLimit } from '../../ast/nesting';
import { OPTION_NAMES, ownOptions } from '../../utils/options';

export interface ValidateOptions {
  /**
   * Recursion guard for rule references and nested groups (default 256). With
   * a higher value, validation can fail with the error that the JavaScript
   * engine throws when the call stack is used up.
   * Anything but a non-negative integer is a `RangeError`.
   */
  maxDepth?: number;
  /**
   * Total backtracking step budget (default 1e6). `Infinity` means no limit:
   * with some schemas, validation can then take very long, even for a small
   * item.
   * Anything but a non-negative integer or `Infinity` is a `RangeError`.
   */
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

/** What the validator takes from the entry points of the library. */
export interface ItemValidateOptions extends ValidateOptions {
  /**
   * The `maxDepth` that items are read with, which is for the item and not for
   * the types. Content of byte strings (`.cbor`) is decoded with it.
   */
  readonly maxItemDepth?: number;
}

/**
 * The `maxDepth` that `options` ask for. With a `NaN`, for example, there would
 * be no limit.
 */
export function maxTypeDepthOf(options: ValidateOptions | undefined): number {
  return checkedLimit(options?.maxDepth, 256, 'maxDepth of CDDL validation');
}

/** The `maxSteps` that `options` ask for. A `NaN` would be no limit, too. */
export function maxStepsOf(options: ValidateOptions | undefined): number {
  return checkedLimit(
    options?.maxSteps,
    1_000_000,
    'maxSteps of CDDL validation',
    true
  );
}

/** Also the internal one, which a `validate()` of a schema can pass on. */
const NAMES = [...OPTION_NAMES.cddlValidate, 'maxItemDepth'] as const;

/**
 * `options` as they are now, with limits that have been checked. The entry
 * points call this before they look at any input, and validate with the result
 * only: a getter can return something else the next time, and an extension can
 * change the options while the input is read.
 */
export function settledOptions(
  options: ItemValidateOptions | undefined
): ItemValidateOptions {
  const given = options as Record<string, unknown> | undefined;
  const settled: Record<string, unknown> = {};
  for (const name of NAMES) {
    const value = given?.[name];
    if (value !== undefined) settled[name] = value;
  }
  return checked(settled);
}

/**
 * The same with unknown options, for a schema with a `validate()` that someone
 * else has written.
 */
export function settledCopy(
  options: ValidateOptions | undefined
): ValidateOptions {
  const names = OPTION_NAMES.cddlValidate;
  const own = ownOptions(options, names) as Record<string, unknown> | undefined;
  const copy = { ...own };
  // Also those that aren't enumerable
  for (const name of names) {
    if (name in copy) continue;
    const value = own?.[name];
    if (value !== undefined) copy[name] = value;
  }
  return checked(copy);
}

function checked<T extends ValidateOptions>(settled: T): T {
  maxTypeDepthOf(settled);
  maxStepsOf(settled);
  if (settled.features) settled.features = [...settled.features];
  return settled;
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
