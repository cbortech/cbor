/**
 * `float'...'` / `float<<...>>` app-string extension.
 *
 * Interprets a hex bit-pattern as an IEEE 754 floating-point value:
 *   - 4 hex digits  (2 bytes) → float16  (CBOR major-7, additional 25 / 0xf9)
 *   - 8 hex digits  (4 bytes) → float32  (CBOR major-7, additional 26 / 0xfa)
 *   - 16 hex digits (8 bytes) → float64  (CBOR major-7, additional 27 / 0xfb)
 *
 * The string form `float'...'` supports the same comment syntax as `h'...'`:
 * slash-delimited block comments, C-style block comments, line comments (`//`
 * and `#`).  The extension strips comments from the raw content itself.
 *
 * The sequence form `float<<byteStr>>` accepts a single byte-string expression
 * (e.g. `float<<h'7ef0'>>`) and interprets its bytes as float bits.
 *
 * Defined in draft-ietf-cbor-edn-literals-27 §3.8 and included in the default
 * extension set:
 *
 * @example
 * parseCDN("float'7ef0'"); // NaN as float16
 */

import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import { CborFloat, FLOAT_BYTES, type FloatPrecision } from '../ast/CborFloat';
import { CborByteString } from '../ast/CborByteString';
import { float16BitsToFloat64, float64ToFloat16Bits } from '../utils/float16';
import { stripComments } from '../utils/strip-comments';
import { bytesToHex, hexToBytes } from '../utils/hex';
import { autoSelectFloatPrecision, type EncodingWidth } from '../cbor/encode';

/** By the number of bytes. */
const FORMATS = {
  2: { precision: 'half', name: 'float16 (_1)' },
  4: { precision: 'single', name: 'float32 (_2)' },
  8: { precision: 'double', name: 'float64 (_3)' },
} as const;

type FloatLength = keyof typeof FORMATS;

/** By the encoding indicator. */
const PRECISIONS = { 1: 'half', 2: 'single', 3: 'double' } as const;

function valueOf(bytes: Uint8Array): number {
  if (bytes.length === 2)
    return float16BitsToFloat64((bytes[0]! << 8) | bytes[1]!);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return bytes.length === 4 ? view.getFloat32(0) : view.getFloat64(0);
}

export class CborFloatLiteral extends CborFloat {
  /**
   * The bits of a NaN in hex, as a JS `number` loses its payload. Not a
   * `Uint8Array`, which can't be used if a `Proxy` wraps what it returns.
   */
  private _bits: string | undefined;
  /** What `ednSource` says, if it was set from the input. */
  private _sourcePrecision?: FloatPrecision;
  private _sourceValue?: number;

  constructor(bytes: Uint8Array, precision: FloatPrecision) {
    const value = valueOf(bytes);
    super(value, { precision });
    this._bits = Number.isNaN(value) ? bytesToHex(bytes) : undefined;
  }

  protected override _encodedNaN(): Uint8Array {
    return this._bits === undefined
      ? super._encodedNaN()
      : convertBits(
          hexToBytes(this._bits),
          FLOAT_BYTES[this.precision ?? 'half']
        );
  }

  /**
   * From then on, this is what a literal with the new width would be: another
   * indicator, as in `same<<float'...'_1>>_2`, doesn't bring back what was lost.
   */
  override _applyWidth(precision: FloatPrecision): void {
    const bits = this._bits === undefined ? undefined : this._encodedNaN();
    super._applyWidth(precision);
    let value = this._encodedValue;
    if (bits) {
      const converted = convertBits(bits, FLOAT_BYTES[precision]);
      this._bits = bytesToHex(converted);
      value = valueOf(converted); // It can have the payload of a NaN, too
    }
    (this as { value: number }).value = value;
  }

  override _sourceWasSet(): void {
    this._sourcePrecision = this.precision;
    this._sourceValue = this.value;
  }

  /** Takes less time and memory than to remember and compare the encoding. */
  protected override _isSourceCurrent(): boolean {
    const { value, precision, _sourcePrecision } = this;
    return _sourcePrecision === undefined
      ? super._isSourceCurrent()
      : (precision ?? autoSelectFloatPrecision(value)) === _sourcePrecision &&
          Object.is(value, this._sourceValue);
  }
}

