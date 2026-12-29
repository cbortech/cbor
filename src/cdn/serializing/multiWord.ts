/**
 * Whether something has two or more words, which keeps it from sharing a line with
 * others for `inlineLeafContainers`.
 */

import { base64ToBytes } from '../../utils/base64';
import { hexToBytes } from '../../utils/hex';
import { utf8Lenient } from '../../utils/utf8';
import { Tokenizer, type SqstrToken, type Token } from '../tokenizer';
import { sqstrTextOrNull } from './literals';

/**
 * True when `bytes` would render as a bare sqstr literal (`'...'`) under
 * `sqstr` *and* its decoded text has two or more words — same rule as a
 * plain text string's own word count. Otherwise (it would render as a
 * prefixed literal like `h'...'`/`b64'...'`, or as something else entirely
 * via a subclass overriding `_toCDN()`) this returns `false`: a prefixed
 * literal has no natural word boundary to predict from raw bytes alone,
 * and — unlike this function, which never renders anything — the actual
 * "does the real output look like a disqualifying prefixed literal, tag
 * wrapping, or app-sequence spelling" question is answered generically
 * from the *rendered* text instead, by `isPrefixedLiteralText` (for a bare
 * entry) or `isMultiWordRenderedLiteral` (for a `CborTag`, which needs to
 * see through its own digits/parens onto whatever they wrap).
 */
export function isMultiWordByteString(
  bytes: Uint8Array,
  sqstr?: 'printable-string' | 'string' | 'none'
): boolean {
  const text = sqstrTextOrNull(bytes, sqstr);
  return text !== null && isMultiWordText(text);
}

