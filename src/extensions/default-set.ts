import type { CborExtension } from './types';
import { bundledExtensions } from './builtins';

/**
 * Default app-extensions bundled with the library.
 * Overridable per call via `builtinExtensions` (an array to use instead, or
 * `false` to disable all of them).
 *
 * `dt`, `ip`, `t1`, and `b1` are mandatory-to-implement per §3 of
 * draft-ietf-cbor-edn-literals-27; `cri`, `ilbs`, `ilts`, and `float` are
 * bundled but not mandatory.
 *
 * Only for users of the library. Within it, `builtins.ts` has to be used: this
 * needs the extensions as soon as it is loaded.
 */
export const BUILTIN_EXTENSIONS: readonly CborExtension[] =
  /* @__PURE__ */ bundledExtensions();
