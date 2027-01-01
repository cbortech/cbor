/** Lint diagnostics that the CDN and the CDDL linter report the same way. */
import type { Diagnostic } from '@codemirror/lint';
import { errorMessage } from '../utils';

/**
 * A diagnostic for whatever parsing `text` threw: at the offsets of `at`, or
 * for the whole text if it has none, as it isn't a syntax error.
 */
export function errorDiagnostic(
  text: string,
  error: unknown,
  at: { offset?: number; endOffset?: number } | undefined
): Diagnostic {
  let from = 0;
  let to = text.length;
  if (at) {
    from = clampTo(text, at.offset ?? 0);
    to = clampTo(text, at.endOffset ?? from + 1);
    if (to <= from) {
      from = Math.max(0, from - 1);
      to = from + 1;
    }
  }
  return { from, to, severity: 'error', message: errorMessage(error) };
}

export function clampTo(text: string, offset: number): number {
  return Math.max(0, Math.min(offset, text.length));
}
