/**
 * Which member of a map group takes which entry of a map.
 *
 * A map has no order, so whether it matches must not depend on the order its
 * entries happen to be in, nor on a wildcard member having taken an entry
 * that only a later member could have used: `{* (tstr => int), "x" => int}`
 * matches both `{"a": 1, "x": 1}` and `{"x": 1, "a": 1}`.
 *
 * Members are added one after the other, and each first takes what is left,
 * in the order of the map. When that is not enough, entries are passed on
 * from one member to another: the usual way to extend a matching in a
 * bipartite graph by an augmenting path, which finds an assignment whenever
 * there is one without trying them all.
 *
 * Most maps match without any of that. So it is only done (`passOn`) once
 * everything has been tried without, and could have failed for lack of it.
 * This also means that a member that can have an entry simply for being the
 * first to match it gets it, whatever else would be possible.
 */

/** What there is to know here about a member of the group. */
export interface AssignableMember {
  readonly occur: { readonly min: number; readonly max: number };
  readonly memberKey?: { readonly cut: boolean };
}

/** The map, and how its entries (by their index) match members. */
export interface MapEntries<M> {
  readonly size: number;
  /** Indices of the elided entries (`...`), which any member key matches. */
  readonly elided: readonly number[];
  /**
   * For a member with a cut, this has to be conclusive even if entries are
   * not to be passed on: its key keeps an entry from later members.
   */
  keyMatches(m: M, index: number, depth: number): boolean;
  /** For an entry whose key matches. */
  valueMatches(m: M, index: number, depth: number): boolean;
  /** Whether the member key is one literal. */
  isLiteral(m: M): boolean;
  /** Whether there are entries with the same key, which isn't valid CBOR. */
  hasSameKeys(): boolean;
  /**
   * The entries (other than elided ones) with a literal member key, or
   * `undefined` if looking at each of them is the only way to tell.
   */
  literalEntries(m: M): readonly number[] | undefined;
  /** The same, but only if it is worth it for looking just once. */
  entriesToTry(m: M): readonly number[] | undefined;
  /** Report that a member with a cut doesn't match the value of an entry. */
  cutMismatch(m: M, index: number): void;
  /** Count a step of the search. */
  step(): void;
}

/**
 * How a member with a cut that doesn't have to take `max` entries is dealt
 * with. An entry whose key matches such a member can't be left to a later
 * one (RFC 8610 §3.5.4), unless the member has all the entries it can take.
 *
 * - `locked`: no entry whose key matches is left to later members.
 * - `full`: the member has to take `max` entries.
 */
export type CutMode = 'locked' | 'full';

/** The occurrences of one member that can share their entries freely. */
export interface Slot<M> {
  readonly member: M;
  /** Position among the slots, which is the order of the members. */
  readonly order: number;
  min: number;
  max: number;
  count: number;
}

/** An entry that goes to a slot. */
interface Step<M> {
  readonly index: number;
  readonly to: Slot<M>;
}

/** What is known about a member. */
interface MemberState<M> {
  /** Its last slot. */
  slot: Slot<M> | undefined;
  /** Its last slot in `locked` mode. */
  lock: Slot<M> | undefined;
  /** How many entries its slots can take in all. */
  capacity: number;
  /**
   * The greatest depth it has been added at. What matches doesn't depend on
   * it, but whether that is too deep does.
   */
  depth: number;
  // These don't depend on the path, and are worked out when first needed.
  /** The entries whose key matches, without the elided ones. */
  keys: readonly number[] | undefined;
  /** The entries it could take, in their order. */
  fits: readonly number[] | undefined;
}

const NONE: ReadonlySet<number> = new Set();

type Change<M> =
  | { kind: 'move'; index: number; from: Slot<M> | undefined }
  | {
      kind: 'grow';
      slot: Slot<M>;
      min: number;
      max: number;
      /** `MemberState.capacity` before. */
      capacity: number;
    }
  | { kind: 'slot'; replaced: Slot<M> | undefined }
  | { kind: 'lock'; replaced: Slot<M> | undefined }
  | { kind: 'stuck'; index: number };

