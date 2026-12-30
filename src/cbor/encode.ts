import {
  float64ToFloat16Bits,
  float16BitsToFloat64,
  writeFloat16 as writeFloat16ToView,
} from '../utils/float16';
import type { FloatPrecision } from '../ast/CborFloat';
import type { CborItem } from '../ast/CborItem';
import type { ToCBOROptions } from '../types';
import { AI_1BYTE, AI_2BYTE, AI_4BYTE, AI_8BYTE, MT_BYTES } from './constants';
import type { Comparison } from './comparison';

// ─── Encoding width ───────────────────────────────────────────────────────────

/**
 * EDN encoding indicator, mapping to a specific CBOR AI encoding:
 *   'i' → ai 0–23  (argument in initial byte, value must be 0–23)
 *   0   → AI 24    (1-byte argument, value must be 0–0xFF)
 *   1   → AI 25    (2-byte argument, value must be 0–0xFFFF)
 *   2   → AI 26    (4-byte argument, value must be 0–0xFFFFFFFF)
 *   3   → AI 27    (8-byte argument, value must be 0–0xFFFFFFFFFFFFFFFF)
 */
export type EncodingWidth = 'i' | 0 | 1 | 2 | 3;

// ─── Output writer ────────────────────────────────────────────────────────────

/** Scratch space for float conversions (single-threaded use only). */
const SCRATCH = new DataView(new ArrayBuffer(8));
const SCRATCH_BYTES = new Uint8Array(SCRATCH.buffer);

/** Shared encoder — constructing TextEncoder per string is needlessly slow. */
const textEncoder = new TextEncoder();
const hasEncodeInto = typeof textEncoder.encodeInto === 'function';

/** CBOR head size in bytes for an auto-width argument `n`. */
function headSizeFor(n: number): number {
  if (n <= 23) return 1;
  if (n <= 0xff) return 2;
  if (n <= 0xffff) return 3;
  if (n <= 0xffff_ffff) return 5;
  return 9;
}

/** CBOR head size in bytes for an explicit encoding width. */
function headSizeForWidth(ew: EncodingWidth): number {
  return ew === 'i' ? 1 : [2, 3, 5, 9][ew];
}

/**
 * Growable byte buffer used by the CBOR encoder.
 *
 * AST nodes write themselves into a single shared writer via `_encodeTo`,
 * so an encode pass performs one buffer copy at the end instead of
 * re-copying every child's bytes at each nesting level.
 *
 * @internal
 */
export class CborWriter {
  private buf: Uint8Array;
  private len = 0;

  /** Set when the output is only for comparing nodes. */
  comparison?: Comparison;

  /**
   * To be called to write `item`, if this exists. It is for writers that don't
   * need to go through the same item again.
   */
  countOnce?(item: CborItem, options?: ToCBOROptions): void;

  /** The number of bytes written so far. */
  get length(): number {
    return this.len;
  }

