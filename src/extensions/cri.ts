/**
 * Standard CDN "cri" / "CRI" app-extension (§3.7 and §6.2.5 of draft-ietf-cbor-edn-literals-27).
 *
 * Converts URI references (RFC 3986) to CRI (Constrained Resource Identifier,
 * draft-ietf-core-href) CBOR array format and back.
 *
 * Syntax:
 *   cri'https://example.com/path'   → bare CRI array (no CBOR tag)
 *   CRI'https://example.com/path'   → tag(99, CRI array)
 *
 * CRI array structures (draft-ietf-core-href-30 §5.1). The meaning of an element
 * depends on its position, so only trailing ones can be left out:
 *   Absolute:       [scheme, authority, path, query, fragment]
 *   Network-path:   [null, authority, path, query, fragment]
 *   Absolute-path:  [true, path, query, fragment]
 *   Relative-path:  [uint(discard), path, query, fragment]
 *   Same-document:  [0, null, query, fragment], or [] if there is neither
 * What a URI doesn't have is `[]` in an absolute CRI, otherwise `null`; the
 * fragment is always `null` then. E.g. `#f` is `[0, null, null, "f"]`.
 *
 * where:
 *   scheme    = scheme-id (nint, e.g. -4 for https) or scheme-name (text)
 *   authority = [?userinfo, host, ?port]  — host is text labels or IP bytes;
 *               null or true without one, before a path with or without a "/"
 *   path      = ["seg1", "seg2", ...]
 *   query     = ["k=v", ...]
 *   fragment  = text
 *   discard   = uint — number of path segments to remove from base before appending
 *               (1 = same directory, 2 = one level up "../", N = (N-1) levels up)
 * A path never has "." or ".." as a segment (§2.1, §2.3): they are resolved as far
 * as possible, and the rest is the discard count.
 * Any text but the scheme-name is an array of text and byte strings instead if it
 * has percent-encoded bytes that aren't UTF-8 (`TextOrPet`).
 *
 * Tag number 99 is used for the tagged "CRI" variant (§3.7 of draft-ietf-cbor-edn-literals-27).
 */

import type { ToCDNOptions } from '../types';
import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import { CborArray } from '../ast/CborArray';
import { CborTag } from '../ast/CborTag';
import { CborNint } from '../ast/CborNint';
import { CborUint } from '../ast/CborUint';
import { CborTextString } from '../ast/CborTextString';
import { CborByteString } from '../ast/CborByteString';
import { CborSimple } from '../ast/CborSimple';
import { parseIPv4, parseIPv6, formatIPv4, formatIPv6 } from '../utils/ip';
import { bytesEqual } from '../utils/bytes';
import { textEncoder } from '../utils/utf8';
import { renderAppLiteral } from '../cdn/serializing/appSeqSource';
import {
  resolveEiSuffix,
  canonicalEncodingWidth,
} from '../cdn/serializing/indicators';
import { escapeAppString } from '../cdn/serializing/literals';
import { stringFromAppSequence } from './app-sequence';

// ─── Constants ────────────────────────────────────────────────────────────────

const PREFIX_CRI = 'cri';
const PREFIX_CRI_TAGGED = 'CRI';

/**
 * CBOR tag number for the tagged CRI variant (§3.7 and §6.2.5 of draft-ietf-cbor-edn-literals-27).
 */
export const TAG_CRI = 99n;

// ─── Scheme-ID table ──────────────────────────────────────────────────────────

/**
 * Scheme-id values from the IANA URI Schemes Registry.
 * Formula: scheme-id = -(scheme-number + 1)
 * https://www.iana.org/assignments/uri-schemes/uri-schemes.xhtml
 */
const SCHEME_ID_BY_NAME = new Map<string, bigint>([
  ['coap', -1n],
  ['coaps', -2n],
  ['http', -3n],
  ['https', -4n],
  ['urn', -5n],
  ['did', -6n],
  ['coap+tcp', -7n],
  ['coaps+tcp', -8n],
  ['coap+ws', -25n],
  ['coaps+ws', -26n],
]);

