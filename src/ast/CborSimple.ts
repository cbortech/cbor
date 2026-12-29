import type { ToCDNOptions, ToJSOptions, ToCBOROptions } from '../types';
import { CborItem } from './CborItem';
import { Simple } from '../simple';
import { MT_SIMPLE, AI_1BYTE } from '../cbor/constants';
import type { CborWriter } from '../cbor/encode';
import { showsComments } from '../cdn/serializing/comments';
import { encloseWithComments } from '../cdn/serializing/containers';

/**
 * CBOR Major Type 7 — simple value (0–255).
 *
 * Well-known values:
 *   20 → false
 *   21 → true
 *   22 → null
 *   23 → undefined
 */
export class CborSimple extends CborItem {
  readonly value: number;
  /**
   * Original CDN digit spelling of the argument to `simple(...)` (base +
   * digits), set by the parser when this value came from CDN text. Used by
   * `_toCDN()` to round-trip the argument's base (`0x10`, decimal, …) when
   * `preserveNumberFormat` is set.
   */
  readonly ednSource?: string;

  /** Where the argument is in the CDN text, for the comments around it. */
  #argumentStart = Infinity;

  constructor(value: number, options?: { ednSource?: string }) {
    super();
    if (!Number.isInteger(value) || value < 0 || value > 255)
      throw new RangeError('CborSimple value must be an integer in 0–255');
    this.value = value;
    this.ednSource = options?.ednSource;
  }

  /** @internal */
  _setArgumentStart(offset: number): this {
    this.#argumentStart = offset;
    return this;
  }

  static readonly FALSE = new CborSimple(20);
  static readonly TRUE = new CborSimple(21);
  static readonly NULL = new CborSimple(22);
  static readonly UNDEFINED = new CborSimple(23);

  override _encodeTo(writer: CborWriter, _options?: ToCBOROptions): void {
    // Values 0–23: encoded in the initial byte (MT7 | value)
    if (this.value <= 23) {
      writer.writeByte((MT_SIMPLE << 5) | this.value);
      return;
    }
    // Values 24–255: MT7, AI_1BYTE, then one value byte
    writer.writeByte((MT_SIMPLE << 5) | AI_1BYTE);
    writer.writeByte(this.value);
  }

  override get _holdsComments(): boolean {
    return true;
  }

  _toCDN(options: ToCDNOptions | undefined, depth: number): string {
    if (this.comments?.dangling?.length && showsComments(options)) {
      // Only `simple(...)` has a place for them
      const { dangling } = this.comments;
      const before = dangling.filter((c) => c.start < this.#argumentStart);
      const argument =
        options?.preserveNumberFormat && this.ednSource !== undefined
          ? this.ednSource
          : `${this.value}`;
      return `simple${encloseWithComments(
        argument,
        before,
        dangling.slice(before.length),
        options,
        depth
      )}`;
    }
    // A value written as simple(20) etc. is a different spelling choice from
    // the false/true/null/undefined keywords, even though it denotes the
    // same value — so preserveNumberFormat must keep simple(...) notation
    // (checked before the keyword shortcuts below, which only apply to
    // values that were never parsed via simple(...) in the first place).
    if (options?.preserveNumberFormat && this.ednSource !== undefined)
      return `simple(${this.ednSource})`;
    switch (this.value) {
      case 20:
        return 'false';
      case 21:
        return 'true';
      case 22:
        return 'null';
      case 23:
        return 'undefined';
      default:
        return `simple(${this.value})`;
    }
  }

  _toJS(_options?: ToJSOptions): unknown {
    switch (this.value) {
      case 20:
        return false;
      case 21:
        return true;
      case 22:
        return null;
      case 23:
        return undefined;
      default:
        return new Simple(this.value);
    }
  }
}