  /** What was written so far, not a copy. */
  get written(): { bytes: Uint8Array; length: number } {
    return { bytes: this.buf, length: this.len };
  }

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private _ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let capacity = this.buf.length * 2;
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this.buf);
    this.buf = grown;
  }

  writeByte(b: number): void {
    this._ensure(1);
    this.buf[this.len++] = b;
  }

  writeBytes(bytes: Uint8Array): void {
    this._ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  writeUint16(value: number): void {
    this._ensure(2);
    const b = this.buf;
    b[this.len++] = (value >>> 8) & 0xff;
    b[this.len++] = value & 0xff;
  }

  writeUint32(value: number): void {
    this._ensure(4);
    const b = this.buf;
    b[this.len++] = (value >>> 24) & 0xff;
    b[this.len++] = (value >>> 16) & 0xff;
    b[this.len++] = (value >>> 8) & 0xff;
    b[this.len++] = value & 0xff;
  }

  writeBigUint64(value: bigint): void {
    SCRATCH.setBigUint64(0, value, false);
    this._ensure(8);
    this.buf.set(SCRATCH_BYTES, this.len);
    this.len += 8;
  }

  writeFloat16(value: number): void {
    writeFloat16ToView(SCRATCH, 0, value, false);
    this._ensure(2);
    const b = this.buf;
    b[this.len++] = SCRATCH_BYTES[0];
    b[this.len++] = SCRATCH_BYTES[1];
  }

  writeFloat32(value: number): void {
    SCRATCH.setFloat32(0, value, false);
    this._ensure(4);
    const b = this.buf;
    b[this.len++] = SCRATCH_BYTES[0];
    b[this.len++] = SCRATCH_BYTES[1];
    b[this.len++] = SCRATCH_BYTES[2];
    b[this.len++] = SCRATCH_BYTES[3];
  }

  writeFloat64(value: number): void {
    SCRATCH.setFloat64(0, value, false);
    this._ensure(8);
    this.buf.set(SCRATCH_BYTES, this.len);
    this.len += 8;
  }

  /**
   * Write a definite-length string head + UTF-8 body in one pass.
   *
   * The body is encoded directly into this writer's buffer with
   * TextEncoder.encodeInto(), avoiding the temporary Uint8Array that
   * TextEncoder.encode() allocates for every string.  The head position is
   * predicted from the UTF-16 length (a lower bound on the UTF-8 length);
   * when multi-byte characters push the byte count across a head-width
   * boundary the body is shifted up with copyWithin (rare in practice).
   */
  writeTextString(
    mt: number,
    value: string,
    encodingWidth?: EncodingWidth
  ): void {
    if (!hasEncodeInto || this.comparison) {
      // Environments without encodeInto: one temporary array, as before. Also
      // when comparing, as the head may not have the width that was given.
      const encoded = textEncoder.encode(value);
      writeHeadTo(this, mt, encoded.length, encodingWidth);
      this.writeBytes(encoded);
      return;
    }
    const predictedHead =
      encodingWidth === undefined
        ? headSizeFor(value.length)
        : headSizeForWidth(encodingWidth);
    // Worst case: 3 UTF-8 bytes per UTF-16 code unit, plus the largest head.
    this._ensure(9 + 3 * value.length);
    const { written } = textEncoder.encodeInto(
      value,
      this.buf.subarray(this.len + predictedHead)
    );
    // The UTF-8 length is never smaller than the UTF-16 length, so the head
    // can only grow; the _ensure above already covers the largest head.
    const head =
      encodingWidth === undefined ? headSizeFor(written) : predictedHead;
    if (head !== predictedHead) {
      this.buf.copyWithin(
        this.len + head,
        this.len + predictedHead,
        this.len + predictedHead + written
      );
    }
    // For an explicit encodingWidth too small for `written` this throws
    // RangeError before writing anything; this.len is untouched in that case.
    writeHeadTo(this, mt, written, encodingWidth);
    this.len += written;
  }

  /** Write a byte string with the encoding of `items`. */
  writeEmbedded(
    items: readonly CborItem[],
    encodingWidth?: EncodingWidth,
    options?: ToCBOROptions
  ): void {
    if (this.comparison) {
      const writeItems = () => {
        for (const item of items) item._encode(this, options);
      };
      this.comparison.writeEmbedded(this, writeItems, encodingWidth);
      return;
    }
    // The head needs the content's byte length, so the items are encoded
    // into a separate buffer first.
    const inner = new CborWriter();
    for (const item of items) item._encode(inner, options);
    const content = inner.finish();
    writeHeadTo(this, MT_BYTES, content.length, encodingWidth);
    this.writeBytes(content);
  }

  /** Copy of the bytes written so far. Not to be called twice to compare. */
  finish(): Uint8Array {
    if (this.comparison?.hasHeads)
      return this.comparison.finish(this.buf.subarray(0, this.len));
    return this.buf.slice(0, this.len);
  }
}

/**
 * `writer.finish()`, but if possible without a copy, which would take most of
 * the time to compare a small node: only the first `length` bytes count.
 */
export function finishToCompare(writer: CborWriter): {
  bytes: Uint8Array;
  length: number;
} {
  if (!writer.comparison?.hasHeads) return writer.written;
  const bytes = writer.finish();
  return { bytes, length: bytes.length };
}

// ─── Header encoding ──────────────────────────────────────────────────────────

const MAX_FOR_WIDTH = [
  0xffn,
  0xffffn,
  0xffff_ffffn,
  0xffff_ffff_ffff_ffffn,
] as const;

/** Maximum CBOR argument value representable with the given encoding width. */
export function maxForEncodingWidth(ew: EncodingWidth): bigint {
  return ew === 'i' ? 23n : MAX_FOR_WIDTH[ew];
}

/**
 * Write a CBOR initial byte + argument into `w`.
 *
 * When `encodingWidth` is provided the argument is always written using that
 * many additional bytes (AI = 24 + encodingWidth), even if the value would fit
 * in fewer bytes.  Without it the smallest valid encoding is chosen.
 *
 * `value` may be a number (common for lengths and counts — avoids a BigInt
 * allocation per head) or a bigint (required for full uint64 range).
 */