const SCHEME_NAME_BY_ID = new Map<bigint, string>(
  [...SCHEME_ID_BY_NAME.entries()].map(([name, id]) => [id, name])
);

/**
 * The largest discard count (§5.1). Each level takes a `../` in a URI, so a few
 * bytes of CBOR could otherwise ask for gigabytes of text.
 */
const MAX_DISCARD = 127n;

// ─── Percent-encoding helpers ─────────────────────────────────────────────────

/**
 * `text-or-pet` of draft-ietf-core-href-30 §7.2: the text of a URI component.
 * If percent-encoded bytes in it aren't UTF-8, it is an array in which those
 * bytes alternate with the text around them, e.g. `["a", h'ff', "b"]`. Then
 * the bytes also include the escaped delimiters that text can't tell from
 * unescaped ones: `%3B` in a path, but not `%2F`, as a "/" in text is escaped.
 */
type TextOrPet = CborTextString | CborArray;

/** (1) a percent-encoded character in UTF-8, or (2) a byte outside of one. */
const PCT_ENCODED_RE = (() => {
  const hex = '[0-9A-F]';
  const tail = `%[89AB]${hex}`;
  const char = [
    `%[0-7]${hex}`,
    `%(?:C[2-9A-F]|D${hex})${tail}`,
    `%(?:E0%[AB]${hex}|E[1-9A-CEF]${tail}|ED%[89]${hex})${tail}`,
    `%(?:F0%[9AB]${hex}|F[1-3]${tail}|F4%8${hex})${tail}${tail}`,
  ].join('|');
  return new RegExp(`(${char})|%(${hex}{2})`, 'gi');
})();

function pctDecode(
  s: string,
  isAllowed: (c: string) => boolean,
  normalize: (text: string) => string = (text) => text
): TextOrPet {
  try {
    return new CborTextString(normalize(decodeURIComponent(s)));
  } catch {
    // Not UTF-8, or a `%` without two digits, which is kept as text
  }
  // Matched again below, as there can be too many matches to keep them all
  let hasBytes = false;
  for (const match of s.matchAll(PCT_ENCODED_RE)) {
    if (match[2] === undefined) continue;
    hasBytes = true;
    break;
  }
  const parts: CborItem[] = [];
  let text = '';
  let bytes: number[] = [];
  const endText = () => {
    if (text !== '') parts.push(new CborTextString(normalize(text)));
    text = '';
  };
  const endBytes = () => {
    if (bytes.length > 0)
      parts.push(new CborByteString(Uint8Array.from(bytes)));
    bytes = [];
  };
  const addText = (more: string) => {
    if (more === '') return;
    endBytes();
    text += more;
  };
  let end = 0;
  for (const match of s.matchAll(PCT_ENCODED_RE)) {
    addText(s.slice(end, match.index));
    end = match.index + match[0].length;
    const char =
      match[1] === undefined ? undefined : decodeURIComponent(match[1]);
    if (
      char === undefined ||
      (hasBytes && isAllowed(char) && !isUnreserved(char))
    ) {
      endText();
      bytes.push(parseInt(match[0].slice(1), 16));
    } else addText(char);
  }
  addText(s.slice(end));
  if (!hasBytes) return new CborTextString(normalize(text));
  endText();
  endBytes();
  return new CborArray(parts);
}

