import type {
  CborComment,
  ToCDNOptions,
  ToJSOptions,
  ToCBOROptions,
} from '../types';
import { CborItem } from './CborItem';
import { canWritePrefix, unreadableFor } from './without-float';
import {
  HiddenValue,
  copyBytes,
  matchesAt,
  type BytesCopy,
} from './source-check';
import { MT_BYTES } from '../cbor/constants';
import {
  writeHeadTo,
  type CborWriter,
  type EncodingWidth,
} from '../cbor/encode';
import {
  commentsOutsideGaps,
  danglingCommentsByGap,
  shouldEmitComments,
  keepingCommentedParts,
  resolveCommentStyle,
} from '../cdn/serializing/comments';
import {
  resolveEiSuffix,
  canonicalEncodingWidth,
} from '../cdn/serializing/indicators';
import {
  resolveIndent,
  joinConcatParts,
  joinAppSeqParts,
} from '../cdn/serializing/layout';
import { stripByteLiteralComments } from '../cdn/serializing/literalComments';
import { serializeBytes } from '../cdn/serializing/literals';
import { isMultiWordByteString } from '../cdn/serializing/multiWord';
import type { ByteCommentSyntax } from '../utils/comments';

/**
 * A preserved literal source, with any embedded comment stripped unless
 * comments are requested (`preserveComments`/`comments`) — the preserved
 * spelling should still drop comments by default, the same as an
 * unpreserved literal re-derived from its decoded value would.
 * `commentSyntax` is `undefined` for a literal
 * family with no comment syntax at all (bare sqstr `'...'`) or one whose
 * comment syntax isn't known (an app-string extension other than the
 * specific built-in `b32`/`h32` objects — see `ednCommentSyntax`); in
 * either case the source is returned verbatim, since there's nothing safe
 * to strip.
 */
function preservedSource(
  source: string | undefined,
  options: ToCDNOptions | undefined,
  commentSyntax: ByteCommentSyntax | undefined
): string | undefined {
  if (source === undefined) return undefined;
  if (shouldEmitComments(options) || commentSyntax === undefined) return source;
  return stripByteLiteralComments(source, commentSyntax);
}

/** An encoding indicator at the end of an `ednSource`. */
const INDICATOR_RE = /_[0-7i]$/;

/** For each `ednEncoding` whose literals need an extension to be read. */
export const BASE32_PREFIXES: {
  readonly [encoding: string]: string | undefined;
} = { base32: 'b32', base32hex: 'h32' };