export function writeHeadTo(
  w: CborWriter,
  mt: number,
  value: number | bigint,
  encodingWidth?: EncodingWidth
): void {
  // Fast path: auto-width number argument below 2^32
  if (
    encodingWidth === undefined &&
    typeof value === 'number' &&
    value < 0x1_0000_0000
  ) {
    if (value <= 23) {
      w.writeByte((mt << 5) | value);
    } else if (value <= 0xff) {
      w.writeByte((mt << 5) | AI_1BYTE);
      w.writeByte(value);
    } else if (value <= 0xffff) {
      w.writeByte((mt << 5) | AI_2BYTE);
      w.writeUint16(value);
    } else {
      w.writeByte((mt << 5) | AI_4BYTE);
      w.writeUint32(value);
    }
    return;
  }

  const v = typeof value === 'number' ? BigInt(value) : value;
  if (encodingWidth !== undefined) {
    w.comparison?.addWidth(w.length, encodingWidth);
    // Immediate encoding: value must fit in the lower 5 bits of the initial byte
    if (encodingWidth === 'i') {
      if (v > 23n)
        return writeMisfit(
          w,
          mt,
          v,
          `value ${v} does not fit in immediate encoding _i (max 23)`
        );
      w.writeByte((mt << 5) | Number(v));
      return;
    }
    if (v > MAX_FOR_WIDTH[encodingWidth]) {
      return writeMisfit(
        w,
        mt,
        v,
        `value ${v} does not fit in encodingWidth _${encodingWidth} (max ${MAX_FOR_WIDTH[encodingWidth]})`
      );
    }
    const ai = AI_1BYTE + encodingWidth; // 24, 25, 26, or 27
    w.writeByte((mt << 5) | ai);
    if (ai === AI_1BYTE) w.writeByte(Number(v));
    else if (ai === AI_2BYTE) w.writeUint16(Number(v));
    else if (ai === AI_4BYTE) w.writeUint32(Number(v));
    else w.writeBigUint64(v);
    return;
  }
  if (v <= 23n) {
    w.writeByte((mt << 5) | Number(v));
  } else if (v <= 0xffn) {
    w.writeByte((mt << 5) | AI_1BYTE);
    w.writeByte(Number(v));
  } else if (v <= 0xffffn) {
    w.writeByte((mt << 5) | AI_2BYTE);
    w.writeUint16(Number(v));
  } else if (v <= 0xffff_ffffn) {
    w.writeByte((mt << 5) | AI_4BYTE);
    w.writeUint32(Number(v));
  } else {
    w.writeByte((mt << 5) | AI_8BYTE);
    w.writeBigUint64(v);
  }
}

/** For a width that is too small: throws, or picks another one to compare. */
function writeMisfit(
  w: CborWriter,
  mt: number,
  value: bigint,
  message: string
): void {
  const error = new RangeError(message);
  if (!w.comparison) throw error;
  w.comparison.failure ??= { error };
  writeHeadTo(w, mt, value);
}

/**
 * Encode a CBOR initial byte + argument into a Uint8Array.
 * Convenience wrapper around {@link writeHeadTo} for callers that need the
 * bytes directly (e.g. hex dumps).
 */
export function writeHead(
  mt: number,
  value: number | bigint,
  encodingWidth?: EncodingWidth
): Uint8Array {
  const w = new CborWriter(9);
  writeHeadTo(w, mt, value, encodingWidth);
  return w.finish();
}

// ─── Float precision helpers ──────────────────────────────────────────────────

const _f32buf = new DataView(new ArrayBuffer(4));

/**
 * Returns true if `value` can be exactly represented as a float16 without
 * precision loss (including -0, Infinity, -Infinity, NaN identity).
 */
export function canEncodeAsFloat16(value: number): boolean {
  return Object.is(float16BitsToFloat64(float64ToFloat16Bits(value)), value);
}

/**
 * Returns true if `value` can be exactly represented as a float32 without
 * precision loss.
 */
export function canEncodeAsFloat32(value: number): boolean {
  _f32buf.setFloat32(0, value, false);
  return Object.is(_f32buf.getFloat32(0, false), value);
}

/**
 * Choose the smallest float precision that represents `value` exactly.
 * Used by CborFloat.toCBOR() when `precision` is undefined.
 */
export function autoSelectFloatPrecision(value: number): FloatPrecision {
  if (canEncodeAsFloat16(value)) return 'half';
  if (canEncodeAsFloat32(value)) return 'single';
  return 'double';
}
