/**
 * §5.1 of draft-ietf-cbor-edn-literals-27 — Stand-in for unknown app-extensions.
 *
 * When the CDN parser encounters an unrecognised app-extension
 * identifier (the default `unresolvedExtension: 'cpa999'` behaviour), it wraps
 * the literal in a CPA999 tag instead of throwing a SyntaxError.
 *
 * Structure:
 *   CPA999([<prefix>, [<content-items...>]])
 *
 * Examples:
 *   cri'https://example.com'   → CPA999(["cri", ["https://example.com"]])
 *   hash<<"data", -44>>        → CPA999(["hash", ["data", -44]])
 *
 * toCDN() reconstructs the original app-string / app-sequence notation:
 *   CPA999(["cri", ["https://example.com"]]) → cri'https://example.com'
 *   CPA999(["hash", ["data", -44]])           → hash<<"data", -44>>
 *
 * Note: CPA999 is a provisional tag number (CPA = Code Point Allocation).
 * It will be replaced by an IANA-assigned tag number upon RFC publication.
 */

import type { ToCDNOptions } from '../types';
import { CborTag } from './CborTag';
import { CborArray } from './CborArray';
import { CborTextString } from './CborTextString';
import { CborAppSeqResult } from './CborAppSeqResult';
import { CborEllipsis } from './CborEllipsis';
import type { CborItem } from './CborItem';
import { HiddenValue } from './source-check';
import { unreadableFor } from './without-float';
import {
  formatTrailingComments,
  hasPreservedComments,
  showsComments,
  type RenderedCdn,
} from '../cdn/serializing/comments';
import { serializeContainer } from '../cdn/serializing/containers';
import { escapeAppString } from '../cdn/serializing/literals';

/** Provisional tag number for the Unresolved App-Extension stand-in. */
export const CPA999_TAG = 999n;

/** Whether `_writeAsTag()` was called. */
const isWrittenAsTag = new HiddenValue<true>();

/**
 * Stand-in for an unrecognised EDN app-extension literal.
 *
 * Structure:
 *   App-string:  CPA999([prefix, text])
 *   App-sequence: CPA999([prefix, [items...]])
 */
export class CborUnresolvedAppExt extends CborTag {
  constructor(prefix: string, items: CborItem[]) {
    // App-string: single text item → tag(999, [prefix, text])
    // App-sequence: otherwise → tag(999, [prefix, [items...]])
    const content =
      items.length === 1 && items[0] instanceof CborTextString
        ? items[0]
        : new CborArray(items);
    super(CPA999_TAG, new CborArray([new CborTextString(prefix), content]));
  }

  /**
   * @internal
   * To be called if there is an extension for the literal that may read it as
   * something else without the encoding indicators that were ignored.
   */
  _writeAsTag(): void {
    isWrittenAsTag.set(this, true);
  }

  /** @internal */
  get _prefix(): string {
    return ((this.content as CborArray).items[0] as CborTextString).value;
  }

  /** App-string form (`prefix'text'`), as opposed to an app-sequence. */
  private get _isAppString(): boolean {
    return (this.content as CborArray).items[1] instanceof CborTextString;
  }

  /**
   * An app-string (`e'alg'`) renders as a plain literal, not the
   * `[prefix, text]` array it wraps, so it's a leaf for
   * `inlineLeafContainers` — word-counted like a text string instead (via
   * `CborTag._isMultiWordText`'s tokenizing of the rendered output).
   */
  override get _containsCdnContainer(): boolean {
    return this._isAppString && !isWrittenAsTag.get(this)
      ? false
      : super._containsCdnContainer;
  }

  override _toCDN(options: ToCDNOptions | undefined, depth: number): string {
    const prefix = this._prefix;
    if (
      options?.appPrefix === false ||
      isWrittenAsTag.get(this) ||
      unreadableFor(options)?.canReadUnresolved(prefix) === false
    )
      return super._toCDN(options, depth);

    const arr = this.content as CborArray;
    const contentItem = arr.items[1];

    const items =
      contentItem instanceof CborTextString
        ? [contentItem]
        : (contentItem as CborArray).items;

    // A single text string has to stay one: `zz<<t1<<"a", "b">>>>` contains an
    // array with it instead.
    const itemOptions =
      contentItem instanceof CborTextString && options?.modernConcat
        ? { ...options, modernConcat: false }
        : options;

    // As in `renderSingleChildWithComments`, each item is rendered only once,
    // so the depth is needed first. It depends on the items that may leave
    // comments, whose text in turn doesn't depend on it if they don't.
    const visible = showsComments(options);
    let hasComments =
      visible &&
      (!!this.comments?.dangling?.length ||
        items.some(
          (item) =>
            hasPreservedComments(item) ||
            item._unwrittenComments(itemOptions).length > 0
        ));
    const rendered: RenderedCdn[] = [];
    const render = (i: number, itemDepth: number): void => {
      rendered[i] = items[i]!._render(itemOptions, itemDepth);
      if (visible && rendered[i]!.unwritten.length > 0) hasComments = true;
    };
    if (visible)
      items.forEach((item, i) => {
        if (item._mayLeaveComments(itemOptions)) render(i, depth + 1);
      });
    const otherDepth = hasComments ? depth + 1 : depth;
    items.forEach((_item, i) => {
      if (rendered[i] === undefined) render(i, otherDepth);
    });

    // Conversely, an array must not become just the text string in it, if its
    // only item is written as one: the result of an extension without the
    // notation of that, or `(_ "a", "b")` without encoding indicators.
    if (
      contentItem instanceof CborArray &&
      items.length === 1 &&
      isTextStringLiteral(items[0]!, rendered[0]!.text)
    )
      return super._toCDN(options, depth);

    if (hasComments) {
      // The comments are between `<<` and `>>`, also for a single text string
      return serializeContainer({
        node: { comments: { dangling: this.comments?.dangling } },
        // An app-sequence has no length of its own to indicate
        options: { ...options, encodingIndicators: 'never' },
        depth,
        openChar: `${prefix}<<`,
        closeChar: '>>',
        count: items.length,
        indefiniteLength: false,
        encodingWidth: undefined,
        hasEntryComments: (i) => hasPreservedComments(items[i]!),
        renderEntry: (i) => rendered[i]!,
        entryLeadingNode: (i) => items[i]!,
        entryTrailing: (i, unwritten, _options, indent) =>
          formatTrailingComments(items[i]!, unwritten, options, indent),
      });
    }

    // Text string → reconstruct app-string form: prefix'content', which has no
    // place for the encoding indicator of the string
    if (
      contentItem instanceof CborTextString &&
      (contentItem.encodingWidth === undefined ||
        options?.encodingIndicators === 'never')
    ) {
      return `${prefix}${escapeAppString(contentItem.value)}`;
    }

    // Array → reconstruct app-sequence form: prefix<<item, item, ...>>
    return `${prefix}<<${rendered.map((item) => item.text).join(', ')}>>`;
  }
}

/** Whether `text`, which `item` is written as, is that of a text string. */
function isTextStringLiteral(item: CborItem, text: string): boolean {
  while (item instanceof CborAppSeqResult) item = item.inner;
  return (
    /^["`]/.test(text) &&
    text !== '""_' && // of indefinite length
    !(item instanceof CborEllipsis) // `"a" + ...`
  );
}
