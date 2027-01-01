/**
 * Finding an integer that a type matches, without having an item. The control
 * operator `.size` needs this if its controller is not a single number.
 */

import type { CddlType, CddlType1, CddlType2 } from '../ast';
import { featureName } from '../controls';
import type { Ctx, Env } from './context';
import { resolveValue } from './literals';
import {
  bindGenericsForDef,
  plainChoices,
  resolveGroupRef,
  ruleDefs,
  typeOfEntry,
} from './rules';

/**
 * Whether some integer ≥ `min` matches the type — i.e. whether the type's
 * integer set intersects [min, ∞). Used by `uint .size N` (which accepts
 * any byte count N ≥ the value's minimal length, with no upper limit on N).
 *
 * Tri-state: `undefined` means the type could not be analyzed structurally
 * (control operators, non-integer constructs, …) and the caller must fall
 * back to another strategy.
 */
export function existsIntGE(
  t2: CddlType2,
  min: bigint,
  env: Env,
  ctx: Ctx,
  depth = 0
): boolean | undefined {
  return existsIntInRange(t2, min, undefined, env, ctx, depth);
}

/** Whether an integer in the inclusive interval [min, max] matches t2. */
function existsIntInRange(
  t2: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth = 0
): boolean | undefined {
  const found = findIntInRange(t2, min, max, env, ctx, depth);
  return found === undefined ? undefined : found !== null;
}

/**
 * The first integer in [min, max] matching t2. `null` means the analyzed
 * type has no such integer; `undefined` means it cannot be analyzed.
 */
function findIntInRange(
  t2: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth = 0
): bigint | null | undefined {
  if (max !== undefined && min > max) return null;
  if (depth > 32) return undefined;
  switch (t2.kind) {
    case 'value': {
      if (t2.type === 'int') {
        const value = BigInt(t2.value);
        return value >= min && (max === undefined || value <= max)
          ? value
          : null;
      }
      return null;
    }
    case 'any': {
      const candidate = min > 0n ? min : 0n;
      return max === undefined || candidate <= max ? candidate : null;
    }
    case 'major': {
      if (t2.ai !== undefined) return undefined;
      if (t2.major === 0) {
        const candidate = min > 0n ? min : 0n;
        return candidate <= 0xffff_ffff_ffff_ffffn &&
          (max === undefined || candidate <= max)
          ? candidate
          : null;
      }
      if (t2.major === 1) {
        const candidate =
          min > -0x1_0000_0000_0000_0000n ? min : -0x1_0000_0000_0000_0000n;
        return candidate <= -1n && (max === undefined || candidate <= max)
          ? candidate
          : null;
      }
      return null;
    }
    case 'paren':
      // Doesn't count for the depth: there are no others right inside of it
      return findIntInRangeType(t2.type, min, max, env, ctx, depth);
    case 'ref': {
      const binding = env?.get(t2.name);
      if (binding && !t2.genericArgs)
        return findIntInRangeType1(
          binding.type1,
          min,
          max,
          binding.env,
          ctx,
          depth
        );
      const defs = ruleDefs(ctx, t2.name);
      if (!defs) return undefined;
      let sawUnknown = false;
      let best: bigint | null = null;
      for (const def of defs) {
        const type = typeOfEntry(def.body);
        if (!type) {
          sawUnknown = true;
          continue;
        }
        const defEnv = bindGenericsForDef(def, t2.genericArgs, env);
        const r = findIntInRangeType(type, min, max, defEnv, ctx, depth + 1);
        if (typeof r === 'bigint' && (best === null || r < best)) best = r;
        if (r === undefined) sawUnknown = true;
      }
      return best ?? (sawUnknown ? undefined : null);
    }
    case 'enum': {
      const choices =
        t2.group.kind === 'ref'
          ? resolveGroupRef(t2.group, env, ctx)
          : plainChoices(t2.group, env);
      if (!choices) return undefined;
      let sawUnknown = false;
      let best: bigint | null = null;
      for (const { entries, env: choiceEnv } of choices) {
        for (const entry of entries) {
          if (entry.kind !== 'entry') {
            sawUnknown = true;
            continue;
          }
          const r = findIntInRangeType(
            entry.value,
            min,
            max,
            choiceEnv,
            ctx,
            depth + 1
          );
          if (typeof r === 'bigint' && (best === null || r < best)) best = r;
          if (r === undefined) sawUnknown = true;
        }
      }
      return best ?? (sawUnknown ? undefined : null);
    }
    default:
      return undefined;
  }
}

