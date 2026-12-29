/**
 * Matching the items of an array with a group.
 */

import type { CborArray } from '../../ast/CborArray';
import type { CborItem } from '../../ast/CborItem';
import type { CddlGroup } from '../ast';
import type { Ctx, Env, PathSeg, TypeMatching } from './context';
import type { TagRecord } from './options';
import {
  expandEntry,
  plainChoices,
  type GroupChoice,
  type SeqMatcher,
} from './rules';

export function matchArrayGroup(
  arr: CborArray,
  group: CddlGroup,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  matching: TypeMatching
): boolean {
  ctx.checkDepth(depth);
  const ends = seqEnds(
    arr.items,
    0,
    plainChoices(group, env),
    path,
    ctx,
    depth,
    matching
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
  depth: number,
  matching: TypeMatching
): Map<number, SeqTrail> {
  const out = new Map<number, SeqTrail>();
  for (const choice of choices) {
    const matchers = choice.entries.map((e) => expandEntry(e, choice.env, ctx));
    exploreSeq(items, idx, matchers, path, ctx, depth, matching, out);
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
  matching: TypeMatching,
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

    const ends = matchOnceEnds(items, at, m, path, ctx, depth, matching);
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
  depth: number,
  matching: TypeMatching
): [number, NonNullable<SeqTrail>['match'] | undefined][] {
  if (m.kind === 'type') {
    const mark = ctx.trail?.length ?? 0;
    // Member keys inside arrays are documentation only (RFC 8610 §3.4).
    if (
      !matching.matchType(items[at]!, m.type, m.env, [...path, at], ctx, depth)
    )
      return [];
    const records = ctx.trail?.splice(mark);
    return [[at + 1, records?.length ? records : undefined]];
  }
  ctx.checkDepth(depth);
  const ends = seqEnds(items, at, m.choices, path, ctx, depth + 1, matching);
  // Descending order: prefer greedy consumption first.
  return [...ends].sort((a, b) => b[0] - a[0]);
}
