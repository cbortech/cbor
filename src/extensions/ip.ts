/**
 * CDN "ip" / "IP" app-extension (§3.3 of draft-ietf-cbor-edn-literals-27).
 *
 * Parses IPv4 / IPv6 address strings (RFC 3986 §3.2.2) into byte strings,
 * and optionally wraps them in CBOR tags per RFC 9164:
 *   - tag 52  IPv4 address or prefix
 *   - tag 54  IPv6 address or prefix
 *
 * Syntax:
 *   ip'192.0.2.42'          → CborIpExt       bare 4-byte string
 *   ip'2001:db8::1'         → CborIpExt       bare 16-byte string
 *   ip'192.0.2.0/24'        → CborIpPrefixExt bare [24, h'c00002']
 *   ip'2001:db8::/32'       → CborIpPrefixExt bare [32, h'20010db8']
 *   IP'192.0.2.42'          → CborTaggedIpExt tag(52, h'...')
 *   IP'2001:db8::1'         → CborTaggedIpExt tag(54, h'...')
 *   IP'192.0.2.0/24'        → CborTaggedIpExt tag(52, [24, h'c00002'])
 *   IP'2001:db8::/32'       → CborTaggedIpExt tag(54, [32, h'20010db8'])
 *
 * Lowercase ip produces the unwrapped content; uppercase IP additionally
 * wraps it in the IANA address family tag (52 for IPv4, 54 for IPv6).
 */

import type { ToCDNOptions } from '../types';
import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import { CborByteString } from '../ast/CborByteString';
import { CborTag } from '../ast/CborTag';
import { CborArray } from '../ast/CborArray';
import { CborUint } from '../ast/CborUint';
import { parseIPv4, parseIPv6, formatIPv4, formatIPv6 } from '../utils/ip';
import { renderAppLiteral } from '../cdn/serializing/appSeqSource';
import {
  resolveEiSuffix,
  canonicalEncodingWidth,
} from '../cdn/serializing/indicators';
import { stringFromAppSequence } from './app-sequence';

const PREFIX_IP = 'ip';
const PREFIX_IP_TAGGED = 'IP';
const TAG_IPV4 = 52n;
const TAG_IPV6 = 54n;

// ─── Address parsing ──────────────────────────────────────────────────────────

function parseAddress(str: string): { bytes: Uint8Array; isV4: boolean } {
  if (/^\d/.test(str) && str.includes('.') && !str.includes(':'))
    return { bytes: parseIPv4(str), isV4: true };
  return { bytes: parseIPv6(str), isV4: false };
}

// ─── Address formatting ───────────────────────────────────────────────────────

/** The spelling of an address, or `undefined` if the length isn't one's. */
function formatAddress(bytes: Uint8Array): string | undefined {
  if (bytes.length === 4) return formatIPv4(bytes);
  if (bytes.length === 16) return formatIPv6(bytes);
  return undefined;
}

// ─── CIDR helpers ─────────────────────────────────────────────────────────────

function truncateToPrefix(bytes: Uint8Array, prefixLen: number): Uint8Array {
  // RFC 9164 §2.3: zero host bits, then strip trailing zero bytes.
  const masked = new Uint8Array(bytes.length);
  masked.set(bytes);
  const fullBytes = Math.floor(prefixLen / 8);
  const extraBits = prefixLen % 8;
  if (extraBits > 0 && fullBytes < bytes.length)
    masked[fullBytes] &= (0xff << (8 - extraBits)) & 0xff;
  for (let i = fullBytes + (extraBits > 0 ? 1 : 0); i < bytes.length; i++)
    masked[i] = 0;
  let end = Math.ceil(prefixLen / 8);
  while (end > 0 && masked[end - 1] === 0) end--;
  return masked.slice(0, end);
}

/** The items that stand for a prefix, with or without a tag around them. */
function prefixItems(prefixLen: number, truncated: Uint8Array): CborItem[] {
  return [new CborUint(BigInt(prefixLen)), new CborByteString(truncated)];
}

