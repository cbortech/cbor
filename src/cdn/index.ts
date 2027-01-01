/**
 * Public lower-level CDN tokenization and serialization API
 * (`@cbortech/cbor/cdn`).
 *
 * Exposes the same lexer the parser uses, so tooling such as syntax
 * highlighters stays in exact agreement with parsing behavior. Also exposes
 * the `preserveAppSeqSource` source-preservation primitives that the built-in
 * `dt`/`ip`/`cri` extensions use, so a third-party `CborExtension` whose
 * result has its own dedicated notation (regenerated from a resolved value,
 * the way `dt'...'`/`ip'...'`/`cri'...'` do) can support `preserveAppSeqSource`
 * too, instead of always discarding the original `` prefix`...` ``,
 * non-canonical `prefix'...'`, or raw-tag `N(...)` source spelling.
 * `renderAppLiteral()` does all of that; the functions it is made of are there
 * for notations that it doesn't fit.
 */

import { Tokenizer, type Token, type EdnComment } from './tokenizer';
import { CdnSyntaxError } from './errors';
import { readTokens, readTokensLenient } from '../utils/tokenize';

export type { Token, TokenType, EdnComment } from './tokenizer';
export { CdnSyntaxError } from './errors';

export { renderAppLiteral, type AppLiteralNotation } from './extension-literal';
export {
  decideTaggedAppSeqRendering,
  adjustRawAppSeqSource,
  adjustAppSeqIndicator,
  type AppSeqRenderDecision,
} from './serializing/appSeqSource';
export {
  resolveEiSuffix,
  canonicalEncodingWidth,
} from './serializing/indicators';

export interface TokenizeOptions {
  /**
   * Read the text as a CDN Sequence, the way `CBOR.fromCDNSeq()` does: record
   * separators (U+001E, RFC 7464) between tokens are blank space, not errors.
   */
  sequence?: boolean;
}

export interface TokenizeResult {
  /** Scanned tokens in source order, excluding the final EOF token. */
  tokens: Token[];
  /** Comments encountered while scanning, in source order. */
  comments: EdnComment[];
}

export interface TokenizeLenientResult extends TokenizeResult {
  /**
   * The scan failure, if any. When set, `tokens` ends with a synthetic
   * `ERROR` token covering the source from the last clean token to the end
   * of the input.
   */
  error?: CdnSyntaxError;
}

/**
 * Tokenize CDN text. Throws {@link CdnSyntaxError} on invalid input.
 */
export function tokenize(
  text: string,
  options?: TokenizeOptions
): TokenizeResult {
  return readTokens(new Tokenizer(text, { skipRS: options?.sequence }));
}

/**
 * Error-tolerant tokenization for editors and highlighters: never throws on
 * invalid input. Tokens before the failure are returned as scanned; the
 * remainder of the input is covered by a single synthetic `ERROR` token and
 * the failure is reported in `error`.
 */
export function tokenizeLenient(
  text: string,
  options?: TokenizeOptions
): TokenizeLenientResult {
  const tokenizer = new Tokenizer(text, { skipRS: options?.sequence });
  return readTokensLenient(tokenizer, text, CdnSyntaxError);
}