/** Report a `%` that isn't followed by two hex digits (RFC 3986 §2.1). */
function checkPercentSigns(
  uri: string,
  onError: ((msg: string) => void) | undefined
): void {
  const match = /%(?![0-9A-Fa-f]{2})[^/?#]{0,2}/.exec(uri);
  if (!match) return;
  const msg = `cri: "%" must be followed by two hex digits: ${JSON.stringify(match[0])}`;
  if (!onError) throw new SyntaxError(msg);
  onError(msg);
}

function pctEncodeBytes(bytes: Uint8Array): string {
  return Array.from(
    bytes,
    (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  ).join('');
}

function encodePct(s: string, isAllowed: (c: string) => boolean): string {
  let out = '';
  for (const c of s) {
    out += isAllowed(c) ? c : pctEncodeBytes(textEncoder.encode(c));
  }
  return out;
}

/** The URI text for a `TextOrPet`. */
function encodeTextOrPet(
  item: CborItem | undefined,
  isAllowed: (c: string) => boolean
): string {
  if (item instanceof CborTextString) return encodePct(item.value, isAllowed);
  if (!(item instanceof CborArray))
    throw new Error('cri: expected a text string');
  return item.items
    .map((part) => {
      if (part instanceof CborByteString) return pctEncodeBytes(part.value);
      if (part instanceof CborTextString)
        return encodePct(part.value, isAllowed);
      throw new Error('cri: expected a text or byte string');
    })
    .join('');
}

// unreserved  = A-Za-z0-9 "-" "." "_" "~"
// sub-delims  = "!" / "$" / "&" / "'" / "(" / ")" / "*" / "+" / "," / ";" / "="
function isUnreserved(c: string): boolean {
  return /[A-Za-z0-9\-._~]/.test(c);
}
function isSubDelim(c: string): boolean {
  return /[!$&'()*+,;=]/.test(c);
}

// path segment: unreserved | sub-delims | ":" | "@"
function isPathAllowed(c: string): boolean {
  return isUnreserved(c) || isSubDelim(c) || c === ':' || c === '@';
}

// query item: path chars | "/" | "?" — but NOT "&" (used as item separator between items)
function isQueryItemAllowed(c: string): boolean {
  return (isPathAllowed(c) || c === '/' || c === '?') && c !== '&';
}

// fragment: same as query
function isFragmentAllowed(c: string): boolean {
  return isPathAllowed(c) || c === '/' || c === '?';
}

// userinfo: unreserved | sub-delims | ":" (RFC 3986 §3.2.1: ":" is allowed in userinfo)
function isUserinfoAllowed(c: string): boolean {
  return isUnreserved(c) || isSubDelim(c) || c === ':';
}

// registered name label: unreserved | sub-delims — but NOT "." (label separator)
function isLabelAllowed(c: string): boolean {
  return (isUnreserved(c) || isSubDelim(c)) && c !== '.';
}

function isSimple(item: CborItem | undefined, simple: CborSimple): boolean {
  return item instanceof CborSimple && item.value === simple.value;
}

// ─── Authority conversion ──────────────────────────────────────────────────────

/**
 * Parse URI authority string → CRI authority array.
 *
 * CRI authority = [?userinfo, host, ?port]
 *   userinfo = (false, text)          — two inline elements
 *   host-name = *text                 — zero-or-more text labels, inline
 *   host-ip   = bytes (4 or 16 bytes) — single inline element
 *   port      = uint 0..65535         — trailing optional element
 */
function parseAuthorityStr(authStr: string): CborArray {
  const items: CborItem[] = [];
  let str = authStr;

  // Strip userinfo (everything up to the last '@')
  const atIdx = str.lastIndexOf('@');
  if (atIdx >= 0) {
    items.push(CborSimple.FALSE);
    items.push(pctDecode(str.slice(0, atIdx), isUserinfoAllowed));
    str = str.slice(atIdx + 1);
  }

  // IPv6 bracket literal: [addr]:port
  let hostStr: string;
  let portStr: string | null = null;

  if (str.startsWith('[')) {
    const close = str.indexOf(']');
    if (close < 0)
      throw new SyntaxError('cri: unterminated IPv6 bracket in authority');
    hostStr = str.slice(1, close);
    const after = str.slice(close + 1);
    if (after.startsWith(':')) portStr = after.slice(1);
    else if (after.length > 0)
      throw new SyntaxError(
        `cri: unexpected characters after ']' in authority`
      );
    items.push(new CborByteString(parseIPv6(hostStr)));
  } else {
    // IPv4 address or registered name — find port via last ':'
    const colonIdx = str.lastIndexOf(':');
    if (colonIdx >= 0) {
      hostStr = str.slice(0, colonIdx);
      portStr = str.slice(colonIdx + 1);
    } else {
      hostStr = str;
    }

    if (hostStr === '') {
      // Empty host (e.g. file:///path) — zero labels, nothing pushed
    } else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostStr)) {
      items.push(new CborByteString(parseIPv4(hostStr)));
    } else {
      // Registered name: split by '.' into lowercase labels
      for (const label of hostStr.split('.')) {
        items.push(
          pctDecode(label, isLabelAllowed, (text) => text.toLowerCase())
        );
      }
    }
  }

  // Optional port
  if (portStr !== null && portStr !== '') {
    if (!/^\d+$/.test(portStr))
      throw new SyntaxError(`cri: invalid port: ${JSON.stringify(portStr)}`);
    const port = parseInt(portStr, 10);
    if (port > 65535) throw new SyntaxError(`cri: port ${port} out of range`);
    items.push(new CborUint(BigInt(port)));
  }

  return new CborArray(items);
}

/**
 * Convert CRI authority array → URI authority string.
 */
function criAuthorityToUri(auth: CborArray): string {
  const items = auth.items;
  let idx = 0;
  let result = '';

  // Userinfo: (false, text) as two consecutive elements
  if (isSimple(items[idx], CborSimple.FALSE)) {
    idx++; // skip false sentinel
    result += encodeTextOrPet(items[idx++], isUserinfoAllowed) + '@';
  }

  if (idx >= items.length) return result; // empty host

  const hostFirst = items[idx];
  if (hostFirst instanceof CborByteString) {
    idx++;
    const { length } = hostFirst.value;
    if (length === 4) {
      result += formatIPv4(hostFirst.value);
    } else if (length === 16) {
      result += '[' + formatIPv6(hostFirst.value) + ']';
    } else {
      throw new Error(`cri: unexpected host-ip byte length: ${length}`);
    }
  } else {
    // Registered name: consecutive labels up to the optional uint port
    const labels: string[] = [];
    while (
      items[idx] instanceof CborTextString ||
      items[idx] instanceof CborArray
    ) {
      labels.push(encodeTextOrPet(items[idx++], isLabelAllowed));
    }
    result += labels.join('.');
  }

  // Optional port
  if (idx < items.length && items[idx] instanceof CborUint) {
    result += ':' + (items[idx] as CborUint).value.toString();
  }

  return result;
}

// ─── CRI array ↔ URI string ───────────────────────────────────────────────────

// Dot segments mean the same if they are percent-encoded (RFC 3986 §2.3)
const DOT_RE = /^(?:\.|%2e)$/i;
const DOT_DOT_RE = /^(?:\.|%2e){2}$/i;

/**
 * Parse a path without its leading `/`, and resolve the dot segments in it.
 * `excess` counts the ".." that had no segment before them to remove.
 */
function _parsePath(path: string): { segments: TextOrPet[]; excess: number } {
  const segments: string[] = [];
  let excess = 0;
  let endsWithDots = false;
  for (const segment of path.split('/')) {
    const isDotDot = DOT_DOT_RE.test(segment);
    endsWithDots = isDotDot || DOT_RE.test(segment);
    if (!endsWithDots) segments.push(segment);
    else if (isDotDot && segments.pop() === undefined) excess++;
  }
  // "a/." and "a/b/.." are the directory "a/"
  if (endsWithDots) segments.push('');
  return {
    segments: segments.map((s) => pctDecode(s, isPathAllowed)),
    excess,
  };
}

/** Parse a path that starts with `/`, where excess ".." have no effect. */
function _parseRootedPath(path: string, hasAuthority: boolean): TextOrPet[] {
  const { segments } = _parsePath(path.slice(1));
  // §2.3: the "//" would start an authority. Only dot segments lead to this.
  if (!hasAuthority && segments.length > 1) {
    const [first] = segments;
    if (first instanceof CborTextString && first.value === '')
      throw new SyntaxError(
        `cri: a path without an authority must not start with "//" after removing dot segments: ${JSON.stringify(path)}`
      );
  }
  return segments;
}

/**
 * Resolve the dot segments that are special in a path after a scheme without a
 * leading `/` (RFC 3986 §5.2.4): those at the start are dropped, and a ".." that
 * removes the first segment leaves the `/` after it, so `a/../b` becomes `/b`.
 */
function _normalizeRootlessPath(path: string): string {
  const segments = path.split('/');
  const isDots = (s: string) => DOT_RE.test(s) || DOT_DOT_RE.test(s);
  let start = 0;
  while (start < segments.length && isDots(segments[start])) start++;
  let depth = 0;
  for (let i = start; i < segments.length; i++) {
    if (!isDots(segments[i])) depth++;
    else if (DOT_DOT_RE.test(segments[i]) && --depth === 0)
      return '/' + segments.slice(i + 1).join('/');
  }
  return segments.slice(start).join('/');
}

/**
 * Parse `//authority/path` from a string starting with `//`.
 * Returns the CRI authority array and path segments.
 */
function _parseHierarchicalPart(rest: string): {
  authority: CborArray;
  pathSegments: TextOrPet[];
} {
  const afterSlashes = rest.slice(2);
  const slashIdx = afterSlashes.indexOf('/');
  let authStr: string;
  let pathSegments: TextOrPet[];
  if (slashIdx >= 0) {
    authStr = afterSlashes.slice(0, slashIdx);
    pathSegments = _parseRootedPath(afterSlashes.slice(slashIdx), true);
  } else {
    authStr = afterSlashes;
    pathSegments = [];
  }
  return { authority: parseAuthorityStr(authStr), pathSegments };
}

/**
 * Parse a URI or URI-reference string into CRI array items.
 *
 * Supports all RFC 3986 reference forms:
 *   Absolute URI:       https://example.com/path  → [scheme, authority, path, ...]
 *   Network-path ref:   //other.example.com/path  → [null, authority, path, ...]
 *   Absolute-path ref:  /abs/path                 → [true, path, ...]
 *   Relative-path ref:  foo, ../bar               → [uint(discard), path, ...]
 *   Same-document ref:  #frag, ?q=1, (empty)      → [0, null, ...] or []
 *
 * Trailing defaults are left out, and dot segments are resolved.
 */
function uriToCriItems(str: string): CborItem[] {
  // ── 1. Fragment ────────────────────────────────────────────────────────────
  let rest = str;
  let fragment: TextOrPet | null = null;
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    fragment = pctDecode(rest.slice(hashIdx + 1), isFragmentAllowed);
    rest = rest.slice(0, hashIdx);
  }

  // ── 2. Query ───────────────────────────────────────────────────────────────
  let query: TextOrPet[] | null = null;
  const qIdx = rest.indexOf('?');
  if (qIdx >= 0) {
    const qs = rest.slice(qIdx + 1);
    rest = rest.slice(0, qIdx);
    // "?" without anything after it is `[""]`
    query = qs.split('&').map((s) => pctDecode(s, isQueryItemAllowed));
  }

  // ── 3. Reference form: leading items and path ──────────────────────────────
  const items: CborItem[] = [];
  let path: TextOrPet[];
  // For what the URI doesn't have before something that it has
  let unset = (): CborItem => CborSimple.NULL;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.\-]*):([\s\S]*)$/.exec(rest);
  if (schemeMatch) {
    // Absolute URI: scheme + hier-part
    unset = () => new CborArray([]);
    const schemeName = schemeMatch[1].toLowerCase();
    const hierPart = schemeMatch[2];
    const schemeId = SCHEME_ID_BY_NAME.get(schemeName);
    items.push(
      schemeId !== undefined
        ? new CborNint(schemeId)
        : new CborTextString(schemeName)
    );
    if (hierPart.startsWith('//')) {
      const { authority, pathSegments } = _parseHierarchicalPart(hierPart);
      items.push(authority);
      path = pathSegments;
    } else {
      const hierPath = hierPart.startsWith('/')
        ? hierPart
        : _normalizeRootlessPath(hierPart);
      if (hierPath.startsWith('/')) {
        items.push(CborSimple.NULL);
        path = _parseRootedPath(hierPath, false);
      } else if (hierPath === '') {
        // `true` requires a path (§2.3). `null` is the default, left out at the end
        if (query !== null || fragment !== null) items.push(CborSimple.NULL);
        path = [];
      } else {
        items.push(CborSimple.TRUE);
        path = _parsePath(hierPath).segments;
      }
    }
  } else if (rest.startsWith('//')) {
    // Network-path reference: //authority/path
    const { authority, pathSegments } = _parseHierarchicalPart(rest);
    items.push(CborSimple.NULL, authority);
    path = pathSegments;
  } else if (rest.startsWith('/')) {
    // Absolute-path reference: /path
    items.push(CborSimple.TRUE);
    path = _parseRootedPath(rest, false);
  } else if (rest === '') {
    // Same-document reference (only query/fragment differ from base)
    items.push(new CborUint(0n));
    path = [];
  } else {
    // Relative-path reference
    // RFC 3986 §3.3 path-noscheme: the first segment of a relative-path reference
    // must not contain ':', which would make the reference look like an absolute
    // URI to parsers, and is most likely a typo. A segment before it, such as in
    // "./foo:bar" or "../foo:bar", disambiguates it from a scheme.
    if (rest.split('/', 1)[0].includes(':'))
      throw new SyntaxError(
        `cri: invalid relative-path reference — first segment must not contain ':' without a './' prefix (RFC 3986 §3.3): ${JSON.stringify(str)}`
      );
    const { segments, excess } = _parsePath(rest);
    const discard = BigInt(excess + 1);
    if (discard > MAX_DISCARD)
      throw new SyntaxError(
        `cri: discard count ${discard} exceeds ${MAX_DISCARD}`
      );
    items.push(new CborUint(discard));
    // Never empty: "../" goes to a directory, and its path ends with a "/". So
    // an empty segment has to replace the last one that is not discarded.
    path = segments;
  }

  // ── 4. The sections after that, up to the last one that is set ─────────────
  const sections = [
    path.length > 0 ? new CborArray(path) : null,
    query !== null ? new CborArray(query) : null,
    fragment,
  ];
  while (sections.at(-1) === null) sections.pop();
  items.push(...sections.map((section) => section ?? unset()));

  // §5.2: `[0]` is sent as an empty array
  if (items.length === 1 && items[0] instanceof CborUint) return [];
  return items;
}

