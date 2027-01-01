/**
 * `renderAppLiteral()` for the extensions of others. It is apart from the one
 * that the library uses, as it has to know `CborTag`, which imports that.
 */

import type { CborItem } from '../ast/CborItem';
import { CborTag } from '../ast/CborTag';
import { hasReaderFor } from '../ast/without-float';
import type { ToCDNOptions } from '../types';
import { renderAppLiteral as render } from './serializing/appSeqSource';

/** The notation that an extension has for a node. */
export interface AppLiteralNotation {
  /**
   * The literal for the value that the node has now, such as `uuid'…'`, without
   * an encoding indicator. `undefined` if there is none, for example because
   * the bytes of the node were replaced with ones that aren't a UUID.
   *
   * It is only called if the original text isn't written.
   */
  literal: () => string | undefined;
  /**
   * The encoding indicator to write after the notation, or `''`. That is what
   * `resolveEiSuffix()` returns for the width of the node.
   */
  indicator: () => string;
}

/**
 * Write a node of an extension in the notation of that extension. To be called
 * in the `_toCDN()` of a class whose nodes come from an extension with
 * `preserveAppSeqSource: 'optional'`.
 *
 * This is the original text (`` prefix`…` ``, `prefix<<…>>`, `N(…)`) as far as
 * `options` ask for that with `preserveAppPrefix`, or to keep the comments in
 * it, and as long as it still says what the node contains. Other options, such
 * as `encodingIndicators`, are applied to it. Otherwise it is the `literal()`.
 *
 * Returns `undefined` if the node is to be written in the generic notation of
 * its type, which `super._toCDN()` does. This includes `appPrefix: false`.
 *
 * @example
 * class CborUuid extends CborByteString {
 *   override _toCDN(options: ToCDNOptions | undefined, depth: number): string {
 *     return (
 *       renderAppLiteral(this, options, {
 *         literal: () =>
 *           this.value.length === 16
 *             ? `uuid'${formatUuid(this.value)}'`
 *             : undefined,
 *         indicator: () =>
 *           resolveEiSuffix(options, this.encodingWidth, () =>
 *             canonicalEncodingWidth(BigInt(this.value.length))
 *           ),
 *       }) ?? super._toCDN(options, depth)
 *     );
 *   }
 * }
 */
export function renderAppLiteral(
  node: CborItem,
  options: ToCDNOptions | undefined,
  { literal, indicator }: AppLiteralNotation
): string | undefined {
  return render(
    node,
    options,
    // Only for a tag does it tell that the text was `N(…)`
    node instanceof CborTag ? node.ednSource : undefined,
    indicator,
    literal,
    hasReaderFor
  );
}
