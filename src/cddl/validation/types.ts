/**
 * Matching an item with a type. Arrays and maps lead back to here for what is
 * in them. They are given the functions for that, to avoid an import cycle.
 */

import { CborArray } from '../../ast/CborArray';
import { CborEllipsis } from '../../ast/CborEllipsis';
import { CborFloat } from '../../ast/CborFloat';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborSimple } from '../../ast/CborSimple';
import { CborTag } from '../../ast/CborTag';
import { CborUint } from '../../ast/CborUint';
import { autoSelectFloatPrecision } from '../../cbor/encode';
import type {
  CddlGroupEntry,
  CddlNodeBase,
  CddlType,
  CddlType1,
  CddlType2,
} from '../ast';
import { getControl, type ControlDeps } from '../controls';
import { byteValue, textValue } from '../nodeValues';
import { matchArrayGroup } from './arrays';
import type { Ctx, Env, PathSeg, TypeMatching } from './context';
import { existsIntGE } from './intSearch';
import { viewItem } from './items';
import { matchRange, matchesLiteral, resolveValue } from './literals';
import { matchMapGroup } from './maps';
import {
  asBareGroupRef,
  bindGenericsForDef,
  choicesOfBody,
  isPlainTypeEntry,
  plainChoices,
  resolveGroupRef,
  resolveUnwrapTagType,
  ruleDefs,
  type GroupChoice,
} from './rules';

export const typeMatching: TypeMatching = { matchType, matchType1 };

export function matchRuleName(
  item: CborItem,
  name: string,
  callerEnv: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number,
  refNode?: CddlNodeBase,
  genericArgs?: readonly CddlType1[]
): boolean {
  const defs = ruleDefs(ctx, name);
  if (!defs)
    return ctx.fail(
      path,
      item,
      refNode,
      name.startsWith('$')
        ? `socket '${name}' has no definitions, so nothing matches it`
        : `'${name}' is not defined`
    );
  ctx.checkDepth(depth);
  const prevRule = ctx.ruleName;
  ctx.ruleName = name;
  const fromPrelude = !ctx.schema.rules.has(name);
  if (fromPrelude && ++ctx.preludeDepth === 1) ctx.preludeRef = refNode;
  const tryDefs = (): boolean => {
    for (const def of defs) {
      const env = bindGenericsForDef(def, genericArgs, callerEnv);
      if (isPlainTypeEntry(def.body)) {
        if (matchType(item, def.body.value, env, path, ctx, depth + 1))
          return true;
        continue;
      }
      // A group-bodied definition in type position: usable only when every
      // choice reduces to a single plain entry (a choice-of-types group).
      const choices = choicesOfBody(def.body);
      let usable = true;
      for (const choice of choices) {
        if (choice.length === 1 && isPlainTypeEntry(choice[0]!)) continue;
        usable = false;
        break;
      }
      if (!usable) {
        ctx.fail(
          path,
          item,
          def.body,
          `group rule '${name}' cannot be used as a type`
        );
        continue;
      }
      for (const choice of choices) {
        const only = choice[0]! as Extract<CddlGroupEntry, { kind: 'entry' }>;
        if (matchType(item, only.value, env, path, ctx, depth + 1)) return true;
      }
    }
    return false;
  };
  try {
    return defs.length > 1 || !isPlainTypeEntry(defs[0]!.body)
      ? ctx.strictFirst(tryDefs)
      : tryDefs();
  } finally {
    ctx.ruleName = prevRule;
    if (fromPrelude && --ctx.preludeDepth === 0) ctx.preludeRef = undefined;
  }
}

export function matchType(
  item: CborItem,
  type: CddlType,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  const alternatives = ctx.alternativesOf(type);
  const run = (): boolean => {
    const mark = ctx.trail?.length ?? 0;
    for (const alt of alternatives) {
      if (matchType1(item, alt, env, path, ctx, depth)) return true;
      if (ctx.trail) ctx.trail.length = mark;
    }
    return false;
  };
  return alternatives.length > 1 ? ctx.strictFirst(run) : run();
}

export function matchType1(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  if (!ctx.trail) return matchType1Inner(item, t1, env, path, ctx, depth);
  const mark = ctx.trail.length;
  if (matchType1Inner(item, t1, env, path, ctx, depth)) return true;
  ctx.trail.length = mark;
  return false;
}

function matchType1Inner(
  item: CborItem,
  t1: CddlType1,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  ctx.step();
  // Unwrapped here (before control handlers see the item) and again in
  // matchType2, which is also entered directly from control plumbing.
  item = viewItem(item, ctx);
  // A CDN elision stands for content that was deliberately left out, so it
  // satisfies ranges and controls as well.
  if (item instanceof CborEllipsis) return true;
  if (!t1.op || !t1.controller)
    return matchType2(item, t1.target, env, path, ctx, depth);
  if (t1.op.kind === 'range')
    return matchRange(item, t1, env, path, ctx, depth);
  // A generic parameter doesn't count, but what it is bound to can have
  // another operator on another parameter, and so on.
  ctx.checkDepth(depth + 1);
  const handler = getControl(t1.op.name);
  const deps = makeControlDeps(env, ctx, depth);
  if (!handler) {
    ctx.warnOnce(
      `control operator .${t1.op.name} is not supported; matching the target only`,
      t1
    );
    return matchType2(item, t1.target, env, path, ctx, depth + 1);
  }
  return handler(deps, item, t1.target, t1.controller, path, t1);
}

