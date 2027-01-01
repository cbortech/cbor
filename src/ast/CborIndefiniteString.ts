import { AI_INDEFINITE, BREAK_CODE } from '../cbor/constants';
import type { CborWriter } from '../cbor/encode';
import {
  allComments,
  formatTrailingComments,
  hasPreservedComments,
} from '../cdn/serializing/comments';
import { serializeContainer } from '../cdn/serializing/containers';
import type {
  CborComment,
  ToCBOROptions,
  ToCDNOptions,
  ToJSOptions,
} from '../types';
import { pushAll } from '../utils/arrays';
import { byteToHexUpper } from '../utils/hex';
import type { CborByteString } from './CborByteString';
import { CborItem, needsCdnItemDispatch } from './CborItem';
import type { AnnotatedLine } from './CborItem';
import type { CborTextString } from './CborTextString';

/** What is different between byte strings and text strings. */
export interface IndefiniteStringKind {
  readonly majorType: number;
  readonly name: 'byte string' | 'text string';
  /** The extension for `ilbs<<...>>` or `ilts<<...>>` (draft-27 §3.6). */
  readonly prefix: 'ilbs' | 'ilts';
  /** The notation without chunks. */
  readonly empty: string;
}

/**
 * What indefinite-length byte strings and text strings (chunked) have in
 * common. It is not exported from the package.
 */
export abstract class CborIndefiniteString<
  Chunk extends CborByteString | CborTextString,
> extends CborItem {
  readonly indefiniteLength = true as const;
  readonly chunks: Chunk[];

  constructor(chunks: Chunk[]) {
    super();
    this.chunks = chunks;
  }

  /** @internal */
  abstract get _kind(): IndefiniteStringKind;

  /** @internal The value that all chunks have together. */
  abstract _joinChunks(): Chunk['value'];

  /** @internal The same string with a definite length. */
  abstract _toDefinite(): Chunk;

  override _encodeTo(writer: CborWriter, options?: ToCBOROptions): void {
    writer.writeByte((this._kind.majorType << 5) | AI_INDEFINITE);
    for (const chunk of this.chunks) chunk._encode(writer, options);
    writer.writeByte(BREAK_CODE);
  }

  /**
   * True when any chunk is multi-word: for a byte string, if it renders as bare
   * sqstr text. Reachable when this node is a *direct* entry of another
   * container (`[(_ "two words")]`) — though even then, its own `_toCDN()`
   * already self-disqualifies internally in that case (a multi-word chunk
   * forces a multi-line self-render), which the ordinary "entry's own rendering
   * has a line break" check would catch regardless of what this method answers,
   * so this mostly exists for robustness/consistency with
   * `CborTextString`/`CborByteString` rather than because some case is
   * otherwise unreachable.
   *
   * `CborAppSeqResult`, which wraps this node for results like `ilbs<<...>>`,
   * does *not* delegate to this method — it tokenizes its own rendered output
   * directly instead (`isMultiWordRenderedLiteral`), which is exactly why
   * `ilbs<<h'00'>>` stays an ordinary leaf (checked under the loose rule,
   * matching `<<...>>`) while `[h'00']`/`(_ h'00')` still always disqualify.
   */
  override _isMultiWordText(options: ToCDNOptions | undefined): boolean {
    return this.chunks.some((c) => c._isMultiWordText(options));
  }

  /** Without the brackets, the chunks are written as one. */
  override _unwrittenComments(
    options: ToCDNOptions | undefined
  ): readonly CborComment[] {
    return options?.encodingIndicators === 'never'
      ? [
          ...this.chunks.flatMap(allComments),
          ...(this.comments?.dangling ?? []),
        ]
      : [];
  }

  /** Whether to write `ilbs<<...>>` or `ilts<<...>>` instead of `(_ ...)`. */
  private _usesPrefix(options: ToCDNOptions | undefined): boolean {
    return !!options?.modernStreamSyntax && options.appPrefix !== false;
  }

  /**
   * @internal
   * Whether this is written as something that can follow `... +`, which
   * `(_ ...)` can't.
   */
  _isChainPart(options: ToCDNOptions | undefined): boolean {
    return (
      options?.encodingIndicators === 'never' ||
      this.chunks.length === 0 ||
      this._usesPrefix(options)
    );
  }

  _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    if ((options?.encodingIndicators ?? 'auto') === 'never')
      return this._toDefinite()._toCDN(options, depth);
    const { prefix, empty } = this._kind;
    // `ilbs<<...>>` or `ilts<<...>>` replaces the legacy `(_ ...)` marker
    // notation; falls back to it when `appPrefix` disables app-string
    // notation entirely.
    const usePrefix = this._usesPrefix(options);
    if (!usePrefix && this.chunks.length === 0) return empty;
    const basePath = path ?? [];
    const dispatch = needsCdnItemDispatch(options);
    const childOptions = (i: number): ToCDNOptions | undefined => {
      const own = dispatch
        ? this.chunks[i]._resolveCdnOptions(options, [...basePath, i], {
            parent: this,
          })
        : options;
      // `(_ ...)` can't contain `t1<<...>>` or `b1<<...>>`
      return own?.modernConcat && !usePrefix
        ? { ...own, modernConcat: false }
        : own;
    };
    return serializeContainer({
      node: this,
      options,
      depth,
      openChar: usePrefix ? `${prefix}<<` : '(',
      closeChar: usePrefix ? '>>' : ')',
      count: this.chunks.length,
      indefiniteLength: true,
      indefiniteMarker: !usePrefix,
      encodingWidth: undefined,
      hasEntryComments: (i) => hasPreservedComments(this.chunks[i]),
      renderEntry: (i) =>
        this.chunks[i]._render(
          childOptions(i),
          depth + 1,
          dispatch ? [...basePath, i] : undefined
        ),
      // Unlike CborEmbeddedCBOR (`<<...>>`), the legacy `(_ ...)` group
      // follows the same strict rule as CborArray/CborMap, gated behind
      // inlineLeafContainers: entryIsLeaf is trivially always true (chunks
      // can never be containers), but its presence is what signals "strict"
      // to serializeContainer's probe — so a chunk that renders as a
      // prefixed literal (`h'...'`) always disqualifies inlining here, same
      // as it would in `[h'...']`. `ilbs<<...>>` is itself an
      // app-sequence form, so it always collapses like
      // CborEmbeddedCBOR instead (loose rule, entryIsLeaf omitted).
      entryIsLeaf: usePrefix ? undefined : () => true,
      alwaysInlineLeaf: usePrefix,
      entryIsMultiWordText: (i) =>
        this.chunks[i]._isMultiWordText(childOptions(i)),
      entryLeadingNode: (i) => this.chunks[i],
      entryTrailing: (i, unwritten, options, indent) =>
        formatTrailingComments(this.chunks[i], unwritten, options, indent),
      entryOptions: dispatch ? childOptions : undefined,
    });
  }

  override _toHexDump(depth: number, options?: ToCDNOptions): AnnotatedLine[] {
    const { majorType, name } = this._kind;
    const lines: AnnotatedLine[] = [
      {
        depth,
        hex: byteToHexUpper((majorType << 5) | AI_INDEFINITE),
        comment: `Start indefinite-length ${name}`,
      },
    ];
    for (const chunk of this.chunks)
      pushAll(lines, chunk._toHexDump(depth + 1, options));
    lines.push({ depth, hex: byteToHexUpper(BREAK_CODE), comment: '"break"' });
    return lines;
  }

  _toJS(_options?: ToJSOptions): unknown {
    return this._joinChunks();
  }
}