/** The segments of a path section, none if it isn't set. */
function _pathSegments(section: CborItem | undefined): string[] {
  return _sectionItems(section).map((s) => encodeTextOrPet(s, isPathAllowed));
}

/** The items of a path or query section, none if it isn't set. */
function _sectionItems(section: CborItem | undefined): readonly CborItem[] {
  if (_isUnset(section)) return [];
  if (!(section instanceof CborArray))
    throw new Error('cri: path and query must be arrays');
  return section.items;
}

function _isUnset(section: CborItem | undefined): boolean {
  return section === undefined || isSimple(section, CborSimple.NULL);
}

/** URI text for the query and the fragment. `[]` is no query, `[""]` is "?". */
function _criSuffix(
  query: CborItem | undefined,
  fragment: CborItem | undefined
): string {
  const params = _sectionItems(query).map((s) =>
    encodeTextOrPet(s, isQueryItemAllowed)
  );
  return (
    (params.length > 0 ? '?' + params.join('&') : '') +
    (_isUnset(fragment)
      ? ''
      : '#' + encodeTextOrPet(fragment, isFragmentAllowed))
  );
}

/**
 * Convert CRI array items → URI string.
 *
 * Doesn't notice everything a URI has no place for (extra items, IPv6 zone
 * ids, …) — `criLiteral()` does, by converting the result back.
 */
