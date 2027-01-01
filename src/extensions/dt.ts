/**
 * Standard CDN "dt" / "DT" app-extension (§3.2 of draft-ietf-cbor-edn-literals-27).
 *
 * Parses RFC 3339 date-time app-strings into epoch-based numeric CBOR values.
 * The resulting CborItem subclasses override toCDN() so the value round-trips
 * back to dt'...' / DT'...' notation, or to plain number / tag notation when
 * no RFC 3339 string stands for exactly that value.
 *
 * For a richer variant that makes toJS() return Date objects, use dt_as_Date.
 */

import type {
  ToCDNOptions,
  ToJSOptions,
  ReadonlyToJSNodeOptions,
  FromJSOptions,
} from '../types';
import type { CborExtension } from './types';
import type { AnnotatedLine, CborItem } from '../ast/CborItem';
import { CborUint } from '../ast/CborUint';
import { CborNint } from '../ast/CborNint';
import { CborFloat, precisionOf } from '../ast/CborFloat';
import { CborTag } from '../ast/CborTag';
import type { EncodingWidth } from '../cbor/encode';
import { autoSelectFloatPrecision } from '../cbor/encode';
import { renderAppLiteral } from '../cdn/serializing/appSeqSource';
import {
  resolveEiSuffix,
  canonicalEncodingWidth,
  floatSuffix,
} from '../cdn/serializing/indicators';
import { stringFromAppSequence } from './app-sequence';
import { isDate, timeReaderOf } from '../utils/builtin-objects';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Epoch seconds of 0000-01-01T00:00:00Z, the first instant RFC 3339 can spell. */
const MIN_EPOCH = -62167219200;
/** Epoch seconds of 10000-01-01T00:00:00Z, just past the last one. */
const END_EPOCH = 253402300800;

/**
 * The RFC 3339 spelling of an epoch value, or `undefined` when no spelling
 * would parse back to exactly that value: NaN, ±Infinity, -0.0, years
 * outside 0000–9999, and magnitudes below a microsecond (which JavaScript
 * itself writes in exponent form).
 *
 * - Integer → "…Z", unless `float` asks for a spelling that parses back to a
 *   float: "….000Z"
 * - Fractional → the shortest decimal digits that identify the value, padded
 *   to at least 3 ("….500Z", "….0001Z")
 */
export function epochToRfc3339(
  epochSeconds: number,
  float = !Number.isInteger(epochSeconds)
): string | undefined {
  if (!(epochSeconds >= MIN_EPOCH && epochSeconds < END_EPOCH))
    return undefined;
  const decimal = String(epochSeconds);
  if (decimal.includes('e')) return undefined;

  // Split into whole seconds and a non-negative fraction on the decimal
  // digits, not on the float64 value: subtracting there adds rounding noise.
  const [int, frac = ''] = decimal.split('.') as [string, string?];
  const borrow = epochSeconds < 0 && frac !== '';
  const seconds = Number(int) - (borrow ? 1 : 0);
  const digits = borrow ? complementFraction(frac) : frac;

  const base = new Date(seconds * 1000).toISOString().slice(0, 19);
  const text = float ? `${base}.${digits.padEnd(3, '0')}Z` : `${base}Z`;

  const parsed = parseRfc3339(text);
  return parsed?.float === float && Object.is(parsed.seconds, epochSeconds)
    ? text
    : undefined;
}

// RFC 3339 §5.6: date-time = full-date "T" full-time, where full-time requires
// an offset (Z or ±HH:MM).
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/i;

/**
 * Epoch seconds of an RFC 3339 date-time; `float` tells whether it spells
 * fractional seconds (`.0` included). `undefined` when `str` is not an RFC
 * 3339 date-time or names a date or time that doesn't exist — `Date.parse()`
 * would turn 02-30 into 03-01 and 24:00 into the next day.
 *
 * Leap seconds (`:60`) have no epoch value of their own and are rejected too.
 */
function parseRfc3339(
  str: string
): { seconds: number; float: boolean } | undefined {
  const m = RFC3339_RE.exec(str);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m
    .slice(1, 7)
    .map(Number) as [number, number, number, number, number, number];
  const [frac, sign] = [m[7], m[8]];
  const offsetHour = Number(m[9] ?? 0);
  const offsetMinute = Number(m[10] ?? 0);

  // Not Date.UTC(), which maps years 0–99 to 1900–1999.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  if (offsetHour > 23 || offsetMinute > 59) return undefined;

  const offset = (offsetHour * 60 + offsetMinute) * (sign === '-' ? -1 : 1);
  const whole =
    date.getTime() / 1000 + (hour * 60 + minute - offset) * 60 + second;
  if (frac === undefined) return { seconds: whole, float: false };
  // Combine as decimal digits so the result is rounded to float64 only once.
  // Trailing zeros are counted by hand: /0+$/ takes quadratic time.
  let end = frac.length;
  while (end > 0 && frac[end - 1] === '0') end--;
  const digits = frac.slice(0, end);
  const seconds =
    whole >= 0 || digits === ''
      ? Number(`${whole}.${digits}`)
      : Number(`-${-whole - 1}.${complementFraction(digits)}`);
  return { seconds, float: true };
}

