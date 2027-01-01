/** Reading all tokens of a text, for the public CDN and CDDL tokenization. */

import { positionAt } from './lines';

/** The part of a tokenizer that is needed to read all its tokens. */
interface TokenSource<T extends { type: string }, C> {
  consume(): T;
  readonly comments: C[];
  /** Offset just past the token that was consumed last. */
  readonly lastEndOffset: number;
}

/** Stands for the rest of a text that can't be split into tokens. */
interface ErrorToken {
  type: 'ERROR';
  value: string;
  raw: string;
  line: number;
  col: number;
  offset: number;
  endOffset: number;
}

/** Append all tokens of `source`, except for the final EOF, to `tokens`. */
function readInto<T extends { type: string }>(
  tokens: (T | ErrorToken)[],
  source: TokenSource<T, unknown>
): void {
  for (;;) {
    const token = source.consume();
    if (token.type === 'EOF') return;
    tokens.push(token);
  }
}

/** All tokens and comments of `source`. Throws what the tokenizer throws. */
export function readTokens<T extends { type: string }, C>(
  source: TokenSource<T, C>
): { tokens: (T | ErrorToken)[]; comments: C[] } {
  const tokens: (T | ErrorToken)[] = [];
  readInto(tokens, source);
  return { tokens, comments: source.comments };
}

/**
 * Like `readTokens()`, but a failure is returned as `error`, and an `ERROR`
 * token covers `text` from the last clean token to its end. Errors of other
 * classes than `SyntaxErrorClass` are turned into one.
 */
export function readTokensLenient<
  T extends { type: string },
  C,
  E extends Error,
>(
  source: TokenSource<T, C>,
  text: string,
  SyntaxErrorClass: new (message: string) => E
): { tokens: (T | ErrorToken)[]; comments: C[]; error?: E } {
  const tokens: (T | ErrorToken)[] = [];
  try {
    readInto(tokens, source);
    return { tokens, comments: source.comments };
  } catch (e) {
    const error =
      e instanceof SyntaxErrorClass
        ? e
        : new SyntaxErrorClass(e instanceof Error ? e.message : String(e));
    const offset = source.lastEndOffset;
    if (offset < text.length) {
      const rest = text.slice(offset);
      const { line, column: col } = positionAt(text, offset);
      tokens.push({
        type: 'ERROR',
        value: rest,
        raw: rest,
        line,
        col,
        offset,
        endOffset: text.length,
      });
    }
    return { tokens, comments: source.comments, error };
  }
}