/** The library reads h'...', b64'...' and '...' by itself. */
export function isLibraryLiteral(source: string): boolean {
  return /^(?:h|b64)?['`]/.test(source);
}

/** For a literal that has the same bytes whatever indicator it has. */
export const ANY_INDICATOR = Symbol('anyIndicator');

/**
 * The encoding indicator that the literal in `ednSource` was read with, or
 * `''`. Extensions are told that, so it may have other bytes with another one.
 * Only set for a `prefix'...'` from the input.
 */
const sourceIndicator = new HiddenValue<string | typeof ANY_INDICATOR>();

/** One part of a byte string parsed from a CDN `+` concatenation chain. */
export interface CborByteStringPart {
  bytes: Uint8Array;
  /** Original literal source text, when the part came from a byte string token. */
  source?: string;
  /** Which comment syntax `source` recognizes, if any — see `ednCommentSyntax`. */
  commentSyntax?: ByteCommentSyntax;
  /**
   * Source span of this part's own literal token, when known — used to place
   * a comment sitting between two `+`-joined parts (attached to the whole
   * `CborByteString` as a `dangling` comment, since there is no per-part AST
   * node for it to attach to) at the right gap in `_toCDN`'s
   * `preserveConcatenation` branch. `undefined` for a part merged from a
   * single elided literal's own internal segments, which cannot have a
   * comment between them.
   */
  start?: number;
  end?: number;
}

/** CBOR Major Type 2 — definite-length byte string. */
export class CborByteString extends CborItem {
  readonly indefiniteLength = false as const;
  readonly value: Uint8Array;
  /** Preferred EDN encoding for this byte string. */
  readonly ednEncoding: 'hex' | 'base64' | 'base64url' | 'base32' | 'base32hex';
  encodingWidth: EncodingWidth | undefined;
  readonly ednSource: string | undefined;
  /**
   * Which comment syntax `ednSource` recognizes, if any — set once at parse
   * time by whoever actually knows the literal's real origin (see
   * `ByteCommentSyntax`), never re-derived later from its prefix string:
   * a user extension can register under any prefix, including one a
   * built-in (`b32`/`h32`) also uses, so the prefix string alone can't say
   * which comment rules (if any) actually apply. `undefined` when
   * `ednSource` has no comment syntax, or its extension's isn't known.
   */
  readonly ednCommentSyntax: ByteCommentSyntax | undefined;
  /** Part boundaries of the original `+` concatenation chain, if any. */
  readonly ednParts: readonly CborByteStringPart[] | undefined;
  /**
   * @internal
   * The bytes that `ednSource`/`ednParts` were given for. Not enumerable.
   */
  declare readonly _sourceBytes?: BytesCopy;

  constructor(
    value: Uint8Array,
    options?: {
      ednEncoding?: 'hex' | 'base64' | 'base64url' | 'base32' | 'base32hex';
      encodingWidth?: EncodingWidth;
      ednSource?: string;
      ednCommentSyntax?: ByteCommentSyntax;
      ednParts?: readonly CborByteStringPart[];
    }
  ) {
    super();
    this.value = value;
    this.ednEncoding = options?.ednEncoding ?? 'hex';
    this.encodingWidth = options?.encodingWidth;
    this.ednSource = options?.ednSource;
    this.ednCommentSyntax = options?.ednCommentSyntax;
    this.ednParts = options?.ednParts;
    if (this.ednSource !== undefined || this.ednParts !== undefined)
      Object.defineProperty(this, '_sourceBytes', { value: copyBytes(value) });
  }

  /**
   * @internal
   * To be called if `ednSource` is for a literal that had this `indicator`.
   * Returns `false` if it is known to be for one with another indicator, as
   * this is in the result of another call, too.
   */
  _addSourceIndicator(indicator: string): boolean {
    const known = sourceIndicator.get(this);
    if (known === undefined) this._setSourceIndicator(indicator);
    return known === undefined || known === indicator;
  }

  /** @internal The same for one that is only in this result. */
  _setSourceIndicator(indicator: string | typeof ANY_INDICATOR): void {
    sourceIndicator.set(this, indicator);
  }

  /**
   * @internal
   * `ednSource`, unless the contents of `value` were changed since.
   */
  get _currentSource(): string | undefined {
    return this._hasSameLength && this._isUnchanged(this.value, 0)
      ? this.ednSource
      : undefined;
  }

  /**
   * `_currentSource` without its indicator, if it can have `suffix` instead:
   * `own'x'_2` of an extension may have other bytes than `own'x'`.
   */
  private _literalWith(
    suffix: string,
    options: ToCDNOptions | undefined
  ): string | undefined {
    const source = this._currentSource;
    if (source === undefined) return undefined;
    const isOwn = isLibraryLiteral(source);
    const sources = unreadableFor(options)?.sources;
    if (!isOwn && sources?.has(this, source) === false) return undefined;
    const indicator =
      sources?.indicatorOf(this) ??
      sourceIndicator.get(this) ??
      (isOwn ? ANY_INDICATOR : (INDICATOR_RE.exec(source)?.[0] ?? ''));
    return indicator === ANY_INDICATOR || indicator === suffix
      ? source.replace(INDICATOR_RE, '')
      : undefined;
  }

  /**
   * @internal
   * `ednParts` if there is more than one, with their bytes taken from `value`
   * as it is now, and without the source of those that were changed.
   */
  get _currentParts(): readonly CborByteStringPart[] | undefined {
    const parts = this.ednParts;
    if (parts === undefined || parts.length < 2) return undefined;
    // Where the parts begin and end is only known for the original length
    if (!this._hasSameLength) return undefined;
    let offset = 0;
    const current = parts.map((part) => {
      const start = offset;
      offset += part.bytes.length;
      const bytes = this.value.subarray(start, offset);
      return this._isUnchanged(bytes, start)
        ? { ...part, bytes }
        : { ...part, bytes, source: undefined };
    });
    return offset === this.value.length ? current : undefined;
  }

  /**
   * @internal
   * `value` can get shorter or longer, if its `ArrayBuffer` is resizable.
   */
  get _hasSameLength(): boolean {
    return this._sourceBytes?.length === this.value.length;
  }

  /** @internal Whether `bytes`, a part of `value`, are the original ones. */
  _isUnchanged(bytes: Uint8Array, offset: number): boolean {
    const copy = this._sourceBytes;
    return copy !== undefined && matchesAt(bytes, copy, offset);
  }

  /**
   * Only the "bare sqstr text with 2+ words" case — the "is this a
   * prefixed literal" question is deliberately *not* predicted here from
   * raw bytes at all (a subclass like `CborIpExt` might override `_toCDN()`
   * to render something else entirely, e.g. a preserved
   * `ip<<'192.0.2.42'>>` app-sequence spelling, that raw-byte prediction
   * knows nothing about — see `isMultiWordByteString`'s doc). That
   * question is instead answered from the *actual rendering*: for a bare
   * entry, `serializeContainer`'s own `isPrefixedLiteralText(s)` check
   * already covers it (this node's render *is* `s`, unobscured); for one
   * wrapped in a `CborTag`, `CborTag._isMultiWordText`'s
   * `isMultiWordRenderedLiteral` check covers it instead. `strict` isn't
   * needed here at all now — it's accepted purely for interface
   * consistency with the base class.
   */
  override _isMultiWordText(options: ToCDNOptions | undefined): boolean {
    return isMultiWordByteString(this.value, options?.sqstr);
  }

  override _encodeTo(writer: CborWriter, _options?: ToCBOROptions): void {
    writeHeadTo(writer, MT_BYTES, this.value.length, this.encodingWidth);
    writer.writeBytes(this.value);
  }

  /** Those between the parts are written there. */
  override _unwrittenComments(
    options: ToCDNOptions | undefined
  ): readonly CborComment[] {
    const comments = super._unwrittenComments(options);
    return comments.length === 0
      ? comments
      : commentsOutsideGaps(comments, this._currentParts);
  }

  /**
   * @internal
   * The comments that are lost when only the bytes of this are shown, as one
   * literal or one for each of the parts: any but those between the parts.
   */
  get _commentsNotInGaps(): readonly CborComment[] {
    const dangling = this.comments?.dangling;
    return dangling?.length
      ? commentsOutsideGaps(dangling, this._currentParts)
      : [];
  }

  _toCDN(
    options: ToCDNOptions | undefined,
    _depth: number,
    _path?: readonly unknown[]
  ): string {
    options = keepingCommentedParts(options, !!this.comments?.dangling?.length);
    const indentStr = resolveIndent(options);
    // Preserved concatenation is a layout feature; single-line mode joins
    // the parts into one literal instead.
    const parts =
      options?.preserveConcatenation && indentStr !== null
        ? this._currentParts
        : undefined;
    if (parts !== undefined) {
      const suffix = resolveEiSuffix(options, this.encodingWidth, () =>
        canonicalEncodingWidth(BigInt(this.value.length))
      );
      const encoding = this._encodingFor(options);
      const literals = parts.map((part) => {
        const source = options?.preserveByteString
          ? preservedSource(part.source, options, part.commentSyntax)
          : undefined;
        return source !== undefined
          ? source
          : serializeBytes(part.bytes, encoding, options?.sqstr);
      });
      const midComments = shouldEmitComments(options)
        ? danglingCommentsByGap(
            this.comments?.dangling,
            parts,
            resolveCommentStyle(options)
          )
        : undefined;
      if (options?.modernConcat && options?.appPrefix !== false) {
        return joinAppSeqParts(
          'b1',
          literals,
          suffix,
          indentStr,
          _depth,
          midComments
        );
      }
      literals[literals.length - 1] += suffix;
      return joinConcatParts(literals, indentStr, _depth, midComments);
    }
    const suffix = resolveEiSuffix(options, this.encodingWidth, () =>
      canonicalEncodingWidth(BigInt(this.value.length))
    );
    const literal = options?.preserveByteString
      ? this._literalWith(suffix, options)
      : undefined;
    const preservedWhole = preservedSource(
      literal,
      options,
      this.ednCommentSyntax
    );
    if (
      preservedWhole !== undefined &&
      // In single-line mode a spelling that spans multiple lines (e.g. a
      // byte string with an interior line comment that survived stripping,
      // or a genuine interior line break) cannot be re-emitted.
      (indentStr !== null || !/[\r\n]/.test(preservedWhole))
    )
      return preservedWhole + suffix;
    const isRefused =
      !!options?.preserveByteString &&
      literal === undefined &&
      this._currentSource !== undefined;
    const encoding = this._encodingFor(options, isRefused);
    return serializeBytes(this.value, encoding, options?.sqstr) + suffix;
  }

  /**
   * `isRefused` if this was the literal of an extension, which can't be written
   * again. One of another extension may not be readable either.
   */
  private _encodingFor(
    options: ToCDNOptions | undefined,
    isRefused = false
  ): CborByteString['ednEncoding'] {
    if (options?.appPrefix === false) return 'hex';
    if (options?.bstrEncoding) return options.bstrEncoding;
    const prefix = BASE32_PREFIXES[this.ednEncoding];
    return prefix && (isRefused || !canWritePrefix(options, prefix))
      ? 'hex'
      : this.ednEncoding;
  }

  _toJS(_options?: ToJSOptions): unknown {
    return this.value;
  }
}
