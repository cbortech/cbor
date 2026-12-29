/**
 * What map groups a type can denote, and what plain text keys these have. This
 * is for the names of map keys (`eRefScope.ts`, `extensions/eref.ts`), and only
 * looks at the schema.
 */

import type {
  CddlGroup,
  CddlMemberKey,
  CddlRef,
  CddlType,
  CddlType1,
} from '../ast';
import type { CddlSchema } from '../schema';
import { withCtx, type CddlEnv, type Ctx, type Env } from './context';
import {
  bindGenericsForDef,
  expandEntry,
  plainChoices,
  resolveUnwrapTagType,
  ruleDefs,
  typesOfBody,
  type GroupChoice,
} from './rules';

/** One map group a type can denote, with its generic bindings. */
export interface MapGroupTarget {
  readonly group: CddlGroup;
  readonly env: CddlEnv;
}

/**
 * Every map group (`{...}`) any of `types` can denote, following references,
 * parentheses, choices and generic bindings exactly as `matchType()` does —
 * each group once under the same bindings, however many ways lead to it.
 * `undefined` when some alternative could still match a map some *other*
 * way this can't see into — `any`/`#5`, a control operator, `~unwrap`, an
 * `&(...)` type, an undefined name — so no single group's assignment is
 * known to be the one validation used.
 */
export function mapGroupsOfTypes(
  schema: CddlSchema,
  types: readonly { readonly type: CddlType; readonly env: CddlEnv }[]
): MapGroupTarget[] | undefined {
  return withCtx(schema, undefined, (ctx) => collectMapGroups(types, ctx));
}

/**
 * What is left to look at in a search that goes only so deep. (A list, not
 * recursion, because references can go on for longer than the call stack
 * could take.) What is least deep comes first, so that everything is found
 * the shortest way there is: otherwise, whether the limit is reached would
 * depend on the order that alternatives are written in.
 *
 * That means that all there is at one depth is on the list at once. So
 * things should only be expanded when they are taken: many references to a
 * rule of many alternatives would add up otherwise.
 */
class WorkList<T> {
  /** How deep what was taken last is. */
  depth = 0;
  private deeper: T[] = [];

  constructor(private current: T[]) {}

  /** Add something found in what was taken last. */
  add(item: T, isDeeper = false): void {
    (isDeeper ? this.deeper : this.current).push(item);
  }

  take(): T | undefined {
    if (this.current.length === 0) {
      this.current = this.deeper;
      this.deeper = [];
      this.depth++;
    }
    return this.current.pop();
  }
}

/** A type, or a reference to a rule usable as one, that is to be expanded. */
interface Unexpanded {
  readonly node: CddlType | CddlType1 | CddlRef;
  readonly env: Env;
}

/** The alternatives of `node`, with the bindings in force in them. */
function* expandAlternatives(
  { node, env }: Unexpanded,
  ctx: Ctx
): Generator<{ t1: CddlType1; env: Env }> {
  if (node.kind === 'type1') {
    yield { t1: node, env };
  } else if (node.kind === 'type') {
    for (const t1 of node.alternatives) yield { t1, env };
  } else {
    for (const def of ruleDefs(ctx, node.name) ?? []) {
      const defEnv = bindGenericsForDef(def, node.genericArgs, env);
      for (const type of typesOfBody(def.body) ?? [])
        for (const t1 of type.alternatives) yield { t1, env: defEnv };
    }
  }
}

/** How deep references to generic rules in each other's arguments can go. */
const MAX_GENERIC_DEPTH = 64;

/**
 * `mapGroupsOfTypes()`. A reference to the same rule with the same arguments
 * is only followed once: all that matters is which groups there are.
 */
