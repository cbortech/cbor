/** Which results of custom extensions need a stand-in: see `without-float.ts`. */

import { isDefaultExtension, readsFloatLiterals } from '../extensions/builtins';
import type { CborExtension } from '../extensions/types';
import { CborAppSeqResult } from './CborAppSeqResult';
import { CborArray } from './CborArray';
import {
  BASE32_PREFIXES,
  CborByteString,
  isLibraryLiteral,
} from './CborByteString';
import { CborEmbeddedCBOR } from './CborEmbeddedCBOR';
import { CborFloat } from './CborFloat';
import { CborIndefiniteByteString } from './CborIndefiniteByteString';
import { CborIndefiniteTextString } from './CborIndefiniteTextString';
import type { CborItem } from './CborItem';
import { CborMap } from './CborMap';
import { CborNint } from './CborNint';
import { CborSimple } from './CborSimple';
import { CborTag } from './CborTag';
import { CborTextString } from './CborTextString';
import { CborUint } from './CborUint';
import { CborUnresolvedAppExt } from './CborUnresolvedAppExt';
import {
  contextWithin,
  nodeBehind,
  WithoutFloat,
  type Unreadable,
} from './without-float';

type Container =
  | CborArray
  | CborMap
  | CborTag
  | CborEmbeddedCBOR
  | CborAppSeqResult
  | CborIndefiniteByteString
  | CborIndefiniteTextString;

/**
 * There is one of these for each item that is read, including embedded CBOR.
 *
 * While reading, extensions get the nodes that others have returned, as they
 * can have `#private` fields, or be keys of a `WeakMap`. They can also change
 * what they get. So until all is done, this only collects what was made, and
 * `finish()` finds out what needs a stand-in.
 */
export class ExtensionResults {
  readonly context = new WithoutFloat();

  /** What custom extensions have returned. */
  private readonly returned = new Set<CborItem>();

  /** The containers that the library has made. No others are changed. */
  private readonly own = new Set<CborItem>();

  /** Whether an extension can have made or changed anything. */
  private isNeeded = false;

  /** What `hasNaNPayload()` has looked at since an extension was called. */
  private readonly withoutPayload = new Set<CborItem>();

  /** To be called for a node whose source is from the input. */
  keepSource(node: CborItem, source: string): void {
    this.context.keepSource(node, source);
  }

  /** To be called before a custom extension gets any nodes. */
  expectChanges(): void {
    this.isNeeded = true;
    this.withoutPayload.clear();
  }

  /** To be called for each `result` that a custom extension has returned. */
  add(result: CborItem): void {
    this.expectChanges();
    this.returned.add(result);
  }

  /** To be called for each node that was read, unless it is in one of these. */
  addRead(node: CborItem): void {
    if (!isContainer(node) || this.returned.has(node)) return;
    this.own.add(node);
    if (node instanceof CborUnresolvedAppExt)
      for (const item of [
        node.content,
        ...childrenOf(node.content as CborArray),
      ])
        this.own.add(item);
  }

  /**
   * Whether there is a NaN within `root` that `NaN` doesn't stand for. This may
   * encode it, if its class has an encoding of its own.
   */
  hasNaNPayload(root: CborItem): boolean {
    const looked = this.withoutPayload;
    const open = [root];
    while (open.length > 0) {
      const item = open.pop();
      if (!item) continue; // a hole in an array
      const isNaN = isNaNFloat(item);
      if (!(isNaN || isContainer(item)) || looked.has(item)) continue;
      looked.add(item);
      if (!isNaN) for (const child of childrenOf(item)) open.push(child);
      else if (item._nanBits()) {
        looked.clear(); // These include what contains it
        return true;
      }
    }
    return false;
  }

  /**
   * The item to use for `root`, which was read. Whatever could be written as
   * `float'...'` gets a stand-in, or else what contains it: the innermost thing
   * that is in a container of the library. What an extension has made isn't
   * changed, nor is anything encoded or written, as either can take long.
   */
  finish(root: CborItem): CborItem {
    if (!this.isNeeded) return root;
    const known = new Map<CborItem, boolean>();
    const renewed = new Set<Container>();
    const place = (item: CborItem): CborItem => {
      if (renewed.has(item as Container) || !this._hasToAvoid(item, known))
        return item;
      if (
        !isContainer(item) ||
        !this.own.has(item) ||
        this._isToAvoid(item) ||
        !renew(item)
      )
        return this.context.standInFor(item);
      renewed.add(item);
      return item;
    };
    const result = place(root);
    // This also goes on for the ones that are added meanwhile
    for (const item of renewed) replaceChildren(item, place);
    return result;
  }