function criItemsToUri(items: readonly CborItem[]): string {
  // §5.2: [] is short for [0]
  if (items.length === 0) return '';
  const [first, second] = items;

  // ── Absolute URI, network-path reference ──────────────────────────────────
  const isNetworkPath = _isUnset(first);
  if (
    first instanceof CborNint ||
    first instanceof CborTextString ||
    isNetworkPath
  ) {
    let result = '';
    if (first instanceof CborNint) {
      const name = SCHEME_NAME_BY_ID.get(first.value);
      if (name === undefined)
        throw new Error(`cri: unrecognised scheme-id ${first.value}`);
      result = name + ':';
    } else if (first instanceof CborTextString) {
      result = first.value + ':';
    }

    let isRooted = true;
    if (second instanceof CborArray) {
      result += '//' + criAuthorityToUri(second);
    } else if (isNetworkPath) {
      throw new Error('cri: a scheme or an authority is required after null');
    } else if (isSimple(second, CborSimple.TRUE)) {
      isRooted = false; // true = NOAUTH-ROOTLESS
    } else if (!_isUnset(second)) {
      throw new Error('cri: unexpected type for authority element');
    }

    const suffix = _criSuffix(items[3], items[4]);
    const segments = _pathSegments(items[2]);
    if (segments.length > 0)
      result += (isRooted ? '/' : '') + segments.join('/');
    return result + suffix;
  }

  // ── Absolute-path reference: [true, path, ...] ────────────────────────────
  if (isSimple(first, CborSimple.TRUE)) {
    const suffix = _criSuffix(items[2], items[3]);
    return '/' + _pathSegments(second).join('/') + suffix;
  }

  // ── Relative-path / same-document: [uint(discard), ...] ──────────────────
  if (first instanceof CborUint) {
    // Checked before converting any text, which can be long
    const discard = first.value;
    if (discard === 0n) {
      // §6.1: adding to the path of the base can't be expressed
      if (!_isUnset(second))
        throw new Error('cri: no URI has a path with a discard count of 0');
      return _criSuffix(items[2], items[3]);
    }
    if (discard > MAX_DISCARD)
      throw new Error(`cri: discard count ${discard} is too large`);
    if (_sectionItems(second).length === 0)
      throw new Error('cri: a discard count requires a path');

    const suffix = _criSuffix(items[2], items[3]);
    const segments = _pathSegments(second);
    // discard=N → (N-1) "../" prefixes. Without one, a first segment that is
    // empty or contains ":" would be read as something else (RFC 3986 §4.2).
    const dots =
      discard > 1n
        ? '../'.repeat(Number(discard) - 1)
        : segments[0] === '' || segments[0].includes(':')
          ? './'
          : '';
    return dots + segments.join('/') + suffix;
  }

  throw new Error(`cri: unrecognised first element type in CRI array`);
}

