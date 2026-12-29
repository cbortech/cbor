/**
 * Where in the text something is wrong.
 */

import { CdnSyntaxError } from '../errors';
import type { Token } from '../tokenizer';

/** A token's source position in the shape shared by ParseWarning and CdnSyntaxError. */
export function tokenPosition(tok: Token): {
  offset: number;
  line: number;
  column: number;
  endOffset: number;
} {
  return {
    offset: tok.offset,
    line: tok.line,
    column: tok.col,
    endOffset: tok.endOffset,
  };
}

export function syntaxErrorAt(msg: string, tok?: Token): CdnSyntaxError {
  return new CdnSyntaxError(msg, tok ? tokenPosition(tok) : undefined);
}

export function positioned(cause: Error, tok: Token): CdnSyntaxError {
  const error = syntaxErrorAt(cause.message, tok);
  error.cause = cause;
  return error;
}

/**
 * What an extension has thrown, with the position of `tok` if it is a plain
 * `SyntaxError`. Other errors may be of a class that the caller looks for.
 */
export function errorAt(error: unknown, tok: Token): unknown {
  return error instanceof SyntaxError &&
    Object.getPrototypeOf(error) === SyntaxError.prototype
    ? positioned(error, tok)
    : error;
}
