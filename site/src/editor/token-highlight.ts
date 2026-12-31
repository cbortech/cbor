/**
 * Syntax highlighting driven by the library's own lexers (`tokenizeLenient()`
 * for CDN and CDDL), so colors always agree with what the parsers accept.
 *
 * The whole document is re-tokenized on change; documents in a playground are
 * small, and the scanner handles ~100 KB in about a millisecond.
 */
import { RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

const decoCache = new Map<string, Decoration>();

/** The decoration that sets a class, one for each class. */
export function mark(cls: string): Decoration {
  let deco = decoCache.get(cls);
  if (!deco) {
    deco = Decoration.mark({ class: cls });
    decoCache.set(cls, deco);
  }
  return deco;
}

/** Colors a range with one of the `cdn-*` classes of `styles.css`. */
export type AddColor = (from: number, to: number, color: string) => void;

export function tokenHighlighter<T extends { offset: number }>(
  tokenize: (text: string) => {
    tokens: readonly T[];
    comments: readonly { start: number; end: number }[];
  },
  colorToken: (token: T, add: AddColor) => void
) {
  const buildDecorations = (text: string): DecorationSet => {
    const { tokens, comments } = tokenize(text);
    // Merge the two already-sorted streams; RangeSetBuilder requires sorted adds.
    const builder = new RangeSetBuilder<Decoration>();
    const add: AddColor = (from, to, color) => {
      if (to > from) builder.add(from, to, mark(`cdn-${color}`));
    };
    let ti = 0;
    let ci = 0;
    while (ti < tokens.length || ci < comments.length) {
      const tok = tokens[ti];
      const com = comments[ci];
      if (com && (!tok || com.start <= tok.offset)) {
        add(com.start, com.end, 'comment');
        ci++;
      } else if (tok) {
        colorToken(tok, add);
        ti++;
      }
    }
    return builder.finish();
  };

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view.state.doc.toString());
      }
      update(update: ViewUpdate) {
        if (update.docChanged)
          this.decorations = buildDecorations(update.state.doc.toString());
      }
    },
    { decorations: (v) => v.decorations }
  );
}
