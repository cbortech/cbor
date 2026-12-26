import type { CborItem } from '../ast/CborItem';
import { CborByteString } from '../ast/CborByteString';
import { CborTextString } from '../ast/CborTextString';

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/**
 * The text that `prefix<<...>>` is given in place of `prefix'...'`: a single
 * text string, or a byte string (`prefix<<'...'>>`) in UTF-8.
 */
export function stringFromAppSequence(
  prefix: string,
  items: readonly CborItem[]
): string {
  if (items.length !== 1)
    throw new SyntaxError(`${prefix}<<...>>: expected exactly one item`);
  const item = items[0];
  if (item instanceof CborTextString) return item.value;
  if (!(item instanceof CborByteString))
    throw new SyntaxError(
      `${prefix}<<...>>: expected a text string or byte string`
    );
  try {
    return utf8Strict.decode(item.value);
  } catch {
    // A TypeError, which isn't what invalid input is reported with
    throw new SyntaxError(`${prefix}<<...>>: byte string is not valid UTF-8`);
  }
}