function collectMapGroups(
  types: readonly { readonly type: CddlType; readonly env: Env }[],
  ctx: Ctx
): MapGroupTarget[] | undefined {
  const found: MapGroupTarget[] = [];
  const bindingsFound = new Map<CddlGroup, Set<string>>();
  const visited = new Set<string>();
  // Its depth is the number of references to generic rules
  const left = new WorkList<Unexpanded>(
    types.map(({ type, env }) => ({ node: type, env }))
  );
  const add = (node: Unexpanded['node'], env: Env, isDeeper = false): void => {
    ctx.step();
    left.add({ node, env }, isDeeper);
  };
  for (let next = left.take(); next; next = left.take()) {
    for (const { t1, env } of expandAlternatives(next, ctx)) {
      if (t1.op) return undefined;
      const t2 = t1.target;
      switch (t2.kind) {
        case 'map': {
          const { group } = t2;
          let bindings = bindingsFound.get(group);
          if (!bindings) bindingsFound.set(group, (bindings = new Set()));
          const id = ctx.typeIds.ofBindings(group, env);
          if (bindings.has(id)) break;
          bindings.add(id);
          ctx.step();
          found.push({ group, env });
          break;
        }
        case 'paren':
          add(t2.type, env);
          break;
        case 'ref': {
          const binding = env?.get(t2.name);
          if (binding && !t2.genericArgs) {
            add(binding.type1, binding.env);
            break;
          }
          if (!ruleDefs(ctx, t2.name)) return undefined;
          const id = ctx.typeIds.ofRef(t2, env);
          if (visited.has(id)) break;
          visited.add(id);
          if (left.depth > MAX_GENERIC_DEPTH) return undefined;
          add(t2, env, !!t2.genericArgs);
          break;
        }
        case 'major':
          if (t2.major === 5) return undefined;
          break;
        case 'value':
        case 'array':
        case 'tagged': // requires a tag, never a bare map
          break;
        default:
          return undefined; // any, unwrap, enum
      }
    }
  }
  return found;
}

/**
 * The literal text a member key requires, when it requires exactly one:
 * `name:`, `"name":`, or `"name" =>` (a text-literal key type).
 */
export function plainTextSpelling(mk: CddlMemberKey): string | undefined {
  if (mk.kind === 'bareword') return mk.key;
  if (mk.kind === 'value')
    return mk.key.type === 'text' ? mk.key.value : undefined;
  const t2 = mk.key.target;
  return !mk.key.op && t2.kind === 'value' && t2.type === 'text'
    ? t2.value
    : undefined;
}

/**
 * Every spelling used as a plain text member key anywhere in `target`'s
 * group — `name:`, `"name":`, or a key type that accepts a text literal
 * (`"name" =>`, a rule or `/` choice of such literals, or a generic
 * parameter bound to one, e.g. `K => …` in `G<"name">`) — through inline
 * sub-groups, bare group references and `~unwrap`ped groups, expanded
 * exactly as matching expands them (`expandEntry()`), across every choice
 * and every distinct generic instantiation. `undefined` when the expansion
 * runs out of budget.
 */
export function plainTextMemberKeys(
  schema: CddlSchema,
  target: MapGroupTarget
): ReadonlySet<string> | undefined {
  return withCtx(schema, undefined, (ctx) => {
    const names = new Set<string>();
    // The same group under the same (normalized) bindings can't add
    // anything new; under different bindings — `G<"x">` vs `G<"y">` — it
    // can, so both are part of the key.
    const visited = new Map<GroupChoice['entries'], Set<string>>();
    // Its depth is the number of groups within each other
    const left = new WorkList<readonly GroupChoice[]>([
      plainChoices(target.group, target.env),
    ]);
    for (let choices = left.take(); choices; choices = left.take()) {
      for (const choice of choices) {
        let bindings = visited.get(choice.entries);
        if (!bindings) visited.set(choice.entries, (bindings = new Set()));
        const key = ctx.typeIds.ofBindings(choice.entries, choice.env);
        if (bindings.has(key)) continue;
        bindings.add(key);
        ctx.checkDepth(left.depth);
        for (const entry of choice.entries) {
          ctx.step();
          const m = expandEntry(entry, choice.env, ctx);
          if (m.kind === 'group') {
            left.add(m.choices, true);
          } else if (m.memberKey) {
            const texts = memberKeyTexts(m.memberKey, m.env, ctx);
            if (!texts) return undefined;
            for (const t of texts) names.add(t);
          }
        }
      }
    }
    return names;
  });
}

