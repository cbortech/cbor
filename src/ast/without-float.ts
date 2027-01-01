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
 * There are also stand-ins for what such an extension has returned if the
 * source of it isn't written, because of an encoding indicator that was ignored
 * or comes after it: see `Unreadable`.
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

/** @internal The key of the internal option for `Unreadable`. */
export const NO_EXTENSION_LITERAL: unique symbol = Symbol('noExtensionLiteral');

/**
 * What can't be written for the results of custom extensions, as it would be
 * read as something else with the extensions that the item was read with.
 */
export interface Unreadable {
  /** Whether an extension of the library reads what it writes as `prefix'...'`. */
  canRead: (prefix: string) => boolean;
  /**
   * Whether any extension reads `prefix<<...>>`, if `isSequence`, or else
   * `prefix'...'`. It can have a method for only one of them.
   */
  hasReader: (prefix: string, isSequence: boolean) => boolean;
  /** Whether `e'name'` is `value`, which depends on the schema. */
  canReadRef: (name: string, value: bigint) => boolean;
  /**
   * Whether a literal with this prefix is unresolved, rather than an error or
   * one that there is an extension for.
   */
  canReadUnresolved: (prefix: string) => boolean;
  /**
   * Those from the input itself. An extension can also return nodes that were
   * read before, with other extensions.
   */
  sources: InputSources;
}

/**
 * The source texts that nodes have got from the input that is read, and what is
 * known of them. Nodes that the parser hasn't made can also be in the results
 * of other calls, so nothing of this is kept on them.
 */
export class InputSources {
  /** An `ednSource` and an `appSeqSource` can be two. */
  private readonly texts = new WeakMap<CborItem, Set<string>>();
  private readonly dropped = new WeakMap<CborItem, Set<string>>();
  private readonly indicators = new WeakMap<CborItem, string>();

  add(node: CborItem, source: string): void {
    addTo(this.texts, node, source);
  }

  /** What `markStaleSource()` does, but only for this input. */
  drop(node: CborItem, source: string): void {
    addTo(this.dropped, node, source);
  }

  /** Whether `source` can be written for `node`. */
  has(node: CborItem, source: string): boolean {
    node = nodeBehind(node);
    return (
      this.texts.get(node)?.has(source) === true &&
      !this.dropped.get(node)?.has(source)
    );
  }

  /** What `staleSourceOf()` is for the others. */
  droppedOf(node: CborItem): string | undefined {
    return [...(this.dropped.get(nodeBehind(node)) ?? [])].at(-1);
  }

  /** For a byte string that had another indicator in another input. */
  setIndicator(node: CborItem, indicator: string): void {
    this.indicators.set(nodeBehind(node), indicator);
  }

  indicatorOf(node: CborItem): string | undefined {
    return this.indicators.get(nodeBehind(node));
  }

  /** To be called for a `copy` of `node`, without what was dropped. */
  addCopy(node: CborItem, copy: CborItem): void {
    for (const source of this.texts.get(nodeBehind(node)) ?? [])
      if (this.has(node, source)) this.add(copy, source);
  }
}

function addTo(
  texts: WeakMap<CborItem, Set<string>>,
  node: CborItem,
  source: string
): void {
  node = nodeBehind(node);
  const known = texts.get(node);
  known?.delete(source); // to be the last one
  if (known) known.add(source);
  else texts.set(node, new Set([source]));
}

/** There is one of these for each item that is read. */
export class WithoutFloat {
  /** Set if there is anything of that. */
  unreadable?: Unreadable;

  constructor(readonly avoidsFloat = true) {}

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
    node = nodeBehind(node); // That of another result has another context
    let standIn = this.standIns.get(node);
    if (!standIn) {
      standIn = new Proxy(node, this.handler);
      this.standIns.set(node, standIn);
      behind.set(standIn, { node, context: this });
    }
    return standIn;
  }

  /** To be called for a stand-in of another result, within one of this. */
  adopt(node: CborItem, standIn: CborItem): void {
    if (!this.standIns.has(node)) this.standIns.set(node, standIn);
  }

  /** The stand-in for `node` if there is one, or else `node`. */
  shownAs(node: CborItem): CborItem {
    return this.standIns.get(node) ?? node;
  }
}

type Internal =
  | {
      [NO_FLOAT_LITERAL]?: WithoutFloat;
      [NO_EXTENSION_LITERAL]?: WithoutFloat;
    }
  | undefined;

function contextOf(options: object | undefined): WithoutFloat | undefined {
  return (options as Internal)?.[NO_FLOAT_LITERAL];
}