export class MapAssignment<M extends AssignableMember> {
  /** The slot that has each entry. */
  readonly owners: (Slot<M> | undefined)[];
  private readonly slots: Slot<M>[] = [];
  private members: Map<M, MemberState<M>> | undefined;
  /** The slots in `locked` mode, in order. */
  private readonly locking: Slot<M>[] = [];
  /**
   * Entries that are left although they match the key of a slot in `locked`
   * mode: only that slot or an earlier one can still take them.
   */
  private stuck: Set<number> | undefined;
  private readonly elided: ReadonlySet<number>;
  /** How many entries are left, not counting elided ones. */
  private open: number;
  /** How many entries are not left. */
  private owned = 0;
  /** How many more entries the slots can take, not counting unlimited ones. */
  private room = 0;
  private unlimited = 0;
  /**
   * Index of the first entry that is left: where to start looking for one,
   * so that a path through many entries doesn't pass all of them each time.
   */
  private first = 0;
  private readonly changes: Change<M>[] = [];
  /** The first slot in `locked` mode for each entry, while still valid. */
  private locks: Map<number, number> | undefined;

  /** Whether passing on entries could have made a difference so far. */
  couldPassOn: boolean;
  /** Whether there may be more entries that match a member than it can take. */
  private limited = false;

  constructor(
    private readonly map: MapEntries<M>,
    readonly passOn: boolean
  ) {
    this.couldPassOn = map.elided.length > 0;
    this.owners = new Array<Slot<M> | undefined>(map.size).fill(undefined);
    this.elided = map.elided.length > 0 ? new Set(map.elided) : NONE;
    this.open = map.size - map.elided.length;
  }

  /** The current state, to come back to with `backTo()`. */
  get mark(): number {
    return this.changes.length;
  }

  backTo(mark: number): void {
    while (this.changes.length > mark) this.undo(this.changes.pop()!);
  }

  /**
   * Add one more member: `ok` unless there is no assignment that gives all
   * members so far the entries they need. Whatever the outcome, `other` is
   * a mode that has to be tried, too.
   */
  add(
    m: M,
    depth: number,
    mode?: CutMode
  ): { ok: boolean; other?: CutMode | undefined } {
    if (!this.passOn) return { ok: this.addSimply(m, depth) };
    const state = this.stateOf(m);
    if (depth > state.depth) {
      state.depth = depth;
      state.keys = state.fits = undefined;
    }
    const { min, max } = m.occur;
    const cut = m.memberKey?.cut ?? false;
    const optionalCut = cut && min < max;
    // All it could take is kept from going past its first occurrence
    if (optionalCut && min === 0 && state.lock) return { ok: true };

    const canPassOn =
      optionalCut &&
      max !== Infinity &&
      this.keysOf(m).length + this.elided.size > max;
    const slot = this.slotFor(m, optionalCut);
    const mismatched: number[] | undefined = cut ? [] : undefined;
    const taken = this.takeOpen(slot, max, mismatched);

    let other: CutMode | undefined;
    if (canPassOn && !mode) {
      mode = taken === max ? 'full' : 'locked';
      other = mode === 'full' ? 'locked' : 'full';
    }
    this.changes.push({
      kind: 'grow',
      slot,
      min: slot.min,
      max: slot.max,
      capacity: state.capacity,
    });
    state.capacity += max;
    this.resize(slot, slot.min + (mode === 'full' ? max : min), slot.max + max);
    let ok = true;
    if (optionalCut && mode !== 'full') {
      this.lock(slot);
      const left = canPassOn ? this.keysOf(m) : mismatched!;
      ok = left.every((i) => this.owners[i] || this.keepBack(i, slot));
    }
    while (ok && slot.count < slot.min)
      ok = slot.count < this.owned && !!this.pass([slot], true);
    return { ok, other };
  }