/** Whether both encode to the same CBOR; `b` comes from `uriToCriItems()`. */
function sameItem(a: CborItem, b: CborItem): boolean {
  if (a instanceof CborSimple)
    return b instanceof CborSimple && a.value === b.value;
  if (a instanceof CborArray)
    return (
      b instanceof CborArray &&
      a.encodingWidth === undefined &&
      !a.indefiniteLength &&
      sameItems(a.items, b.items)
    );
  if (a instanceof CborByteString)
    return (
      b instanceof CborByteString &&
      a.encodingWidth === undefined &&
      bytesEqual(a.value, b.value)
    );
  for (const type of [CborTextString, CborUint, CborNint])
    if (a instanceof type)
      return (
        b instanceof type &&
        a.encodingWidth === undefined &&
        a.value === b.value
      );
  return false;
}

function sameItems(a: readonly CborItem[], b: readonly CborItem[]): boolean {
  return a.length === b.length && a.every((item, i) => sameItem(item, b[i]));
}

/**
 * `cri'…'` / `CRI'…'` for a CRI array, or `undefined` when no URI converts back
 * to exactly these items. The array's own encoding width is left to the caller.
 */
function criLiteral(prefix: string, array: CborArray): string | undefined {
  if (array.indefiniteLength) return undefined;
  try {
    const uri = criItemsToUri(array.items);
    return sameItems(array.items, uriToCriItems(uri))
      ? prefix + escapeAppString(uri)
      : undefined;
  } catch {
    return undefined;
  }
}