/** What isn't to be written with these options, if there is anything. */
export function unreadableFor(
  options: object | undefined
): Unreadable | undefined {
  return (options as Internal)?.[NO_EXTENSION_LITERAL]?.unreadable;
}

/** Whether the library can write `prefix'...'` with these options. */
export function canWritePrefix(
  options: object | undefined,
  prefix: string
): boolean {
  return unreadableFor(options)?.canRead(prefix) !== false;
}

/**
 * Whether the class of another extension can write `prefix'...'` with these
 * options, or `prefix<<...>>` if `isSequence`. That is for its own prefix, of
 * which the library knows nothing.
 */
export function hasReaderFor(
  options: object | undefined,
  prefix: string,
  isSequence: boolean
): boolean {
  return unreadableFor(options)?.hasReader(prefix, isSequence) !== false;
}

/** Whether `node` can be written as `e'...'` with these options. */
export function canWriteRef(
  options: object | undefined,
  node: { refName: string; value: bigint }
): boolean {
  return unreadableFor(options)?.canReadRef(node.refName, node.value) !== false;
}

/**
 * To be called before `node` is written. If its `appSeqSource` is one that
 * can't be, it has none until what this returns is called, which has to be done
 * in any case. Classes of extensions may just write it, whatever it is, and
 * removing it for good would change the other results that `node` is in.
 */
export function hideUnreadableSource(
  node: CborItem,
  options: object | undefined
): (() => void) | undefined {
  const sources = unreadableFor(options)?.sources;
  const source = sources && node.appSeqSource;
  if (source === undefined || sources!.has(node, source)) return undefined;
  if (sources!.droppedOf(node) === undefined) sources!.drop(node, source);
  const own = Reflect.getOwnPropertyDescriptor(node, 'appSeqSource');
  if (!own?.writable) return undefined;
  Reflect.set(node, 'appSeqSource', undefined);
  return () => void Reflect.set(node, 'appSeqSource', source);
}

/** To be called for a copy of the options that a callback gets. */
export function deleteInternalOptions(options: object): void {
  delete (options as NonNullable<Internal>)[NO_FLOAT_LITERAL];
  delete (options as NonNullable<Internal>)[NO_EXTENSION_LITERAL];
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

/** What `item` adds to the options if it is a stand-in. */
export function contextWithin(item: CborItem): WithoutFloat | undefined {
  return behind.get(item)?.context;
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
  const unreadable = unreadableFor(options);
  if (unreadable && !unreadable.sources.has(node, source)) return false;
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
  if (!item) return item;
  const shown = contextOf(options)?.shownAs(item) ?? item;
  if (shown !== item) return shown as T;
  const other = (options as Internal)?.[NO_EXTENSION_LITERAL];
  return other ? (other.shownAs(item) as T) : item;
}

/**
 * Only the internal option, for the name of `key`. That doesn't have to be read
 * back, so a stand-in must not add the one for `Unreadable`.
 */
export function onlyFloatOption(
  options: object | undefined,
  key: CborItem
): ToCDNOptions | undefined {
  const context = contextOf(options);
  const own: NonNullable<Internal> = {};
  if (context) own[NO_FLOAT_LITERAL] = context;
  if (isStandIn(key)) own[NO_EXTENSION_LITERAL] = ALL_READABLE;
  return context || isStandIn(key) ? (own as ToCDNOptions) : undefined;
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
        if (taken && context) {
          const options = withContext(
            args[taken.index] as object | undefined,
            taken.names,
            context
          ) as Internal;
          args[taken.index] = options;
          if (standIn)
            for (const key of [NO_FLOAT_LITERAL, NO_EXTENSION_LITERAL] as const)
              options?.[key]?.adopt(standIn.node, self as CborItem);
        }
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
): object | undefined {
  const added: NonNullable<Internal> = {};
  if (context.avoidsFloat && !contextOf(options))
    added[NO_FLOAT_LITERAL] = context;
  if (context.unreadable && !(options as Internal)?.[NO_EXTENSION_LITERAL])
    added[NO_EXTENSION_LITERAL] = context;
  return Object.getOwnPropertySymbols(added).length > 0
    ? { ...ownOptions(options, names), ...added }
    : options;
}

const handlerFor = (context: WithoutFloat): ProxyHandler<CborItem> => ({
  get(node, key, receiver) {
    // For a node that is made from this one
    if (key === '_avoidsLiteral' && context.avoidsFloat) return true;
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

/** For options with which nothing is added for `Unreadable`. */
const ALL_READABLE = new WithoutFloat(false);
