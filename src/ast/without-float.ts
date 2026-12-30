/**
 * Nodes of custom extensions, for options that leave out the one that reads
 * `float'...'`: nothing may be written like that, as it can't be read back.
 *
 * The library marks each NaN that it makes itself (`CborFloat._avoidLiteral()`).
 * One of an extension can't be marked: the extension may return the same node
 * again, for other options, or have done so before. Nor can it be copied, as
 * its class can have an encoding of its own, or `#private` fields. So there is
 * a stand-in for it, which only adds `NO_FLOAT_LITERAL` to the options for its
 * output, and leaves all the rest to the node itself.
 *
 * This doesn't import any node class, as these import this.
 */

import { OPTION_NAMES, ownOptions } from '../utils/options';
import type { ToCDNOptions } from '../types';
import type { CborItem } from './CborItem';

/**
 * @internal
 * The key of the internal option with which `float'...'` is only written if
 * it is asked for. Copies of the options have it as well.
 */
export const NO_FLOAT_LITERAL: unique symbol = Symbol('noFloatLiteral');

/** There is one of these for each item that is read. */
export class WithoutFloat {
  /** Nodes with source text from the input itself, which can be read. */
  private readonly withOwnSource = new WeakSet<CborItem>();
  private readonly standIns = new WeakMap<CborItem, CborItem>();
  private readonly handler = handlerFor(this);

  /** To be called for a node whose source is from the input. */
  keepSource(node: CborItem, source: string): void {
    if (hasFloatLiteral(source)) this.withOwnSource.add(node);
  }

  isReadable(node: CborItem, source: string): boolean {
    return (
      !hasFloatLiteral(source) ||
      this.withOwnSource.has(standInWithin(node)?.node ?? node)
    );
  }

  /** The stand-in for `node`: always the same one. */
  standInFor(node: CborItem): CborItem {
    let standIn = this.standIns.get(node);
    if (!standIn) {
      standIn = new Proxy(node, this.handler);
      this.standIns.set(node, standIn);
      behind.set(standIn, { node, context: this });
    }
    return standIn;
  }

  /** The stand-in for `node` if there is one, or else `node`. */
  shownAs(node: CborItem): CborItem {
    return this.standIns.get(node) ?? node;
  }
}

type Internal = { [NO_FLOAT_LITERAL]?: WithoutFloat } | undefined;

function contextOf(options: object | undefined): WithoutFloat | undefined {
  return (options as Internal)?.[NO_FLOAT_LITERAL];
}

interface StandIn {
  node: CborItem;
  context: WithoutFloat;
}

/** What each stand-in is for. */
const behind = new WeakMap<object, StandIn>();

/** The key with which a stand-in can be asked what it is for. */
const WHAT_FOR = Symbol('whatFor');
let answer: StandIn | undefined;

/**
 * The same, but also if `object` is a `Proxy` that somebody else has made for a
 * stand-in, which isn't a key of `behind`. The answer isn't what the property
 * has as its value, as such a `Proxy` may wrap that as well.
 */
function standInWithin(object: unknown): StandIn | undefined {
  const known = behind.get(object as object);
  if (known || typeof object !== 'object' || object === null) return known;
  const outer = answer;
  answer = undefined;
  try {
    Reflect.get(object, WHAT_FOR);
    return answer;
  } catch {
    return undefined; // From a `Proxy` that doesn't know that key
  } finally {
    answer = outer;
  }
}

/** The node itself if `item` is a stand-in, or else `item`. */
export function nodeBehind<T>(item: T): T {
  return (behind.get(item as object)?.node as T | undefined) ?? item;
}

export function isStandIn(item: CborItem): boolean {
  return behind.has(item);
}