  /** Whether anything within `root` is to be avoided. */
  private _hasToAvoid(root: CborItem, known: Map<CborItem, boolean>): boolean {
    return hasWithin(root, known, (item) => this._isToAvoid(item), avoidsFloat);
  }

  private _isToAvoid(item: CborItem): boolean {
    let isFound = isNaNFloat(item) && !item._avoidsLiteral;
    if (!isFound) {
      const source =
        item instanceof CborFloat || item instanceof CborAppSeqResult
          ? item.ednSource
          : item.appSeqSource;
      isFound = source !== undefined && !this.context.isReadable(item, source);
    }
    return isFound && !avoidsFloat(item); // which avoids that itself
  }
}

/**
 * The item to use for `root`, which was read. Whatever is in `returned`, which
 * the caller's extensions have made, gets a stand-in if it has something that
 * is `unreadable`: these nodes can also be in the results of other calls.
 * `context` is the one of the `ExtensionResults` if there are any.
 */
export function avoidUnreadable(
  root: CborItem,
  returned: ReadonlySet<CborItem>,
  unreadable: Unreadable,
  context = new WithoutFloat(false)
): CborItem {
  context.unreadable = unreadable;
  const known = new Map<CborItem, boolean>();
  const isFound = (item: CborItem) => isUnreadable(item, unreadable);
  const place = (item: CborItem): CborItem =>
    item &&
    returned.has(nodeBehind(item)) &&
    contextWithin(item) !== context &&
    hasWithin(item, known, isFound)
      ? context.standInFor(item)
      : item;
  // Those that the library has made, and that aren't in any of `returned`
  const own = new Set([root]);
  for (const item of own) {
    if (returned.has(nodeBehind(item)) || !isContainer(item)) continue;
    const children = childrenOf(item);
    if (children.some((child) => place(child) !== child) && renew(item))
      replaceChildren(item, place);
    for (const child of children) if (child) own.add(child);
  }
  return place(root);
}

/**
 * The classes that are only written in generic notation, or as above. This is
 * a function as they can be loaded later than this module.
 */
const genericClasses = () => [
  CborUint,
  CborNint,
  CborFloat,
  CborSimple,
  CborByteString,
  CborTextString,
  CborArray,
  CborMap,
  CborTag,
  CborEmbeddedCBOR,
  CborAppSeqResult,
];

/** What the library writes as `prefix'...'` by itself. */
const APP_PREFIXES = ['dt', 'DT', 'ip', 'IP', 'cri', 'CRI'];

function isUnreadable(item: CborItem, unreadable: Unreadable): boolean {
  if (item instanceof CborUnresolvedAppExt)
    return !unreadable.canReadUnresolved(item._prefix);
  const { canRead, sources } = unreadable;
  if (sources.droppedOf(item) !== undefined) return true;
  if (sources.indicatorOf(item) !== undefined) return true;
  const isBytes = item instanceof CborByteString;
  const base32 = isBytes && BASE32_PREFIXES[item.ednEncoding];
  if (base32 && !canRead(base32)) return true;
  // One of `e'...'`, or of another extension: which one isn't looked at
  if (
    !genericClasses().some(
      (type) => Object.getPrototypeOf(item) === type.prototype
    )
  )
    if (
      isRef(item)
        ? !unreadable.canReadRef(item.refName, item.value)
        : !APP_PREFIXES.every(canRead)
    )
      return true;
  const source =
    (isBytes && !isLibraryLiteral(item.ednSource ?? "''")) ||
    item instanceof CborFloat ||
    item instanceof CborAppSeqResult
      ? item.ednSource
      : item.appSeqSource;
  return source !== undefined && !sources.has(item, source);
}

/** Whether `item` is for an `e'...'`. */
function isRef(
  item: CborItem
): item is (CborUint | CborNint) & { refName: string } {
  return (
    (item instanceof CborUint || item instanceof CborNint) && 'refName' in item
  );
}

/**
 * Whether there is anything within `root` for which `isFound()`. `known` is
 * what was found out for containers, each of which is only looked at once.
 */
