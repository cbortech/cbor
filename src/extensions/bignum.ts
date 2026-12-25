/**
 * Built-in bignum extension (RFC 8949 §3.4.3).
 *
 * Intercepts tag 2 (unsigned bignum) and tag 3 (negative bignum) during
 * fromCBOR() and fromCDN() so that out-of-range values are decoded as
 * CborBigUint / CborBigNint rather than plain CborTag nodes.
 *
 * In-range values (those that fit in uint64 / nint64) are left as plain
 * CborTag so that non-canonical bignum encodings of small integers don't
 * silently change behaviour.
 */

import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import { CborByteString } from '../ast/CborByteString';
import {
  CborBigUint,
  CborBigNint,
  exceedsUint64,
  BIGNUM_UINT_TAG,
  BIGNUM_NINT_TAG,
} from '../ast/CborBignum';

export const bignum: CborExtension = {
  tagNumbers: [BIGNUM_UINT_TAG, BIGNUM_NINT_TAG],

  parseTag(tag: bigint, value: CborItem): CborItem | undefined {
    // In-range values stay plain CborTag nodes.
    if (!(value instanceof CborByteString) || !exceedsUint64(value.value))
      return undefined;
    if (tag === BIGNUM_UINT_TAG) return new CborBigUint(value);
    if (tag === BIGNUM_NINT_TAG) return new CborBigNint(value);
    return undefined;
  },
};

export default bignum;
