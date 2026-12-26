/**
 * Shared UTF-8 decoders — constructing one per call is measurably expensive.
 *
 * `ignoreBOM: true` *keeps* a U+FEFF at the start. The default is to drop it,
 * which is meant for the start of a file; in a string it is content.
 */

/** Throws a `TypeError` for invalid UTF-8. */
export const utf8Strict = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});

/** Replaces invalid UTF-8 with U+FFFD. */
export const utf8Lenient = new TextDecoder('utf-8', { ignoreBOM: true });