function hasFloatLiteral(source: string): boolean {
  return /\bfloat(?:['`]|<<)/.test(source);
}

/** Whether `float'...'` is only to be written if it is asked for. */
export function avoidsFloatLiterals(options: object | undefined): boolean {
  return contextOf(options) !== undefined;
}

/** Whether `source` of `node` can be read back, or its format is asked for. */
export function isReadableSource(
  options: ToCDNOptions | undefined,
  node: CborItem,
  source: string
): boolean {
  const context = contextOf(options);
  return (
    !context ||
    options!.floatFormat === 'app-extension' ||
    context.isReadable(node, source)
  );
}

/** `item` as a callback is to see it: as it is in the result. */
export function shownAs<T extends CborItem | undefined>(
  item: T,
  options: object | undefined
): T {
  const context = item && contextOf(options);
  return context ? (context.shownAs(item) as T) : item;
}

/** Only the internal option, for the name of a key. */
export function onlyFloatOption(
  options: object | undefined
): ToCDNOptions | undefined {
  const context = contextOf(options);
  return context && ({ [NO_FLOAT_LITERAL]: context } as ToCDNOptions);
}

// ─── Stand-ins ────────────────────────────────────────────────────────────────

const CDN = { index: 0, names: OPTION_NAMES.toCDN };
const JS = { index: 0, names: OPTION_NAMES.toJS };

/** The methods whose options matter: the index of these, and which there are. */
const WITH_OPTIONS = new Map<
  PropertyKey,
  { index: number; names: readonly string[] }
>([
  ['toCDN', CDN],
  ['toEDN', CDN],
  ['_toCDN', CDN],
  ['_render', CDN],
  ['_unwrittenComments', CDN],
  ['_resolveCdnOptions', CDN],
  ['toHexDump', { index: 0, names: OPTION_NAMES.toHexDump }],
  ['_toHexDump', { index: 1, names: OPTION_NAMES.toCDN }],
  // The names of keys are CDN
  ['toJS', JS],
  ['_toJS', JS],
  ['_toJSChild', JS],
]);

type Method = (...args: unknown[]) => unknown;

/** For each method, that of stand-ins: the same for all, as with a class. */
const methods = new WeakMap<Method, Method>();
const methodsWithOptions = new Map<PropertyKey, WeakMap<Method, Method>>();

function methodFor(key: PropertyKey, method: Method): Method {
  const taken = WITH_OPTIONS.get(key);
  let known = methods;
  if (taken) {
    known = methodsWithOptions.get(key) ?? new WeakMap<Method, Method>();
    methodsWithOptions.set(key, known);
  }
  let result = known.get(method);
  if (!result) {
    // Not a function that calls it, as it may as well be a class
    result = new Proxy(method, {
      apply(method, self: unknown, args: unknown[]) {
        const standIn = behind.get(self as object);
        const context = (standIn ?? (taken && standInWithin(self)))?.context;
        if (taken && context)
          args[taken.index] = withContext(
            args[taken.index] as object | undefined,
            taken.names,
            context
          );
        // A `Proxy` of somebody else can have methods of its own
        if (!standIn) return Reflect.apply(method, self, args);
        const result: unknown = Reflect.apply(method, standIn.node, args);
        return result === standIn.node ? self : result;
      },
    });
    known.set(method, result);
  }
  return result;
}

/** A copy, unless a stand-in around this one has added its context already. */
function withContext(
  options: object | undefined,
  names: readonly string[],
  context: WithoutFloat
): object {
  return options && contextOf(options)
    ? options
    : { ...ownOptions(options, names), [NO_FLOAT_LITERAL]: context };
}

const handlerFor = (context: WithoutFloat): ProxyHandler<CborItem> => ({
  get(node, key, receiver) {
    // For a node that is made from this one
    if (key === '_avoidsLiteral') return true;
    if (key === WHAT_FOR) return void (answer = { node, context });
    const value: unknown = Reflect.get(node, key, nodeBehind(receiver));
    if (typeof value !== 'function' || key === 'constructor') return value;
    const own = Reflect.getOwnPropertyDescriptor(node, key);
    // A `Proxy` must not return anything else for a property of a frozen node
    if (own && (!WITH_OPTIONS.has(key) || !own.configurable)) return value;
    return methodFor(key, value as Method);
  },
  set(node, key, value, receiver) {
    return Reflect.set(node, key, value, nodeBehind(receiver));
  },
});