  /** Add a member that takes what is left, or else fails. */
  private addSimply(m: M, depth: number): boolean {
    const { map, owners } = this;
    const { min, max } = m.occur;
    if (max !== Infinity && !this.limited) this.limited = !map.isLiteral(m);
    const slot = { member: m, order: 0, min, max, count: 0 };
    let taken = 0;
    const known = map.entriesToTry(m);
    const end = known ? known.length : map.size;
    let k = known ? lowerBound(known, this.first) : this.first;
    for (; k < end && taken < max; k++) {
      const i = known ? known[k]! : k;
      if (owners[i] || !map.keyMatches(m, i, depth)) continue;
      if (map.valueMatches(m, i, depth)) {
        this.move(i, slot);
        taken++;
      } else if (m.memberKey?.cut) {
        // The key committed this entry to this member (§3.5.4)
        map.cutMismatch(m, i);
        this.couldPassOn ||= this.limited || map.hasSameKeys();
        return false;
      }
    }
    if (known && taken < max) {
      // Report a key that doesn't match, as if all had been tried
      let last = map.size - 1;
      while (owners[last]) last--;
      if (last >= this.first) map.keyMatches(m, last, depth);
    }
    if (taken >= min) return true;
    this.couldPassOn ||=
      this.owned > taken &&
      (map.literalEntries(m)?.some((i) => owners[i]) ?? true);
    return false;
  }

  /**
   * Whether the members added since `mark` made it possible to take more
   * entries than without them. If they didn't, a path that fails without
   * them fails with them, too.
   */
  gainedSince(mark: number): boolean {
    if (!this.passOn) return this.changes.slice(mark).some(isTaking);
    const grown = new Set<Slot<M>>();
    for (let i = mark; i < this.changes.length; i++) {
      const change = this.changes[i]!;
      if (change.kind === 'move') {
        if (!change.from) return true;
        // What it took from a slot has made room there
        grown.add(change.from);
      }
      if (change.kind === 'grow' && change.capacity !== Infinity)
        if (change.capacity < this.fitsOf(change.slot).length)
          grown.add(change.slot);
    }
    // More room is of use only where entries that are left can be passed on
    // to: those within reach have room enough if none of them is left.
    return grown.size > 0 && this.search([...grown], false, true) !== undefined;
  }

  /** Whether the members added since `mark` need entries of their own. */
  needsMoreSince(mark: number): boolean {
    return this.changes
      .slice(mark)
      .some((c) => c.kind === 'grow' && c.slot.min > c.min);
  }

  /**
   * Find members for all the entries that are left (elided ones don't need
   * one): the index of one that is not allowed, or -1.
   */
  complete(): number {
    if (!this.passOn && this.open > 0) {
      this.couldPassOn ||= this.limited || this.map.hasSameKeys();
      return this.firstOpen();
    }
    while (this.open > 0) {
      // Elided entries can be dropped again to make room
      if (!this.unlimited && this.room + this.elided.size < this.open)
        return this.firstOpen();
      const droppable = new Set<Slot<M> | undefined>();
      for (const i of this.elided) droppable.add(this.owners[i]);
      const taker = this.pass(
        this.slots.filter((s) => s.count < s.max || droppable.has(s)),
        false
      );
      if (!taker) return this.firstOpen();
      if (taker.count > taker.max)
        for (const i of this.elided)
          if (this.owners[i] === taker) {
            this.move(i, undefined);
            break;
          }
    }
    return -1;
  }

  // ── Members ────────────────────────────────────────────────────────────

  /**
   * The slot for one more occurrence of a member. It is that of the last
   * occurrence if every entry that one could take is still allowed here:
   * a large map can have as many occurrences as it has entries.
   */
  private slotFor(m: M, own: boolean): Slot<M> {
    const state = this.stateOf(m);
    const last = state.slot;
    const lastLock = this.locking[this.locking.length - 1];
    if (last && !own && !(lastLock && lastLock.order >= last.order))
      return last;
    const order = this.slots.length;
    const slot = { member: m, order, min: 0, max: 0, count: 0 };
    this.slots.push(slot);
    state.slot = slot;
    this.changes.push({ kind: 'slot', replaced: last });
    return slot;
  }

