/**
 * Inline diagnostics from the real CDDL compiler: syntax errors as error
 * squiggles, semantic problems (undefined names, duplicate rules, generic
 * arity, group roots) as warnings — mirroring cdn-lint.ts.
 */
import { linter, type Diagnostic } from '@codemirror/lint';
import { CDDL, CddlSyntaxError } from '@cbortech/cbor/cddl';
import { clampTo, errorDiagnostic } from './diagnostics';

export const cddlLinter = linter((view) => {
  const text = view.state.doc.toString();
  if (text.trim() === '') return [];
  const diagnostics: Diagnostic[] = [];
  try {
    const schema = CDDL.compile(text, { strict: false });
    for (const w of schema.warnings ?? []) {
      const from = clampTo(text, w.start ?? 0);
      let to = clampTo(text, w.end ?? from + 1);
      if (to <= from) to = clampTo(text, from + 1);
      diagnostics.push({
        from,
        to,
        severity: 'warning',
        message: w.message,
      });
    }
  } catch (e) {
    diagnostics.push(
      errorDiagnostic(text, e, e instanceof CddlSyntaxError ? e : undefined)
    );
  }
  return diagnostics;
});