function findIntInRangeType(
  type: CddlType,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let sawUnknown = false;
  let best: bigint | null = null;
  for (const alt of ctx.alternativesOf(type)) {
    const r = findIntInRangeType1(alt, min, max, env, ctx, depth);
    if (typeof r === 'bigint' && (best === null || r < best)) best = r;
    if (r === undefined) sawUnknown = true;
  }
  return best ?? (sawUnknown ? undefined : null);
}

function findIntInRangeType1(
  t1: CddlType1,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  if (!t1.op) return findIntInRange(t1.target, min, max, env, ctx, depth);
  if (t1.op.kind === 'ctl') {
    if (t1.op.name === 'bits')
      return findBitsIntersection(
        t1.target,
        t1.controller!,
        min,
        max,
        env,
        ctx,
        depth + 1
      );
    if (t1.op.name === 'size') {
      const candidate = findIntInRange(
        t1.target,
        min > 0n ? min : 0n,
        max,
        env,
        ctx,
        depth + 1
      );
      if (candidate === undefined || candidate === null) return candidate;
      const fits = existsIntGE(
        t1.controller!,
        BigInt(uintByteLength(candidate)),
        env,
        ctx,
        depth + 1
      );
      return fits === undefined ? undefined : fits ? candidate : null;
    }
    if (t1.op.name === 'feature') {
      const name = featureName(
        { resolveValue: (t2) => resolveValue(t2, env, ctx) },
        t1.controller!
      );
      if (name === undefined) return undefined;
      if (!ctx.features.has(name)) {
        ctx.warnOnce(
          `feature "${name}" is not enabled (pass it in options.features to accept it)`,
          t1
        );
        return null;
      }
      return findIntInRange(t1.target, min, max, env, ctx, depth + 1);
    }
    if (t1.op.name === 'and' || t1.op.name === 'within')
      return findIntIntersection(
        t1.target,
        t1.controller!,
        min,
        max,
        env,
        ctx,
        depth + 1
      );
    if (t1.op.name === 'plus') {
      const left = resolveValue(t1.target, env, ctx);
      const right = resolveValue(t1.controller!, env, ctx);
      if (
        !left ||
        !right ||
        left.type === 'text' ||
        left.type === 'bytes' ||
        right.type === 'text' ||
        right.type === 'bytes'
      )
        return undefined;
      // .plus converts the result to the target's numeric type. A float
      // target therefore cannot produce the integer byte count sought here;
      // an integer target floors a mixed float sum (RFC 9165 §2.1).
      if (left.type === 'float') return null;
      const sum =
        right.type === 'int'
          ? BigInt(left.value) + BigInt(right.value)
          : BigInt(Math.floor(Number(left.value) + right.value));
      return sum >= min && (max === undefined || sum <= max) ? sum : null;
    }
    const bound = resolveValue(t1.controller!, env, ctx);
    if (!bound || bound.type !== 'int') return undefined;
    const value = BigInt(bound.value);
    switch (t1.op.name) {
      case 'eq':
        return findIntInRange(
          t1.target,
          value > min ? value : min,
          max === undefined || value < max ? value : max,
          env,
          ctx,
          depth + 1
        );
      case 'ne':
      case 'default': {
        const below = findIntInRange(
          t1.target,
          min,
          max === undefined || value - 1n < max ? value - 1n : max,
          env,
          ctx,
          depth + 1
        );
        if (typeof below === 'bigint') return below;
        const above = findIntInRange(
          t1.target,
          value + 1n > min ? value + 1n : min,
          max,
          env,
          ctx,
          depth + 1
        );
        if (typeof above === 'bigint') return above;
        return below === undefined || above === undefined ? undefined : null;
      }
      case 'lt':
      case 'le': {
        const upper = value - (t1.op.name === 'lt' ? 1n : 0n);
        return findIntInRange(
          t1.target,
          min,
          max === undefined || upper < max ? upper : max,
          env,
          ctx,
          depth + 1
        );
      }
      case 'gt':
      case 'ge': {
        const lower = value + (t1.op.name === 'gt' ? 1n : 0n);
        return findIntInRange(
          t1.target,
          lower > min ? lower : min,
          max,
          env,
          ctx,
          depth + 1
        );
      }
      default:
        return undefined;
    }
  }
  const lo = resolveValue(t1.target, env, ctx);
  const hi = resolveValue(t1.controller!, env, ctx);
  if (!lo || !hi || lo.type !== 'int' || hi.type !== 'int') return undefined;
  const loV = BigInt(lo.value);
  const hiV = BigInt(hi.value) - (t1.op.inclusive ? 0n : 1n);
  const lower = loV > min ? loV : min;
  const upper = max === undefined || hiV < max ? hiV : max;
  return lower <= upper ? lower : null;
}