  private resize(slot: Slot<M>, min: number, max: number): void {
    if (slot.max === Infinity) this.unlimited--;
    else this.room -= slot.max - slot.count;
    slot.min = min;
    slot.max = max;
    if (max === Infinity) this.unlimited++;
    else this.room += max - slot.count;
  }

  /**
   * Take up to `max` of the entries that are left, in their order. Adds the
   * entries that a cut keeps from later members to `mismatched`.
   */
  private takeOpen(slot: Slot<M>, max: number, mismatched?: number[]): number {
    const { member: m } = slot;
    const { map, owners } = this;
    const { depth, keys } = this.stateOf(m);
    let taken = 0;
    // Entries known from an earlier search needn't be searched for again
    const known = this.elided.size === 0 ? keys : undefined;
    const end = known ? known.length : map.size;
    let k = known ? lowerBound(known, this.first) : this.first;
    for (; k < end && taken < max; k++) {
      const i = known ? known[k]! : k;
      if (owners[i] || this.stuck?.has(i)) continue;
      if (!map.keyMatches(m, i, depth)) continue;
      if (map.valueMatches(m, i, depth)) {
        this.move(i, slot);
        taken++;
      } else if (!this.elided.has(i)) mismatched?.push(i);
    }
    return taken;
  }

  private lock(slot: Slot<M>): void {
    const state = this.stateOf(slot.member);
    this.changes.push({ kind: 'lock', replaced: state.lock });
    this.locking.push(slot);
    state.lock = slot;
    this.locks = undefined;
  }

  /**
   * Keep an entry that is left from going past `lock`: whether that slot or
   * one before it could take the entry, if it had room.
   */
  private keepBack(index: number, lock: Slot<M>): boolean {
    if (this.stuck?.has(index)) return true;
    const { map } = this;
    const possible = this.slots.some(({ member, order }) => {
      if (order > lock.order) return false;
      const { depth } = this.stateOf(member);
      return (
        map.keyMatches(member, index, depth) &&
        map.valueMatches(member, index, depth)
      );
    });
    if (!possible) return false;
    (this.stuck ??= new Set()).add(index);
    this.changes.push({ kind: 'stuck', index });
    return true;
  }

  // ── Passing entries on ─────────────────────────────────────────────────

  /**
   * Give one of the slots `takers` one more entry: one that is left, passing
   * on others between slots as necessary, or (`spare`) one from a slot that
   * has more than it needs. Returns the slot, or `undefined` if there is no
   * way to.
   */
  private pass(
    takers: readonly Slot<M>[],
    spare: boolean
  ): Slot<M> | undefined {
    const steps = this.search(takers, spare);
    if (!steps) return undefined;
    for (const { index, to } of steps) this.move(index, to);
    return steps[steps.length - 1]!.to;
  }

  /** What has to go where to do so, the entry for the taker last. */
  private search(
    takers: readonly Slot<M>[],
    spare: boolean,
    elided = spare
  ): readonly Step<M>[] | undefined {
    const { owners } = this;
    /** What a slot would give away, and to which. */
    const gives = new Map<Slot<M>, Step<M>>();
    const reached = new Set(takers);
    const stepsFrom = (step: Step<M>): Step<M>[] => {
      const steps: Step<M>[] = [];
      for (let s: Step<M> | undefined = step; s; s = gives.get(s.to))
        steps.push(s);
      return steps;
    };
    // Goes on with the slots that are added on the way
    for (const to of reached) {
      this.map.step();
      const fits = this.fitsOf(to);
      for (let k = lowerBound(fits, this.first); k < fits.length; k++) {
        const index = fits[k]!;
        if (owners[index] || (!elided && this.elided.has(index))) continue;
        if (this.isAllowed(index, to)) return stepsFrom({ index, to });
      }
      for (const index of fits) {
        const owner = owners[index];
        if (!owner || reached.has(owner) || !this.isAllowed(index, to))
          continue;
        if (spare && owner.count > owner.min) return stepsFrom({ index, to });
        gives.set(owner, { index, to });
        reached.add(owner);
      }
    }
    return undefined;
  }

