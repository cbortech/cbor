/**
 * Built-in embedded CBOR extension (RFC 8949 §3.4.5.1).
 *
 * Intercepts tag 24 during fromCBOR() so that the byte string content is
 * decoded as a CBOR data item and represented as CborEmbeddedCBOR.  This
 * allows toCDN() to render the value as 24(<<item>>) instead of 24(h'...').
 *
 * If the byte string is not valid CBOR (or has trailing bytes), that is an
 * error, or with `strict: false` a warning. The content is then kept as a byte
 * string if some of the bytes would be lost otherwise. So it is if CDN can't
 * express a NaN in it, for lack of the `float` extension.
 */

import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import type { DecodeWarning, FromCBOROptions } from '../types';
import { CborByteString } from '../ast/CborByteString';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborTag } from '../ast/CborTag';
import type { ExtensionResults } from '../ast/float-literals';
import {
  decodeEmbedded,
  enterContainer,
  isDecodeError,
  isTooDeepError,
  losesBytes,
  reportViolation,
} from '../cbor/decoder';

export const TAG_CBOR_DATA = 24n;

/**
 * The `onWarning` that the content is decoded with. It has the options of the
 * outermost decode, and where the content starts in its input. A tag 24 inside
 * of another one reports to there: a chain of calls would use up the stack.
 */
interface Reporter {
  (warning: DecodeWarning): void;
  [TARGET]?: { options: FromCBOROptions | undefined; start: number };
}
const TARGET = Symbol('target');

const cbordata: CborExtension = {
  tagNumbers: [TAG_CBOR_DATA],

  parseTag: (tag, value, options) => parseTag(tag, value, options, 0),
};

/**
 * Call the `parseTag()` of an extension. `depth` is the number of containers
 * that `value` is in, including the tag, and `results` are those around it.
 * Only embedded CBOR needs to know.
 */
export function parseTagAt(
  ext: CborExtension,
  tag: bigint,
  value: CborItem,
  options: FromCBOROptions | undefined,
  depth: number,
  results?: ExtensionResults
): CborItem | undefined {
  return ext === cbordata
    ? parseTag(tag, value, options, depth, results)
    : ext.parseTag!(tag, value, options);
}

function parseTag(
  tag: bigint,
  value: CborItem,
  options: FromCBOROptions | undefined,
  depth: number,
  results?: ExtensionResults
): CborItem | undefined {
  if (tag !== TAG_CBOR_DATA) return undefined;
  if (!(value instanceof CborByteString)) return undefined;
  // The embedded bytes are decoded as a fresh buffer starting at offset 0,
  // so any offset reported by the inner decode (via onWarning, or a thrown
  // error) is relative to that buffer and must be translated back to the
  // payload's actual position in the outer input before it reaches callers.
  const payloadStart = (value.end ?? value.value.length) - value.value.length;
  // Why the content has to be kept as a byte string
  const reasons: DecodeWarning[] = [];
  const outer = (options?.onWarning as Reporter | undefined)?.[TARGET];
  const target = outer ? outer.options : options;
  const targetStart = payloadStart + (outer ? outer.start : 0);
  const onWarning: Reporter = (w) => {
    if (losesBytes(w)) reasons.push({ ...w, offset: w.offset + payloadStart });
    reportViolation({ ...w, offset: w.offset + targetStart }, target);
  };
  onWarning[TARGET] = { options: target, start: targetStart };
  // Forward strict/builtinExtensions into the inner decode, but reset
  // offset and allowTrailing since the embedded bytes start at 0.
  // Forwarding builtinExtensions matters for the allowlist story: a
  // disabled built-in (e.g. dt via builtinExtensions: false) must not
  // re-enable itself for tags found inside embedded CBOR.
  const innerOptions: FromCBOROptions = {
    extensions: options?.extensions,
    builtinExtensions: options?.builtinExtensions,
    strict: options?.strict,
    silent: options?.silent,
    maxDepth: options?.maxDepth,
    onWarning,
  };
  try {
    const { item, hasUnwritableNaN } = decodeEmbedded(
      value.value,
      innerOptions,
      enterContainer(depth, options),
      results
    );
    if (reasons.length === 0 && hasUnwritableNaN)
      return new CborTag(TAG_CBOR_DATA, value);
    if (reasons.length === 0) {
      const { encodingWidth } = value;
      const content = new CborEmbeddedCBOR([item], { encodingWidth });
      results?.addRead(content);
      return new CborTag(TAG_CBOR_DATA, content);
    }
  } catch (e) {
    // In strict mode, propagate inner violations to the outer decode. What
    // another extension or `onWarning` throws is not a violation, and what is
    // nested too deep is an error anywhere.
    if (options?.strict !== false || !isDecodeError(e) || isTooDeepError(e))
      throw e;
    // In non-strict mode, fall back to a plain CborTag, but still surface
    // the violation via onWarning — otherwise callers that rely on it to
    // detect problems (e.g. CBOR.validate()) would see no signal at all
    // for tag 24 content that isn't valid CBOR.
    const message = `tag 24 content is not valid CBOR: ${e.message}`;
    reasons.push({ message, offset: payloadStart });
    reportViolation({ message, offset: targetStart }, target);
  }
  const plain = new CborTag(TAG_CBOR_DATA, value);
  plain.warnings = reasons;
  return plain;
}

export default cbordata;
