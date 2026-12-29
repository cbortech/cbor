/**
 * CBOR bignum tags (RFC 8949 §3.4.3).
 *
 *   Tag 2 — unsigned bignum: tag(2, bstr) where bstr is the big-endian
 *            encoding of a non-negative integer.
 *   Tag 3 — negative bignum: tag(3, bstr) where the value = -1 - unsigned(bstr).
 *
 * These classes are used for integers that fall outside the uint64 / nint64
 * range of CBOR major types 0 and 1:
 *   CborBigUint  — value ≥ 2^64
 *   CborBigNint  — value ≤ -(2^64 + 1)
 *
 * toCDN() emits the plain decimal form (e.g. "18446744073709551616") so that
 * round-trips through EDN text are human-readable. A decimal integer always
 * stands for the shortest encoding, so any other one — leading zero bytes, a
 * non-canonical tag or length width — keeps the tag notation 2(h'…') / 3(h'…').
 */

import type { ToCDNOptions, ToJSOptions } from '../types';
import { CborTag } from './CborTag';
import { CborByteString } from './CborByteString';
import { hasInnerComments, showsComments } from '../cdn/serializing/comments';
import { bytesToHex } from '../utils/hex';

export const BIGNUM_UINT_TAG = 2n;
export const BIGNUM_NINT_TAG = 3n;

const UINT64_MAX = 0xffff_ffff_ffff_ffffn;
const NINT64_MIN = -(UINT64_MAX + 1n); // -18446744073709551616n

// ─── Bigint ↔ bytes helpers ───────────────────────────────────────────────────

/**
 * Encode a non-negative bigint as a minimal big-endian byte string.
 * Zero is encoded as the empty byte string per RFC 8949 §3.4.3.
 */
export function bigintToBytes(n: bigint): Uint8Array {
  if (n < 0n)
    throw new RangeError('bigintToBytes requires a non-negative value');
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) hex = '0' + hex;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/**
 * Decode a big-endian byte string to a non-negative bigint.
 * Empty bytes → 0n.
 */
export function bytesToBigint(bytes: Uint8Array): bigint {
  // Not byte by byte: shifting the growing number each time is quadratic.
  return bytes.length === 0 ? 0n : BigInt('0x' + bytesToHex(bytes));
}

/** Whether a big-endian byte string needs more than 64 bits. */
export function exceedsUint64(bytes: Uint8Array): boolean {
  let zeros = 0;
  while (bytes[zeros] === 0) zeros++;
  return bytes.length - zeros > 8;
}

/** Whether the decimal integer parses back to exactly this tag. */
function isPlainInteger(
  node: CborBigUint | CborBigNint,
  options: ToCDNOptions | undefined
): boolean {
  const { value, encodingWidth } = node.content;
  if (value[0] === 0 || !exceedsUint64(value)) return false;
  if (showsComments(options) && hasInnerComments(node)) return false;
  // Widths are to be left out anyway under 'never'.
  return (
    options?.encodingIndicators === 'never' ||
    (node.encodingWidth === undefined && encodingWidth === undefined)
  );
}

// ─── AST nodes ────────────────────────────────────────────────────────────────

/**
 * Unsigned bignum — integers ≥ 2^64.
 * Wire format: tag(2, big-endian byte string).
 * toCDN() emits the plain decimal integer if that stands for this encoding.
 */
export class CborBigUint extends CborTag {
  declare readonly content: CborByteString;

  /** Pass the tag's byte string instead of a value to keep its encoding. */
  constructor(source: bigint | CborByteString) {
    if (
      typeof source === 'bigint'
        ? source <= UINT64_MAX
        : !exceedsUint64(source.value)
    )
      throw new RangeError(
        `CborBigUint value ${typeof source === 'bigint' ? source : bytesToBigint(source.value)} fits in CborUint; use CborUint instead`
      );
    super(
      BIGNUM_UINT_TAG,
      typeof source === 'bigint'
        ? new CborByteString(bigintToBytes(source))
        : source
    );
  }

  /** Read from the content each time, so that the two can't disagree. */
  get bigValue(): bigint {
    return bytesToBigint(this.content.value);
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return isPlainInteger(this, options)
      ? this.bigValue.toString()
      : super._toCDN(options, depth, path);
  }

  override _toJS(_options?: ToJSOptions): bigint {
    return this.bigValue;
  }
}

/**
 * Negative bignum — integers ≤ -(2^64 + 1).
 * Wire format: tag(3, big-endian byte string of (-1 - value)).
 * toCDN() emits the plain decimal integer if that stands for this encoding.
 */
export class CborBigNint extends CborTag {
  declare readonly content: CborByteString;

  /** Pass the tag's byte string instead of a value to keep its encoding. */
  constructor(source: bigint | CborByteString) {
    if (
      typeof source === 'bigint'
        ? source >= NINT64_MIN
        : !exceedsUint64(source.value)
    )
      throw new RangeError(
        `CborBigNint value ${typeof source === 'bigint' ? source : -1n - bytesToBigint(source.value)} fits in CborNint; use CborNint instead`
      );
    super(
      BIGNUM_NINT_TAG,
      typeof source === 'bigint'
        ? new CborByteString(bigintToBytes(-1n - source))
        : source
    );
  }

  /** Read from the content each time, so that the two can't disagree. */
  get bigValue(): bigint {
    return -1n - bytesToBigint(this.content.value);
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return isPlainInteger(this, options)
      ? this.bigValue.toString()
      : super._toCDN(options, depth, path);
  }

  override _toJS(_options?: ToJSOptions): bigint {
    return this.bigValue;
  }
}
