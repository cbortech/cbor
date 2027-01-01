import type { CborExtension } from './types';

/**
 * @internal
 * What the names of `e'...'` stand for, for each extension that
 * `createERefExtension()` has made. This is a module of its own for the parser,
 * which must not import what the extension needs.
 */
export const eRefNames = new WeakMap<
  CborExtension,
  ReadonlyMap<string, bigint>
>();
