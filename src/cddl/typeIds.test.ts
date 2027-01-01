import { expect, test } from 'vitest';
import type { CddlRef } from './ast';
import { compile } from './schema';
import { TypeIds } from './typeIds';
import type { CddlEnv } from './validation/context';

/** The reference that rule `name` consists of. */
function refOf(cddl: string, name = 'r'): CddlRef {
  const { body } = compile(cddl, { strict: false }).rules.get(name)![0]!;
  if (body.kind !== 'entry') throw new Error('expected a type');
  const { target } = body.value.alternatives[0]!;
  if (target.kind !== 'ref') throw new Error('expected a reference');
  return target;
}

const env = (bindings: Record<string, string>, outer?: CddlEnv): CddlEnv =>
  new Map(
    Object.entries(bindings).map(([name, type]) => [
      name,
      { type1: refOf(`r = g<${type}>`).genericArgs![0]!, env: outer },
    ])
  );

// Types are written in a generic rule if there is an env, even an empty one
const ENV = env({ T: 'int', U: 'V', W: '[V]' }, env({ V: 'int' }, new Map()));

test.each([
  ['g<T>', 'g<int>'],
  ['g<U>', 'g<int>'],
  ['g<{a: T}>', 'g<{ a:  U }>'],
  ['g<[T, [U]]>', 'g<[ U, [T] ]>'],
  ['g<h<T>>', 'g<h<U>>'],
  ['g<(T .size 3)>', 'g<(U .size 3)>'],
  ['g<~h<T>>', 'g<~h<U>>'],
  ['g<~T>', 'g<~U>'],
  ['g<[~T]>', 'g<[~U]>'],
  ['g<&h<T>>', 'g<&h<U>>'],
  ['g<#6.<T>(U)>', 'g<#6.<U>(T)>'],
])('%s is the same as %s', (a, b) => {
  const ids = new TypeIds();
  expect(ids.ofRef(refOf(`r = ${a}`), ENV)).toBe(
    ids.ofRef(refOf(`r = ${b}`), ENV)
  );
});

test.each([
  ['g<T>', 'h<T>'],
  ['g<T>', 'g'],
  ['g<T>', 'g<T, T>'],
  ['g<T>', 'g<W>'],
  ['g<T>', 'g<"T">'],
  ['g<1>', 'g<-1>'],
  ['g<0.0>', 'g<-0.0>'],
  ['g<1>', 'g<1.0>'],
  ['g<"a">', "g<'a'>"],
  ['g<{a: T}>', 'g<{b: T}>'],
  ['g<{a: T}>', 'g<{? a: T}>'],
  ['g<{a: T}>', 'g<{a => T}>'],
  ['g<[T, W]>', 'g<[W, T]>'],
  ['g<[T, T // W]>', 'g<[T // T, W]>'],
  ['g<1..2>', 'g<1...2>'],
  ['g<#6.1(T)>', 'g<#6.2(T)>'],
  ['g<~T>', 'g<~W>'],
  ['g<~T>', 'g<T>'],
  // Always the rules `T` and `U`, whatever the parameters stand for
  ['g<&T>', 'g<&U>'],
  // Not named the same
  ['g<{T => int}>', 'g<{int => int}>'],
])('%s is not the same as %s', (a, b) => {
  const ids = new TypeIds();
  expect(ids.ofRef(refOf(`r = ${a}`), ENV)).not.toBe(
    ids.ofRef(refOf(`r = ${b}`), ENV)
  );
});

test('bindings are compared by what they stand for', () => {
  const ids = new TypeIds();
  const node = refOf('r = g<A, [B]>');
  const of = (bindings: Record<string, string>, outer?: CddlEnv): string =>
    ids.ofBindings(node, env(bindings, outer));
  expect(of({ A: 'T', B: 'W' }, ENV)).toBe(of({ A: 'U', B: '[U]' }, ENV));
  expect(of({ A: 'T' }, ENV)).not.toBe(of({ A: 'W' }, ENV));
  expect(of({ A: 'T' }, ENV)).not.toBe(of({ B: 'T' }, ENV));
  // A type written in a generic rule isn't named the same as elsewhere
  expect(of({ A: 'int' }, ENV)).not.toBe(of({ A: 'int' }));
  expect(ids.ofBindings(node, undefined)).not.toBe(
    ids.ofBindings(node, new Map())
  );
  // Others don't matter
  expect(of({ A: 'T', C: 'int' }, ENV)).toBe(of({ A: 'T', C: 'W' }, ENV));
  expect(of({ C: 'int' })).toBe(of({}));
});

test('only parameters count, not rules of the same name', () => {
  const ids = new TypeIds();
  const envs = [env({ T: 'int' }), env({ T: 'tstr' })];
  const differs = (type: string): boolean => {
    const ref = refOf(`r = g<${type}>`);
    const [a, b] = envs.map((e) => ids.ofRef(ref, e));
    const [c, d] = envs.map((e) => ids.ofBindings(ref, e));
    expect(a === b).toBe(c === d);
    return a !== b;
  };
  for (const type of [
    'T',
    '{T => int}',
    '{a: [T]}',
    '~T',
    '[~T]',
    '~h<T>',
    '&h<[T]>',
  ])
    expect(differs(type)).toBe(true);
  for (const type of ['int', '&T', 'T<int>', '{T: int}', '"T"', '[&T]'])
    expect(differs(type)).toBe(false);
});
