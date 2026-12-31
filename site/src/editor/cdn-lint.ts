/**
 * Inline diagnostics from the real parser: syntax errors as error squiggles,
 * strict-mode (preferred serialisation) violations as warnings.
 *
 * Multi-item CDN Sequences are handled by fromCDNSeq so that valid sequences
 * produce no spurious "unexpected trailing content" diagnostic.
 */
import { linter, type Diagnostic } from '@codemirror/lint';
import { StateEffect } from '@codemirror/state';
import { CBOR, CdnSyntaxError } from '@cbortech/cbor';
import type { CddlSchema } from '@cbortech/cbor/cddl';
import { withERef } from '../convert';
import { getEnabledExtensions } from '../ui/toolbar';
import { clampTo, errorDiagnostic } from './diagnostics';

/**
 * Dispatch `{ effects: refreshCdnLint.of(null) }` on the CDN editor to make
 * its linter re-run even though the document itself hasn't changed — e.g.
 * whenever the CDDL schema `createCdnLinter()`'s `getCddlSchema` reads
 * becomes active or inactive (see `main.ts`'s `refreshConversion()`).
 *
 * This exists because CodeMirror's own `forceLinting()` is *not* a general
 * "re-lint right now" API despite its name: internally it's a no-op unless
 * a lint run is already pending (`LintState.force()`'s own `if (this.set)`
 * guard — nothing schedules one just because unrelated external state
 * changed). The officially supported hook for exactly this case is the
 * `needsRefresh` linter config below, which only fires for an update that
 * carries this effect — a plain `forceLinting()` call right afterwards then
 * *does* work, since dispatching the effect is itself what puts a run into
 * the pending state `force()` requires.
 */
export const refreshCdnLint = StateEffect.define<null>();

/**
 * Build the CDN linter. When `getCddlSchema` returns a schema, `e'...'` is
 * registered for this lint pass the way `convertCdn()` does it, too (see
 * `withERef()`). Without
 * this, a name the CDDL pane's schema *does* resolve — so the bytes pane
 * already converts it correctly — would still show a stale "missing
 * extension" squiggle here, because this lint pass parses independently of
 * that pipeline and had no way to know a schema was active at all.
 */
export function createCdnLinter(
  getCddlSchema: () => CddlSchema | null | undefined
) {
  return linter(
    (view) => {
      const text = view.state.doc.toString();
      if (text.trim() === '') return [];
      const diagnostics: Diagnostic[] = [];
      const { extensions, builtinExtensions } = getEnabledExtensions();
      try {
        // Exhaust the generator so every item is parsed and every warning collected.
        for (const _item of CBOR.fromCDNSeq(text, {
          strict: false,
          extensions: withERef(extensions, getCddlSchema()),
          builtinExtensions,
          onWarning: (w) => {
            const from = clampTo(text, w.offset ?? 0);
            diagnostics.push({
              from,
              to: clampTo(text, from + 1),
              severity: 'warning',
              message: w.message,
            });
          },
        })) {
          /* consume */
        }
      } catch (e) {
        diagnostics.push(
          errorDiagnostic(text, e, e instanceof CdnSyntaxError ? e : undefined)
        );
      }
      return diagnostics;
    },
    {
      needsRefresh: (update) =>
        update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(refreshCdnLint))
        ),
    }
  );
}