/**
 * Control operators whose result is always a subset of their target's own
 * values — so on a target of known literals they can only drop some.
 */
const NARROWING_CONTROLS = new Set([
  'size',
  'bits',
  'regexp',
  'pcre',
  'and',
  'within',
  'lt',
  'le',
  'gt',
  'ge',
  'eq',
  'ne',
  'default',
  'feature',
]);

/**
 * The operators a type is the target of: `narrowing` when they only drop
 * some of its values, which could leave one literal of arbitrary text;
 * `any` when they could turn any text into some other.
 */
type Controlled = 'no' | 'narrowing' | 'any';

/**
 * The specific text literals a member key can equal. (One that accepts
 * arbitrary text, e.g. `tstr`/`any`, has no plain spelling, so that is not a
 * label conflict.) `undefined` means *unknown*: it might accept some
 * specific literal this can't see (e.g. a control operator narrowing `tstr`
 * to `"x"`), so no conclusion about any spelling can be drawn.
 */
function memberKeyTexts(
  mk: CddlMemberKey,
  env: Env,
  ctx: Ctx
): ReadonlySet<string> | undefined {
  if (mk.kind === 'bareword') return new Set([mk.key]);
  if (mk.kind === 'value')
    return new Set(mk.key.type === 'text' ? [mk.key.value] : []);

  const literals = new Set<string>();
  // Each reference only needs to be followed once: all that matters is which
  // literals there are.
  const visited = new Set<string>();
  // Its depth is the number of references to generic rules
  const left = new WorkList<Unexpanded & { readonly controlled: Controlled }>([
    { node: mk.key, env, controlled: 'no' },
  ]);
  for (let next = left.take(); next; next = left.take()) {
    for (const { t1, env } of expandAlternatives(next, ctx)) {
      const controlled = controlledBy(t1, next.controlled);
      const add = (
        node: Unexpanded['node'],
        env: Env,
        isDeeper = false
      ): void => {
        ctx.step();
        left.add({ node, env, controlled }, isDeeper);
      };
      /** Whether what `ref` stands for has been added already. */
      const isKnown = (ref: CddlRef, prefix: string): boolean => {
        const id = `${controlled} ${prefix}${ctx.typeIds.ofRef(ref, env)}`;
        if (visited.has(id)) return true;
        visited.add(id);
        ctx.checkDepth(left.depth);
        return false;
      };
      const t2 = t1.target;
      switch (t2.kind) {
        case 'value':
          if (t2.type !== 'text') break;
          if (controlled === 'any') return undefined;
          literals.add(t2.value);
          break;
        case 'paren':
          add(t2.type, env);
          break;
        case 'ref': {
          const binding = env?.get(t2.name);
          if (binding && !t2.genericArgs) {
            add(binding.type1, binding.env);
            break;
          }
          if (!ruleDefs(ctx, t2.name)) return undefined;
          if (!isKnown(t2, '')) add(t2, env, !!t2.genericArgs);
          break;
        }
        case 'enum':
          // `&(a: "x", …)` accepts each entry's own value.
          if (t2.group.kind !== 'group') return undefined;
          for (const entry of t2.group.choices.flat()) {
            if (entry.kind !== 'entry' || !entry.memberKey) return undefined;
            add(entry.value, env);
          }
          break;
        case 'unwrap': {
          const inner = resolveUnwrapTagType(t2.ref, env, ctx, 0);
          if (!inner) return undefined;
          if (!isKnown(t2.ref, '~'))
            add(inner.type, inner.env, !!t2.ref.genericArgs);
          break;
        }
        case 'major':
          if (t2.major === 3 && controlled !== 'no') return undefined;
          break;
        case 'any':
          if (controlled !== 'no') return undefined;
          break;
        // map, array, tagged: never a text string
      }
    }
  }
  return literals;
}

/** What the target of `t1` is controlled by, if `t1` itself is by `outer`. */
function controlledBy({ op }: CddlType1, outer: Controlled): Controlled {
  if (!op || outer === 'any') return outer;
  return op.kind === 'ctl' && NARROWING_CONTROLS.has(op.name)
    ? 'narrowing'
    : 'any';
}
