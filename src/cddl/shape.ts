import { runDeep, type Deep } from './deep';

/**
 * The alternatives a CDDL group stands for, kept as the sequences and
 * choices it is written with instead of being multiplied out: a group of
 * `n` choices of two in a row has 2^n alternatives, but a shape of about
 * `2n` nodes.
 *
 * An alternative is a list of members, one *path* through the shape: every
 * part of an `all` in order, and exactly one part of an `any`. The functions
 * here answer questions about all paths by combining the answers for the
 * parts, so their cost follows the size of the shape, not the number of
 * paths. Parts may be shared (a rule referenced more than once), which is
 * why each of them remembers the answer per part, and may be nested deeper
 * than the call stack (groups that each include the next).
 */
export type Shape<T> =
  | { readonly kind: 'one'; readonly member: T }
  | { readonly kind: 'all'; readonly parts: readonly Shape<T>[] }
  | { readonly kind: 'any'; readonly parts: readonly Shape<T>[] };

/** A shape made up of others. */
type Parts<T> = Exclude<Shape<T>, { kind: 'one' }>;

export function one<T>(member: T): Shape<T> {
  return { kind: 'one', member };
}

export function allOf<T>(parts: readonly Shape<T>[]): Shape<T> {
  return parts.length === 1 ? parts[0]! : { kind: 'all', parts };
}

/** `parts` must not be empty: there is always at least one path. */
export function anyOf<T>(parts: readonly Shape<T>[]): Shape<T> {
  const unique = [...new Set(parts)];
  return unique.length === 1 ? unique[0]! : { kind: 'any', parts: unique };
}

/** Every member on any path, each once. */
export function membersOf<T>(shape: Shape<T>): Set<T> {
  return membersBefore(shape, () => false);
}

/**
 * The members that come before the first one satisfying `stop` on at least
 * one path.
 */
export function membersBefore<T>(
  shape: Shape<T>,
  stop: (member: T) => boolean
): Set<T> {
  const found = new Set<T>();
  // Whether some path through a part has no `stop` member, so that what
  // follows the part can be reached.
  const passable = new Map<Shape<T>, boolean>();
  /** The answer for `s`, unless its parts need to be gone through first. */
  const known = (s: Shape<T>): boolean | undefined => {
    if (s.kind !== 'one') return passable.get(s);
    const pass = !stop(s.member);
    if (pass) found.add(s.member);
    return pass;
  };
  function* visit(s: Parts<T>): Deep<boolean> {
    let pass = s.kind === 'all';
    for (const part of s.parts) {
      const passPart = known(part) ?? (yield visit(part as Parts<T>));
      if (s.kind === 'any') pass ||= passPart;
      else if (!(pass = passPart)) break;
    }
    passable.set(s, pass);
    return pass;
  }
  if (known(shape) === undefined) runDeep(visit(shape as Parts<T>));
  return found;
}

/** Whether any path has a member satisfying `test`. */
export function someMember<T>(
  shape: Shape<T>,
  test: (member: T) => boolean
): boolean {
  for (const member of membersOf(shape)) if (test(member)) return true;
  return false;
}

/**
 * Whether every path that has a `stop` member has one satisfying `test`
 * before the first of them. (A path without any `stop` member doesn't
 * matter.)
 */
export function alwaysBefore<T>(
  shape: Shape<T>,
  stop: (member: T) => boolean,
  test: (member: T) => boolean
): boolean {
  interface Answer {
    /** Every path without `stop` has `test`; true if there is no such path. */
    readonly passing: boolean;
    /** Every path with `stop` has `test` first; true if there is none. */
    readonly stopping: boolean;
  }
  const answers = new Map<Shape<T>, Answer>();
  /** The answer for `s`, unless its parts need to be gone through first. */
  const known = (s: Shape<T>): Answer | undefined => {
    if (s.kind !== 'one') return answers.get(s);
    if (stop(s.member)) return { passing: true, stopping: false };
    return { passing: test(s.member), stopping: true };
  };
  function* visit(s: Parts<T>): Deep<Answer> {
    let passing = s.kind === 'any';
    let stopping = true;
    for (const part of s.parts) {
      const a: Answer = known(part) ?? (yield visit(part as Parts<T>));
      if (s.kind === 'any') {
        stopping &&= a.stopping;
        passing &&= a.passing;
      } else {
        // A path stopping in this part has passed all the ones before it.
        stopping &&= passing || a.stopping;
        passing ||= a.passing;
      }
    }
    const answer = { passing, stopping };
    answers.set(s, answer);
    return answer;
  }
  return (known(shape) ?? runDeep(visit(shape as Parts<T>))).stopping;
}

/**
 * For each index, the members at that index on the paths of exactly
 * `length` members that `accept` all of theirs; `undefined` when there is
 * no such path.
 */
