/**
 * Matching with literal values, and with ranges of them.
 */

import { CborFloat } from '../../ast/CborFloat';
import type { CborItem } from '../../ast/CborItem';
import { bytesEqual } from '../../utils/bytes';
import type { CddlType1, CddlType2, CddlValue } from '../ast';
import { byteValue, describeInt, intValueOf, textValue } from '../nodeValues';
import type { Ctx, Env, PathSeg } from './context';
import { bindGenericsForDef, isPlainTypeEntry, ruleDefs } from './rules';

export function matchesLiteral(item: CborItem, v: CddlValue): boolean {
  switch (v.type) {
    case 'int':
      // Value comparison is numeric, including bignums: the only wire form
      // of an integer beyond ±(2^64) is its tag-2/3 representation.
      return intValueOf(item) === BigInt(v.value);
    case 'float':
      return (
        item instanceof CborFloat &&
        (item.value === v.value ||
          (Number.isNaN(item.value) && Number.isNaN(v.value)))
      );
    case 'text':
      return textValue(item) === v.value;
    case 'bytes': {
      const bytes = byteValue(item);
      return bytes !== undefined && bytesEqual(bytes, v.value);
    }
  }
}

/**
 * Resolve a type2 to a literal value, following parentheses, generic
 * bindings, and references to single-alternative value rules. Used for
 * range endpoints and computing control operators (.plus, .cat, …).
 */
export function resolveValue(
  t2: CddlType2,
  env: Env,
  ctx: Ctx,
  depth = 0
): CddlValue | undefined {
  if (depth > 32) return undefined;
  if (t2.kind === 'value') return t2;
  if (t2.kind === 'paren') {
    const only =
      t2.type.alternatives.length === 1 ? t2.type.alternatives[0] : undefined;
    if (!only || only.op) return undefined;
    return resolveValue(only.target, env, ctx, depth + 1);
  }
  if (t2.kind !== 'ref') return undefined;
  const binding = env?.get(t2.name);
  if (binding && !t2.genericArgs) {
    if (binding.type1.op) return undefined;
    return resolveValue(binding.type1.target, binding.env, ctx, depth);
  }
  const defs = ruleDefs(ctx, t2.name);
  if (!defs || defs.length !== 1) return undefined;
  const body = defs[0]!.body;
  if (!isPlainTypeEntry(body) || body.value.alternatives.length !== 1)
    return undefined;
  const only = body.value.alternatives[0]!;
  if (only.op) return undefined;
  const newEnv = bindGenericsForDef(defs[0]!, t2.genericArgs, env);
  return resolveValue(only.target, newEnv, ctx, depth + 1);
}

export function matchRange(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  void depth;
  const op = t1.op as { kind: 'range'; inclusive: boolean };
  const lo = resolveValue(t1.target, env, ctx);
  const hi = resolveValue(t1.controller!, env, ctx);
  if (!lo || !hi) {
    ctx.warnOnce('range endpoints do not resolve to literal values', t1);
    return ctx.fail(path, item, t1, 'unresolvable range');
  }
  if (lo.type === 'int' && hi.type === 'int') {
    // Numeric comparison, including bignums (tags 2/3).
    const v = intValueOf(item);
    if (v === undefined)
      return ctx.fail(
        path,
        item,
        t1,
        `expected an integer in ${rangeText(t1)}`
      );
    const min = BigInt(lo.value);
    const max = BigInt(hi.value);
    if (v >= min && (op.inclusive ? v <= max : v < max)) return true;
    return ctx.fail(
      path,
      item,
      t1,
      `${describeInt(v)} is outside ${rangeText(t1)}`
    );
  }
  if (lo.type === 'float' && hi.type === 'float') {
    if (!(item instanceof CborFloat))
      return ctx.fail(path, item, t1, `expected a float in ${rangeText(t1)}`);
    const v = item.value;
    if (v >= lo.value && (op.inclusive ? v <= hi.value : v < hi.value))
      return true;
    return ctx.fail(path, item, t1, `${v} is outside ${rangeText(t1)}`);
  }
  ctx.warnOnce('range endpoints mix integer and float types', t1);
  return ctx.fail(path, item, t1, 'invalid range');
}

function rangeText(t1: CddlType1): string {
  const op = t1.op as { kind: 'range'; inclusive: boolean };
  return `${sourceText(t1.target)}${op.inclusive ? '..' : '...'}${sourceText(t1.controller!)}`;
}

export function sourceText(t2: CddlType2): string {
  if (t2.kind === 'value') return t2.raw;
  if (t2.kind === 'ref') return t2.name;
  return '…';
}
