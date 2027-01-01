import type {
  CborComment,
  ToCDNOptions,
  ToJSOptions,
  ToCBOROptions,
} from '../types';
import { CborItem } from './CborItem';
import { isAsParsed, isStaleSource } from './source-check';
import { avoidsFloatLiterals, isReadableSource } from './without-float';
import { MT_SIMPLE, AI_2BYTE, AI_4BYTE, AI_8BYTE } from '../cbor/constants';
import { autoSelectFloatPrecision, type CborWriter } from '../cbor/encode';
import { floatSuffix } from '../cdn/serializing/indicators';
import { resolveIndent } from '../cdn/serializing/layout';
import { floatValueToString } from '../cdn/serializing/literals';
import { floatToHexFloat } from '../utils/hexfloat';
import {
  float16BitsToFloat64,
  float64ToFloat16Bits,
  writeFloat16,
} from '../utils/float16';
import { bytesToHex } from '../utils/hex';

export type FloatPrecision = 'half' | 'single' | 'double';

/** How `NaN` is encoded, by the number of bytes after the initial one. */
const DEFAULT_NAN: Record<
  number,
  { precision: FloatPrecision; initial: number; bits: Uint8Array }
> = {
  2: { precision: 'half', initial: 0xf9, bits: Uint8Array.of(0x7e, 0) },
  4: {
    precision: 'single',
    initial: 0xfa,
    bits: Uint8Array.of(0x7f, 0xc0, 0, 0),
  },
  8: {
    precision: 'double',
    initial: 0xfb,
    bits: Uint8Array.of(0x7f, 0xf8, 0, 0, 0, 0, 0, 0),
  },
};

/** The encoding indicators that a float can have. */
const INDICATED: Record<string, FloatPrecision | undefined> = {
  _1: 'half',
  _2: 'single',
  _3: 'double',
};

/** @internal */
export const FLOAT_BYTES = { half: 2, single: 4, double: 8 } as const;

/** Whether a value that needs `needed` is rounded with `precision`. */
function isNarrower(
  precision: FloatPrecision | undefined,
  needed: FloatPrecision
): boolean {
  return (
    precision !== undefined && FLOAT_BYTES[precision] < FLOAT_BYTES[needed]
  );
}

const SCRATCH = new DataView(new ArrayBuffer(8));
const SCRATCH_BYTES = new Uint8Array(SCRATCH.buffer);

/**
 * The payload bytes for the NaN `value`: one of JavaScript can have a sign,
 * like that of `Math.sqrt(-1)`. Not to be changed, or passed on.
 */
function nanBitsOf(value: number, precision: FloatPrecision): Uint8Array {
  const length = FLOAT_BYTES[precision];
  SCRATCH.setFloat64(0, value);
  // Whether a signaling NaN stays one depends on what the engine has optimized
  // so far, so none does. Otherwise the result could be a different one later.
  SCRATCH_BYTES[1]! |= 0x08;
  // The usual one, for which nothing has to be allocated
  if (SCRATCH.getUint32(0) === 0x7ff80000 && SCRATCH.getUint32(4) === 0)
    return DEFAULT_NAN[length]!.bits;
  const quiet = SCRATCH.getFloat64(0);
  if (precision === 'half') writeFloat16(SCRATCH, 0, quiet, false);
  else if (precision === 'single') SCRATCH.setFloat32(0, quiet);
  return SCRATCH_BYTES.slice(0, length);
}

/** The precision of a float with these payload bytes. */
export function precisionOf(bits: Uint8Array): FloatPrecision {
  return DEFAULT_NAN[bits.length]!.precision;
}

/** Whether these payload bytes are those that `NaN` stands for. */
export function isDefaultNaN(bits: Uint8Array): boolean {
  const usual = DEFAULT_NAN[bits.length]!.bits;
  if (bits === usual) return true;
  for (let i = 0; i < usual.length; i++) if (bits[i] !== usual[i]) return false;
  return true;
}

/**
 * CBOR Major Type 7 — IEEE 754 floating-point number.
 *
 * `precision` records the encoding size from the original CBOR stream so
 * that lossless round-trips are preserved.  When constructing from a JS
 * `number`, omit `precision` (`undefined`) and the encoder will choose
 * the smallest encoding that preserves the value exactly.
 */
export class CborFloat extends CborItem {
  readonly value: number;
  /**
   * Encoding size hint.
   * - `'half'` / `'single'` / `'double'`: use exactly this size (set by the
   *   decoder to guarantee lossless round-trips).
   * - `undefined`: encoder auto-selects the smallest lossless size.
   */
  precision: FloatPrecision | undefined;
  /**
   * Original app-string source (e.g. `float'7e00'`), set by the parser when
   * this float is the result of a `float'...'` app-string.  Used by toCDN()
   * to round-trip the literal when `appPrefix` is not false.
   */
  ednSource?: string;

