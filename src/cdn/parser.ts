/**
 * Parses CDN text into AST nodes. These are the entry points; the parser is in
 * `parsing/`:
 *
 * - `items.ts` parses all kinds of items, and `strings.ts` those that are strings.
 * - `state.ts` has the tokens, and what is known while parsing them.
 * - `comments.ts` adds the comments to the items when these are complete.
 * - `notation.ts` keeps what is needed to write an item the same way again.
 */

import type { CborItem } from '../ast/CborItem';
import type { FromCDNOptions, FromCDNSeqOptions, ParseWarning } from '../types';
import { LineIndex } from '../utils/lines';
import { CdnSyntaxError } from './errors';
import { addComments } from './parsing/comments';
import { CDNParser } from './parsing/items';
import { tokenPosition } from './parsing/positions';
import { ParserState } from './parsing/state';
import { shouldEmitComments } from './serializing/comments';
import { Tokenizer, type Token } from './tokenizer';

/**
 * Parse a CDN text string into a CborItem AST node.
 * Throws SyntaxError on invalid input.
 */
export function parseCDN(text: string, options?: FromCDNOptions): CborItem {
  const tokenizer = new Tokenizer(text, {
    offset: options?.offset,
    holdWarnings: options?.strict === false ? 'all' : undefined,
  });
  const node = new CDNParser(new ParserState(tokenizer, options ?? {})).parse();
  if (keepsComments(options))
    addComments(
      node,
      tokenizer.comments,
      text,
      new LineIndex(text),
      // With `allowTrailing`, what follows is left alone, comments included
      tokenizer.peek().type === 'EOF'
    );
  return node;
}

/**
 * Parse the items of a CDN Sequence one by one.
 *
 * With `strict: false`, problems are passed to `report` instead of thrown;
 * for one that there is no going on after (`fatal`), the sequence ends.
 */
export function* parseCDNSeq(
  text: string,
  options: FromCDNSeqOptions,
  report: (warning: ParseWarning) => void
): Generator<CborItem> {
  const tokenizer = new Tokenizer(text, {
    // RS (U+001E) is what separates the items of an RFC 7464 sequence
    skipRS: true,
    // The parser looks at what follows an item to see that it is complete.
    // If that can't be read, it isn't a problem of the item.
    holdErrors: true,
    holdWarnings: options.strict === false ? 'all' : 'first',
  });
  const state = new ParserState(tokenizer, options);
  const parser = new CDNParser(state);
  const lines = new LineIndex(text);
  const { comments } = tokenizer;
  const strict = options.strict !== false;
  const violation = (message: string, tok: Token): void => {
    const position = tokenPosition(tok);
    if (strict) throw new CdnSyntaxError(message, position);
    state.callCaller(() => report({ message, ...position }));
  };
  let start: Partial<ReturnType<typeof tokenPosition>> = { offset: 0 };
  try {
    // A comma after the last item is fine, but not one before the first
    if (tokenizer.peek().type === 'COMMA')
      violation('leading comma in CDN sequence', tokenizer.consume());
    while (tokenizer.peek().type !== 'EOF') {
      const first = tokenizer.peek();
      start = { offset: first.offset, line: first.line, column: first.col };
      const item = parser.parseNext();
      const end = tokenizer.lastEndOffset;
      // To get all the comments that belong to it, look at what follows
      let next = tokenizer.peek();
      const separated = next.type === 'EOF' || next.offset !== end;
      const comma = next.type === 'COMMA';
      if (comma) {
        tokenizer.consume();
        next = tokenizer.peek();
      }
      // Drop the comments that are done with: there can be a lot of them
      if (keepsComments(options)) {
        // Those on later lines belong to the next item, if there is one
        const isLast = next.type === 'EOF';
        const line = lines.lineAt(end);
        let own = comments.length;
        while (own > 0 && !isLast) {
          const comment = comments[own - 1]!;
          if (comment.start < end || comment.line === line) break;
          own--;
        }
        addComments(item, comments.splice(0, own), text, lines, isLast);
      } else {
        comments.splice(0);
      }
      yield item;
      if (!separated && !comma)
        violation(
          'CDN sequence items must be separated by whitespace, comma, or comment',
          next
        );
    }
    tokenizer.throwHeldError();
  } catch (error) {
    if (strict || state.isThrownByCaller(error)) throw error;
    const cause = error instanceof CdnSyntaxError ? error : undefined;
    // Without a position of its own, it is somewhere in the current item
    const { offset, line, column, endOffset } =
      cause?.offset !== undefined ? cause : start;
    report({
      message: error instanceof Error ? error.message : String(error),
      offset,
      line,
      column,
      ...(endOffset !== undefined ? { endOffset } : {}),
      fatal: true,
      ...(cause ? { cause } : {}),
    });
  }
}

function keepsComments(options: FromCDNOptions | undefined): boolean {
  return shouldEmitComments(options) || !!options?.preserveAll;
}