function matchType2(
  item: CborItem,
  t2: CddlType2,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  item = viewItem(item, ctx);
  // A CDN elision stands for content that was deliberately left out.
  if (item instanceof CborEllipsis) return true;

  switch (t2.kind) {
    case 'any':
      return true;

    case 'value':
      return matchesLiteral(item, t2)
        ? true
        : ctx.fail(path, item, t2, `expected the value ${t2.raw}`);

    case 'ref': {
      const binding = env?.get(t2.name);
      if (binding && !t2.genericArgs)
        return matchType1(item, binding.type1, binding.env, path, ctx, depth);
      return matchRuleName(
        item,
        t2.name,
        env,
        path,
        ctx,
        depth + 1,
        t2,
        t2.genericArgs
      );
    }

    case 'paren':
      return matchType(item, t2.type, env, path, ctx, depth);

    case 'map':
      if (!(item instanceof CborMap))
        return ctx.fail(path, item, t2, 'expected a map');
      return matchMapGroup(
        item,
        t2.group,
        env,
        path,
        ctx,
        depth + 1,
        typeMatching
      );

    case 'array':
      if (!(item instanceof CborArray))
        return ctx.fail(path, item, t2, 'expected an array');
      return matchArrayGroup(
        item,
        t2.group,
        env,
        path,
        ctx,
        depth + 1,
        typeMatching
      );

    case 'tagged': {
      // #6.n(type) denotes a *tagged data item* (RFC 8610 §3.6): an untagged
      // integer never matches #6.2/#6.3. (Value-level bignum equivalence
      // lives in literals/ranges/comparisons via intValueOf instead.)
      if (!(item instanceof CborTag)) {
        if (ctx.infer && typeof t2.tag === 'bigint') {
          // This doesn't go into the item, so there is no other end to it
          ctx.checkDepth(depth + 1);
          const mark = ctx.trail?.length ?? 0;
          const layer = ctx.inferLayers.get(item) ?? 0;
          ctx.inferLayers.set(item, layer + 1);
          let ok: boolean;
          try {
            ok = matchType(item, t2.item, env, path, ctx, depth + 1);
          } finally {
            if (layer === 0) ctx.inferLayers.delete(item);
            else ctx.inferLayers.set(item, layer);
          }
          if (ok) {
            ctx.trail?.push({ item, tag: t2.tag, inferred: true, layer });
            return true;
          }
          if (ctx.trail) ctx.trail.length = mark;
        }
        return ctx.fail(path, item, t2, 'expected a tagged item');
      }
      if (typeof t2.tag === 'bigint') {
        if (item.tag !== t2.tag)
          return ctx.fail(
            path,
            item,
            t2,
            `expected tag ${t2.tag}, got ${item.tag}`
          );
      } else if (t2.tag !== undefined) {
        if (
          !matchType(new CborUint(item.tag), t2.tag, env, path, ctx, depth + 1)
        )
          return ctx.fail(
            path,
            item,
            t2,
            `tag number ${item.tag} does not match the head type`
          );
      }
      if (!matchType(item.content, t2.item, env, path, ctx, depth + 1))
        return false;
      if (typeof t2.tag === 'bigint')
        ctx.trail?.push({ item, tag: t2.tag, inferred: false, layer: 0 });
      return true;
    }

    case 'major':
      return matchMajor(item, t2, env, path, ctx, depth);

    case 'unwrap': {
      // Unwrapping a tag rule exposes the tagged content's type
      // (RFC 8610 §3.7, e.g. `my-uri = ~uri` is a tstr).
      const inner = resolveUnwrapTagType(t2.ref, env, ctx, 0);
      if (inner) {
        // Like a reference, `~z` can lead back to itself: `z = #6.1(~z)`
        ctx.checkDepth(depth + 1);
        return matchType(item, inner.type, inner.env, path, ctx, depth + 1);
      }
      // Unwrapping an array/map splices a group into the enclosing
      // array/map; group matching resolves that before type matching, so
      // reaching this point means it was used where only a type can appear.
      ctx.warnOnce(
        `~${t2.ref.name} is used outside of an array/map group context`,
        t2
      );
      return ctx.fail(path, item, t2, `~${t2.ref.name} cannot match here`);
    }

    case 'enum': {
      const choices =
        t2.group.kind === 'ref'
          ? resolveGroupRef(t2.group, env, ctx)
          : plainChoices(t2.group, env);
      if (!choices)
        return ctx.fail(
          path,
          item,
          t2,
          `'&' target does not resolve to a group`
        );
      ctx.checkDepth(depth);
      if (matchEnum(item, choices, path, ctx, depth + 1)) return true;
      return ctx.fail(path, item, t2, 'no enumeration value matches');
    }
  }
}