/**
 * The digits of `1 - 0.<digits>`, to convert between a negative number's
 * decimal digits and the fraction counted up from the second below it.
 * `digits` must not end in 0.
 */
function complementFraction(digits: string): string {
  const last = digits.length - 1;
  return (
    digits.slice(0, last).replace(/\d/g, (d) => String(9 - Number(d))) +
    String(10 - Number(digits[last]))
  );
}

type CborEpochDtExt =
  CborEpochDtExtUint | CborEpochDtExtNint | CborEpochDtExtFloat;

function epochNode(seconds: number, float: boolean): CborEpochDtExt {
  if (float) return new CborEpochDtExtFloat(seconds);
  return seconds >= 0
    ? new CborEpochDtExtUint(BigInt(seconds))
    : new CborEpochDtExtNint(BigInt(seconds));
}

/** `item` as an epoch node with the same value and encoding, if it is a number. */
function epochFromNumber(item: CborItem): CborEpochDtExt | undefined {
  let epoch: CborEpochDtExt;
  if (item instanceof CborUint)
    epoch = new CborEpochDtExtUint(item.value, item);
  else if (item instanceof CborNint)
    epoch = new CborEpochDtExtNint(item.value, item);
  // Stays a float, also if the value is a whole number: float64(1.0) must not
  // silently become uint(1)
  else if (item instanceof CborFloat) {
    // Of `float'...'`, only the encoding has the payload of a NaN
    const nanBits = item._nanBits();
    epoch = new CborEpochDtExtFloat(
      item.value,
      nanBits ? { precision: precisionOf(nanBits), rawBits: nanBits } : item
    );
    if (item._avoidsLiteral) epoch._avoidLiteral();
  } else return undefined;
  epoch.start = item.start;
  epoch.end = item.end;
  return epoch;
}

/** The node for a JavaScript time value: an integer for whole seconds. */
function epochNodeFromMs(ms: number): CborEpochDtExt {
  return epochNode(ms / 1000, ms % 1000 !== 0);
}

/**
 * The `Date` nearest to an epoch value. Restores every `Date` exactly from
 * the float64 `getTime() / 1000`, whose steps stay below 1 ms over the whole
 * range of `Date`.
 *
 * The fraction is scaled on its own: `seconds * 1000` is itself rounded, which
 * is enough to push large values over to the next millisecond.
 */
function epochDate(epoch: CborEpochDtExt): Date {
  const seconds = Number(epoch.value);
  const whole = Math.floor(seconds);
  return new Date(whole * 1000 + Math.round((seconds - whole) * 1000));
}

/**
 * Parse an RFC 3339 string and produce the appropriate epoch CborItem subclass.
 * Integer seconds → CborEpochDtExtUint or CborEpochDtExtNint.
 * Fractional seconds → CborEpochDtExtFloat.
 *
 * Invalid input is reported through `onError`; when that returns (lenient
 * mode), a string that merely isn't written the RFC 3339 way (`2020-01-01`)
 * is still read with `Date.parse()`. A well-formed string naming a
 * nonexistent date or time always throws.
 */
export function parseDtAppString(
  str: string,
  onError?: (msg: string) => void
): CborEpochDtExt {
  const parsed = parseRfc3339(str);
  if (parsed) return epochNode(parsed.seconds, parsed.float);

  const msg = `dt: invalid RFC 3339 date-time: ${JSON.stringify(str)}`;
  onError?.(msg);
  const ms = onError && !RFC3339_RE.test(str) ? Date.parse(str) : NaN;
  if (Number.isNaN(ms)) throw new SyntaxError(msg);
  return epochNodeFromMs(ms);
}

// ─── Constants ────────────────────────────────────────────────────────────────

const PREFIX_DT = 'dt';
const PREFIX_DT_TAGGED = 'DT';
const TAG_EPOCH = 1n;

// ─── CborItem subclasses ─────────────────────────────────────────────────────

/** `dt'…'` or `DT'…'`, or `undefined` when no date-time stands for `epoch`. */
function dtLiteral(prefix: string, epoch: CborEpochDtExt): string | undefined {
  const text =
    epoch instanceof CborFloat
      ? epochToRfc3339(epoch._encodedValue, true)
      : epochToRfc3339(Number(epoch.value), false);
  return text === undefined ? undefined : `${prefix}'${text}'`;
}