function floatFromBytes(bytes: Uint8Array): CborFloat {
  const format = FORMATS[bytes.length as FloatLength];
  if (format) return new CborFloatLiteral(bytes, format.precision);
  throw new SyntaxError(
    `float'...' requires 4, 8, or 16 hex digits (2, 4, or 8 bytes); got ${bytes.length} bytes`
  );
}

/** Expand float16 bit pattern to 4-byte float32 (bit-exact, preserves NaN payloads). */
function float16BitsToFloat32Bytes(bits16: number): Uint8Array {
  const sign = (bits16 >>> 15) & 1;
  const exp16 = (bits16 >>> 10) & 0x1f;
  const mant16 = bits16 & 0x3ff;
  let bits32: number;
  if (exp16 === 0x1f) {
    bits32 = (sign << 31) | 0x7f800000 | (mant16 << 13);
  } else if (exp16 === 0 && mant16 === 0) {
    bits32 = sign << 31;
  } else if (exp16 === 0) {
    // Denormal float16 → normal float32
    let m = mant16;
    let shifts = 0;
    while ((m & 0x200) === 0) {
      m <<= 1;
      shifts++;
    }
    bits32 = (sign << 31) | ((112 - shifts) << 23) | ((m & 0x1ff) << 14);
  } else {
    bits32 = (sign << 31) | ((exp16 + 112) << 23) | (mant16 << 13);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, bits32 >>> 0, false);
  return out;
}

/** Expand float16 bit pattern to 8-byte float64 (bit-exact, preserves NaN payloads). */
function float16BitsToFloat64Bytes(bits16: number): Uint8Array {
  const sign = (bits16 >>> 15) & 1;
  const exp16 = (bits16 >>> 10) & 0x1f;
  const mant16 = bits16 & 0x3ff;
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  if (exp16 === 0x1f) {
    dv.setUint32(0, ((sign << 31) | 0x7ff00000 | (mant16 << 10)) >>> 0, false);
    dv.setUint32(4, 0, false);
  } else if (exp16 === 0 && mant16 === 0) {
    dv.setUint32(0, (sign << 31) >>> 0, false);
    dv.setUint32(4, 0, false);
  } else if (exp16 === 0) {
    // Denormal float16 → normal float64
    let m = mant16;
    let shifts = 0;
    while ((m & 0x200) === 0) {
      m <<= 1;
      shifts++;
    }
    dv.setUint32(
      0,
      ((sign << 31) | ((1008 - shifts) << 20) | ((m & 0x1ff) << 11)) >>> 0,
      false
    );
    dv.setUint32(4, 0, false);
  } else {
    dv.setUint32(
      0,
      ((sign << 31) | ((exp16 + 1008) << 20) | (mant16 << 10)) >>> 0,
      false
    );
    dv.setUint32(4, 0, false);
  }
  return out;
}

/** Expand float32 bit pattern to 8-byte float64 (bit-exact, preserves NaN payloads). */
function float32BitsToFloat64Bytes(bytes4: Uint8Array): Uint8Array {
  const bits32 = new DataView(bytes4.buffer, bytes4.byteOffset).getUint32(
    0,
    false
  );
  const sign = (bits32 >>> 31) & 1;
  const exp32 = (bits32 >>> 23) & 0xff;
  const mant32 = bits32 & 0x7fffff;
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  if (exp32 === 0xff) {
    dv.setUint32(0, ((sign << 31) | 0x7ff00000 | (mant32 >>> 3)) >>> 0, false);
    dv.setUint32(4, (mant32 & 7) << 29, false);
  } else if (exp32 === 0 && mant32 === 0) {
    dv.setUint32(0, (sign << 31) >>> 0, false);
    dv.setUint32(4, 0, false);
  } else {
    // Normal or denormal: JS arithmetic is exact (float32 ⊂ float64), NaN handled above.
    const f64 = new DataView(bytes4.buffer, bytes4.byteOffset).getFloat32(
      0,
      false
    );
    dv.setFloat64(0, f64, false);
  }
  return out;
}

