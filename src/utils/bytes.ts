export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Always a copy, also of a single part. `bytesOf` is called twice for each
 * part, so it should only read a property.
 */
export function concatBytes(
  parts: readonly Uint8Array[]
): Uint8Array<ArrayBuffer>;
export function concatBytes<T>(
  parts: readonly T[],
  bytesOf: (part: T) => Uint8Array
): Uint8Array<ArrayBuffer>;
export function concatBytes(
  parts: readonly unknown[],
  bytesOf = (part: unknown) => part as Uint8Array
): Uint8Array<ArrayBuffer> {
  let length = 0;
  for (const part of parts) length += bytesOf(part).length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    const bytes = bytesOf(part);
    out.set(bytes, offset);
    offset += bytes.length;
  }
  return out;
}
