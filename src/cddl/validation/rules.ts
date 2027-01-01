/**
 * What references and group entries stand for: the definitions of a rule, with
 * generic parameters bound to their arguments, and the groups that are spliced
 * into others. Nothing here looks at the item.
 */

import type {
  CddlGroup,
  CddlGroupEntry,
  CddlMemberKey,
  CddlNodeBase,
  CddlRef,
  CddlRule,
  CddlType,
  CddlType1,
  CddlType2,
} from '../ast';
import { getPreludeRules } from '../prelude';
import type { Ctx, Env } from './context';

export function ruleDefs(
  ctx: Ctx,
  name: string
): readonly CddlRule[] | undefined {
  const defs = ctx.schema.rules.get(name);
  if (defs) return defs;
  const preludeRule = getPreludeRules().get(name);
  return preludeRule ? [preludeRule] : undefined;
}

export function isPlainTypeEntry(
  entry: CddlGroupEntry
): entry is Extract<CddlGroupEntry, { kind: 'entry' }> {
  return entry.kind === 'entry' && !entry.occur && !entry.memberKey;
}

/**
 * The type an entry consists of, if it is one: a plain entry, or one in any
 * number of parentheses, which are parsed as groups. A trailing comma makes a
 * parenthesized expression a group: `(int,)` is never a parenthesized type.
 */
export function typeOfEntry(entry: CddlGroupEntry): CddlType | undefined {
  if (entry.occur) return undefined;
  if (entry.kind === 'entry') return entry.memberKey ? undefined : entry.value;
  if (entry.group.trailingComma) return undefined;
  const { choices } = entry.group;
  return choices.length === 1 && choices[0]!.length === 1
    ? typeOfEntry(choices[0]![0]!)
    : undefined;
}

/** The group choices contributed by one rule definition body. */
export function choicesOfBody(entry: CddlGroupEntry): CddlGroupEntry[][] {
  if (entry.kind === 'entry-group' && !entry.occur) return entry.group.choices;
  return [[entry]];
}

/**
 * The types a rule body stands for when used as a type. That is the one it
 * consists of, but choices of a group are accepted, too, if each of them is a
 * single plain entry (`(int // tstr)`); any other group never matches.
 */
export function typesOfBody(body: CddlGroupEntry): CddlType[] | undefined {
  const type = typeOfEntry(body);
  if (type) return [type];
  const types: CddlType[] = [];
  for (const choice of choicesOfBody(body)) {
    const [entry] = choice;
    if (choice.length !== 1 || !isPlainTypeEntry(entry!)) return undefined;
    types.push(entry.value);
  }
  return types;
}

/**
 * What `type` consists of, in any number of parentheses; `undefined` if that
 * is a choice, a range, or controlled.
 */
export function soleTarget(
  type: CddlType | CddlType1,
  ctx: Ctx
): CddlType2 | undefined {
  if (type.kind === 'type') {
    const alternatives = ctx.alternativesOf(type);
    if (alternatives.length !== 1) return undefined;
    type = alternatives[0]!;
  }
  if (type.op) return undefined;
  const { target } = type;
  return target.kind === 'paren' ? soleTarget(target.type, ctx) : target;
}

/** Whether a set of rule definitions can only be used as a group. */
function isGroupLike(defs: readonly CddlRule[]): boolean {
  return defs.some((d) => !isPlainTypeEntry(d.body));
}

/**
 * Bind one definition's own generic parameter names to the reference's
 * arguments. Each `/=` / `//=` extension may name its parameters
 * differently, so binding is per definition, never from `defs[0]` alone.
 */
export function bindGenericsForDef(
  def: CddlRule,
  genericArgs: readonly CddlType1[] | undefined,
  callerEnv: Env
): Env {
  const params = def.generics;
  if (!params || !genericArgs) return undefined;
  const bound = new Map<string, { type1: CddlType1; env: Env }>();
  for (let i = 0; i < params.length && i < genericArgs.length; i++)
    bound.set(params[i]!, { type1: genericArgs[i]!, env: callerEnv });
  return bound;
}

interface Occ {
  min: number;
  max: number;
}

/**
 * One group choice with the environment its entries are evaluated in.
 * The env is per choice because `//=` extensions of a generic rule may
 * name their parameters differently per definition.
 */
export interface GroupChoice {
  entries: readonly CddlGroupEntry[];
  env: Env;
}

export const plainChoices = (group: CddlGroup, env: Env): GroupChoice[] =>
  group.choices.map((entries) => ({ entries, env }));

export type SeqMatcher =
  | {
      kind: 'type';
      occur: Occ;
      memberKey?: CddlMemberKey;
      type: CddlType;
      env: Env;
      node: CddlNodeBase;
    }
  | {
      kind: 'group';
      occur: Occ;
      choices: readonly GroupChoice[];
      node: CddlNodeBase;
    };

const ONE: Occ = { min: 1, max: 1 };

function occOf(entry: CddlGroupEntry): Occ {
  const o = entry.occur;
  if (!o) return ONE;
  if (o.marker === '?') return { min: 0, max: 1 };
  if (o.marker === '+') return { min: 1, max: Infinity };
  return { min: o.min ?? 0, max: o.max ?? Infinity };
}