function hasWithin(
  root: CborItem,
  known: Map<CborItem, boolean>,
  isFound: (item: CborItem) => boolean,
  isSkipped?: (item: CborItem) => boolean
): boolean {
  const path: { children: Iterator<CborItem>; item: CborItem }[] = [];
  /** `undefined` if that depends on the children. */
  const visit = (item: CborItem): boolean | undefined => {
    const isKnown = known.get(item);
    if (isKnown !== undefined) return isKnown;
    if (isFound(item)) return true;
    if (!isContainer(item) || isSkipped?.(item)) return false;
    known.set(item, false); // unless something is found
    path.push({ item, children: childrenOf(item).values() });
    return undefined;
  };
  let result = visit(root);
  for (let last = path.at(-1); last && !result; last = path.at(-1)) {
    const next = last.children.next();
    if (next.done) path.pop();
    // Not for a hole in an array
    else if (next.value) result = visit(next.value);
  }
  // Only these contain it
  if (result) for (const { item } of path) known.set(item, true);
  return !!result;
}

/**
 * For reading an item with `options`; `undefined` if there is nothing to do,
 * whatever the extensions return.
 */
export function extensionResultsFor(
  options:
    | {
        extensions?: readonly CborExtension[];
        builtinExtensions?: CborExtension[] | false;
      }
    | undefined
): ExtensionResults | undefined {
  if (readsFloatLiterals(options)) return undefined;
  const isCustom = (ext: CborExtension) => !isDefaultExtension(ext);
  return options?.extensions?.some(isCustom) ||
    (options?.builtinExtensions || []).some(isCustom)
    ? new ExtensionResults()
    : undefined;
}

/** Whether `item` is a stand-in that avoids `float'...'` by itself. */
function avoidsFloat(item: CborItem): boolean {
  return contextWithin(item)?.avoidsFloat === true;
}

function isNaNFloat(item: CborItem): item is CborFloat {
  return item instanceof CborFloat && Number.isNaN(item.value);
}

function isContainer(item: CborItem): item is Container {
  return (
    item instanceof CborArray ||
    item instanceof CborMap ||
    item instanceof CborTag ||
    item instanceof CborEmbeddedCBOR ||
    item instanceof CborAppSeqResult ||
    isChunked(item)
  );
}

function isChunked(
  item: CborItem
): item is CborIndefiniteByteString | CborIndefiniteTextString {
  return (
    item instanceof CborIndefiniteByteString ||
    item instanceof CborIndefiniteTextString
  );
}

function childrenOf(item: Container): readonly CborItem[] {
  if (item instanceof CborTag) return [item.content];
  if (item instanceof CborMap) return item.entries.flat();
  if (item instanceof CborAppSeqResult) return [item.inner];
  if (isChunked(item)) return item.chunks;
  return item.items;
}

/**
 * Have `item` keep its children in a new array, as an extension can have the
 * one that it got them in, or have put one of its own there. Returns `false`
 * if `item` can't be changed, or not without calling a setter.
 */
function renew(item: Container): boolean {
  const key =
    item instanceof CborTag
      ? 'content'
      : item instanceof CborAppSeqResult
        ? 'inner'
        : item instanceof CborMap
          ? 'entries'
          : isChunked(item)
            ? 'chunks'
            : 'items';
  if (!Reflect.getOwnPropertyDescriptor(item, key)?.writable) return false;
  if (item instanceof CborMap)
    Reflect.set(
      item,
      key,
      copyOf(item.entries).map(([key, value]) => [key, value])
    );
  else if (isChunked(item))
    Reflect.set(item, key, copyOf<CborItem>(item.chunks));
  else if (item instanceof CborArray || item instanceof CborEmbeddedCBOR)
    Reflect.set(item, key, copyOf(item.items));
  return true;
}

/** A plain array, whatever the class of `items` is. Holes stay holes. */
function copyOf<T>(items: readonly T[]): T[] {
  const copy = new Array<T>(items.length);
  items.forEach((item, i) => {
    copy[i] = item;
  });
  return copy;
}

/** Put what `place` returns for each child of `item`, after `renew()`. */
function replaceChildren(
  item: Container,
  place: (item: CborItem) => CborItem
): void {
  if (item instanceof CborTag)
    Reflect.set(item, 'content', place(item.content));
  else if (item instanceof CborAppSeqResult)
    Reflect.set(item, 'inner', place(item.inner));
  else if (item instanceof CborMap)
    for (const entry of item.entries) {
      entry[0] = place(entry[0]);
      entry[1] = place(entry[1]);
    }
  else {
    const items: CborItem[] = isChunked(item) ? item.chunks : item.items;
    items.forEach((child, i) => {
      items[i] = place(child);
    });
  }
}