/** First integer in the intersection of two analyzable integer types. */
function findIntIntersection(
  left: CddlType2,
  right: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let cursor = min;
  // Each iteration advances to a boundary returned by one side. The guard
  // only protects malformed/cyclic analyses; ordinary finite unions
  // converge in at most their combined number of alternatives.
  for (let i = 0; i < 256; i++) {
    const a = findIntInRange(left, cursor, max, env, ctx, depth + 1);
    const b = findIntInRange(right, cursor, max, env, ctx, depth + 1);
    if (a === null || b === null) return null;
    if (a === undefined || b === undefined) return undefined;
    if (a === b) return a;
    cursor = a > b ? a : b;
  }
  return undefined;
}

/** First uint in the target whose set bits are all admitted by controller. */
function findBitsIntersection(
  target: CddlType2,
  controller: CddlType2,
  min: bigint,
  max: bigint | undefined,
  env: Env,
  ctx: Ctx,
  depth: number
): bigint | null | undefined {
  let allowedMask = 0n;
  for (let bit = 0; bit < 64; bit++) {
    const allowed = findIntInRange(
      controller,
      BigInt(bit),
      BigInt(bit),
      env,
      ctx,
      depth + 1
    );
    if (allowed === undefined) return undefined;
    if (allowed !== null) allowedMask |= 1n << BigInt(bit);
  }

  let cursor = min > 0n ? min : 0n;
  const upper =
    max === undefined || max > 0xffff_ffff_ffff_ffffn
      ? 0xffff_ffff_ffff_ffffn
      : max;
  for (let i = 0; i < 256; i++) {
    const fromTarget = findIntInRange(
      target,
      cursor,
      upper,
      env,
      ctx,
      depth + 1
    );
    const fromBits = nextAllowedBitValue(cursor, upper, allowedMask);
    if (fromTarget === undefined) return undefined;
    if (fromTarget === null || fromBits === null) return null;
    if (fromTarget === fromBits) return fromTarget;
    cursor = fromTarget > fromBits ? fromTarget : fromBits;
  }
  return undefined;
}

/** Smallest value >= min, <= max whose one-bits are a subset of mask. */
function nextAllowedBitValue(
  min: bigint,
  max: bigint,
  mask: bigint
): bigint | null {
  if (min < 0n) min = 0n;
  if (min > max) return null;

  const visit = (
    bit: number,
    greater: boolean,
    value: bigint
  ): bigint | null => {
    if (bit < 0) return value <= max ? value : null;
    const minBit = Number((min >> BigInt(bit)) & 1n);
    for (let chosen = 0; chosen <= 1; chosen++) {
      if (chosen === 1 && (mask & (1n << BigInt(bit))) === 0n) continue;
      if (!greater && chosen < minBit) continue;
      const found = visit(
        bit - 1,
        greater || chosen > minBit,
        chosen === 1 ? value | (1n << BigInt(bit)) : value
      );
      if (found !== null) return found;
    }
    return null;
  };
  return visit(63, false, 0n);
}

function uintByteLength(value: bigint): number {
  let bytes = 0;
  for (let v = value; v > 0n; v >>= 8n) bytes++;
  return bytes;
}
