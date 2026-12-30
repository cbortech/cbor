/** The length of an encoding, without the encoding. */

import { CborByteString } from '../ast/CborByteString';
import { CborFloat } from '../ast/CborFloat';
import { CborItem } from '../ast/CborItem';
import { CborNint } from '../ast/CborNint';
import { CborSimple } from '../ast/CborSimple';
import { CborTextString } from '../ast/CborTextString';
import { CborUint } from '../ast/CborUint';
import type { ToCBOROptions } from '../types';
import { textEncoder } from '../utils/utf8';
import { CborWriter, writeHeadTo, type EncodingWidth } from './encode';
import { MT_BYTES } from './constants';

const TOO_LONG = new RangeError('too long');

/** Only counts what is written, and throws `TOO_LONG` above `limit`. */
class LengthCounter extends CborWriter {
  private count = 0;

  /** The length of each item that could take long to go through again. */
  private readonly lengths = new Map<CborItem, number>();

  constructor(
    private readonly limit: number,
    private readonly known: KnownLengths
  ) {
    super(0);
  }

  override get length(): number {
    return this.count;
  }

  private _add(length: number): void {
    this.count += length;
    if (this.count > this.limit) throw TOO_LONG;
  }

  override countOnce(item: CborItem, options?: ToCBOROptions): void {
    const known = this.lengths.get(item);
    if (known !== undefined) return this._add(known);
    if (isSmall(item)) return item._encodeTo(this, options);
    // Until it is done: whoever gets here again before that is within it
    this.lengths.set(item, Infinity);
    const start = this.count;
    if (item._toCBOR === CborItem.prototype._toCBOR)
      item._encodeTo(this, options);
    else this.writeBytes(item._toCBOR(options));
    this.lengths.set(item, this.count - start);
  }

  override writeByte(_value: number): void {
    this._add(1);
  }

  override writeBytes(bytes: Uint8Array): void {
    this._add(bytes.length);
  }

  override writeUint16(_value: number): void {
    this._add(2);
  }

  override writeUint32(_value: number): void {
    this._add(4);
  }

  override writeBigUint64(_value: bigint): void {
    this._add(8);
  }

  override writeFloat16(_value: number): void {
    this._add(2);
  }

  override writeFloat32(_value: number): void {
    this._add(4);
  }

  override writeFloat64(_value: number): void {
    this._add(8);
  }

  override writeTextString(
    mt: number,
    value: string,
    encodingWidth?: EncodingWidth
  ): void {
    // UTF-8 has at least one byte for each UTF-16 code unit
    if (this.count + value.length > this.limit) this._add(value.length);
    const { length } = textEncoder.encode(value);
    writeHeadTo(this, mt, length, encodingWidth);
    this._add(length);
  }

  override writeEmbedded(
    items: readonly CborItem[],
    encodingWidth?: EncodingWidth,
    options?: ToCBOROptions
  ): void {
    const start = this.count;
    const known = this.known.get(items);
    if (known && (known.isExact || this.count + known.length > this.limit))
      this._add(known.length);
    else for (const item of items) item._encode(this, options);
    writeHeadTo(this, MT_BYTES, this.count - start, encodingWidth);
  }
}

/** Longer ones are not converted to UTF-8 again. */
const SHORT_TEXT = 64;

let smallEncoders: ReadonlySet<unknown> | undefined;

/**
 * Whether counting `item` takes about as long as looking up its length. Not for
 * a subclass that writes something else.
 */
function isSmall(item: CborItem): boolean {
  // The classes may not be loaded yet when this module is
  smallEncoders ??= new Set(
    [CborUint, CborNint, CborFloat, CborSimple, CborByteString].map(
      (itemClass) => itemClass.prototype._encodeTo
    )
  );
  return (
    item._toCBOR === CborItem.prototype._toCBOR &&
    (smallEncoders.has(item._encodeTo) ||
      (item._encodeTo === CborTextString.prototype._encodeTo &&
        (item as CborTextString).value.length <= SHORT_TEXT))
  );
}

/**
 * The content of each `<<...>>` whose length was looked at, and that length, or
 * how much of it was counted.
 */
export type KnownLengths = WeakMap<
  readonly CborItem[],
  { length: number; isExact: boolean }
>;

/**
 * Whether the encoding of `items` has more than `limit` bytes. This stops as
 * soon as it has, and only counts each item once, as an extension can return
 * one that is in a huge number of places. `false` if they can't be encoded.
 *
 * Nothing within nested `<<...>>` is counted again if it is in `known`, which
 * this adds to. So that is only for as long as no item changes.
 */
export function isLongerThan(
  items: readonly CborItem[],
  limit: number,
  known: KnownLengths
): boolean {
  const counter = new LengthCounter(limit, known);
  let isTooLong = false;
  try {
    for (const item of items) item._encode(counter);
  } catch (error) {
    if (error !== TOO_LONG) return false;
    isTooLong = true;
  }
  known.set(items, { length: counter.length, isExact: !isTooLong });
  return isTooLong;
}
