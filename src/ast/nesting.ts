/**
 * The limit on how deep items can be nested (`maxDepth`).
 *
 * Reading, writing and converting items is recursive, and what the call stack
 * can take isn't known: it depends on the engine, on what the items are, and
 * on where the caller is. So items are only read up to a depth that leaves
 * enough of it, and anything deeper is an error of the input.
 *
 * What counts are the arrays, maps and tags around each other in the CBOR
 * encoding, and embedded CBOR. That way the limit is the same whether an item
 * is read from CBOR, CDN or JavaScript.
 */

import type { CborItem } from './CborItem';
import { CborAppSeqResult } from './CborAppSeqResult';
import { CborArray } from './CborArray';
import { CborEmbeddedCBOR } from './CborEmbeddedCBOR';
import { CborMap } from './CborMap';
import { CborTag } from './CborTag';

/**
 * Every operation has to work at this depth in a process that has just been
 * started: code that isn't optimized yet takes more of the call stack.
 */
const DEFAULT_MAX_DEPTH = 512;

/**
 * The limit that `options` ask for. Every function that takes them calls this
 * before anything else: with a `NaN`, for example, there would be no limit.
 */
export function maxDepthOf(options: { maxDepth?: number } | undefined): number {
  return checkedLimit(options?.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth');
}

/**
 * The limit that `limit` stands for: `byDefault` if there is none. Anything
 * that isn't a limit is a `RangeError`, which calls it `name`. `Infinity` is
 * one only if `canBeInfinite`: not for what the call stack has to take.
 */
export function checkedLimit(
  limit: unknown,
  byDefault: number,
  name: string,
  canBeInfinite = false
): number {
  if (limit === undefined) return byDefault;
  if (canBeInfinite && limit === Infinity) return limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0)
    throw new RangeError(
      `${name} must be a non-negative integer${canBeInfinite ? ' or Infinity' : ''}, not ${describe(limit)}`
    );
  return limit;
}

/** `value` for a message. Not every object can be converted to a string. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'object' && value !== null) return 'an object';
  return String(value);
}

/**
 * The limit for content that is only looked at and isn't a part of the result.
 * It is there for the call stack, so it isn't lower than the default.
 */
export function maxUnusedDepthOf(
  options: { maxDepth?: number } | undefined
): number {
  return Math.max(maxDepthOf(options), DEFAULT_MAX_DEPTH);
}

export function tooDeepMessage(maxDepth: number): string {
  return `items are nested more than ${maxDepth} levels deep (see the maxDepth option)`;
}

/**
 * How deep a notation can be nested whatever it stands for: `t1<<t1<<"a">>>>`
 * is a string, but reading it takes the call stack like two arrays do. There is
 * room for notation around or within a value that is as deep as it can be.
 */
export function maxNotationDepthOf(
  options: { maxDepth?: number } | undefined
): number {
  return maxUnusedDepthOf(options) + 64;
}

/**
 * Whether an item could be too deep in its encoding although reading it went
 * only `depth` levels down. A bignum or `ip'…'` has levels only there, but at
 * most four of them. How many there are in what a custom extension has made is
 * unknown.
 */
export function mayBeTooDeep(
  depth: number,
  hasCustomItems: boolean,
  options: { maxDepth?: number } | undefined
): boolean {
  return hasCustomItems || depth + 4 > maxDepthOf(options);
}

/** The result is only a wrapper if that is within itself. */
function unwrap(item: CborItem): CborItem {
  if (!(item instanceof CborAppSeqResult)) return item;
  const visited = new Set<CborItem>();
  while (item instanceof CborAppSeqResult && !visited.has(item)) {
    visited.add(item);
    item = item.inner;
  }
  return item;
}

/** What is directly in `item`, if it is a container. */
function childrenOf(item: CborItem): readonly CborItem[] | undefined {
  if (item instanceof CborArray || item instanceof CborEmbeddedCBOR)
    return item.items;
  if (item instanceof CborTag) return [item.content];
  if (item instanceof CborMap) return item.entries.flat();
  return undefined;
}

/**
 * How many levels each container within `root` has, including itself. What a
 * custom extension has made can have the same item in many places, or even
 * within itself, for which the number is infinite. So each one is only looked
 * at once. If there is a wrapper within itself, it ends there: that has an
 * infinite number, as do all around it. Not recursive.
 */
function countLevels(root: CborItem): Map<CborItem, number> {
  const levels = new Map<CborItem, number>();
  let inner = 0;
  const open: {
    item: CborItem;
    children: Iterator<CborItem>;
    siblings: number;
  }[] = [];
  const visit = (item: CborItem): void => {
    item = unwrap(item);
    const known = levels.get(item);
    if (known !== undefined) {
      inner = Math.max(inner, known);
      return;
    }
    if (item instanceof CborAppSeqResult) {
      levels.set(item, Infinity);
      open.length = 0;
      return;
    }
    const children = childrenOf(item);
    if (!children) return;
    // Until it is done: whoever gets here again before that is within it
    levels.set(item, Infinity);
    open.push({ item, children: children.values(), siblings: inner });
    inner = 0;
  };
  visit(root);
  for (let last = open.at(-1); last; last = open.at(-1)) {
    const next = last.children.next();
    if (!next.done) {
      visit(next.value);
      continue;
    }
    open.pop();
    levels.set(last.item, inner + 1);
    inner = Math.max(last.siblings, inner + 1);
  }
  return levels;
}

/** Whether an item within `root` is nested too deep. */
export function isTooDeep(root: CborItem, maxDepth: number): boolean {
  return (countLevels(root).get(unwrap(root)) ?? 0) > maxDepth;
}

/**
 * Where the first item starts that is nested too deep, or the closest one
 * around it that has a position, for a `root` that `isTooDeep()`. What is
 * within one of `customItems` can have a position in another text, and gets
 * that of the custom item.
 */
export function findTooDeep(
  root: CborItem,
  maxDepth: number,
  customItems: readonly CborItem[]
): number | undefined {
  const levels = countLevels(root);
  const custom = new Set(customItems);
  // An item within itself is too deep wherever it is
  const visited = new Set<CborItem>();
  let start: number | undefined;
  let isPlaced = true;
  let next: CborItem | undefined = root;
  // `next` always has more than `left` levels
  for (let left = maxDepth; next; left--) {
    if (isPlaced) start = next.start ?? start;
    const item = unwrap(next);
    if (left === 0 || visited.has(item)) break;
    visited.add(item);
    isPlaced &&= !custom.has(next) && !custom.has(item);
    next = childrenOf(item)?.find(
      (child) => (levels.get(unwrap(child)) ?? 0) >= left
    );
  }
  return start;
}
