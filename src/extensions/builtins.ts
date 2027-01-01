import type { CborExtension } from './types';
import dt from './dt';
import ip from './ip';
import cri from './cri';
import bignum from './bignum';
import cbordata from './cbordata';
import ellipsis from './ellipsis';
import { t1, b1 } from './concat';
import { ilbs, ilts } from './ilstrings';
import float from './float';

// The extensions import the AST, whose text strings and maps import the parser
// and `fromJS()`, and these import this module. So it may be loaded before the
// extensions are: they can only be used within functions.

let _core: readonly CborExtension[] | undefined;
let _bundled: readonly CborExtension[] | undefined;
let _all: readonly CborExtension[] | undefined;

/**
 * Core data-model extensions (bignum tags 2/3, embedded-CBOR tag 24, and the
 * CPA888 ellipsis tag). These implement base CBOR/EDN representation rather
 * than an app-extension, so they are always active and are not affected by
 * the `builtinExtensions` option.
 */
function coreExtensions(): readonly CborExtension[] {
  return (_core ??= [bignum, cbordata, ellipsis]);
}

/** See `BUILTIN_EXTENSIONS`, which is this array. */
export function bundledExtensions(): readonly CborExtension[] {
  return (_bundled ??= [dt, ip, cri, t1, b1, ilbs, ilts, float]);
}

/**
 * Whether `ext` comes with the library and is active by default. What the
 * others make of an item, also those in `builtinExtensions`, is unknown.
 */
export function isDefaultExtension(ext: CborExtension): boolean {
  return coreExtensions().includes(ext) || bundledExtensions().includes(ext);
}

/**
 * Whether `float'...'` is read as the bits of a float with these options. What
 * another extension for that prefix makes of it is unknown.
 */
export function readsFloatLiterals(
  options:
    | {
        extensions?: readonly CborExtension[];
        builtinExtensions?: CborExtension[] | false;
      }
    | undefined
): boolean {
  // As in the parser, the last one for a prefix counts
  for (const exts of [options?.extensions, options?.builtinExtensions])
    for (let i = exts ? exts.length - 1 : -1; i >= 0; i--) {
      const ext = (exts as readonly CborExtension[])[i]!;
      if (ext.appStringPrefixes?.includes('float')) return ext === float;
    }
  return options?.builtinExtensions === undefined;
}

/**
 * Resolve the `builtinExtensions` option to the full list of built-in
 * extensions that should be active: the core extensions plus either the
 * default `BUILTIN_EXTENSIONS` set (`undefined`), a caller-supplied
 * replacement array, or nothing beyond core (`false`).
 */
export function resolveBuiltinExtensions(
  builtinExtensions?: CborExtension[] | false
): readonly CborExtension[] {
  if (builtinExtensions === undefined)
    return (_all ??= [...coreExtensions(), ...bundledExtensions()]);
  if (builtinExtensions === false) return coreExtensions();
  return [...coreExtensions(), ...builtinExtensions];
}
