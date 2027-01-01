/**
 * Parsing strings, with all that is joined to them by `+`.
 */

import { CborByteString } from '../../ast/CborByteString';
import { CborEllipsis } from '../../ast/CborEllipsis';
import type { CborItem } from '../../ast/CborItem';
import { CborTextString } from '../../ast/CborTextString';
import { base64ToBytes } from '../../utils/base64';
import { concatBytes } from '../../utils/bytes';
import { hexToBytes } from '../../utils/hex';
import { textEncoder, utf8Lenient, utf8Strict } from '../../utils/utf8';
import { CdnSyntaxError } from '../errors';
import { pushAll } from '../../utils/arrays';
import type { ByteCommentSyntax } from '../../utils/comments';
import type { SqstrToken, Token } from '../tokenizer';
import { ParserState } from './state';

/**
 * One atom of a byte-string `+`/ellipsis chain: either a byte fragment or an
 * ellipsis marker, tagged with whether a genuine `+` from the source
 * precedes it (`real`) as opposed to sitting inside a single `h'xx...yy'`
 * literal's own `...` notation. An ellipsis atom also tracks whether it came
 * from such a literal at all (`fromByteLiteral`), regardless of its own
 * position within it (leading, trailing, or in the middle) — as opposed to a
 * bare standalone `...` token — and, when it did, that literal's own raw
 * source text (`literalSource`, e.g. `h'AB...CD'` verbatim, case/whitespace/
 * comments and all) for `preserveByteString` to round-trip. See
 * `consumeByteEllipsisChain()`.
 */
type ByteEllipsisAtom =
  | {
      bytes: Uint8Array;
      source?: string;
      commentSyntax?: ByteCommentSyntax;
      real: boolean;
      /**
       * Source span this atom occupies — its own literal token's span for a
       * direct `+`-joined fragment, or the enclosing `h'xx...yy'` token's
       * whole span for an internal segment split out of it (see
       * `elidedHexAtoms`: no comment can ever sit between two of that
       * token's own internal segments, so sharing the outer span is safe and
       * still lets an *outer* boundary comment resolve correctly against the
       * group as a whole). Lets `buildFromByteAtoms` stamp `start`/`end` on
       * the `CborByteString`/`CborEllipsis` nodes it builds, so the generic
       * `attachComments` pass (and `CborByteString._toCDN`'s /
       * `CborEllipsis._renderPreservedBytesElision`'s own dangling-comment
       * lookups) can place a comment between two `+`-joined parts instead of
       * dropping it.
       */
      start?: number;
      end?: number;
    }
  | {
      ellipsis: true;
      real: boolean;
      fromByteLiteral: boolean;
      literalSource?: string;
      /** See the byte-atom variant's `start`/`end` doc above. */
      start?: number;
      end?: number;
    };

