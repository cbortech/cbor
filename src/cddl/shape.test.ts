import { describe, expect, test } from 'vitest';
import {
  GroupShapes,
  allOf,
  alwaysBefore,
  anyOf,
  membersBefore,
  membersByIndex,
  membersOf,
  one,
  someMember,
  type Shape,
} from './shape';

/** The paths through `shape`, multiplied out. */
function paths<T>(shape: Shape<T>): T[][] {
  if (shape.kind === 'one') return [[shape.member]];
  if (shape.kind === 'any') return shape.parts.flatMap(paths);
  return shape.parts.reduce<T[][]>(
    (heads, part) =>
      heads.flatMap((head) => paths(part).map((tail) => [...head, ...tail])),
    [[]]
  );
}

/** Deterministic pseudo-random shapes of small numbers, with shared parts. */
function* randomShapes(count: number): Generator<Shape<number>> {
  let seed = 1;
  const below = (n: number): number => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  for (let i = 0; i < count; i++) {
    const made: Shape<number>[] = [];
    const make = (depth: number): Shape<number> => {
      const kind = depth === 0 ? 0 : below(4);
      let shape: Shape<number>;
      if (kind === 0) shape = one(below(6));
      else if (kind === 3 && made.length > 0) return made[below(made.length)]!;
      else if (kind === 1)
        shape = allOf(Array.from({ length: below(4) }, () => make(depth - 1)));
      else
        shape = anyOf(
          Array.from({ length: 1 + below(3) }, () => make(depth - 1))
        );
      made.push(shape);
      return shape;
    };
    yield make(4);
  }
}

describe('shapes answer as if multiplied out', () => {
  const shapes = [...randomShapes(3000)]
    .map((shape) => ({ shape, all: paths(shape) }))
    .filter(({ all }) => all.length <= 500);
  const stop = (n: number): boolean => n === 0;
  const before = (path: number[]): number[] => {
    const at = path.findIndex(stop);
    return at < 0 ? path : path.slice(0, at);
  };
  const sorted = (ns: Iterable<number>): number[] => [...new Set(ns)].sort();

  test('the random shapes are worth testing', () => {
    expect(shapes.length).toBeGreaterThan(2500);
    expect(shapes.filter(({ all }) => all.length > 3).length).toBeGreaterThan(
      300
    );
  });

  test('membersOf() and someMember()', () => {
    for (const { shape, all } of shapes) {
      expect(sorted(membersOf(shape))).toEqual(sorted(all.flat()));
      expect(someMember(shape, stop)).toBe(all.flat().some(stop));
    }
  });

  test('membersBefore()', () => {
    for (const { shape, all } of shapes)
      expect(sorted(membersBefore(shape, stop))).toEqual(
        sorted(all.flatMap(before))
      );
  });

  test('alwaysBefore()', () => {
    for (const { shape, all } of shapes)
      for (const n of [1, 2])
        expect(alwaysBefore(shape, stop, (m) => m === n)).toBe(
          all.filter((p) => p.some(stop)).every((p) => before(p).includes(n))
        );
  });

  test('membersByIndex()', () => {
    const accept = (m: number, i: number): boolean => (m + i) % 3 !== 0;
    for (const { shape, all } of shapes)
      for (let length = 0; length <= 4; length++)
        for (const ok of [undefined, accept]) {
          const matching = all.filter(
            (p) => p.length === length && p.every((m, i) => !ok || ok(m, i))
          );
          expect(membersByIndex(shape, length, ok)?.map(sorted)).toEqual(
            matching.length === 0
              ? undefined
              : Array.from({ length }, (_, i) =>
                  sorted(matching.map((p) => p[i]!))
                )
          );
        }
  });
});

test('a shape with 2^60 paths is no problem', () => {
  const parts = Array.from({ length: 60 }, (_, i) =>
    anyOf([one(i + 1), one(-i - 1)])
  );
  const shape = allOf([...parts, one(0)]);
  const stop = (n: number): boolean => n === 0;
  expect(membersBefore(shape, stop).size).toBe(120);
  expect(alwaysBefore(shape, stop, (n) => n === 1)).toBe(false);
  expect(alwaysBefore(shape, stop, (n) => Math.abs(n) === 1)).toBe(true);
  expect(membersByIndex(shape, 61)![59]).toEqual(new Set([60, -60]));
  expect(membersByIndex(shape, 60)).toBeUndefined();
});

test('shapes nested deeper than the call stack', () => {
  const n = 30_000;
  for (const nest of [allOf, anyOf]) {
    let shape: Shape<number> = one(n);
    for (let i = n - 1; i >= 0; i--) shape = nest([one(i), shape]);
    const all = nest === allOf;
    const isLast = (i: number): boolean => i === n;
    expect(membersOf(shape).size).toBe(n + 1);
    expect(membersBefore(shape, isLast).size).toBe(n);
    expect(alwaysBefore(shape, isLast, (i) => i === 0)).toBe(all);
    const length = all ? n + 1 : 1;
    const found = membersByIndex(shape, length)!;
    expect(found.length).toBe(length);
    expect(found[0]!.size).toBe(all ? 1 : n + 1);
  }
});

describe('shapes of groups', () => {
  type Group = { choices: (string | Group[] | undefined)[][] };
  const shapes = (): GroupShapes<Group, string | Group[] | undefined, string> =>
    new GroupShapes<Group, string | Group[] | undefined, string>(
      (group) => group.choices,
      (e) => (typeof e === 'string' ? { member: e } : e && { groups: e })
    );
  const group = (...choices: Group['choices']): Group => ({ choices });

  test('others are included in place', () => {
    const inner = group(['x'], ['y', 'z']);
    const outer = group(['a', [inner, group([])], 'b'], ['c']);
    expect(paths(shapes().ofAny([outer])!)).toEqual([
      ['a', 'x', 'b'],
      ['a', 'y', 'z', 'b'],
      ['a', 'b'],
      ['c'],
    ]);
  });

  test('what cannot be told', () => {
    const unknown = group(['a', undefined]);
    expect(shapes().ofAny([])).toBeUndefined();
    expect(shapes().ofAny([group(['a']), unknown])).toBeUndefined();
    expect(shapes().ofAny([group(['a', [unknown]])])).toBeUndefined();
    expect(shapes().ofAny([group(['a', []])])).toBeUndefined();
  });

  test('groups that include themselves, whichever is asked for first', () => {
    const fine = group(['x']);
    const a = group(['a', [fine]]);
    const b = group([[a]], ['b']);
    const c = group(['c', [fine, b]]);
    a.choices.push([[c]]);
    const outside = group([[b]]);
    const all = [fine, a, b, c, outside];
    for (let first = 0; first < all.length; first++) {
      const s = shapes();
      s.ofAny([all[first]!]);
      expect(all.filter((g) => s.ofAny([g]))).toEqual([fine]);
    }
  });
});
