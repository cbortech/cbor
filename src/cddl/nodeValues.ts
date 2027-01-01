/**
 * Access to the values of CBOR AST nodes by what they mean in CDDL, however
 * they are encoded: used by the validator for literals, map keys, ranges, and
 * control operators, and by `fromJS()` for map keys.
 */

import type { CborItem } from '../ast/CborItem';
import { CborUint } from '../ast/CborUint';
import { CborNint } from '../ast/CborNint';
import { CborTextString } from '../ast/CborTextString';
import { CborIndefiniteTextString } from '../ast/CborIndefiniteTextString';
import { CborByteString } from '../ast/CborByteString';
import { CborIndefiniteByteString } from '../ast/CborIndefiniteByteString';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborBigUint, CborBigNint } from '../ast/CborBignum';
import { concatBytes } from '../utils/bytes';

/**
 * The integer value of a node, including bignums (tags 2/3): CDDL *values*
 * are abstract numbers, so literals, ranges, and comparison operators must
 * see 2^64 the same way whether it arrived as a basic int or as a bignum.
 * (Type matching stays structural: a bignum is a tagged item, not #0/#1.)
 */
export function intValueOf(item: CborItem): bigint | undefined {
  if (item instanceof CborUint || item instanceof CborNint) return item.value;
  if (item instanceof CborBigUint || item instanceof CborBigNint)
    return item.bigValue;
  return undefined;
}

const LONGEST_INT = 1n << 128n;

/**
 * An integer for a message: in decimal, or `tag 2`/`tag 3` for a bignum of
 * more than 128 bits. The decimal digits of these help nobody, and it takes
 * quadratic time to get them.
 */
export function describeInt(value: bigint): string {
  if (value >= LONGEST_INT) return 'tag 2';
  if (value < -LONGEST_INT) return 'tag 3';
  return value.toString();
}

/** The text value of a (possibly indefinite-length) text string node. */
export function textValue(item: CborItem): string | undefined {
  if (item instanceof CborTextString) return item.value;
  if (item instanceof CborIndefiniteTextString) return item._joinChunks();
  return undefined;
}

/**
 * The byte content of a byte-string-like node: a (possibly
 * indefinite-length) byte string, or an `<<…>>` embedded-CBOR literal
 * (whose value is the encoding of its items).
 */
export function byteValue(item: CborItem): Uint8Array | undefined {
  if (item instanceof CborByteString) return item.value;
  if (item instanceof CborIndefiniteByteString) return item._joinChunks();
  if (item instanceof CborEmbeddedCBOR)
    return concatBytes(item.items.map((i) => i.toCBOR()));
  return undefined;
}