  /**
   * Original CDN literal source text (e.g. `1.50`, `1.5_1`, `0x1.8p+0_1`),
   * set by the parser when this float came from a plain CDN float literal
   * (as opposed to a `float'...'` app-string, which uses `ednSource`
   * above). Used by `_toCDN()` to round-trip the literal's exact spelling,
   * including its encoding-indicator suffix, when `preserveNumberFormat`
   * is set.
   */
  literalSource?: string;

  /**
   * Original encoded payload bytes (big-endian, without the initial byte),
   * set by the decoder when the value is NaN so that NaN payloads survive a
   * decode → encode round-trip (a JS `number` cannot carry them).
   * Used by the encoder only when `value` is NaN and the length matches the
   * byte size of the encoded `precision`; ignored otherwise.
   */
  rawBits?: Uint8Array;

  /** See `_avoidLiteral()`. Not an own property if that wasn't called. */
  declare private _withoutLiteral?: boolean;

  constructor(
    value: number,
    options?: {
      precision?: FloatPrecision;
      rawBits?: Uint8Array;
      literalSource?: string;
    }
  ) {
    super();
    this.value = value;
    this.precision = options?.precision;
    this.rawBits = options?.rawBits;
    this.literalSource = options?.literalSource;
  }

  override _encodeTo(writer: CborWriter, _options?: ToCBOROptions): void {
    const precision = this.precision ?? autoSelectFloatPrecision(this.value);
    const initial = MT_SIMPLE << 5;
    // Only then: `rawBits` must not contradict any other value
    if (Number.isNaN(this.value)) {
      const bits = this._encodedNaN();
      writer.writeByte(DEFAULT_NAN[bits.length]!.initial);
      writer.writeBytes(bits);
    } else if (precision === 'half') {
      writer.writeByte(initial | AI_2BYTE); // 0xf9
      writer.writeFloat16(this.value);
    } else if (precision === 'single') {
      writer.writeByte(initial | AI_4BYTE); // 0xfa
      writer.writeFloat32(this.value);
    } else {
      // double
      writer.writeByte(initial | AI_8BYTE); // 0xfb
      writer.writeFloat64(this.value);
    }
  }

  /**
   * To be called for a NaN, whatever its bits, if the options that this is made
   * with leave out the `float` extension: `float'...'` can't be read back with
   * them, so it is only written when asked for.
   * @internal
   */
  _avoidLiteral(): void {
    Reflect.set(this, '_withoutLiteral', true); // it may be frozen
  }

  /** @internal Whether `_avoidLiteral()` was called. */
  get _avoidsLiteral(): boolean {
    return this._withoutLiteral === true;
  }

  /**
   * @internal
   * The value that this is encoded with: `precision` can be one that the exact
   * value doesn't fit in, if it was changed.
   */
  get _encodedValue(): number {
    const { value, precision } = this;
    if (precision === 'half')
      return float16BitsToFloat64(float64ToFloat16Bits(value));
    return precision === 'single' ? Math.fround(value) : value;
  }

  /** @internal The payload bytes that `_encodeTo()` writes for a NaN. */
  protected _encodedNaN(): Uint8Array {
    const { rawBits, precision = 'half' } = this;
    return rawBits?.length === FLOAT_BYTES[precision]
      ? rawBits
      : nanBitsOf(this.value, precision);
  }

  /**
   * The payload bytes that this is encoded with, or `undefined` if it isn't
   * encoded as a float. An error of the encoder is passed on if `isAskedFor`.
   */
  private _encodedBits(isAskedFor = false): Uint8Array | undefined {
    if (
      Number.isNaN(this.value) &&
      this._toCBOR === CborItem.prototype._toCBOR &&
      this._encodeTo === CborFloat.prototype._encodeTo
    )
      return this._encodedNaN(); // `toCBOR()` would take much longer
    // Maybe an encoding of its own
    let bytes: Uint8Array;
    try {
      bytes = this.toCBOR();
    } catch (error) {
      if (isAskedFor) throw error;
      return undefined; // There are no bits to keep
    }
    const bits = bytes.subarray(1);
    const usual = DEFAULT_NAN[bits.length];
    return usual && usual.initial === bytes[0] ? bits : undefined;
  }

  /**
   * @internal
   * The payload bytes if this is a NaN that `NaN` doesn't stand for, because
   * of its payload or sign.
   */
  _nanBits(): Uint8Array | undefined {
    const bits = Number.isNaN(this.value) ? this._encodedBits() : undefined;
    return bits && !isDefaultNaN(bits) ? bits : undefined;
  }