/** An identifier immediately followed by `'` or a backtick — see `isPrefixedLiteralText`. */
const PREFIXED_LITERAL_RE = /^[A-Za-z][A-Za-z0-9-]*['`]/;

/**
 * True when `rendered` — a single entry's own CDN rendering — starts with
 * a prefixed literal that disqualifies under the strict
 * `inlineLeafContainers` rule (`CborArray`/`CborMap`, and the
 * indefinite-length string groups): a byte-string literal (`h'...'`,
 * `b64'...'`), which has no natural word boundary to check (like a byte
 * string's own prefixed-literal case in `isMultiWordByteString`), or an
 * app-string extension literal (`ip'...'`, `dt'...'`, `e'...'`, or any
 * other, built-in or user-defined) whose own content has two or more
 * words — the latter is word-counted like a text string, so `e'alg'`
 * stays a leaf while `dt'1969-07-21T02:56:16Z'` doesn't. The loose rule
 * (only `CborEmbeddedCBOR`/`<<...>>`) treats either as an ordinary leaf
 * instead, never calling this.
 *
 * This is a generic, rendering-based catch-all — unlike `isMultiWordByteString`,
 * it doesn't need per-extension-class support, so it also covers any
 * app-string extension (registered under `CborExtension.appStringPrefixes`)
 * without that extension's own `CborItem` subclass needing to know about
 * `inlineLeafContainers` at all. It only sees a *bare* prefixed literal
 * (nothing else in `rendered`); `CborTag` uses `isMultiWordRenderedLiteral`
 * instead to see through its own tag digits/parens onto whatever they wrap.
 */
export function isPrefixedLiteralText(rendered: string): boolean {
  if (!PREFIXED_LITERAL_RE.test(rendered)) return false;
  // An app-string extension literal (`e'alg'`, `dt'...'`, `ip'...'`, ...)
  // counts by its own decoded content's word count instead, exactly like a
  // text string — `{e'alg': -7}` reads fine on one line. Byte-string
  // literals (`h'...'`, `b64'...'`, tokenized as `BYTES_*`, not
  // `APP_STRING`) still always count. Only the leading token is read, same
  // as the regex above: `rendered` may be a whole map entry (`key: value`),
  // whose value side `CborMap` checks separately.
  let first: Token;
  try {
    first = new Tokenizer(rendered).consume();
  } catch {
    return true;
  }
  return first.type !== 'APP_STRING' || isMultiWordText(first.value);
}

/**
 * True when `rendered` — a leaf entry's own, already-rendered CDN text —
 * counts as multi-word for `inlineLeafContainers`'s purposes, determined by
 * tokenizing `rendered` itself rather than predicting from whichever
 * `CborItem` subclass produced it. This makes it exact regardless of *how*
 * the text came to look the way it does — a `CborTag` subclass
 * (`CborTaggedIpExt`) overriding `_toCDN()` to render `IP<<'...'>>` instead
 * of generic `52(...)` tag notation, a preserved `preserveByteString`
 * spelling, `encodingIndicators: 'always'` adding an explicit `_N`/`_i`
 * suffix everywhere, or anything else — since it never assumes a rendering
 * path, only reads the result.
 *
 * Recognizes these shapes. Any of them may be followed by one trailing
 * `ENCODING_INDICATOR` token (`_0`.._3`/`_i`) — stripped *before* any shape
 * is recognized (not just for a bare literal), since it can trail a tag or
 * an app-sequence wrapper too and never changes a value's own shape or
 * word count:
 * - A bare quoted literal (`"..."`, `` `...` ``, or a bare `'...'` sqstr):
 *   always counts if its *decoded* content has two or more words,
 *   regardless of `strict` — matching a text string's own word count.
 * - A prefixed byte-string literal (`h'...'`, `b64'...'`): has no natural
 *   word boundary to check, so it counts only when `strict`.
 * - An app-string extension literal (`ip'...'`, `dt'...'`, `e'...'`, ...):
 *   counts only when `strict` *and* its content has two or more words (see
 *   `isPrefixedLiteralText`).
 * - A generic tag wrapper (`tagNum[_EI](...)`) spanning the *entire* input:
 *   peels off just that one layer and recurses on what's inside (handling
 *   nested tags one layer at a time) — this is what lets a plain `CborTag`
 *   whose content is one of the shapes above still count, e.g.
 *   `100(dt'...')`, `100("two words")`, or (with `encodingIndicators:
 *   'always'`) `100_0("two words"_i)`.
 * - An app-sequence wrapper (`prefix<<item item ...>>`, tokenized as one
 *   `APP_SEQUENCE` opener and a plain `GT_GT` closer) spanning the *entire*
 *   input: unlike a tag, its own `<<...>>` is never peeled away — reading
 *   fine inline is the whole point of that notation, not a transparent
 *   single-value rewrap — but each top-level item inside (items may be
 *   separated by a comma, by whitespace alone, or both, per CDN's own
 *   grammar — `consumeOneItem` finds each one's extent structurally rather
 *   than only splitting at commas) is checked under the *loose* rule
 *   (`strict: false`, matching `<<...>>` itself) regardless of the
 *   `strict` this function was called with, so a multi-word text item
 *   (`ilts<<"two words">>`, or `ilts<<"two words" "x">>` with no comma at
 *   all) still always counts, while a prefixed-literal item
 *   (`ilbs<<h'00'>>`) — unlike the same literal bare or tag-wrapped —
 *   does not.
 * - A rendered array/map counts under the strict rule, including one
 *   exposed by `appPrefix: false` inside otherwise leaf-like tag wrappers.
 * - Anything else (a number, `true`/`false`, multiple top-level tokens that
 *   aren't one of the wrappers above, ...) never counts.
 *
 * Tokenizing can throw on malformed input; since `rendered` is always this
 * library's own output, that should never happen, but a failure is treated
 * as "not multi-word" rather than propagating.
 */
export function isMultiWordRenderedLiteral(
  rendered: string,
  strict: boolean
): boolean {
  const tokens: Token[] = [];
  try {
    const tokenizer = new Tokenizer(rendered);
    let isInTagsOnly = true;
    for (;;) {
      const token = tokenizer.consume();
      if (token.type === 'EOF') break;
      // `24(<<…>>)` never counts. Not reading what is in there matters when
      // it is nested, as every level of it is checked.
      if (isInTagsOnly && token.type === 'LT_LT') return false;
      isInTagsOnly &&= TAG_HEAD_TYPES.has(token.type);
      tokens.push(token);
    }
  } catch {
    return false;
  }
  return isMultiWordTokenRange(tokens, 0, tokens.length, strict);
}

/** Token types of `tagNum[_EI](`. */
const TAG_HEAD_TYPES = new Set(['INTEGER', 'ENCODING_INDICATOR', 'LPAREN']);

// Token types that open/close a bracket-like span. A single, type-agnostic
// depth counter is safe for matching (no need to verify e.g. RPAREN closes
// specifically an LPAREN) because `rendered` is always this library's own,
// already-well-formed output — bracket families never interleave in valid
// CDN, so a generic opener/closer never has to disambiguate which family
// it belongs to.
const BRACKET_OPENERS = new Set([
  'LPAREN',
  'LBRACKET',
  'LBRACE',
  'LT_LT',
  'APP_SEQUENCE',
]);

const BRACKET_CLOSERS = new Set(['RPAREN', 'RBRACKET', 'RBRACE', 'GT_GT']);

// Token types that can appear as any part — the chain's own first value,
// or any later one joined by `+` — of a `+`-concatenation chain: a
// text-string/byte-string literal (draft-25 §5.1), or `ELLIPSIS` (`...`), CDN's
// elision-chain notation (src/cdn/parsing/items.ts's own `+`-chain grammar
// accepts it both as the chain's *own* first value — `... + "b"`, an
// unknown prefix concatenated with a known suffix — and as any later
// continuation — `"a" + ...` — building a tag-888-wrapped value instead of
// a plain joined string) for a part deliberately omitted. Never numbers,
// tags, containers, or app-strings.
const CHAIN_ATOM_TYPES = new Set([
  'TSTR',
  'RAWSTRING',
  'SQSTR',
  'BYTES_HEX',
  'BYTES_HEX_ELIDED',
  'BYTES_B64',
  'ELLIPSIS',
]);

/**
 * Index of the token that closes the bracket opened at `openIdx`, scanning
 * up to (excluding) `end`. Returns `null` if unmatched in range.
 */
function findMatchingClose(
  tokens: Token[],
  openIdx: number,
  end: number
): number | null {
  let depth = 1;
  for (let j = openIdx + 1; j < end; j++) {
    const t = tokens[j].type;
    if (BRACKET_OPENERS.has(t)) depth++;
    else if (BRACKET_CLOSERS.has(t)) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return null;
}

/**
 * Index one past the end of the single CDN value starting at `start`
 * (scanning up to, exclusive, `end`), or `null` if `start` isn't the start
 * of a recognizable value at all (`end <= start`). This mirrors CDN's
 * value grammar shape closely enough to find an item's own extent without
 * knowing its specific semantic type — needed because app-sequence (and
 * array/map) items may be separated by a comma *or* by nothing but
 * whitespace (which leaves no token of its own), so finding the next
 * item's start means first walking to the end of the current one:
 * - `INTEGER [ENCODING_INDICATOR] LPAREN ... RPAREN` (a tag) — consumes
 *   the whole bracketed span. `1 (_ "a")` is taken as one item as well,
 *   although it is two: neither of them counts as multi-word.
 * - Any other bracket opener (`(`, `[`, `{`, `<<`, an app-sequence) —
 *   consumes its whole matching span, then one trailing
 *   `ENCODING_INDICATOR` if present (e.g. `[1, 2]_1`, `<<1, 2>>_1`).
 * - Anything else — a single atom token (`TSTR`, `BYTES_HEX`, `SIMPLE`,
 *   `FLOAT`, ...), then one trailing `ENCODING_INDICATOR` if present. If
 *   that atom is a `CHAIN_ATOM_TYPES` member (a string/byte-string literal,
 *   or an elision-chain `ELLIPSIS`) and is followed by `PLUS`, the whole
 *   `+`-concatenation chain (`"a" + "b" + h'63'`, `"a" + ...`, `... + "b"`,
 *   ...) is consumed as this one item — a chain never continues past any
 *   other atom. **Except**: when the chain's own first atom is `ELLIPSIS`,
 *   `src/cdn/parsing/items.ts` reads each `+`-joined continuation via
 *   its *general* value parser (`parseValue()`), not the restricted
 *   string/byte-literal-only rule that governs every other chain — so
 *   `... + (_ "a")`, `... + [1, 2]`, `... + 100(2)`, even `... + ...`, are
 *   all valid, and each continuation's extent is found by recursing into
 *   this same function instead of checking `CHAIN_ATOM_TYPES` membership.
 */
function consumeOneItem(
  tokens: Token[],
  start: number,
  end: number
): number | null {
  if (start >= end) return null;
  if (tokens[start].type === 'INTEGER') {
    let p = start + 1;
    if (p < end && tokens[p].type === 'ENCODING_INDICATOR') p++;
    if (p < end && tokens[p].type === 'LPAREN') {
      const close = findMatchingClose(tokens, p, end);
      return close !== null ? close + 1 : null;
    }
    return p;
  }
  if (BRACKET_OPENERS.has(tokens[start].type)) {
    const close = findMatchingClose(tokens, start, end);
    if (close === null) return null;
    let p = close + 1;
    if (p < end && tokens[p].type === 'ENCODING_INDICATOR') p++;
    return p;
  }
  let p = start + 1;
  if (p < end && tokens[p].type === 'ENCODING_INDICATOR') p++;

  if (tokens[start].type === 'ELLIPSIS') {
    // An elision-chain start: each continuation after a `+` may be *any*
    // value shape (a tag, container, indefinite-length string group,
    // app-sequence, ...), not just a string/byte
    // literal — so find its extent generically by recursing, rather than
    // checking `CHAIN_ATOM_TYPES` membership the way every other chain
    // shape does below.
    while (p < end && tokens[p].type === 'PLUS') {
      if (p + 1 < end && tokens[p + 1].type === 'ELLIPSIS') {
        p += 2;
        continue;
      }
      const nextEnd = consumeOneItem(tokens, p + 1, end);
      if (nextEnd === null) return null;
      p = nextEnd;
    }
    return p;
  }

  const isChainable = CHAIN_ATOM_TYPES.has(tokens[start].type);
  while (isChainable && p < end && tokens[p].type === 'PLUS') {
    const nextStart = p + 1;
    if (nextStart >= end || !CHAIN_ATOM_TYPES.has(tokens[nextStart].type)) {
      return null; // trailing `+` with nothing after, or a malformed chain
    }
    p = nextStart + 1;
    if (p < end && tokens[p].type === 'ENCODING_INDICATOR') p++;
  }
  return p;
}

/**
 * Splits `tokens[start:end)` into top-level item ranges — items may be
 * separated by a comma, by whitespace alone (no token at all), or both
 * (a comma with incidental whitespace around it, which the tokenizer
 * already discards) — per CDN's own array/app-sequence grammar. Returns
 * `[]` if any item's own extent can't be determined (`consumeOneItem`
 * failed to find a bracket's matching close within range), rather than
 * guess at wrong boundaries.
 */
function splitTopLevelItems(
  tokens: Token[],
  start: number,
  end: number
): [number, number][] {
  const items: [number, number][] = [];
  let p = start;
  while (p < end) {
    const itemEnd = consumeOneItem(tokens, p, end);
    if (itemEnd === null) return [];
    items.push([p, itemEnd]);
    p = itemEnd;
    if (p < end && tokens[p].type === 'COMMA') p++;
  }
  return items;
}

function isMultiWordTokenRange(
  tokens: Token[],
  start: number,
  end: number,
  strict: boolean
): boolean {
  if (end <= start) return false;

  // Strip a trailing encoding indicator up front, before checking for any
  // wrapper shape below — it can trail a bare literal, a tag wrapper
  // (`100(2)_1`, hypothetically), or an app-sequence wrapper
  // (`same<<"two words">>_i` is valid CDN: `same` resolves to a plain
  // TSTR, so its own EI can trail the `>>`) — and never changes any of
  // their shape or word count either way.
  let contentEnd = end;
  if (tokens[contentEnd - 1].type === 'ENCODING_INDICATOR') contentEnd--;

  // Tag wrapper: INTEGER [ENCODING_INDICATOR] LPAREN ... RPAREN spanning
  // the whole range — peel it and recurse on what's inside.
  if (tokens[start].type === 'INTEGER') {
    let i = start + 1;
    if (i < contentEnd && tokens[i].type === 'ENCODING_INDICATOR') i++;
    if (i < contentEnd && tokens[i].type === 'LPAREN') {
      const close = findMatchingClose(tokens, i, contentEnd);
      if (close !== null && close + 1 === contentEnd) {
        return isMultiWordTokenRange(tokens, i + 1, close, strict);
      }
    }
  }

  // The rendered form can expose a container hidden by the AST's leaf
  // classification: appPrefix: false turns an unresolved app-string into
  // 999([prefix, text]). Check after peeling tags so outer tag wrappers
  // cannot hide that array from the strict inline-leaf rule.
  if (
    strict &&
    (tokens[start].type === 'LBRACKET' || tokens[start].type === 'LBRACE') &&
    findMatchingClose(tokens, start, contentEnd) === contentEnd - 1
  ) {
    return true;
  }

  // App-sequence wrapper: prefix<< item item ... >> spanning the whole
  // range. Its own <<...>> is never peeled away (see doc above), but each
  // top-level item inside — separated by a comma, whitespace, or both — is
  // checked under the loose rule, matching how `<<...>>` itself always
  // treats its entries.
  if (tokens[start].type === 'APP_SEQUENCE') {
    const close = findMatchingClose(tokens, start, contentEnd);
    if (close !== null && close + 1 === contentEnd) {
      for (const [itemStart, itemEnd] of splitTopLevelItems(
        tokens,
        start + 1,
        close
      )) {
        if (isMultiWordTokenRange(tokens, itemStart, itemEnd, false)) {
          return true;
        }
      }
      return false;
    }
  }

  // `+`-concatenation chain spanning the whole range (`"a" + "b"`,
  // `h'00' + "x"`, `... + "b"`, ...) — CDN concatenation preserves each
  // part's own spelling rather than merging into one literal, so it's
  // never caught by the single-literal check below; it has to be
  // recognized as its own shape. A chain's *element type* is fixed by its
  // first part (draft-25 §5.1): a text-leading chain (`TSTR`/`RAWSTRING`/bare
  // `SQSTR` first — the same three types the single-literal switch below
  // checks by decoded word count rather than always-strict) decodes and
  // merges every part — including any prefixed byte-string-shaped parts,
  // which get UTF-8-decoded in per the same rule that lets `"a" + h'62'`
  // denote text `"ab"` — into one string, then checks *that* for word
  // count, matching what a single merged text literal would report. An
  // elision chain (`ELLIPSIS` first — `... + "b"`, an unknown prefix
  // concatenated with a known suffix) is handled the *same* way: the
  // merge-and-decode attempt fails immediately (an `ELLIPSIS` part always
  // decodes to `null`), so the combined word count always comes back
  // "unknown" — correctly indeterminate regardless of what visible parts
  // follow it, matching how a *continuation* `ELLIPSIS` already makes the
  // whole chain indeterminate (round 8). A byte-leading chain (first part
  // a prefixed `h'...'`/`b64'...'`) denotes a byte string; concatenation
  // never re-spells it as one bare `sqstr`, so rather than guess at the
  // combined bytes' printability it's treated like any other prefixed byte
  // literal — disqualifying only under the strict rule, same as a lone
  // `h'...'`/`b64'...'`.
  if (contentEnd - start > 1 && isPlusChainRange(tokens, start, contentEnd)) {
    if (
      tokens[start].type === 'TSTR' ||
      tokens[start].type === 'RAWSTRING' ||
      tokens[start].type === 'SQSTR' ||
      tokens[start].type === 'ELLIPSIS'
    ) {
      const merged = decodePlusChainText(tokens, start, contentEnd);
      return merged !== null && isMultiWordText(merged);
    }
    return strict;
  }

  // A single literal token (the encoding indicator, if any, was already
  // stripped above).
  if (contentEnd - start !== 1) return false;
  const token = tokens[start];
  switch (token.type) {
    case 'TSTR':
    case 'RAWSTRING':
      return isMultiWordText(token.value);
    case 'SQSTR': {
      const bytes = (token as SqstrToken)._sqstrBytes;
      return bytes !== undefined
        ? isMultiWordText(utf8Lenient.decode(bytes))
        : false;
    }
    case 'BYTES_HEX':
    case 'BYTES_HEX_ELIDED':
    case 'BYTES_B64':
      return strict;
    case 'APP_STRING':
      // Word-counted like a text string, but still only under the strict
      // rule — see `isPrefixedLiteralText`.
      return strict && isMultiWordText(token.value);
    default:
      return false;
  }
}

/**
 * Whether `tokens[start:end)` is exactly one `+`-concatenation chain (or a
 * single stringish literal) with nothing left over — reuses
 * `consumeOneItem`'s own chain-walking so the shape recognized here can
 * never drift from the shape it actually consumes as one item elsewhere.
 */
function isPlusChainRange(
  tokens: Token[],
  start: number,
  end: number
): boolean {
  return (
    CHAIN_ATOM_TYPES.has(tokens[start].type) &&
    consumeOneItem(tokens, start, end) === end
  );
}

/**
 * Decodes and concatenates every part of a `+`-concatenation chain spanning
 * `tokens[start:end)` into the single string it denotes, or `null` if any
 * part can't be decoded — `ELLIPSIS` (an elision-chain link with no content
 * of its own) and `BYTES_HEX_ELIDED` (missing data by construction) always
 * make the combined result unknowable; a malformed hex/base64 part
 * shouldn't happen in this library's own output but isn't assumed either.
 */
function decodePlusChainText(
  tokens: Token[],
  start: number,
  end: number
): string | null {
  let result = '';
  let i = start;
  for (;;) {
    const part = decodeStringishTokenText(tokens[i]);
    if (part === null) return null;
    result += part;
    i++;
    if (i < end && tokens[i].type === 'ENCODING_INDICATOR') i++;
    if (i < end && tokens[i].type === 'PLUS') {
      i++;
      continue;
    }
    break;
  }
  return i === end ? result : null;
}

/** Decodes a single stringish token to the text it denotes, or `null`. */
function decodeStringishTokenText(token: Token): string | null {
  switch (token.type) {
    case 'TSTR':
    case 'RAWSTRING':
      return token.value;
    case 'SQSTR': {
      const bytes = (token as SqstrToken)._sqstrBytes;
      return bytes !== undefined ? utf8Lenient.decode(bytes) : null;
    }
    case 'BYTES_HEX':
      try {
        return utf8Lenient.decode(hexToBytes(token.value));
      } catch {
        return null;
      }
    case 'BYTES_B64':
      try {
        return utf8Lenient.decode(base64ToBytes(token.value));
      } catch {
        return null;
      }
    case 'BYTES_HEX_ELIDED':
      // Ellipsis-elided hex is missing data by construction — the full
      // byte content (and thus decoded text) can't be recovered.
      return null;
    case 'ELLIPSIS':
      // An elision-chain link (`"a" + ...`) stands for a deliberately
      // omitted part — there's no content to decode at all, so the whole
      // chain's combined word count is unknowable, not just this part's.
      return null;
    default:
      return null;
  }
}

// Locale pinned (rather than left to the host's default) so output is
// deterministic across environments regardless of system locale — the word
// dictionary for script-based languages (Japanese, Chinese, Thai, ...) is
// selected by the text's own script either way, not by this locale tag.
const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

/**
 * True when `value` contains two or more "words" per `Intl.Segmenter`'s
 * word-boundary rules (UAX #29): e.g. `"Hello, World!"` is two words (a
 * comma breaks them), `"3.14"` is one (a decimal point between digits
 * doesn't), and space-less scripts like Japanese/Chinese still split on
 * their own dictionary-based word boundaries. Used by `inlineLeafContainers`
 * to keep a multi-word string entry off the container's shared line even
 * when it would otherwise qualify as a leaf.
 */
export function isMultiWordText(value: string): boolean {
  let count = 0;
  for (const { isWordLike } of wordSegmenter.segment(value)) {
    if (!isWordLike) continue;
    count++;
    if (count >= 2) return true;
  }
  return false;
}
