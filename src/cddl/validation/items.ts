/**
 * How the validator sees the items, and what it calls them in its messages.
 */

import { CborAppSeqResult } from '../../ast/CborAppSeqResult';
import { CborArray } from '../../ast/CborArray';
import { CborFloat } from '../../ast/CborFloat';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborSimple } from '../../ast/CborSimple';
import { CborTag } from '../../ast/CborTag';
import { CborUint } from '../../ast/CborUint';
import { describeInt, intValueOf, textValue } from '../nodeValues';
import type { Ctx, PathSeg } from './context';

/**
 * See through transparent app-string sequence wrappers (`t1<<…>>`,
 * `b1<<…>>`, `ilbs`/`ilts`, `same<<…>>`): the wrapper only preserves the
 * CDN source spelling for re-serialization; the data-model item is its
 * `inner` result, which is what CDDL types describe.
 */
export function unwrapAppSeq(item: CborItem): CborItem {
  while (item instanceof CborAppSeqResult) item = item.inner;
  return item;
}

/** `unwrapAppSeq()`, plus seeing through any tag in `ctx.stripped`. */
export function viewItem(item: CborItem, ctx: Ctx): CborItem {
  for (;;) {
    item = unwrapAppSeq(item);
    if (!(ctx.stripped && item instanceof CborTag && ctx.stripped.has(item)))
      return item;
    item = item.content;
  }
}

export function keySeg(key: CborItem, index: number): PathSeg {
  const text = textValue(key);
  if (text !== undefined) return text;
  if (key instanceof CborUint || key instanceof CborNint) {
    const v = key.value;
    if (
      v >= BigInt(Number.MIN_SAFE_INTEGER) &&
      v <= BigInt(Number.MAX_SAFE_INTEGER)
    )
      return Number(v);
  }
  return index;
}

export function describeItem(item: CborItem): string {
  item = unwrapAppSeq(item);
  const text = textValue(item);
  if (text !== undefined) return JSON.stringify(text);
  const int = intValueOf(item);
  if (int !== undefined) return describeInt(int);
  // Not by the name of the class, which is a different one in a build
  if (item instanceof CborArray) return 'array';
  if (item instanceof CborMap) return 'map';
  if (item instanceof CborFloat) return 'float';
  if (item instanceof CborSimple) return item.toCDN();
  if (item instanceof CborTag) return `tag ${item.tag}`;
  return 'byte string';
}
