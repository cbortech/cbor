/**
 * What to do about an app-string prefix, or a JavaScript value, without an
 * extension for it.
 */

export const bundledExtensionHint = (name: string): string =>
  `import { ${name} } from '@cbortech/cbor' and pass it via the 'extensions' option (extensions: [${name}])`;

export const externalExtensionHint = (name: string, pkg: string): string =>
  `install ${pkg}, import { ${name} } from '${pkg}', and pass it via the 'extensions' option (extensions: [${name}])`;

const builtinDisabledHint = (name: string): string =>
  `'${name}' is a default built-in extension that was excluded via the 'builtinExtensions' option; add it back to that array (or omit 'builtinExtensions' to use the default set)`;

/**
 * App-string prefixes handled by known opt-in extensions or by default
 * built-ins that can be excluded via `builtinExtensions`, mapped to guidance
 * on how to (re-)enable them. Used to emit a non-fatal hint when such a
 * prefix is encountered without the corresponding extension registered.
 */
export const MISSING_EXTENSION_HINTS: ReadonlyMap<string, string> = new Map([
  ['b32', bundledExtensionHint('b32')],
  ['h32', bundledExtensionHint('h32')],
  ['same', bundledExtensionHint('same')],
  ['hash', externalExtensionHint('hash', '@cbortech/hash-extension')],
  ['uuid', externalExtensionHint('uuid', '@cbortech/uuid-extension')],
  ['UUID', externalExtensionHint('uuid', '@cbortech/uuid-extension')],
  // Only reachable via a non-default `builtinExtensions` override — these
  // are otherwise always present in the default bundled set.
  ['dt', builtinDisabledHint('dt')],
  ['DT', builtinDisabledHint('dt')],
  ['ip', builtinDisabledHint('ip')],
  ['IP', builtinDisabledHint('ip')],
  ['cri', builtinDisabledHint('cri')],
  ['CRI', builtinDisabledHint('cri')],
  ['t1', builtinDisabledHint('t1')],
  ['b1', builtinDisabledHint('b1')],
  ['ilbs', builtinDisabledHint('ilbs')],
  ['ilts', builtinDisabledHint('ilts')],
  ['float', builtinDisabledHint('float')],
  // `e'...'` (draft-ietf-cbor-edn-e-ref) needs a CDDL model to resolve names
  // against; it is registered automatically whenever the `cddl` option is
  // supplied, so this is only reached without one.
  [
    'e',
    "pass the 'cddl' option (a compiled CddlSchema or CDDL source text) — e'...' external references are enabled automatically whenever a CDDL schema is supplied",
  ],
]);
