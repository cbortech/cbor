/**
 * Indentation and separators, and joining the parts of a string with them.
 */

import type { ToCDNOptions } from '../../types';

/** Resolve indent option to a string, or null for single-line output. */
export function resolveIndent(
  options: ToCDNOptions | undefined
): string | null {
  const indent = options?.indent;
  if (indent === undefined) return null;
  const indentStr = typeof indent === 'number' ? ' '.repeat(indent) : indent;
  // `0` / `''` disable pretty-printing entirely (like `JSON.stringify`).
  return indentStr === '' ? null : indentStr;
}

/** Build the indent prefix for a given depth. */
export function indentOf(indentStr: string, depth: number): string {
  return indentStr.repeat(depth);
}

/**
 * Join pre-serialized string-concatenation part literals with `+`.
 *
 * Single-line (` + `) when indent is disabled; otherwise each continuation
 * part starts on its own line, indented one level deeper than the owner.
 *
 * `midComments`, when given, holds already-converted comment lines for each
 * gap between two consecutive parts (`midComments[i]` sits between
 * `literals[i]` and `literals[i + 1]`) — e.g. a comment between two
 * `+`-joined byte-string literals, which has nowhere else to attach since
 * there is no per-part AST node. Ignored in single-line mode, matching every
 * other comment kind.
 */
export function joinConcatParts(
  literals: readonly string[],
  indentStr: string | null,
  depth: number,
  midComments?: readonly (readonly string[])[]
): string {
  if (indentStr === null) return literals.join(' + ');
  const indent = indentOf(indentStr, depth + 1);
  let out = literals[0]!;
  for (let i = 1; i < literals.length; i++) {
    out += ' +\n';
    for (const comment of midComments?.[i - 1] ?? []) {
      out += `${indent}${comment}\n`;
    }
    out += indent + literals[i];
  }
  return out;
}

/**
 * Serialize string parts as a `t1<<...>>` / `b1<<...>>` app-sequence
 * (draft-ietf-cbor-edn-literals-27 §3.5) — the `modernConcat` replacement
 * for `joinConcatParts`'s `+`-joining. Unlike a `+` chain, this
 * notation has its own closing delimiter, so (matching how `<<...>>`/
 * `CborEmbeddedCBOR` places its own encoding-width indicator, and unlike
 * `emitParts`, which has nowhere else to put it) `suffix` is appended after
 * `>>` rather than onto the last literal — it describes the one merged value
 * `t1<<...>>` denotes as a whole, not any individual argument.
 *
 * Always single-line (an app-sequence is loose/collapsible, like
 * every other `<<...>>` form), except when there's a mid-chain comment to
 * preserve — nothing else forces it multi-line, since (unlike a real `+`
 * chain) there's no risk of an unbounded single line growing unreadable that
 * this format was ever meant to solve; a comment is the one thing a single
 * line genuinely cannot hold, mirroring `joinConcatParts`'s own reason for
 * going multi-line.
 */
export function joinAppSeqParts(
  prefix: 't1' | 'b1',
  literals: readonly string[],
  suffix: string,
  indentStr: string | null,
  depth: number,
  midComments?: readonly (readonly string[])[]
): string {
  const hasMidComments = midComments?.some((c) => c.length > 0) ?? false;
  if (indentStr === null || !hasMidComments) {
    return `${prefix}<<${literals.join(', ')}>>${suffix}`;
  }
  const indent = indentOf(indentStr, depth + 1);
  const closeIndent = indentOf(indentStr, depth);
  const lines: string[] = [];
  for (let i = 0; i < literals.length; i++) {
    const sep = i < literals.length - 1 ? ',' : '';
    lines.push(`${indent}${literals[i]}${sep}`);
    for (const comment of midComments?.[i] ?? []) {
      lines.push(`${indent}${comment}`);
    }
  }
  return `${prefix}<<\n${lines.join('\n')}\n${closeIndent}>>${suffix}`;
}

/**
 * Resolve separator options into concrete strings.
 *
 * @param compact - When `true` (no `indent` option), omit spaces around
 *   separators to produce compact single-line output (like `JSON.stringify`).
 *
 * @returns
 *   - `inlineSep`    – between items on a single line
 *   - `multilineSep` – appended after each non-last line in multi-line mode
 *   - `trailSep`     – appended after the last item (empty string or `,`)
 *   - `colSep`       – between map key and value (`': '` or `':'`)
 */
export function resolveSeparators(
  options: ToCDNOptions | undefined,
  compact = false
): {
  inlineSep: string;
  multilineSep: string;
  trailSep: string;
  colSep: string;
} {
  const commas = options?.commas ?? 'comma';
  const useCommas = commas !== 'none';
  const trailing = commas === 'trailing';
  return {
    inlineSep: useCommas ? (compact ? ',' : ', ') : ' ',
    multilineSep: useCommas ? ',' : '',
    trailSep: trailing ? ',' : '',
    colSep: compact ? ':' : ': ',
  };
}