export function parseString(state: ParserState): CborItem {
  const tok = state.t.consume(); // STRING

  // Fast path: no concatenation
  if (state.t.peek().type !== 'PLUS') {
    const ew = state.consumeEncodingIndicator(() =>
      BigInt(textEncoder.encode(tok.value).length)
    );
    if (tok.type === 'RAWSTRING')
      return new CborTextString(tok.value, {
        ednSource: tok.raw,
        ...(ew !== undefined ? { encodingWidth: ew } : {}),
      });
    return new CborTextString(tok.value, {
      quotedEdnSource: tok.raw,
      ...(ew !== undefined ? { encodingWidth: ew } : {}),
    });
  }

  // Concatenation chain — may include ellipsis, producing CborEllipsis
  let hasEllipsis = false;
  const parts: Array<
    | {
        text: string;
        source?: string;
        isByteString?: boolean;
        start: number;
        end: number;
      }
    | { ellipsis: true; start: number; end: number }
  > = [
    tok.type === 'RAWSTRING'
      ? {
          text: tok.value,
          source: tok.raw,
          start: tok.offset,
          end: tok.endOffset,
        }
      : { text: tok.value, start: tok.offset, end: tok.endOffset },
  ];

  while (state.t.peek().type === 'PLUS') {
    state.t.consume(); // +
    const next = state.t.peek();
    if (next.type === 'ELLIPSIS') {
      state.t.consume();
      parts.push({ ellipsis: true, start: next.offset, end: next.endOffset });
      hasEllipsis = true;
    } else if (next.type === 'TSTR' || next.type === 'RAWSTRING') {
      state.t.consume();
      parts.push(
        next.type === 'RAWSTRING'
          ? {
              text: next.value,
              source: next.raw,
              start: next.offset,
              end: next.endOffset,
            }
          : { text: next.value, start: next.offset, end: next.endOffset }
      );
    } else if (isBytesToken(next.type)) {
      state.t.consume();
      parts.push({
        text: decodeUtf8(state, decodeBytesToken(state, next), next),
        // draft-25 §5.1: this part is a byte-string literal decoded to text, not a
        // double-quoted literal — appSeqSourceFeatures must attribute it
        // to `byteString`, not the unpreservable `textString`, since both
        // leave `source` undefined here.
        isByteString: true,
        start: next.offset,
        end: next.endOffset,
      });
    } else {
      state.fail(
        `expected string or byte string after +, got ${JSON.stringify(next.value)}`,
        next
      );
    }
  }

  if (!hasEllipsis) {
    // No ellipsis — join all text fragments into a single CborTextString,
    // keeping the part boundaries for `preserveConcatenation`.
    const texts = parts.map((p) => ('text' in p ? p.text : ''));
    const sources = parts.map((p) => ('text' in p ? p.source : undefined));
    const isByteStringFlags = parts.map((p) =>
      'text' in p ? (p.isByteString ?? false) : false
    );
    const spans = parts.map((p) => ({ start: p.start, end: p.end }));
    const joined = texts.join('');
    const ew = state.consumeEncodingIndicator(() =>
      BigInt(textEncoder.encode(joined).length)
    );
    return new CborTextString(joined, {
      ednParts: texts,
      ednPartSpans: spans,
      ...(sources.some((s) => s !== undefined)
        ? { ednPartSources: sources }
        : {}),
      ...(isByteStringFlags.some((b) => b)
        ? { ednPartIsByteString: isByteStringFlags }
        : {}),
      ...(ew !== undefined ? { encodingWidth: ew } : {}),
    });
  }

  // Build 888([...]) with consolidated adjacent text fragments, retaining
  // the original boundaries and raw source spellings within each fragment.
  const items: CborItem[] = [];
  const currentParts: Array<{
    text: string;
    source?: string;
    isByteString?: boolean;
    start: number;
    end: number;
  }> = [];
  const flushCurrentParts = () => {
    const texts = currentParts.map((part) => part.text);
    const currentText = texts.join('');
    if (currentText !== '') {
      const sources = currentParts.map((part) => part.source);
      const isByteStringFlags = currentParts.map(
        (part) => part.isByteString ?? false
      );
      const spans = currentParts.map((part) => ({
        start: part.start,
        end: part.end,
      }));
      const node = new CborTextString(currentText, {
        ednParts: texts,
        ednPartSpans: spans,
        ...(sources.some((source) => source !== undefined)
          ? { ednPartSources: sources }
          : {}),
        ...(isByteStringFlags.some((b) => b)
          ? { ednPartIsByteString: isByteStringFlags }
          : {}),
      });
      // Stamp the generic start/end span so `attachComments` (run once,
      // after the whole tree is built) can attach a comment between this
      // item and its neighbour in `items` as `leading`/`trailing`, exactly
      // like any other array entry — see
      // `CborEllipsis._toCDN`'s text-elision rendering.
      node.start = currentParts[0]!.start;
      node.end = currentParts[currentParts.length - 1]!.end;
      items.push(node);
    }
    currentParts.length = 0;
  };
  for (const part of parts) {
    if ('ellipsis' in part) {
      flushCurrentParts();
      const ellipsisNode = new CborEllipsis();
      ellipsisNode.start = part.start;
      ellipsisNode.end = part.end;
      items.push(ellipsisNode);
    } else {
      currentParts.push(part);
    }
  }
  flushCurrentParts();

  return new CborEllipsis(items);
}

export function isBytesToken(type: string): boolean {
  return type === 'BYTES_HEX' || type === 'SQSTR' || type === 'BYTES_B64';
}