  /** @internal For an encoding indicator that comes after this in the input. */
  _applyWidth(precision: FloatPrecision): void {
    this.precision = precision;
  }

  /** @internal To be called when `ednSource` was set from the input. */
  _sourceWasSet(): void {}

  /** @internal Whether `ednSource` still says what this is encoded as. */
  protected _isSourceCurrent(): boolean {
    return isAsParsed(this);
  }

  /** `ednSource` if `_toCDN()` is to use it. */
  private _usableSource(options: ToCDNOptions | undefined): string | undefined {
    return options?.appPrefix !== false &&
      (options?.floatFormat === undefined ||
        options.floatFormat === 'app-extension') &&
      this.ednSource !== undefined &&
      (resolveIndent(options) !== null || !/[\r\n]/.test(this.ednSource)) &&
      !isStaleSource(this, this.ednSource) &&
      isReadableSource(options, this, this.ednSource) &&
      this._isSourceCurrent()
      ? this.ednSource
      : undefined;
  }

  /** The comments in `float<<...>>` are part of its source. */
  override _unwrittenComments(
    options: ToCDNOptions | undefined
  ): readonly CborComment[] {
    return this._usableSource(options) === undefined
      ? super._unwrittenComments(options)
      : [];
  }

  _toCDN(
    options: ToCDNOptions | undefined,
    _depth: number,
    _path?: readonly unknown[]
  ): string {
    const mode = options?.encodingIndicators ?? 'auto';
    // In single-line output (no `indent`), a source spelling that spans
    // multiple lines (e.g. a `float<<...>>` app-sequence written across
    // lines) cannot be re-emitted, so it falls back to normal serialization.
    // An explicit `floatFormat` request (anything other than leaving it
    // unset, or asking for the app-extension form it's already in) opts out
    // of this round-trip too — the whole point of asking for `'decimal'`/
    // `'hex'` is to reformat every float, including one that started out as
    // a `float'...'` literal.
    const ednSource = this._usableSource(options);
    if (ednSource !== undefined) {
      if (mode === 'never') return ednSource.replace(/_[0-3i]$/, '');
      if (mode === 'always') {
        if (/_[0-3i]$/.test(ednSource)) return ednSource;
        const bits = this._encodedBits();
        const autoSelected = autoSelectFloatPrecision(this.value);
        const precision = bits ? precisionOf(bits) : this.precision;
        return (
          ednSource + floatSuffix(this.value, precision, autoSelected, 'always')
        );
      }
      return ednSource;
    }
    const source = options?.preserveNumberFormat
      ? this.literalSource
      : undefined;
    // `float'...'` is written if it is asked for, or if a NaN needs it. Both
    // depend on the actual encoding, which a subclass can have one of its own
    // for. So that is only looked at then, and once.
    const isAskedFor =
      options?.floatFormat === 'app-extension' && source === undefined;
    let bits: Uint8Array | undefined;
    if (options?.appPrefix !== false) {
      if (isAskedFor) bits = this._encodedBits(true);
      else if (
        Number.isNaN(this.value) &&
        (options?.floatFormat === 'app-extension' ||
          (options?.floatFormat === undefined &&
            !this._avoidsLiteral &&
            !avoidsFloatLiterals(options)))
      )
        bits = this._encodedBits();
    }
    const autoSelected = autoSelectFloatPrecision(this.value);
    const precision = bits ? precisionOf(bits) : this.precision;
    const suffix = floatSuffix(this.value, precision, autoSelected, mode);
    if (bits && (isAskedFor || !isDefaultNaN(bits)))
      return `float'${bytesToHex(bits)}'${suffix}`;
    // Whether the exact value can be written with that suffix
    const isExact = !isNarrower(precision, autoSelected);
    if (source !== undefined) {
      // Any indicator, also one that no float can have, like that of a
      // leniently parsed "1.5_7"
      const hasIndicator = source[source.length - 2] === '_';
      // Kept as it is, unless `precision` was changed since
      if (
        hasIndicator &&
        mode !== 'never' &&
        (INDICATED[source.slice(-2)] ?? autoSelected) ===
          (precision ?? autoSelected)
      )
        return source;
      if (isExact)
        return (hasIndicator ? source.slice(0, -2) : source) + suffix;
    }
    const value = isExact ? this.value : this._encodedValue;
    const numStr =
      options?.floatFormat === 'hex'
        ? floatToHexFloat(value)
        : floatValueToString(value);
    return isExact
      ? numStr + suffix
      : numStr +
          floatSuffix(value, precision, autoSelectFloatPrecision(value), mode);
  }

  _toJS(_options?: ToJSOptions): unknown {
    return this.value;
  }
}