/** Match an item against the set of entry values of an enum group. */
function matchEnum(
  item: CborItem,
  choices: readonly GroupChoice[],
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  for (const { entries, env } of choices) {
    for (const entry of entries) {
      ctx.step();
      if (entry.kind === 'entry-group') {
        if (
          matchEnum(item, plainChoices(entry.group, env), path, ctx, depth + 1)
        )
          return true;
        continue;
      }
      // Nested group reference inside the enum.
      const groupRef = asBareGroupRef(entry, env, ctx);
      if (groupRef) {
        ctx.checkDepth(depth);
        if (matchEnum(item, groupRef, path, ctx, depth + 1)) return true;
        continue;
      }
      if (matchType(item, entry.value, env, path, ctx, depth + 1)) return true;
    }
  }
  return false;
}

const FLOAT_AI: Record<string, bigint> = {
  half: 25n,
  single: 26n,
  double: 27n,
};

function matchMajor(
  item: CborItem,
  t2: Extract<CddlType2, { kind: 'major' }>,
  env: Env,
  path: readonly PathSeg[],
  ctx: Ctx,
  depth: number
): boolean {
  const matchHead = (n: bigint): boolean => {
    if (t2.ai === undefined) return true;
    if (typeof t2.ai === 'bigint') return t2.ai === n;
    return matchType(new CborUint(n), t2.ai, env, path, ctx, depth + 1);
  };
  const failKind = (what: string): false =>
    ctx.fail(path, item, t2, `expected ${what} (#${t2.major})`);

  switch (t2.major) {
    case 0:
      if (!(item instanceof CborUint)) return failKind('an unsigned integer');
      break;
    case 1:
      if (!(item instanceof CborNint)) return failKind('a negative integer');
      break;
    case 2:
      if (byteValue(item) === undefined) return failKind('a byte string');
      break;
    case 3:
      if (textValue(item) === undefined) return failKind('a text string');
      break;
    case 4:
      if (!(item instanceof CborArray)) return failKind('an array');
      break;
    case 5:
      if (!(item instanceof CborMap)) return failKind('a map');
      break;
    case 6: {
      if (!(item instanceof CborTag)) return failKind('a tagged item');
      if (!matchHead(item.tag))
        return ctx.fail(
          path,
          item,
          t2,
          `tag ${item.tag} does not match ${sourceMajor(t2)}`
        );
      return true;
    }
    case 7: {
      if (item instanceof CborSimple) {
        if (matchHead(BigInt(item.value))) return true;
        return ctx.fail(
          path,
          item,
          t2,
          `simple(${item.value}) does not match ${sourceMajor(t2)}`
        );
      }
      if (item instanceof CborFloat) {
        if (t2.ai === undefined) return true;
        // When no width was recorded (e.g. CDN input without an encoding
        // suffix), use the smallest width that represents the value
        // losslessly — its preferred serialization.
        const precision =
          item.precision ?? autoSelectFloatPrecision(item.value);
        if (matchHead(FLOAT_AI[precision]!)) return true;
        return ctx.fail(
          path,
          item,
          t2,
          `float does not match ${sourceMajor(t2)}`
        );
      }
      return failKind('a simple value or float');
    }
    default:
      return ctx.fail(path, item, t2, `#${t2.major} is not a valid major type`);
  }
  // Majors 0–5: an additional-information constraint is about encoding,
  // which Phase 2 does not check.
  if (t2.ai !== undefined && t2.major <= 5)
    ctx.warnOnce(
      `the additional-information constraint ${sourceMajor(t2)} is not checked (encoding-level)`,
      t2
    );
  return true;
}

function sourceMajor(t2: Extract<CddlType2, { kind: 'major' }>): string {
  return t2.raw ?? `#${t2.major}`;
}

function makeControlDeps(env: Env, ctx: Ctx, depth: number): ControlDeps {
  return {
    matchType2: (item, t2, path) =>
      matchType2(item, t2, env, path, ctx, depth + 1),
    matchEmbedded: (item, t2, path) => {
      ctx.embeddedDepth++;
      try {
        return matchType2(item, t2, env, path, ctx, depth + 1);
      } finally {
        ctx.embeddedDepth--;
      }
    },
    resolveValue: (t2) => resolveValue(t2, env, ctx),
    existsIntGE: (t2, min) => existsIntGE(t2, min, env, ctx),
    matchesLiteral,
    fail: (path, item, node, message) => ctx.fail(path, item, node, message),
    abort: (path, item, node, reason) => ctx.abort(path, item, node, reason),
    warnOnce: (message, node) => ctx.warnOnce(message, node),
    features: ctx.features,
    maxContentDepth: ctx.maxContentDepth,
    uint: (n) => new CborUint(n),
  };
}
