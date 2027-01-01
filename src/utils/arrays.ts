/**
 * Append every element of `source` onto `target` in place.
 *
 * Not `target.push(...source)`: spreading a large array as call arguments
 * can exceed the engine's argument-count limit (observed with hex-dump
 * lines for a deeply nested large array/map, and with CDN reflow
 * breakpoints for a large embedded array — RangeError: Maximum call stack
 * size exceeded).
 */
export function pushAll<T>(target: T[], source: readonly T[]): void {
  for (const item of source) target.push(item);
}