/** Whether this token is a string literal, also one with a `...` in it. */
export function isStringLiteralToken(type: string): boolean {
  return (
    type === 'TSTR' ||
    type === 'RAWSTRING' ||
    type === 'BYTES_HEX_ELIDED' ||
    isBytesToken(type)
  );
}

/**
 * Whether this token starts a `string1` of draft-25 §5.1, which is all that can
 * be joined to a `...` by `+`. That includes any `prefix'...'` and
 * `prefix<<...>>`, whatever they stand for, and `<<...>>`, but not `(_ ...)`.
 */
export function isString1Token(type: string): boolean {
  return (
    isStringLiteralToken(type) ||
    type === 'APP_STRING' ||
    type === 'APP_SEQUENCE' ||
    type === 'LT_LT' ||
    type === 'EMPTY_INDEF_BYTES' ||
    type === 'EMPTY_INDEF_TEXT'
  );
}

/**
 * Decode a hex payload, converting the codec's plain SyntaxError (e.g. odd
 * length) into a CdnSyntaxError carrying the token's position.
 */
function decodeHex(state: ParserState, hex: string, tok: Token): Uint8Array {
  try {
    return hexToBytes(hex);
  } catch (e) {
    if (e instanceof CdnSyntaxError || !(e instanceof SyntaxError)) throw e;
    state.fail(e.message, tok);
  }
}

export function decodeBytesToken(state: ParserState, tok: Token): Uint8Array {
  const onRecoverableError = (msg: string) => state.warnOrFail(msg, tok);
  switch (tok.type) {
    case 'SQSTR': {
      // The tokenizer attaches the UTF-8 payload it already encoded;
      // decoding the hex `value` again would just rebuild the same bytes.
      const bytes = (tok as SqstrToken)._sqstrBytes;
      if (bytes !== undefined) return bytes;
      return decodeHex(state, tok.value, tok);
    }
    case 'BYTES_HEX':
      return decodeHex(state, tok.value, tok);
    case 'BYTES_B64':
      try {
        return base64ToBytes(tok.value, onRecoverableError);
      } catch (e) {
        if (state.isThrownByCaller(e)) throw e;
        if (e instanceof CdnSyntaxError || !(e instanceof SyntaxError)) throw e;
        state.fail(e.message, tok);
      }
    default:
      state.fail(`expected byte string token`, tok);
  }
}

function decodeUtf8(state: ParserState, bytes: Uint8Array, tok: Token): string {
  if (state.options.allowInvalidUtf8) return utf8Lenient.decode(bytes);
  try {
    return utf8Strict.decode(bytes);
  } catch {
    const msg = 'byte string in text concatenation is not valid UTF-8';
    state.warnOrFail(msg, tok);
    return utf8Lenient.decode(bytes);
  }
}

function tokenTypeToCdnEncoding(type: string): 'hex' | 'base64' {
  return type === 'BYTES_B64' ? 'base64' : 'hex';
}

/**
 * Comment syntax (if any) for a *core* byte-string token type (never an
 * app-string extension's — those are resolved by extension identity, not
 * token type, since `isBytesToken` excludes `APP_STRING` and extension
 * prefixes can never take part in `+`/ellipsis concatenation). `BYTES_HEX`
 * (and its elided form) uses the full syntax; `BYTES_B64` only `#`; `SQSTR`
 * none at all.
 */
function tokenTypeToCommentSyntax(type: string): ByteCommentSyntax | undefined {
  if (type === 'BYTES_HEX') return 'full';
  if (type === 'BYTES_B64') return 'hash-only';
  return undefined;
}

export function parseBytesConcat(
  state: ParserState,
  first: Uint8Array,
  firstType: string,
  firstSource: string,
  firstStart: number,
  firstEnd: number
): CborByteString | CborEllipsis {
  if (state.t.peek().type !== 'PLUS') {
    const ew = state.consumeEncodingIndicator(() => BigInt(first.length));
    const ednEncoding = tokenTypeToCdnEncoding(firstType);
    return new CborByteString(first, {
      ednEncoding,
      ednSource: firstSource,
      ednCommentSyntax: tokenTypeToCommentSyntax(firstType),
      ...(ew !== undefined ? { encodingWidth: ew } : {}),
    });
  }
  const initial: ByteEllipsisAtom[] = [
    {
      bytes: first,
      source: firstSource,
      commentSyntax: tokenTypeToCommentSyntax(firstType),
      real: false,
      start: firstStart,
      end: firstEnd,
    },
  ];
  const atoms = consumeByteEllipsisChain(state, initial);
  return buildFromByteAtoms(state, atoms, tokenTypeToCdnEncoding(firstType));
}

