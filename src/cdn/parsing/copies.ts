/**
 * Copies of nodes that an extension of the caller has returned: it can have
 * kept them, or they can be in the result of another call.
 */

import { CborAppSeqResult } from '../../ast/CborAppSeqResult';
import { CborArray } from '../../ast/CborArray';
import { CborBigNint, CborBigUint } from '../../ast/CborBignum';
import { CborByteString } from '../../ast/CborByteString';
import { CborEllipsis } from '../../ast/CborEllipsis';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborFloat } from '../../ast/CborFloat';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborTag } from '../../ast/CborTag';
import { CborTextString } from '../../ast/CborTextString';
import { CborUint } from '../../ast/CborUint';
import { copyHiddenValues } from '../../ast/source-check';
import { contextWithin, nodeBehind } from '../../ast/without-float';
import { CborCriExt, CborTaggedCriExt } from '../../extensions/cri';
import {
  CborEpochDtExtFloat,
  CborEpochDtExtNint,
  CborEpochDtExtUint,
  CborTaggedEpochDtAsDateExt,
  CborTaggedEpochDtExt,
} from '../../extensions/dt';
import { CborERefNint, CborERefUint } from '../../extensions/eref';
import { CborFloatLiteral } from '../../extensions/float';
import {
  CborIpExt,
  CborIpPrefixExt,
  CborTaggedIpExt,
} from '../../extensions/ip';
import { setSourceSpan, sourceSpanOf } from './notation';

let prototypes: ReadonlySet<unknown> | undefined;

/**
 * Those of the library's classes that an encoding indicator can be for, or be
 * around. The classes of others can have `#private` fields, which can't be
 * copied. This is a function as the classes can be loaded later.
 */
const copyablePrototypes = () =>
  (prototypes ??= new Set<unknown>(
    [
      CborUint,
      CborNint,
      CborFloat,
      CborByteString,
      CborTextString,
      CborArray,
      CborMap,
      CborTag,
      CborEmbeddedCBOR,
      CborAppSeqResult,
      CborBigUint,
      CborBigNint,
      CborEllipsis,
      CborFloatLiteral,
      CborEpochDtExtUint,
      CborEpochDtExtNint,
      CborEpochDtExtFloat,
      CborTaggedEpochDtExt,
      CborTaggedEpochDtAsDateExt,
      CborIpExt,
      CborIpPrefixExt,
      CborTaggedIpExt,
      CborCriExt,
      CborTaggedCriExt,
      CborERefUint,
      CborERefNint,
    ].map((type) => type.prototype)
  ));

/** A copy with the same children, or `undefined` if there can't be one. */
function copyOf(item: CborItem): CborItem | undefined {
  const node = nodeBehind(item);
  const prototype = Object.getPrototypeOf(node) as object;
  if (!copyablePrototypes().has(prototype)) return undefined;
  const copy = Object.create(prototype) as CborItem;
  for (const key of Reflect.ownKeys(node)) {
    const property = Reflect.getOwnPropertyDescriptor(node, key)!;
    // It may be frozen
    property.configurable = true;
    if ('value' in property) property.writable = true;
    Object.defineProperty(copy, key, property);
  }
  // The parser adds to these
  if (copy.warnings) copy.warnings = [...copy.warnings];
  if (copy.comments) {
    const { leading, trailing, dangling } = copy.comments;
    copy.comments = {
      ...copy.comments,
      ...(leading && { leading: [...leading] }),
      ...(trailing && { trailing: [...trailing] }),
      ...(dangling && { dangling: [...dangling] }),
    };
  }
  copyHiddenValues(node, copy);
  const span = sourceSpanOf(node);
  if (span) setSourceSpan(copy, span.start, span.end);
  return contextWithin(item)?.standInFor(copy) ?? copy;
}

/**
 * Copies of `wrappers`, from the outermost one on, and of the `item` within the
 * last one. `undefined` if one of them can't be copied.
 */
export function copyWithWrappers(
  wrappers: Iterable<CborAppSeqResult>,
  item: CborItem
): { wrappers: CborAppSeqResult[]; item: CborItem } | undefined {
  const copies: CborAppSeqResult[] = [];
  for (const wrapper of wrappers) {
    const copy = copyOf(wrapper) as CborAppSeqResult | undefined;
    if (!copy) return undefined;
    copies.push(copy);
  }
  const copy = copyOf(item);
  if (!copy) return undefined;
  copies.forEach((wrapper, i) => {
    (wrapper as { inner: CborItem }).inner = copies[i + 1] ?? copy;
  });
  return { wrappers: copies, item: copy };
}
