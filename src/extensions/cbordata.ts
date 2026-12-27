/**
 * Built-in embedded CBOR extension (RFC 8949 §3.4.5.1).
 *
 * Intercepts tag 24 during fromCBOR() so that the byte string content is
 * decoded as a CBOR data item and represented as CborEmbeddedCBOR.  This
 * allows toCDN() to render the value as 24(<<item>>) instead of 24(h'...').
 *
 * If the byte string is not valid CBOR (or has trailing bytes), the extension
 * returns undefined and falls back to the plain CborTag representation.
 */

import type { CborExtension } from './types';
import type { CborItem } from '../ast/CborItem';
import type { DecodeWarning, FromCBOROptions } from '../types';
import { CborByteString } from '../ast/CborByteString';
import { CborEmbeddedCBOR } from '../ast/CborEmbeddedCBOR';
import { CborTag } from '../ast/CborTag';
import { callOnWarning, decodeCBOR, isDecodeError } from '../cbor/decoder';

export const TAG_CBOR_DATA = 24n;

const cbordata: CborExtension = {
  tagNumbers: [TAG_CBOR_DATA],

  parseTag(
    tag: bigint,
    value: CborItem,
    options?: FromCBOROptions
  ): CborItem | undefined {
    if (tag !== TAG_CBOR_DATA) return undefined;
    if (!(value instanceof CborByteString)) return undefined;
    // The embedded bytes are decoded as a fresh buffer starting at offset 0,
    // so any offset reported by the inner decode (via onWarning, or a thrown
    // error) is relative to that buffer and must be translated back to the
    // payload's actual position in the outer input before it reaches callers.
    const payloadStart = (value.end ?? value.value.length) - value.value.length;
    // Forward strict/silent/builtinExtensions into the inner decode, but
    // reset offset and allowTrailing since the embedded bytes start at 0.
    // Forwarding builtinExtensions matters for the allowlist story: a
    // disabled built-in (e.g. dt via builtinExtensions: false) must not
    // re-enable itself for tags found inside embedded CBOR.
    const innerOptions: FromCBOROptions | undefined = options
      ? {
          extensions: options.extensions,
          builtinExtensions: options.builtinExtensions,
          strict: options.strict,
          onWarning: options.onWarning
            ? (w: DecodeWarning) =>
                options.onWarning!({ ...w, offset: w.offset + payloadStart })
            : undefined,
          silent: options.silent,
        }
      : undefined;
    try {
      const decoded = decodeCBOR(value.value, innerOptions);
      return new CborTag(
        TAG_CBOR_DATA,
        new CborEmbeddedCBOR([decoded], { encodingWidth: value.encodingWidth })
      );
    } catch (e) {
      // In strict mode, propagate inner violations to the outer decode. What
      // another extension or `onWarning` throws is not a violation.
      if (innerOptions?.strict !== false || !isDecodeError(e)) throw e;
      // In non-strict mode, fall back to a plain CborTag, but still surface
      // the violation via onWarning — otherwise callers that rely on it to
      // detect problems (e.g. CBOR.validate()) would see no signal at all
      // for tag 24 content that isn't valid CBOR.
      const message = `tag 24 content is not valid CBOR: ${e.message}`;
      const warning: DecodeWarning = { message, offset: payloadStart };
      if (options?.onWarning) {
        callOnWarning(options, warning);
      } else if (!options?.silent) {
        console.warn(
          `CBOR strict violation at offset ${warning.offset}: ${message}`
        );
      }
      return undefined;
    }
  },
};

export default cbordata;