/**
 * Parse a BYTES_HEX_ELIDED token (h'xx...yy') and any trailing + concatenation
 * into a CborEllipsis([h'xx', 888(null), h'yy', ...]).
 */
export function parseHexElidedConcat(
  state: ParserState,
  firstTok: Token
): CborEllipsis {
  const atoms = consumeByteEllipsisChain(
    state,
    elidedHexAtoms(state, firstTok.value, firstTok)
  );
  // Always has at least one ellipsis atom — it came from an elided token.
  return buildFromByteAtoms(state, atoms, 'hex') as CborEllipsis;
}

/**
 * Consume a `+`-chain of byte-string / `...` / `h'xx...yy'` tokens
 * following an already-parsed first fragment, returning the flattened,
 * source-ordered atom list (`initial` plus everything the chain adds).
 *
 * Each atom carries `real`: whether a genuine `+` from the source
 * precedes it — as opposed to an ellipsis or byte segment that sits
 * *inside* a single `h'xx...yy'` literal's own notation. Two literal
 * tokens can only end up adjacent with no ellipsis between them by
 * sitting across a `+` (a single elided-hex token's internal segments are
 * always ellipsis-separated from each other), so every atom appended here
 * — the first one from each new token, and every atom of a plain
 * (non-elided) byte token — is real; only an elided token's *internal*
 * segments (beyond its first) are not.
 */
function consumeByteEllipsisChain(
  state: ParserState,
  initial: ByteEllipsisAtom[]
): ByteEllipsisAtom[] {
  const atoms = initial;
  while (state.t.peek().type === 'PLUS') {
    state.t.consume(); // +
    const next = state.t.peek();
    if (next.type === 'ELLIPSIS') {
      state.t.consume();
      atoms.push({
        ellipsis: true,
        real: true,
        fromByteLiteral: false,
        start: next.offset,
        end: next.endOffset,
      });
    } else if (next.type === 'BYTES_HEX_ELIDED') {
      state.t.consume();
      const sub = elidedHexAtoms(state, next.value, next);
      if (sub.length > 0) sub[0]!.real = true;
      pushAll(atoms, sub);
    } else if (isBytesToken(next.type)) {
      state.t.consume();
      atoms.push({
        bytes: decodeBytesToken(state, next),
        source: next.raw,
        commentSyntax: tokenTypeToCommentSyntax(next.type),
        real: true,
        start: next.offset,
        end: next.endOffset,
      });
    } else if (next.type === 'TSTR' || next.type === 'RAWSTRING') {
      // draft-25 §5.1: when a byte string leads, the right-hand side must also be a
      // byte string.  Text strings are only allowed on the right of a
      // text-leading concatenation.  In non-strict mode we UTF-8 encode
      // the text and continue; in strict mode this is a hard error.
      state.t.consume();
      const mixMsg =
        'text string in a byte-string concatenation is not allowed; ' +
        "use a byte string literal (h'...', b64'...', or '...') instead";
      state.warnOrFail(mixMsg, next);
      atoms.push({
        bytes: textEncoder.encode(next.value),
        real: true,
        start: next.offset,
        end: next.endOffset,
      });
    } else {
      state.fail(
        `expected byte string after +, got ${JSON.stringify(next.value)}`,
        next
      );
    }
  }
  return atoms;
}

/** Flatten a single BYTES_HEX_ELIDED token's own `h'xx...yy...zz'` content
 *  into atoms, all marked non-`real`: none of its internal segments sit
 *  across an actual `+`. Every ellipsis atom is `fromByteLiteral: true` —
 *  it came from this literal's own notation, regardless of where within
 *  it (leading, trailing, or in the middle). The caller fixes up the very
 *  first atom's `real` flag if this token itself followed a `+`. */