/** Resolve a bare reference to a group-like rule (for splicing). */
export function resolveGroupRef(
  ref: CddlRef,
  env: Env,
  ctx: Ctx
): GroupChoice[] | undefined {
  const defs = ruleDefs(ctx, ref.name);
  if (!defs) return undefined;
  if (!isGroupLike(defs)) return undefined;
  const choices: GroupChoice[] = [];
  for (const def of defs) {
    const defEnv = bindGenericsForDef(def, ref.genericArgs, env);
    for (const entries of choicesOfBody(def.body))
      choices.push({ entries, env: defEnv });
  }
  return choices;
}

/**
 * When an entry is a bare single reference, return the group it stands for
 * (group rule or unwrap) — the caller splices it into the sequence.
 */
export function asBareGroupRef(
  entry: CddlGroupEntry,
  env: Env,
  ctx: Ctx
): GroupChoice[] | undefined {
  if (entry.kind !== 'entry' || entry.memberKey) return undefined;
  if (entry.value.alternatives.length !== 1) return undefined;
  const t1 = entry.value.alternatives[0]!;
  if (t1.op) return undefined;
  const target = t1.target;
  if (target.kind === 'ref') {
    if (env?.has(target.name) && !target.genericArgs) return undefined;
    const resolved = resolveGroupRef(target, env, ctx);
    if (resolved) return resolved;
    // An unplugged group socket is a choice with zero alternatives: it
    // matches nothing (which is why sockets are used as `* $$name`).
    if (target.name.startsWith('$$') && !ruleDefs(ctx, target.name)) return [];
    return undefined;
  }
  if (target.kind === 'unwrap') {
    const unwrapped = resolveUnwrap(target.ref, env, ctx);
    return unwrapped?.kind === 'group' ? unwrapped.choices : undefined;
  }
  return undefined;
}

/** How many references to rules `~` follows. */
const MAX_UNWRAP_REFS = 33;

/**
 * What is left of the type `~ref` refers to, directly or by way of other
 * references (RFC 8610 §3.7): the group in a map or array, to be spliced into
 * another one, or the type in a tag (`my-uri = ~uri` is a tstr).
 */
export function resolveUnwrap(
  ref: CddlRef,
  env: Env,
  ctx: Ctx
):
  | { kind: 'group'; choices: GroupChoice[] }
  | { kind: 'type'; type: CddlType; env: Env }
  | undefined {
  let followed = 0;
  for (;;) {
    let type: CddlType | CddlType1 | undefined;
    const binding = ref.genericArgs ? undefined : env?.get(ref.name);
    if (binding) {
      // Doesn't count: it always leads out of the rule with the parameter
      ({ type1: type, env } = binding);
    } else {
      if (++followed > MAX_UNWRAP_REFS) return undefined;
      const defs = ruleDefs(ctx, ref.name);
      if (!defs || defs.length !== 1) return undefined;
      const { body } = defs[0]!;
      env = bindGenericsForDef(defs[0]!, ref.genericArgs, env);
      type = typeOfEntry(body);
      if (!type) {
        // Unwrapping a group rule: the group itself.
        const choices = choicesOfBody(body).map((entries) => ({
          entries,
          env,
        }));
        return { kind: 'group', choices };
      }
    }
    const target = soleTarget(type, ctx);
    switch (target?.kind) {
      case 'map':
      case 'array':
        return { kind: 'group', choices: plainChoices(target.group, env) };
      case 'tagged':
        return { kind: 'type', type: target.item, env };
      case 'ref':
        ref = target;
        break;
      default:
        return undefined;
    }
  }
}

/**
 * The matcher for a group entry. It is shared between the occurrences of
 * the entry: a path through a large map holds on to one for each of them,
 * which would add up for a group of many choices. In a generic rule the
 * entry means something else for each reference, but its occurrences within
 * one reference share their `env` too.
 */
export function expandEntry(
  entry: CddlGroupEntry,
  env: Env,
  ctx: Ctx
): SeqMatcher {
  let expanded = env ? ctx.expandedByEnv.get(env) : ctx.expanded;
  if (!expanded) ctx.expandedByEnv.set(env!, (expanded = new Map()));
  let m = expanded.get(entry);
  if (!m) expanded.set(entry, (m = expandEntryIn(entry, env, ctx)));
  return m;
}

function expandEntryIn(entry: CddlGroupEntry, env: Env, ctx: Ctx): SeqMatcher {
  const occur = occOf(entry);
  if (entry.kind === 'entry-group')
    return {
      kind: 'group',
      occur,
      choices: plainChoices(entry.group, env),
      node: entry,
    };
  const groupRef = asBareGroupRef(entry, env, ctx);
  if (groupRef)
    return {
      kind: 'group',
      occur,
      choices: groupRef,
      node: entry,
    };
  return {
    kind: 'type',
    occur,
    ...(entry.memberKey ? { memberKey: entry.memberKey } : {}),
    type: entry.value,
    env,
    node: entry,
  };
}
