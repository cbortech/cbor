import type { ToCDNOptions, ToJSOptions, ToCBOROptions } from '../types';
import { CborItem, needsItemDispatch, ROOT_OCCURRENCE } from './CborItem';
import { Tag } from '../tag';
import type { AnnotatedLine, Occurrence } from './CborItem';
import { MT_TAG } from '../cbor/constants';
import {
  writeHead,
  writeHeadTo,
  type CborWriter,
  type EncodingWidth,
} from '../cbor/encode';
import { renderSingleChildWithComments } from '../cdn/serializing/containers';
import {
  resolveEiSuffix,
  canonicalEncodingWidth,
} from '../cdn/serializing/indicators';
import { isMultiWordRenderedLiteral } from '../cdn/serializing/multiWord';
import { pushAll } from '../utils/arrays';
import { bytesToSpacedHexUpper } from '../utils/hex';
import { rfc9277TagLabel } from '../cbor/tagLabels';

/** CBOR Major Type 6 — tagged data item. */
export class CborTag extends CborItem {
  readonly tag: bigint;
  readonly content: CborItem;
  encodingWidth: EncodingWidth | undefined;
  /**
   * Original CDN digit spelling of the tag number (base + digits, without
   * the encoding-indicator suffix), set by the parser when this tag came
   * from CDN text. Used by `_toCDN()` to round-trip the tag number's base
   * (`0x3e7`, decimal, …) when `preserveNumberFormat` is set.
   */
  ednSource?: string;
  /**
   * Set by `cddl`-validated decoding/parsing/conversion when the schema
   * itself implies this tag at its position (see `cddl/implicitTags.ts`),
   * so `toJS()` can leave it off the JS value — see
   * `ToJSOptions.implicitTags`.
   * @internal
   */
  _implicit = false;

  constructor(
    tag: number | bigint,
    content: CborItem,
    options?: { encodingWidth?: EncodingWidth; ednSource?: string }
  ) {
    super();
    this.tag = BigInt(tag);
    if (this.tag < 0n)
      throw new RangeError('CborTag tag number must be non-negative');
    this.content = content;
    this.encodingWidth = options?.encodingWidth;
    this.ednSource = options?.ednSource;
  }

  override get _containsCdnContainer(): boolean {
    return this.content._containsCdnContainer;
  }

  /**
   * Checked by tokenizing the actual output of `_toCDN()` — not by
   * delegating to `this.content._isMultiWordText()` (a semantic prediction
   * from the AST) — because a subclass may override `_toCDN()` to render
   * something that doesn't match generic `tagNum(content)` notation at all
   * (`CborTaggedIpExt` renders `IP<<'192.0.2.42'>>`, `CborTaggedEpochDtExt`
   * renders `DT'...'`/`DT<<...>>`, ...); a check based on `this.content`
   * would be looking at the wrong thing entirely for those. Tokenizing the
   * real output instead is exact regardless of which class produced it —
   * see `isMultiWordRenderedLiteral`, which also handles the plain,
   * generic-tag case (peeling `tagNum[_EI](...)` to see what's inside, so
   * `100(dt'...')` and `100("two words")` still work the same as before).
   *
   * That output is `rendered`, from the container that holds this entry.
   * Rendering it again here would double the work at every level of
   * `24(<<24(<<…>>)>>)`. Nor may it be kept on the node: with other options,
   * or if these are changed, it would be a different one.
   */
  override _isMultiWordText(
    _options: ToCDNOptions | undefined,
    strict: boolean,
    rendered: string
  ): boolean {
    return isMultiWordRenderedLiteral(rendered, strict);
  }

  override _encodeTo(writer: CborWriter, options?: ToCBOROptions): void {
    writeHeadTo(writer, MT_TAG, this.tag, this.encodingWidth);
    this.content._encode(writer, options);
  }

  override get _holdsComments(): boolean {
    return true;
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    const suffix = resolveEiSuffix(options, this.encodingWidth, () =>
      canonicalEncodingWidth(this.tag)
    );
    const tagStr =
      options?.preserveNumberFormat && this.ednSource !== undefined
        ? this.ednSource
        : this.tag.toString();
    // A tag wrapper adds no path segment of its own — the content shares
    // this tag's own path (see CdnItemContext.path) and gets its own
    // itemOptions resolved against it (`_resolveCdnOptions` is a no-op
    // when itemOptions isn't in play, so this is always safe to call).
    const contentOptions = this.content._resolveCdnOptions(
      options,
      path ?? [],
      { parent: this }
    );
    const wrapped = renderSingleChildWithComments(
      this.content,
      this,
      options,
      contentOptions,
      depth,
      (childDepth) => this.content._render(contentOptions, childDepth, path),
      '(',
      ')'
    );
    return `${tagStr}${suffix}${wrapped}`;
  }

  /**
   * The hex-dump comment for this tag's head: `Tag N`, followed by an
   * RFC 9277 label when there is one — `Tag 55799 (self-described CBOR)`,
   * `Tag 1668546929 (CoAP Content-Format 112)`, `Tag 1330664270 ("OPSN")`
   * for a protocol-specific tag spelling four printable ASCII characters.
   */
  hexDumpComment(): string {
    const label = rfc9277TagLabel(this.tag);
    return label ? `Tag ${this.tag} (${label})` : `Tag ${this.tag}`;
  }

  override _toHexDump(depth: number, options?: ToCDNOptions): AnnotatedLine[] {
    const lines: AnnotatedLine[] = [
      {
        depth,
        hex: bytesToSpacedHexUpper(
          writeHead(MT_TAG, this.tag, this.encodingWidth)
        ),
        comment: this.hexDumpComment(),
      },
    ];
    pushAll(lines, this.content._toHexDump(depth + 1, options));
    return lines;
  }

  _toJS(
    options?: ToJSOptions,
    path?: readonly unknown[],
    occurrence?: Occurrence
  ): unknown {
    // A tag wrapper adds no path segment — or occurrence — of its own: the
    // content shares this tag's own path (see ItemContext.path) and its own
    // cache-matching identity (see Occurrence) unchanged.
    const value = needsItemDispatch(options)
      ? this.content._toJSChild(
          options,
          path ?? [],
          occurrence ?? ROOT_OCCURRENCE,
          { parent: this }
        )
      : this.content._toJS(options);
    return this._tagJS(value, options);
  }

  /**
   * Attach this tag to the converted content `value` — unless `stripTags`,
   * or the tag is schema-implied (`_implicit`) and `implicitTags` isn't
   * `false`.
   * @internal
   */
  _tagJS(value: unknown, options?: ToJSOptions): unknown {
    if (
      options?.stripTags ||
      (this._implicit && options?.implicitTags !== false)
    )
      return value;
    // Bytes can be the `value` of the content node itself, which is not to get
    // the tag. The new object is a view of the same memory, not a copy.
    return Tag.set(
      value instanceof Uint8Array ? value.subarray() : value,
      this.tag
    );
  }
}
