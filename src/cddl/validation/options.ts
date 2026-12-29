/**
 * What a validation takes, and what it tells about tags.
 */

import type { CborItem } from '../../ast/CborItem';
import type { CborTag } from '../../ast/CborTag';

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

/** What the validator takes from the entry points of the library. */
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