/**
 * Unsigned epoch timestamp whose toCDN() emits dt'…' notation.
 * The RFC 3339 string is re-derived from the numeric value on each call.
 */
export class CborEpochDtExtUint extends CborUint {
  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return (
      renderAppLiteral(
        this,
        options,
        undefined,
        () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(this.value)
          ),
        () => dtLiteral(PREFIX_DT, this)
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * Negative epoch timestamp whose toCDN() emits dt'…' notation.
 * The RFC 3339 string is re-derived from the numeric value on each call.
 */
export class CborEpochDtExtNint extends CborNint {
  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return (
      renderAppLiteral(
        this,
        options,
        undefined,
        () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(this.argument)
          ),
        () => dtLiteral(PREFIX_DT, this)
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * Float epoch timestamp whose toCDN() emits dt'…' notation.
 * The RFC 3339 string is re-derived from the numeric value on each call.
 */
export class CborEpochDtExtFloat extends CborFloat {
  /**
   * @internal
   * In `dt'...:00.1Z'_1` with `strict: false`, the indicator is too narrow for
   * the value, so the source isn't for the one that this is encoded as.
   */
  override get _isRounded(): boolean {
    return !Object.is(this._encodedValue, this.value);
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return (
      renderAppLiteral(
        this,
        options,
        undefined,
        () =>
          floatSuffix(
            this.value,
            this.precision,
            autoSelectFloatPrecision(this._encodedValue),
            options?.encodingIndicators ?? 'auto'
          ),
        () => dtLiteral(PREFIX_DT, this)
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * CBOR tag(1, epoch) whose toCDN() emits DT'…' notation.
 * The RFC 3339 string is re-derived from the numeric content on each call.
 */
export class CborTaggedEpochDtExt extends CborTag {
  constructor(
    datetimeOrContent: string | CborEpochDtExt,
    options?: { encodingWidth?: EncodingWidth }
  ) {
    super(
      TAG_EPOCH,
      typeof datetimeOrContent === 'string'
        ? parseDtAppString(datetimeOrContent)
        : datetimeOrContent,
      options
    );
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    // Said already, so without a copy of the options
    if (options?.appPrefix === false) return super._toCDN(options, depth, path);
    return (
      renderAppLiteral(
        this,
        options,
        this.ednSource,
        () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(TAG_EPOCH)
          ),
        () => this._literal()
      ) ?? super._toCDN(this._contentOptions(options), depth, path)
    );
  }

  /** The tag has a line of its own, so the one below it is for the number. */
  override _toHexDump(depth: number, options?: ToCDNOptions): AnnotatedLine[] {
    return super._toHexDump(depth, this._contentOptions(options));
  }

  /**
   * Without `appPrefix: false` the content would switch to dt'…'. A float that
   * can't is left alone: it may be a NaN that needs float'…'.
   */
  private _contentOptions(
    options: ToCDNOptions | undefined
  ): ToCDNOptions | undefined {
    const epoch = this.content as CborEpochDtExt;
    return epoch instanceof CborFloat &&
      dtLiteral(PREFIX_DT, epoch) === undefined
      ? options
      : { ...options, appPrefix: false };
  }

  /**
   * Per §4.1, DT'...'_N encodes only the tag number's width. If the content
   * has a non-canonical encoding, only the generic tag notation keeps its
   * indicator.
   */
  private _literal(): string | undefined {
    const epoch = this.content as CborEpochDtExt;
    const canonical =
      epoch instanceof CborFloat
        ? epoch.precision === undefined ||
          epoch.precision === autoSelectFloatPrecision(epoch.value)
        : epoch.encodingWidth === undefined;
    return canonical ? dtLiteral(PREFIX_DT_TAGGED, epoch) : undefined;
  }
}

/**
 * CBOR tag(1, epoch) whose toJS() returns a plain Date object.
 * Use dt_as_Date (or createDtExtension({ jsDate: true })) to produce these nodes.
 */
export class CborTaggedEpochDtAsDateExt extends CborTaggedEpochDtExt {
  override _toJS(_options?: ToJSOptions): Date {
    return epochDate(this.content as CborEpochDtExt);
  }
}

/**
 * `CborExtension.toJS()` hook shared by `dt` and `dt_as_Date`: lets `toJS()`
 * reinterpret *any* `CborTaggedEpochDtExt` node (including the
 * `CborTaggedEpochDtAsDateExt` subclass) as either a `number` or a `Date`,
 * regardless of which variant produced it during parsing — see
 * `ToJSOptions.extensions`/`itemOptions`.
 *
 * The `number` branch replicates `CborTag._toJS()`'s own default behaviour
 * (honouring `stripTags`/`implicitTags`/`integerAs` and round-tripping via
 * `Tag.set`)
 * rather than assuming a tag wrapper is unwanted, so selecting the plain
 * `dt` extension here for a subtree parsed with `dt_as_Date` reproduces
 * exactly what parsing that subtree with `dt` would have produced.
 */
function dtToJSHook(
  useDate: boolean
): (
  item: CborItem,
  options: ReadonlyToJSNodeOptions
) => { value: unknown } | undefined {
  return (item, options) => {
    if (!(item instanceof CborTaggedEpochDtExt)) return undefined;
    const c = item.content as CborEpochDtExt;
    if (useDate) return { value: epochDate(c) };
    // Read-only view (see ReadonlyToJSNodeOptions) passed straight through
    // to a plain conversion that only ever reads it, same as `_toJS` does
    // for its own `options` parameter elsewhere.
    const value = c._toJS(options as ToJSOptions);
    return { value: item._tagJS(value, options as ToJSOptions) };
  };
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create a dt/DT CborExtension.
 *
 * - `createDtExtension()` — tagged DT values produce `CborTaggedEpochDtExt`;
 *   toJS() returns a number (epoch seconds).
 * - `createDtExtension({ jsDate: true })` — tagged DT values produce
 *   `CborTaggedEpochDtAsDateExt`; toJS() returns a `Date` object, and
 *   `fromJS(Date)` converts `Date` instances back to tagged epoch values.
 */
function createDtExtension(options?: { jsDate?: boolean }): CborExtension {
  const useDate = options?.jsDate ?? false;
  const TaggedNode = useDate
    ? CborTaggedEpochDtAsDateExt
    : CborTaggedEpochDtExt;

  function build(
    prefix: string,
    datetime: string,
    onError?: (msg: string) => void
  ): CborItem {
    const epoch = parseDtAppString(datetime, onError);
    return prefix === PREFIX_DT_TAGGED ? new TaggedNode(epoch) : epoch;
  }

  const ext: CborExtension = {
    appStringPrefixes: [PREFIX_DT, PREFIX_DT_TAGGED],
    tagNumbers: [TAG_EPOCH],
    // dt/DT results always have a dedicated subclass (CborEpochDtExt* /
    // CborTaggedEpochDtExt) that regenerates its notation by default;
    // 'optional' preserves the <<...>> spelling only when
    // ToCDNOptions.preserveAppPrefix is set, without changing the
    // returned node's class/identity (see decideTaggedAppSeqRendering).
    preserveAppSeqSource: 'optional',

    // Lets ToJSOptions.extensions/itemOptions select number-vs-Date output
    // for a CborTaggedEpochDtExt node regardless of which of `dt`/
    // `dt_as_Date` actually parsed it — see dtToJSHook.
    toJS: dtToJSHook(useDate),

    parseAppString(
      prefix: string,
      content: string,
      onError?: (msg: string) => void
    ): CborItem {
      return build(prefix, content, onError);
    },

    parseAppSequence(
      prefix: string,
      items: CborItem[],
      onError?: (msg: string) => void
    ): CborItem {
      return build(prefix, stringFromAppSequence('dt', items), onError);
    },

    parseTag(tag: bigint, value: CborItem): CborItem | undefined {
      if (tag !== TAG_EPOCH) return undefined;
      const content = epochFromNumber(value);
      return content && new TaggedNode(content);
    },
  };

  if (useDate) {
    ext.fromJS = (
      value: unknown,
      _options: FromJSOptions
    ): CborItem | undefined => {
      const readTime = timeReaderOf(value);
      if (!readTime) return undefined;
      const ms = readTime();
      if (Number.isNaN(ms))
        throw new RangeError('dt: cannot convert an invalid Date');
      return new TaggedNode(epochNodeFromMs(ms));
    };
    ext.isJSType = isDate;
  }

  return ext;
}

// ─── Extension objects ────────────────────────────────────────────────────────

/**
 * Standard dt/DT CborExtension.
 * Tagged DT values produce CborTaggedEpochDtExt; toJS() returns a number.
 * For Date-based toJS() use dt_as_Date or createDtExtension({ jsDate: true }).
 */
export const dt: CborExtension = createDtExtension();

/**
 * Full-featured dt/DT CborExtension with Date support.
 * Tagged DT values produce CborTaggedEpochDtAsDateExt; toJS() returns a Date.
 * fromJS(Date) converts Date instances to tagged epoch values.
 */
export const dt_as_Date: CborExtension = createDtExtension({ jsDate: true });

export default dt;
