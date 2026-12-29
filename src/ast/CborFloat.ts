import type {
  CborComment,
  ToCDNOptions,
  ToJSOptions,
  ToCBOROptions,
} from '../types';
import { CborItem } from './CborItem';
import { MT_SIMPLE, AI_2BYTE, AI_4BYTE, AI_8BYTE } from '../cbor/constants';
import { autoSelectFloatPrecision, type CborWriter } from '../cbor/encode';
import { floatSuffix } from '../cdn/serializing/indicators';
import { resolveIndent } from '../cdn/serializing/layout';
import { floatValueToString } from '../cdn/serializing/literals';
import { floatToHexFloat } from '../utils/hexfloat';
import { bytesToHex } from '../utils/hex';

export type FloatPrecision = 'half' | 'single' | 'double';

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
    // rawBits carries a NaN payload only; for any other value it would let
    // the encoded bytes contradict `value`, so it is ignored.
    const rawBits = Number.isNaN(this.value) ? this.rawBits : undefined;

    if (precision === 'half') {
      writer.writeByte(initial | AI_2BYTE); // 0xf9
      if (rawBits?.length === 2) writer.writeBytes(rawBits);
      else writer.writeFloat16(this.value);
    } else if (precision === 'single') {
      writer.writeByte(initial | AI_4BYTE); // 0xfa
      if (rawBits?.length === 4) writer.writeBytes(rawBits);
      else writer.writeFloat32(this.value);
    } else {
      // double
      writer.writeByte(initial | AI_8BYTE); // 0xfb
      if (rawBits?.length === 8) writer.writeBytes(rawBits);
      else writer.writeFloat64(this.value);
    }
  }

  /** `ednSource` if `_toCDN()` is to use it. */
  private _usableSource(options: ToCDNOptions | undefined): string | undefined {
    return options?.appPrefix !== false &&
      (options?.floatFormat === undefined ||
        options.floatFormat === 'app-extension') &&
      this.ednSource !== undefined &&
      (resolveIndent(options) !== null || !/[\r\n]/.test(this.ednSource))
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
        const actual = this.precision ?? autoSelectFloatPrecision(this.value);
        const suffix =
          actual === 'half' ? '_1' : actual === 'single' ? '_2' : '_3';
        return ednSource + suffix;
      }
      return ednSource;
    }
    if (options?.preserveNumberFormat && this.literalSource !== undefined) {
      const literalSource = this.literalSource;
      // Encoding-indicator suffixes are embedded directly in the literal
      // text; _[0-7i] matches the full grammar (not just _[0-3i]) so that a
      // syntactically-present-but-semantically-invalid suffix (e.g. the "_7"
      // in a leniently-parsed "1.5_7") is still recognised and stripped.
      if (mode === 'never') return literalSource.replace(/_[0-7i]$/, '');
      if (mode === 'always') {
        if (/_[0-7i]$/.test(literalSource)) return literalSource;
        const autoSelected = autoSelectFloatPrecision(this.value);
        return (
          literalSource +
          floatSuffix(this.value, this.precision, autoSelected, 'always')
        );
      }
      return literalSource;
    }
    const autoSelected = autoSelectFloatPrecision(this.value);
    if (
      options?.floatFormat === 'app-extension' &&
      options?.appPrefix !== false
    ) {
      // Derived from the value's actual encoded bytes (via toCBOR(), which
      // honors a _toCBOR() override for e.g. a NaN-payload-preserving
      // subclass) rather than reimplementing bit-pattern logic here — the
      // first byte is the major-7 initial byte, not part of the payload.
      const bytes = this.toCBOR();
      const hex = bytesToHex(bytes.subarray(1));
      return (
        `float'${hex}'` +
        floatSuffix(this.value, this.precision, autoSelected, mode)
      );
    }
    const numStr =
      options?.floatFormat === 'hex'
        ? floatToHexFloat(this.value)
        : floatValueToString(this.value);
    return numStr + floatSuffix(this.value, this.precision, autoSelected, mode);
  }

  _toJS(_options?: ToJSOptions): unknown {
    return this.value;
  }
}
