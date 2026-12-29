import type { CddlRef, CddlType1, CddlType2 } from './ast';
import type { CddlEnv } from './validation/context';

/**
 * Identifies types by what they are, not by where they are written, with
 * the generic parameters in them replaced by what they are bound to: `T`
 * with `T = U` and `U = int` is the same as that `int`. Used to tell
 * references to a generic rule apart — or not: with `A<T> = B<T> / B<T>`,
 * both lead to the same thing.
 *
 * Being the same is not only about what a type matches, but also about the
 * names it gives to integers (see `extensions/eref.ts`). For these, it makes
 * a difference whether a type is written in a generic rule, and whether a
 * member key is a rule name or a parameter that stands for one.
 */
export class TypeIds {
  private readonly known = new Map<string, number>();
  private readonly forms = new WeakMap<CddlType1, Map<string, Form>>();
  private readonly bound = new WeakMap<object, Map<string, number>>();
  private readonly fixedRefs = new WeakMap<CddlRef, Map<string, string>>();

  /** `ref`'s rule name and the arguments it is given, as one string. */
  ofRef(ref: CddlRef, env: CddlEnv): string {
    if (!ref.genericArgs) return ref.name;
    const parameters = parametersIn(ref, env);
    const fixed = parameters === '+' || parameters === '-';
    let id = fixed ? this.fixedRefs.get(ref)?.get(parameters) : undefined;
    if (id === undefined) {
      const args = ref.genericArgs.map((t1) => this.of(t1, env));
      id = `${ref.name}<${args.join()}>`;
      if (fixed) mapIn(this.fixedRefs, ref).set(parameters, id);
    }
    return id;
  }

  /**
   * What the generic parameters that occur in `node` are bound to in `env`,
   * as one string: all that can make a difference to what `node` means.
   */
  ofBindings(node: object, env: CddlEnv): string {
    if (!env) return '-';
    let id = '+';
    const names = namesIn(node);
    for (const name of env.keys())
      if (names.has(name)) id += `${name}=${this.ofParameter(name, env)},`;
    return id;
  }

  /**
   * Only what is specific to the bindings in `env` is worked out anew for
   * each of them, and nothing is remembered per `env` but its own
   * parameters: a type can be asked for with very many.
   */
  private of(t1: CddlType1, env: CddlEnv): number {
    const name = parameterName(t1, env);
    if (name !== undefined) return this.ofParameter(name, env);
    const { id, variable } = this.formOf(t1, env);
    if (variable.length === 0) return id;
    const ids = variable.map((v) =>
      typeof v === 'string' ? this.ofParameter(v, env) : this.of(v, env)
    );
    return this.idOf(`${id}:${ids.join()}`);
  }

  private idOf(content: string): number {
    let id = this.known.get(content);
    if (id === undefined) this.known.set(content, (id = this.known.size));
    return id;
  }

  private ofParameter(name: string, env: CddlEnv): number {
    const ids = mapIn(this.bound, env!);
    let id = ids.get(name);
    if (id === undefined) {
      const { type1, env: outer } = env!.get(name)!;
      ids.set(name, (id = this.of(type1, outer)));
    }
    return id;
  }

  private formOf(t1: CddlType1, env: CddlEnv): Form {
    const forms = mapIn(this.forms, t1);
    const parameters = parametersIn(t1, env);
    let form = forms.get(parameters);
    if (!form) {
      const variable: Form['variable'] = [];
      const content = this.contentOf(t1, env, t1, variable);
      const id = this.idOf(`${env ? '+' : '-'}${content}`);
      forms.set(parameters, (form = { id, variable }));
    }
    return form;
  }

