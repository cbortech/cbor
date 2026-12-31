/**
 * Matching the entries of a map with a group. Which member gets which entry is
 * worked out in `mapAssignment.ts`.
 */

import { CborEllipsis } from '../../ast/CborEllipsis';
import type { CborItem } from '../../ast/CborItem';
import type { CborMap } from '../../ast/CborMap';
import type {
  CddlGroup,
  CddlGroupEntry,
  CddlMemberKey,
  CddlType,
  CddlType2,
} from '../ast';
import { intValueOf, textValue } from '../nodeValues';
import {
  MapAssignment,
  type CutMode,
  type MapEntries,
  type Slot,
} from '../mapAssignment';
import type { CddlEnv, Ctx, Env, PathSeg, TypeMatching } from './context';
import { describeItem, keySeg, viewItem } from './items';
import { matchesLiteral, sourceText } from './literals';
import { appendRecords, matchOnce } from './matchOnce';
import type { TagRecord } from './options';
import {
  expandEntry,
  plainChoices,
  type GroupChoice,
  type SeqMatcher,
} from './rules';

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

export function matchMapGroup(
  map: CborMap,
  group: CddlGroup,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  matching: TypeMatching,
  onMatch?: (consumed: readonly (MapMember | false)[]) => void
): boolean {
  ctx.checkDepth(depth);
  const choices = plainChoices(group, env);
  const run = (): boolean => {
    for (const choice of choices) {
      const consumed = exploreMap(
        map,
        group,
        choice,
        path,
        ctx,
        depth,
        matching
      );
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
  depth: number,
  matching: TypeMatching
): readonly (MapMember | false)[] | undefined {
  const matches = new MapEntryMatches(map, path, ctx, matching);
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
    private readonly ctx: Ctx,
    private readonly matching: TypeMatching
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
      keyMatches(m.memberKey, key, m.env, path, ctx, depth, this.matching);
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
      this.matching.matchType(value, m.type, m.env, valuePath, ctx, depth + 1)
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

function keyMatches(
  mk: CddlMemberKey,
  key: CborItem,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  matching: TypeMatching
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
        matching.matchType1(key, mk.key, env, path, ctx, depth + 1)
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