  /** Whether no slot in `locked` mode keeps an entry from going to `slot`. */
  private isAllowed(index: number, slot: Slot<M>): boolean {
    if (this.locking.length === 0) return true;
    if (!this.locks) {
      this.locks = new Map();
      for (const { member, order } of this.locking)
        for (const i of this.keysOf(member))
          if (!this.locks.has(i)) this.locks.set(i, order);
    }
    const last = this.locks.get(index);
    return last === undefined || slot.order <= last;
  }

  private stateOf(m: M): MemberState<M> {
    this.members ??= new Map();
    let state = this.members.get(m);
    if (!state) {
      state = {
        slot: undefined,
        lock: undefined,
        capacity: 0,
        depth: 0,
        keys: undefined,
        fits: undefined,
      };
      this.members.set(m, state);
    }
    return state;
  }

  private keysOf(m: M): readonly number[] {
    const state = this.stateOf(m);
    const { depth } = state;
    let { keys } = state;
    if (!keys) {
      keys = this.map.literalEntries(m);
      if (!keys) {
        const found: number[] = [];
        for (let i = 0; i < this.map.size; i++)
          if (!this.elided.has(i) && this.map.keyMatches(m, i, depth))
            found.push(i);
        keys = found;
      }
      state.keys = keys;
    }
    return keys;
  }

  private fitsOf({ member: m }: Slot<M>): readonly number[] {
    const state = this.stateOf(m);
    const { depth } = state;
    let { fits } = state;
    if (!fits) {
      const { map } = this;
      let keys = this.keysOf(m);
      if (this.elided.size > 0)
        keys = [...keys, ...this.elided].sort((a, b) => a - b);
      fits = keys.filter((i) => {
        map.step();
        return map.valueMatches(m, i, depth);
      });
      state.fits = fits;
    }
    return fits;
  }

  // ── State ──────────────────────────────────────────────────────────────

  private firstOpen(): number {
    let i = this.first;
    while (this.owners[i] || this.elided.has(i)) i++;
    return i;
  }

  private move(index: number, to: Slot<M> | undefined): void {
    this.changes.push({ kind: 'move', index, from: this.owners[index] });
    this.put(index, to);
  }

  private put(index: number, to: Slot<M> | undefined): void {
    const { owners } = this;
    const from = owners[index];
    owners[index] = to;
    if (from) {
      from.count--;
      if (from.max !== Infinity) this.room++;
    }
    if (to) {
      to.count++;
      if (to.max !== Infinity) this.room--;
    }
    if (!from === !to) return;
    this.owned += to ? 1 : -1;
    if (!this.elided.has(index)) this.open += to ? -1 : 1;
    if (!to) this.first = Math.min(this.first, index);
    else while (owners[this.first]) this.first++;
  }

  private undo(change: Change<M>): void {
    switch (change.kind) {
      case 'move':
        return this.put(change.index, change.from);
      case 'grow':
        this.stateOf(change.slot.member).capacity = change.capacity;
        return this.resize(change.slot, change.min, change.max);
      case 'slot':
        this.stateOf(this.slots.pop()!.member).slot = change.replaced;
        return;
      case 'lock':
        this.locks = undefined;
        this.stateOf(this.locking.pop()!.member).lock = change.replaced;
        return;
      case 'stuck':
        this.stuck?.delete(change.index);
    }
  }
}

function isTaking(change: Change<unknown>): boolean {
  return change.kind === 'move' && !change.from;
}

/** Index of the first of the ascending `values` that is at least `min`. */
function lowerBound(values: readonly number[], min: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < min) low = middle + 1;
    else high = middle;
  }
  return low;
}