  /**
   * A syntax tree without the source positions, as a string, with the types
   * in it (other than `whole` itself) by their ids. Those that depend on
   * parameters are left out and added to `variable`.
   */
  private contentOf(
    node: unknown,
    env: CddlEnv,
    whole: CddlType1,
    variable: Form['variable']
  ): string {
    const inner = (n: unknown): string =>
      this.contentOf(n, env, whole, variable);
    if (Array.isArray(node)) return `[${node.map(inner).join()}]`;
    if (typeof node === 'bigint') return `${node}n`;
    if (typeof node === 'number') return Object.is(node, -0) ? '-0' : `${node}`;
    if (typeof node !== 'object' || node === null)
      return JSON.stringify(node) ?? '';
    if (node instanceof Uint8Array) return `h'${node.join()}'`;
    if (isType1(node) && node !== whole) {
      const name = parameterName(node, env);
      if (name !== undefined) {
        variable.push(name);
        return '$';
      }
      if (parametersIn(node, env).length > 1) {
        variable.push(node);
        return '#';
      }
      return `#${this.of(node, env)}`;
    }
    const t2 = node as CddlType2;
    if (t2.kind === 'ref' && !t2.genericArgs && env?.has(t2.name)) {
      variable.push(t2.name);
      return '$';
    }
    // `~name` and `&name` always mean the rule, even if there is a parameter
    // of that name: matching looks for nothing else (see the validator's
    // `resolveUnwrapGroup()`, `resolveUnwrapTagType()`, `resolveGroupRef()`).
    const rule =
      t2.kind === 'unwrap'
        ? t2.ref
        : t2.kind === 'enum' && t2.group.kind === 'ref'
          ? t2.group
          : undefined;
    if (rule)
      return `${t2.kind}(${rule.name},${rule.genericArgs?.map(inner).join() ?? ''})`;
    return `{${Object.entries(node)
      .filter(([key]) => key !== 'start' && key !== 'end')
      .map(([key, value]) => `${key}:${inner(value)}`)
      .join()}}`;
  }
}

/** What a type looks like, for given parameters being bound to something. */
interface Form {
  /** Identifies all of it that doesn't depend on what they are bound to. */
  readonly id: number;
  /** The rest, in order: names of parameters, and types that contain some. */
  readonly variable: (string | CddlType1)[];
}

function mapIn<K extends object, L, V>(
  maps: WeakMap<K, Map<L, V>>,
  key: K
): Map<L, V> {
  let map = maps.get(key);
  if (!map) maps.set(key, (map = new Map()));
  return map;
}

/** Member keys can have the kind `type1`, too, but have no target. */
function isType1(node: object): node is CddlType1 {
  const { kind, target } = node as Partial<CddlType1>;
  return kind === 'type1' && target !== undefined;
}

/** The parameter that `t1` consists of, if it is one. */
function parameterName(
  { op, target }: CddlType1,
  env: CddlEnv
): string | undefined {
  return !op &&
    target.kind === 'ref' &&
    !target.genericArgs &&
    env?.has(target.name)
    ? target.name
    : undefined;
}

/**
 * Which parameters bound in `env` occur in `node`, as one string: `+` when
 * there are none, `-` when there is no `env` at all.
 */
function parametersIn(node: object, env: CddlEnv): string {
  if (!env) return '-';
  let parameters = '+';
  const names = namesIn(node);
  for (const name of env.keys()) if (names.has(name)) parameters += `${name},`;
  return parameters;
}

const NO_NAMES: ReadonlySet<string> = new Set();
const namesOfNode = new WeakMap<object, ReadonlySet<string>>();

/** Every name in a syntax tree that would mean a parameter of that name. */
function namesIn(node: object): ReadonlySet<string> {
  let names = namesOfNode.get(node);
  if (names) return names;
  names = NO_NAMES;
  const t2 = node as CddlType2;
  let parts: unknown[];
  if (t2.kind === 'ref') {
    if (!t2.genericArgs) return new Set([t2.name]);
    parts = t2.genericArgs;
  } else if (t2.kind === 'unwrap') {
    parts = t2.ref.genericArgs ?? [];
  } else if (t2.kind === 'enum' && t2.group.kind === 'ref') {
    parts = t2.group.genericArgs ?? [];
  } else {
    parts = node instanceof Uint8Array ? [] : Object.values(node);
  }
  let own: Set<string> | undefined;
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue;
    const inner = namesIn(part);
    if (names === NO_NAMES) names = inner;
    else
      for (const name of inner)
        if (!names.has(name)) {
          if (!own) names = own = new Set(names);
          own.add(name);
        }
  }
  namesOfNode.set(node, names);
  return names;
}