/**
 * The `address/length` spelling of a `[prefixLen, truncatedBytes]` array, or
 * `undefined` when parsing it would not give back the same items: another
 * shape (e.g. RFC 9164's interface format), an indefinite-length array, a
 * prefix length out of range, bytes that aren't in the truncated form, or a
 * non-canonical item encoding. The array's own width is left to the caller.
 */
function formatPrefix(array: CborArray, isV4: boolean): string | undefined {
  if (array.indefiniteLength || array.items.length !== 2) return undefined;
  const [len, bytes] = array.items;
  if (!(len instanceof CborUint) || !(bytes instanceof CborByteString))
    return undefined;
  if (len.encodingWidth !== undefined || bytes.encodingWidth !== undefined)
    return undefined;

  const fullLen = isV4 ? 4 : 16;
  if (len.value > BigInt(fullLen * 8) || bytes.value.length > fullLen)
    return undefined;
  const prefixLen = Number(len.value);
  const full = new Uint8Array(fullLen);
  full.set(bytes.value);
  // `full` starts with `bytes.value`, so equal lengths leave only the host
  // bits of the last byte to compare.
  const truncated = truncateToPrefix(full, prefixLen);
  if (
    truncated.length !== bytes.value.length ||
    truncated.some((b, i) => b !== bytes.value[i])
  )
    return undefined;
  return `${formatAddress(full)}/${prefixLen}`;
}

// ─── CborItem subclasses ─────────────────────────────────────────────────────

/** `ip'…'` / `IP'…'` around a spelling from the functions above, if any. */
function ipLiteral(
  prefix: string,
  text: string | undefined
): string | undefined {
  return text === undefined ? undefined : `${prefix}'${text}'`;
}

/**
 * Bare IP address byte string whose toCDN() emits ip'…' notation.
 */
export class CborIpExt extends CborByteString {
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
            canonicalEncodingWidth(BigInt(this.value.length))
          ),
        () => ipLiteral(PREFIX_IP, formatAddress(this.value))
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * Bare IP address prefix (CIDR) whose toCDN() emits ip'…/prefix' notation.
 * Encoded as [prefixLen, truncatedBytes] per RFC 9164 §2.3, without a tag.
 */
export class CborIpPrefixExt extends CborArray {
  private readonly _isV4: boolean;

  constructor(prefixLen: number, truncated: Uint8Array, isV4: boolean) {
    super(prefixItems(prefixLen, truncated));
    this._isV4 = isV4;
  }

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
        () => ipLiteral(PREFIX_IP, formatPrefix(this, this._isV4))
      ) ?? super._toCDN(options, depth, path)
    );
  }
}

/**
 * CBOR tag(52/54, …) IP address whose toCDN() emits IP'…' notation.
 * Content may be a byte string (plain address) or an array [prefix, bytes]
 * (CIDR prefix per RFC 9164).
 */
export class CborTaggedIpExt extends CborTag {
  constructor(tag: bigint, content: CborItem) {
    super(tag, content);
  }

  override _toCDN(
    options: ToCDNOptions | undefined,
    depth: number,
    path?: readonly unknown[]
  ): string {
    return (
      renderAppLiteral(
        this,
        options,
        this.ednSource,
        () =>
          resolveEiSuffix(options, this.encodingWidth, () =>
            canonicalEncodingWidth(this.tag)
          ),
        () => ipLiteral(PREFIX_IP_TAGGED, this._addressText())
      ) ??
      // Unlike dt's content classes, ip's content (CborByteString / CborArray
      // / CborUint) never self-switches on `appPrefix`, so no need to force
      // it false here — doing so would also force hex byte-string encoding
      // (see CborByteString._toCDN), overriding `bstrEncoding`/`sqstr`.
      super._toCDN(options, depth, path)
    );
  }

