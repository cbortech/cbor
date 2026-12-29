import type {
  CborComment,
  ToCDNOptions,
  ToJSOptions,
  ToCBOROptions,
} from '../types';
import { CborItem } from './CborItem';
import { copyBytes, matchesAt, type BytesCopy } from './source-check';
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
   * `ednSource`, unless the contents of `value` were changed since.
   */
  get _currentSource(): string | undefined {
    return this._hasSameLength && this._isUnchanged(this.value, 0)
      ? this.ednSource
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
      let encoding = options?.bstrEncoding ?? this.ednEncoding;
      if (options?.appPrefix === false && encoding !== 'hex') encoding = 'hex';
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
    const preservedWhole = options?.preserveByteString
      ? preservedSource(this._currentSource, options, this.ednCommentSyntax)
      : undefined;
    if (
      preservedWhole !== undefined &&
      // In single-line mode a spelling that spans multiple lines (e.g. a
      // byte string with an interior line comment that survived stripping,
      // or a genuine interior line break) cannot be re-emitted.
      (indentStr !== null || !/[\r\n]/.test(preservedWhole))
    ) {
      // App-string byte strings (e.g. b32'...'_1) embed the EI inside ednSource.
      // Regular byte strings (h'...', b64'...') store EI separately in encodingWidth.
      if (/_[0-3i]$/.test(preservedWhole)) {
        const mode = options?.encodingIndicators ?? 'auto';
        if (mode === 'never') return preservedWhole.replace(/_[0-3i]$/, '');
        return preservedWhole; // 'auto' or 'always': EI already present
      }
      const suffix = resolveEiSuffix(options, this.encodingWidth, () =>
        canonicalEncodingWidth(BigInt(this.value.length))
      );
      return preservedWhole + suffix;
    }
    const suffix = resolveEiSuffix(options, this.encodingWidth, () =>
      canonicalEncodingWidth(BigInt(this.value.length))
    );
    let encoding = options?.bstrEncoding ?? this.ednEncoding;
    if (options?.appPrefix === false && encoding !== 'hex') encoding = 'hex';
    return serializeBytes(this.value, encoding, options?.sqstr) + suffix;
  }

  _toJS(_options?: ToJSOptions): unknown {
    return this.value;
  }
}