export function membersByIndex<T>(
  shape: Shape<T>,
  length: number,
  accept: (member: T, index: number) => boolean = () => true
): Set<T>[] | undefined {
  type Positions = ReadonlySet<number>;
  /** Where paths through a part that begin at some position can end. */
  const endsOf = new Map<Shape<T>, Map<number, Positions>>();
  /** The answer for `s`, unless its parts need to be gone through first. */
  const known = (s: Shape<T>, start: number): Positions | undefined => {
    let byStart = endsOf.get(s);
    if (!byStart) endsOf.set(s, (byStart = new Map()));
    let ends = byStart.get(start);
    if (!ends && s.kind === 'one') {
      ends = new Set(
        start < length && accept(s.member, start) ? [start + 1] : []
      );
      byStart.set(start, ends);
    }
    return ends;
  };
  function* findEnds(s: Parts<T>, start: number): Deep<Positions> {
    let ends = new Set(s.kind === 'all' ? [start] : []);
    for (const part of s.parts) {
      const starts = s.kind === 'all' ? ends : [start];
      if (s.kind === 'all') ends = new Set();
      for (const from of starts)
        for (const end of known(part, from) ??
          (yield findEnds(part as Parts<T>, from)))
          ends.add(end);
    }
    endsOf.get(s)!.set(start, ends);
    return ends;
  }
  const all = known(shape, 0) ?? runDeep(findEnds(shape as Parts<T>, 0));
  if (!all.has(length)) return undefined;

  /** The answer for what `findEnds()` has gone through. */
  const ends = (s: Shape<T>, start: number): Positions =>
    endsOf.get(s)!.get(start)!;
  const found = Array.from({ length }, () => new Set<T>());
  const collected = new Map<Parts<T>, Set<string>>();
  /** Collect the members on the paths through `s` from `start` to `end`. */
  function* collect(s: Parts<T>, start: number, end: number): Deep<void> {
    let done = collected.get(s);
    if (!done) collected.set(s, (done = new Set()));
    const key = `${start}-${end}`;
    if (done.has(key)) return;
    done.add(key);
    if (s.kind === 'any') {
      for (const part of s.parts)
        if (ends(part, start).has(end)) {
          if (part.kind === 'one') found[start]!.add(part.member);
          else yield collect(part, start, end);
        }
    } else {
      // Where each part can begin …
      const starts: Positions[] = [new Set([start])];
      for (const part of s.parts) {
        const next = new Set<number>();
        for (const from of starts.at(-1)!)
          for (const to of ends(part, from)) next.add(to);
        starts.push(next);
      }
      // … and, backwards from `end`, where it must end to get there
      let targets: Positions = new Set([end]);
      for (let i = s.parts.length - 1; i >= 0; i--) {
        const part = s.parts[i]!;
        const from = new Set<number>();
        for (const at of starts[i]!)
          for (const to of ends(part, at))
            if (targets.has(to)) {
              if (part.kind === 'one') found[at]!.add(part.member);
              else yield collect(part, at, to);
              from.add(at);
            }
        targets = from;
      }
    }
  }
  if (shape.kind === 'one') found[0]!.add(shape.member);
  else runDeep(collect(shape, 0, length));
  return found;
}

/**
 * The shapes of groups that include others, for one way of looking at them.
 * `partOf()` tells what a group entry contributes: a member of its own, a
 * choice of other groups to be included in its place, or `undefined` if that
 * can't be told — which then goes for the whole group.
 *
 * `G` is whatever the groups are identified by, and what they have for
 * entries, given their `choicesOf()`.
 */
export class GroupShapes<G extends object, E, T> {
  private readonly shapes = new Map<G, Shape<T> | undefined>();

  constructor(
    private readonly choicesOf: (group: G) => readonly (readonly E[])[],
    private readonly partOf: (
      entry: E
    ) => { member: T } | { groups: readonly G[] } | undefined
  ) {}

  /**
   * One of `groups`; `undefined` if any of them can't be told, which
   * includes a group that includes itself, or if there are none.
   */
  ofAny(groups: readonly G[]): Shape<T> | undefined {
    const parts: Shape<T>[] = [];
    for (const group of groups) {
      const shape = runDeep(this.of(group));
      if (!shape) return undefined;
      parts.push(shape);
    }
    return parts.length > 0 ? anyOf(parts) : undefined;
  }

  private *of(group: G): Deep<Shape<T> | undefined> {
    if (this.shapes.has(group)) return this.shapes.get(group);
    // What a reference back to here finds. That makes the shape of every
    // group on the way undefined, just as if it had been asked for first.
    this.shapes.set(group, undefined);
    const choices: Shape<T>[] = [];
    for (const entries of this.choicesOf(group)) {
      const parts: Shape<T>[] = [];
      for (const entry of entries) {
        const part = this.partOf(entry);
        if (!part) return undefined;
        if ('member' in part) {
          parts.push(one(part.member));
          continue;
        }
        const included: Shape<T>[] = [];
        for (const g of part.groups) {
          const shape: Shape<T> | undefined = yield this.of(g);
          if (!shape) return undefined;
          included.push(shape);
        }
        if (included.length === 0) return undefined;
        parts.push(anyOf(included));
      }
      choices.push(allOf(parts));
    }
    const shape = anyOf(choices);
    this.shapes.set(group, shape);
    return shape;
  }
}