  /**
   * What to write between the quotes of IP'…', or `undefined` when only the
   * generic tag notation keeps the content as it is. The indicator after
   * IP'…' stands for the tag's width, so the content's has to be canonical.
   */
  private _addressText(): string | undefined {
    const c = this.content;
    const isV4 = this.tag === TAG_IPV4;
    if (c instanceof CborByteString)
      return c.encodingWidth === undefined && c.value.length === (isV4 ? 4 : 16)
        ? formatAddress(c.value)
        : undefined;
    if (c instanceof CborArray && c.encodingWidth === undefined)
      return formatPrefix(c, isV4);
    return undefined;
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

function buildIpValue(prefix: string, content: string): CborItem {
  const tagged = prefix === PREFIX_IP_TAGGED;
  const tagOf = (isV4: boolean) => (isV4 ? TAG_IPV4 : TAG_IPV6);
  const slashIdx = content.indexOf('/');

  if (slashIdx === -1) {
    const { bytes, isV4 } = parseAddress(content);
    return tagged
      ? new CborTaggedIpExt(tagOf(isV4), new CborByteString(bytes))
      : new CborIpExt(bytes);
  }

  // CIDR notation — supported with both lowercase ip and uppercase IP.
  const lenStr = content.slice(slashIdx + 1);
  if (!/^\d+$/.test(lenStr))
    throw new SyntaxError(
      `ip: invalid prefix length: ${JSON.stringify(lenStr)}`
    );
  const prefixLen = parseInt(lenStr, 10);

  const { bytes, isV4 } = parseAddress(content.slice(0, slashIdx));
  const maxLen = isV4 ? 32 : 128;
  if (prefixLen > maxLen)
    throw new SyntaxError(
      `ip: prefix length ${prefixLen} exceeds maximum ${maxLen} for ${isV4 ? 'IPv4' : 'IPv6'}`
    );

  const truncated = truncateToPrefix(bytes, prefixLen);
  return tagged
    ? new CborTaggedIpExt(
        tagOf(isV4),
        new CborArray(prefixItems(prefixLen, truncated))
      )
    : new CborIpPrefixExt(prefixLen, truncated, isV4);
}

// ─── Extension ───────────────────────────────────────────────────────────────

/**
 * Create an ip/IP CborExtension (RFC 9164 / §3.3 of draft-ietf-cbor-edn-literals-27).
 *
 * - `ip'addr'`          → CborIpExt (bare byte string, 4 or 16 bytes)
 * - `IP'addr'`          → CborTaggedIpExt  tag(52 or 54, bytes)
 * - `IP'addr/prefix'`   → CborTaggedIpExt  tag(52 or 54, [prefix_len, bytes])
 * - parseTag(52/54, …)  → CborTaggedIpExt  (reversible via fromCBOR)
 * - fromJS(tagged obj)  → CborTaggedIpExt  (reversible via fromJS)
 */
export const ip: CborExtension = {
  appStringPrefixes: [PREFIX_IP, PREFIX_IP_TAGGED],
  tagNumbers: [TAG_IPV4, TAG_IPV6],
  // ip/IP results always have a dedicated subclass (CborIpExt /
  // CborIpPrefixExt / CborTaggedIpExt) that regenerates its notation by
  // default; 'optional' preserves the <<...>> spelling only when
  // ToCDNOptions.preserveAppPrefix is set, without changing the
  // returned node's class/identity (see preservedAppSeqSpelling).
  preserveAppSeqSource: 'optional',

  parseAppString(prefix: string, content: string): CborItem {
    return buildIpValue(prefix, content);
  },

  parseAppSequence(prefix: string, items: CborItem[]): CborItem {
    return buildIpValue(prefix, stringFromAppSequence('ip', items));
  },

  parseTag(tag: bigint, value: CborItem): CborItem | undefined {
    if (tag !== TAG_IPV4 && tag !== TAG_IPV6) return undefined;
    if (value instanceof CborByteString || value instanceof CborArray)
      return new CborTaggedIpExt(tag, value);
    return undefined;
  },
};

export default ip;