// ─── CborItem subclasses ──────────────────────────────────────────────────────

/**
 * Bare CRI array whose toCDN() emits cri'…' notation.
 * Falls back to generic array notation if no URI converts back to the content.
 */
export class CborCriExt extends CborArray {
  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return (
      renderAppLiteral(
        this,
        options,
        undefined,
        () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(BigInt(this.items.length))
          ),
        () => criLiteral(PREFIX_CRI, this)
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * tag(99, CRI array) whose toCDN() emits CRI'…' notation.
 * Falls back to generic tag notation if no URI converts back to the content.
 */
export class CborTaggedCriExt extends CborTag {
  constructor(content: CborArray) {
    super(TAG_CRI, content);
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    // Said already, so without a copy of the options
    if (options?.appPrefix === false) return super._toCDN(options, depth, path);
    const inner = this.content as CborArray;
    // Unless it is asked for a literal, the notation of the source is kept
    let keepsNotation = true;
    const text = renderAppLiteral(
      this,
      options,
      this.ednSource,
      () =>
        resolveEiSuffix(options, this.encodingWidth, () =>
          canonicalEncodingWidth(TAG_CRI)
        ),
      () => {
        keepsNotation = false;
        // CRI'...'_N only encodes the tag's width. A non-canonical count header
        // of the array is kept by the generic notation, as in 99(cri'...'_N).
        return inner.encodingWidth === undefined
          ? criLiteral(PREFIX_CRI_TAGGED, inner)
          : undefined;
      }
    );
    if (text !== undefined) {
      // The preserved CRI'...' has no place for a width that was set later.
      // `isAsParsed()` can't tell for a node that wasn't parsed itself, such
      // as a copy made with `Object.assign()`.
      if (this.ednSource === undefined && inner.encodingWidth !== undefined)
        return super._toCDN(options, depth, path);
      return text;
    }
    // Like dt's content classes, cri's content (CborCriExt) re-switches to
    // its own app-string notation unless `appPrefix` is forced false here.
    // Content that has no such notation is left alone, as the option would
    // also change the app-sequences nested in it.
    return super._toCDN(
      keepsNotation && criLiteral(PREFIX_CRI, inner) !== undefined
        ? { ...options, appPrefix: false }
        : options,
      depth,
      path
    );
  }
}

// ─── Builder ──────────────────────────────────────────────────────────────────

function buildCriValue(
  prefix: string,
  uri: string,
  onError: ((msg: string) => void) | undefined
): CborItem {
  checkPercentSigns(uri, onError);
  const array = new CborCriExt(uriToCriItems(uri));
  return prefix === PREFIX_CRI_TAGGED ? new CborTaggedCriExt(array) : array;
}

// ─── Extension factory ────────────────────────────────────────────────────────

/**
 * Create the cri/CRI CborExtension (§3.7 and §6.2.5 of draft-ietf-cbor-edn-literals-27).
 *
 * - `cri'uri'`        → CborCriExt (bare CRI array, no CBOR tag)
 * - `CRI'uri'`        → CborTaggedCriExt tag(99, CRI array)
 * - parseTag(99n, …)  → CborTaggedCriExt (roundtrip from CBOR binary)
 */
export const cri: CborExtension = {
  appStringPrefixes: [PREFIX_CRI, PREFIX_CRI_TAGGED],
  tagNumbers: [TAG_CRI],
  // cri/CRI results always have a dedicated subclass (CborCriExt /
  // CborTaggedCriExt) that regenerates its notation by default; 'optional'
  // preserves the source spelling only when ToCDNOptions.preserveAppPrefix
  // is set, without changing the returned node's class/identity.
  preserveAppSeqSource: 'optional',

  parseAppString(prefix, content, onError): CborItem {
    return buildCriValue(prefix, content, onError);
  },

  parseAppSequence(prefix, items, onError): CborItem {
    return buildCriValue(prefix, stringFromAppSequence('cri', items), onError);
  },

  parseTag(tag: bigint, value: CborItem): CborItem | undefined {
    if (tag !== TAG_CRI) return undefined;
    if (!(value instanceof CborArray)) return undefined;
    const inner = new CborCriExt(value.items, {
      indefiniteLength: value.indefiniteLength,
      encodingWidth: value.encodingWidth,
    });
    inner.start = value.start;
    inner.end = value.end;
    return new CborTaggedCriExt(inner);
  },
};

export default cri;