/**
 * Shorten a NaN to float32 or float16, which makes it a quiet one. Not by way
 * of a JS `number`: whether a signaling NaN then stays one depends on what the
 * engine has optimized so far.
 */
function narrowNaN(bytes8: Uint8Array, length: 2 | 4): Uint8Array {
  const view = new DataView(bytes8.buffer, bytes8.byteOffset);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const sign = high >>> 31;
  const payload = high & 0xfffff;
  const out = new Uint8Array(length);
  const outView = new DataView(out.buffer);
  if (length === 4)
    outView.setUint32(
      0,
      ((sign << 31) | 0x7fc00000 | (payload << 3) | (low >>> 29)) >>> 0
    );
  else
    outView.setUint16(
      0,
      (sign << 15) | 0x7e00 | (payload >>> 10) | (low === 0 ? 0 : 1)
    );
  return out;
}

/** The same float with another number of bytes, rounded if it doesn't fit. */
function convertBits(bytes: Uint8Array, length: FloatLength): Uint8Array {
  if (bytes.length === length) return bytes;
  if (bytes.length === 2) {
    const bits16 = (bytes[0]! << 8) | bytes[1]!;
    return length === 4
      ? float16BitsToFloat32Bytes(bits16)
      : float16BitsToFloat64Bytes(bits16);
  }
  if (length === 8) return float32BitsToFloat64Bytes(bytes);
  const value = valueOf(bytes);
  if (Number.isNaN(value))
    return narrowNaN(
      bytes.length === 8 ? bytes : float32BitsToFloat64Bytes(bytes),
      length
    );
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  if (length === 2) view.setUint16(0, float64ToFloat16Bits(value));
  else view.setFloat32(0, value);
  return out;
}

/**
 * Extension object for `float'...'` / `float<<...>>`.
 * Pass to `parseCDN(..., { extensions: [float] })`.
 */
export const float: CborExtension = {
  appStringPrefixes: ['float'],

  parseAppString(
    _prefix: string,
    content: string,
    onError?: (msg: string) => void,
    options?: { encodingWidth?: EncodingWidth }
  ): CborItem {
    const hex = stripComments(content);
    if (!/^[0-9a-fA-F]*$/.test(hex))
      throw new SyntaxError(`float'...' contains non-hex characters`);
    if (hex.length % 2 !== 0)
      throw new SyntaxError(
        `float'...' hex content has odd length (${hex.length} digits)`
      );
    const bytes = hexToBytes(hex);
    // Checks the length, too
    const natural = floatFromBytes(bytes);
    const ew = options?.encodingWidth;
    if (ew === undefined) return natural;
    if (ew !== 1 && ew !== 2 && ew !== 3) {
      const msg = `float'...' encoding indicator _${ew} is not valid; use _1, _2, or _3`;
      if (onError) {
        onError(msg);
        return natural;
      }
      throw new SyntaxError(msg);
    }
    const length = FLOAT_BYTES[PRECISIONS[ew]];
    const converted = floatFromBytes(convertBits(bytes, length));
    if (
      !Object.is(converted.value, natural.value) &&
      !Number.isNaN(natural.value)
    ) {
      const msg = `float'...' value cannot be exactly represented as ${FORMATS[length].name}`;
      if (onError) onError(msg);
      else throw new SyntaxError(msg);
    }
    return converted;
  },

  parseAppSequence(
    _prefix: string,
    items: CborItem[],
    onError?: (msg: string) => void
  ): CborItem {
    if (items.length === 0)
      throw new SyntaxError(
        `float<<...>> requires exactly one byte-string item`
      );
    if (items.length > 1) {
      const msg = `float<<...>> expects 1 item; got ${items.length} — using first`;
      if (onError) onError(msg);
      else throw new SyntaxError(msg);
    }
    if (!(items[0] instanceof CborByteString))
      throw new SyntaxError(`float<<...>> item must be a byte string`);
    return floatFromBytes(items[0].value);
  },
};

export default float;
