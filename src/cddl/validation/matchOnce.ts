/**
 * Remembering how nested items matched, so that these are matched only once.
 */

import { CborArray } from '../../ast/CborArray';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborTag } from '../../ast/CborTag';
import type { CddlType, CddlType1 } from '../ast';
import type { Ctx, Env, Failure } from './context';
import { unwrapAppSeq } from './items';
import type { TagRecord } from './options';

/** What an item came to when matched with a type. */
export interface NestedMatch {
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
export function matchOnce(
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

export function appendRecords(
  trail: TagRecord[],
  records: readonly TagRecord[] = NO_RECORDS
): void {
  // Not spread as arguments: there can be too many for that
  for (const r of records) trail.push(r);
}