function elidedHexAtoms(
  state: ParserState,
  hexWithEllipsis: string,
  tok: Token
): ByteEllipsisAtom[] {
  const segments = hexWithEllipsis.split('...');
  const atoms: ByteEllipsisAtom[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (i > 0)
      atoms.push({
        ellipsis: true,
        real: false,
        fromByteLiteral: true,
        literalSource: tok.raw,
        start: tok.offset,
        end: tok.endOffset,
      });
    if (segments[i].length > 0) {
      atoms.push({
        bytes: decodeHex(state, segments[i], tok),
        commentSyntax: 'full',
        real: false,
        start: tok.offset,
        end: tok.endOffset,
      });
    }
  }
  return atoms;
}

/**
 * Build the final `CborByteString` (no ellipsis anywhere) or `CborEllipsis`
 * from a flattened atom list, consolidating adjacent byte atoms with no
 * ellipsis between them into one `CborByteString` — retaining `ednParts`
 * for a fragment that merged multiple `real` (`+`-joined) atoms — and
 * building a `realBoundary` array parallel to the resulting `CborEllipsis`
 * items, so `preserveConcatenation` can tell real `+` boundaries apart
 * from a `h'xx...yy'` literal's own internal notation regardless of where
 * the `...` falls within it.
 */
function buildFromByteAtoms(
  state: ParserState,
  atoms: ByteEllipsisAtom[],
  ednEncoding: 'hex' | 'base64'
): CborByteString | CborEllipsis {
  const hasEllipsis = atoms.some((a) => 'ellipsis' in a);
  if (!hasEllipsis) {
    const byteParts = atoms as Array<{
      bytes: Uint8Array;
      source?: string;
      commentSyntax?: ByteCommentSyntax;
      start?: number;
      end?: number;
    }>;
    const concat = concatBytes(byteParts, (p) => p.bytes);
    const ew = state.consumeEncodingIndicator(() => BigInt(concat.length));
    return new CborByteString(concat, {
      ednEncoding,
      ednParts: byteParts,
      ...(ew !== undefined ? { encodingWidth: ew } : {}),
    });
  }

  const items: CborItem[] = [];
  const realBoundary: boolean[] = [];
  const pending: Array<{
    bytes: Uint8Array;
    source?: string;
    commentSyntax?: ByteCommentSyntax;
    real: boolean;
    start?: number;
    end?: number;
  }> = [];
  const flushPending = () => {
    if (pending.length > 0) {
      const node = new CborByteString(
        concatBytes(pending, (p) => p.bytes),
        {
          // A single fragment (no merge across a real `+`) still needs its
          // own source spelling preserved — e.g. the sole byte atom
          // adjacent to an ellipsis in `h'41' + ...` — so
          // `preserveByteString` has something to round-trip.
          ...(pending.length > 1
            ? {
                ednParts: pending.map(
                  ({ bytes, source, commentSyntax, start, end }) => ({
                    bytes,
                    source,
                    commentSyntax,
                    start,
                    end,
                  })
                ),
              }
            : {
                ednSource: pending[0]!.source,
                ednCommentSyntax: pending[0]!.commentSyntax,
              }),
        }
      );
      // Stamp the generic start/end span so `attachComments` (run once,
      // after the whole tree is built) can attach a comment between this
      // item and its neighbour in `items` as `leading`/`trailing`, exactly
      // like any other array entry — see `CborEllipsis._renderPreservedBytesElision`.
      node.start = pending[0]!.start;
      node.end = pending[pending.length - 1]!.end;
      items.push(node);
      realBoundary.push(pending[0]!.real);
      pending.length = 0;
    }
  };
  for (const atom of atoms) {
    if ('ellipsis' in atom) {
      flushPending();
      const ellipsisNode = new CborEllipsis(
        atom.fromByteLiteral,
        atom.literalSource
      );
      ellipsisNode.start = atom.start;
      ellipsisNode.end = atom.end;
      items.push(ellipsisNode);
      realBoundary.push(atom.real);
    } else {
      pending.push(atom);
    }
  }
  flushPending();

  return new CborEllipsis(items, realBoundary);
}
