/**
 * CDDL validation engine: matches a CBOR AST (CborItem) against a compiled
 * CDDL schema (CddlSchema). These are the entry points; the matching itself is
 * in `validation/`:
 *
 * - `types.ts` matches an item with a type, and leads to all the rest.
 * - `arrays.ts` and `maps.ts` match the items or entries with a group.
 * - `rules.ts` finds out what a reference or a group entry stands for.
 * - `context.ts` has the state of one validation: limits, failures, tags.
 * - `mapGroups.ts` looks at the schema only, for the names of map keys.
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

import type { CborItem } from '../ast/CborItem';
import type { CborMap } from '../ast/CborMap';
import type { CddlType } from './ast';
import type { CddlValidationError, ValidationResult } from './errors';
import type { CddlSchema } from './schema';
import { Ctx, LimitExceeded, reportOf, withCtx } from './validation/context';
import type { MapGroupTarget } from './validation/mapGroups';
import { matchMapGroup, type MapMember } from './validation/maps';
import type { TagTracing, ValidateOptions } from './validation/options';
import { ruleDefs } from './validation/rules';
import { matchRuleName, matchType, typeMatching } from './validation/types';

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
      const ok = matchMapGroup(
        map,
        group,
        env,
        [],
        ctx,
        0,
        typeMatching,
        (c) => {
          owners = c;
        }
      );
      return ok && owners ? owners : null;
    },
    passOn
  );
}
