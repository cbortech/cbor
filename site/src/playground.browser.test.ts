/**
 * Playground UI smoke tests: boot the real index.html + main.ts in an
 * actual browser DOM (vitest browser mode, not jsdom — CodeMirror needs a
 * real layout engine) and drive every pane's toolbar the way a user would:
 * clicks, file uploads, drag & drop, popovers.
 *
 * The app (main.ts) wires everything as top-level side effects on import,
 * so it is booted exactly once for the whole file (`beforeAll`) and the
 * tests below run in sequence against that single, persistent session —
 * the same shape as a real playground visit, not independent unit tests.
 */
/// <reference types="vite/client" />
// The reference above is only for the root project's `tsc --noEmit` run
// (tsconfig.json), which typechecks this file directly but not main.ts —
// dynamically importing main.ts below pulls in its `./styles.css` side
// import, which needs vite/client's ambient `declare module '*.css'`.
// site/tsconfig.json already has this via its own `types` option.
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { page } from 'vitest/browser';
import { CBOR } from '@cbortech/cbor';
import { bytesToHexString } from './convert';
import { EXAMPLES } from './examples';

const byId = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

/**
 * Join a CodeMirror pane's rendered lines back into plain text. An empty
 * doc's single `.cm-line` still renders a `.cm-placeholder` widget span
 * (CodeMirror's `placeholder()` extension) — real DOM content, but not
 * real *document* content, so it's stripped rather than read as if it
 * were the pane's actual text (a real empty editor would otherwise be
 * indistinguishable from one that literally contains the placeholder
 * string).
 */
function cmText(hostId: string): string {
  const lines = byId(hostId).querySelectorAll('.cm-line');
  return [...lines]
    .map((l) => {
      const clone = l.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('.cm-placeholder').forEach((el) => el.remove());
      return clone.textContent ?? '';
    })
    .join('\n');
}

/** Synthesize an OS-level file drop (real DataTransfer, not a file input). */
function dispatchDrop(target: Element, file: File): void {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  target.dispatchEvent(
    new DragEvent('dragover', { dataTransfer, bubbles: true, cancelable: true })
  );
  target.dispatchEvent(
    new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true })
  );
}

/** Upload a File into a (possibly hidden) <input type=file> via real browser automation. */
async function uploadTo(inputId: string, file: File): Promise<void> {
  await page.elementLocator(byId(inputId)).upload(file);
}

/** Spy on the anchor-download pattern used by every Export button. */
function spyDownload(): { calls: { filename: string; blob: Blob }[] } {
  const calls: { filename: string; blob: Blob }[] = [];
  let lastBlob: Blob | null = null;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    lastBlob = blob as Blob;
    return 'blob:mock-url';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    calls.push({ filename: this.download, blob: lastBlob! });
  });
  return { calls };
}

describe('playground', () => {
  beforeAll(async () => {
    // navigator.clipboard.writeText needs document focus / permissions that
    // aren't reliably grantable in a headless test iframe; every copy
    // button funnels through this one method, so stub it once.
    vi.spyOn(Clipboard.prototype, 'writeText').mockResolvedValue(undefined);

    const html = await (await fetch('/index.html')).text();
    document.body.innerHTML = new DOMParser().parseFromString(
      html,
      'text/html'
    ).body.innerHTML;
    // main.ts wires up every element by id as a top-level side effect —
    // importing it boots the whole app against the DOM just injected.
    await import('./main');
    await vi.waitFor(() => {
      if (byId('editor').querySelectorAll('.cm-line').length === 0)
        throw new Error('CDN editor has not rendered yet');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Clipboard spy is installed once in beforeAll; restoreAllMocks tears
    // it down too, so every test after the first would call the real API.
    vi.spyOn(Clipboard.prototype, 'writeText').mockResolvedValue(undefined);
  });

  describe('boot', () => {
    test('loads the default example with the CDDL pane closed', () => {
      expect(cmText('editor')).toContain('"Image"');
      const paneCddl = document.querySelector('.pane-cddl')!;
      expect(paneCddl.hasAttribute('hidden')).toBe(true);
      expect(byId('cddl-toggle-btn').getAttribute('aria-pressed')).toBe(
        'false'
      );
    });

    test('renders CBOR bytes for the default example', () => {
      expect(byId('byte-count').textContent).toMatch(/\d+ bytes?/);
      expect(
        byId('hexview').querySelectorAll('.hex-bytes').length
      ).toBeGreaterThan(0);
    });

    test('exposes playground navigation and live status regions', () => {
      const link = document.querySelector<HTMLAnchorElement>(
        '.hero-playground-link'
      )!;
      expect(link.getAttribute('href')).toBe('#playground');
      expect(byId('playground')).toBeTruthy();

      for (const id of ['cddl-status', 'bytes-status']) {
        const status = byId(id);
        expect(status.getAttribute('role')).toBe('status');
        expect(status.getAttribute('aria-live')).toBe('polite');
        expect(status.getAttribute('aria-atomic')).toBe('true');
      }
    });
  });

  describe('CDN pane', () => {
    test('Format + Compact/Pretty indent option reformats the text', () => {
      const prettyLines = cmText('editor').split('\n').length;
      expect(prettyLines).toBeGreaterThan(5);

      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '';
      byId('format-btn').click();
      expect(cmText('editor').split('\n').length).toBeLessThanOrEqual(2);

      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '2';
      byId('format-btn').click();
      expect(cmText('editor').split('\n').length).toBeGreaterThan(5);
    });

    test('Keep number spelling preserves original int/float literals', async () => {
      const importNums = () =>
        uploadTo(
          'cdn-import-input',
          new File(['{"a": 0xff, "b": 1.5_1}'], 'nums.cdn', {
            type: 'text/plain',
          })
        );

      // Default: "Keep number spelling" is on, so the literal spelling
      // survives Format.
      await importNums();
      await vi.waitFor(() => expect(cmText('editor')).toContain('0xff'));
      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '';
      expect(byId<HTMLInputElement>('opt-number-format').checked).toBe(true);
      byId('format-btn').click();
      expect(cmText('editor')).toBe('{"a":0xff,"b":1.5_1}');

      // Re-import (format-btn already reformatted the editor text above) and
      // reformat again with "Keep number spelling" disabled.
      await importNums();
      await vi.waitFor(() => expect(cmText('editor')).toContain('0xff'));
      byId<HTMLInputElement>('opt-number-format').checked = false;
      byId('format-btn').click();
      expect(cmText('editor')).toBe('{"a":255,"b":1.5}');
    });

    test('Keep byte strings preserves original byte string literal spelling', async () => {
      const importBytes = () =>
        uploadTo(
          'cdn-import-input',
          new File(["h'48656c6c6f'"], 'bytes.cdn', { type: 'text/plain' })
        );

      // Default: "Keep byte strings" is on, so the literal spelling survives
      // Format instead of being rewritten to the printable-string form.
      await importBytes();
      await vi.waitFor(() => expect(cmText('editor')).toContain("h'"));
      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '';
      expect(byId<HTMLInputElement>('opt-byte-string').checked).toBe(true);
      byId('format-btn').click();
      expect(cmText('editor')).toBe("h'48656c6c6f'");

      await importBytes();
      await vi.waitFor(() => expect(cmText('editor')).toContain("h'"));
      byId<HTMLInputElement>('opt-byte-string').checked = false;
      byId('format-btn').click();
      expect(cmText('editor')).toBe("'Hello'");
    });

    test('Keep blank lines preserves a blank line between array entries', async () => {
      const importArray = () =>
        uploadTo(
          'cdn-import-input',
          new File(['[\n  1,\n  2,\n\n  3\n]'], 'blank-lines.cdn', {
            type: 'text/plain',
          })
        );

      // Default: "Keep blank lines" is on and indent defaults to 2 spaces,
      // so the blank line between 2 and 3 survives Format.
      await importArray();
      await vi.waitFor(() => expect(cmText('editor')).toContain('3'));
      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '2';
      expect(byId<HTMLInputElement>('opt-blank-lines').checked).toBe(true);
      byId('format-btn').click();
      expect(cmText('editor')).toBe('[\n  1,\n  2,\n\n  3\n]');

      // Off: with no blank line and no comments left to preserve, the flat
      // array collapses onto one line via the (default-on) "Inline leaf
      // containers" option.
      await importArray();
      await vi.waitFor(() => expect(cmText('editor')).toContain('3'));
      byId<HTMLInputElement>('opt-blank-lines').checked = false;
      byId('format-btn').click();
      expect(cmText('editor')).toBe('[1, 2, 3]');
      byId<HTMLInputElement>('opt-blank-lines').checked = true; // restore
    });

    test('Keep blank lines preserves a blank line between CBOR Sequence items', async () => {
      // Includes the blank line, unlike any formatted output this test
      // produces below — `waitFor` on this exact text (not just a
      // substring like "line", which the pre-import editor content already
      // has) proves the async file import actually landed before Format
      // runs, and specifically the version *with* the blank line.
      const raw = '{ "line": 1 }\n\n{ "line": 2 }';
      const importSeq = () =>
        uploadTo(
          'cdn-import-input',
          new File([raw], 'seq-blank-lines.cdn', { type: 'text/plain' })
        );

      // Each item is a single-entry map, which the (default-on) "Inline leaf
      // containers" option renders on one line regardless of indent; only
      // the blank line *between* the two Sequence items is under test here.
      await importSeq();
      await vi.waitFor(() => expect(cmText('editor')).toBe(raw));
      byId('format-opts-btn').click();
      expect(byId<HTMLInputElement>('opt-blank-lines').checked).toBe(true);
      byId('format-btn').click();
      expect(cmText('editor')).toBe('{"line": 1}\n\n{"line": 2}');

      await importSeq();
      await vi.waitFor(() => expect(cmText('editor')).toBe(raw));
      byId<HTMLInputElement>('opt-blank-lines').checked = false;
      byId('format-btn').click();
      expect(cmText('editor')).toBe('{"line": 1}\n{"line": 2}');
      byId<HTMLInputElement>('opt-blank-lines').checked = true; // restore
    });

    test('Format keeps the comments of text without any items', async () => {
      const raw = '  # a\n\n\n// b\n/ c /';
      await uploadTo(
        'cdn-import-input',
        new File([raw], 'comments.cdn', { type: 'text/plain' })
      );
      await vi.waitFor(() => expect(cmText('editor')).toBe(raw));
      byId('format-btn').click();
      expect(cmText('editor')).toBe('# a\n\n// b\n/ c /');

      // A record separator is blank space, but not for the tokenizer
      const separated = '\x1e# a\n\x1e# b';
      await uploadTo(
        'cdn-import-input',
        new File([separated], 'separated.cdn', { type: 'text/plain' })
      );
      await vi.waitFor(() => expect(cmText('editor')).not.toContain('/ c /'));
      byId('format-btn').click();
      expect(cmText('editor')).toBe('# a\n# b');
      await uploadTo(
        'cdn-import-input',
        new File([raw], 'comments.cdn', { type: 'text/plain' })
      );
      await vi.waitFor(() => expect(cmText('editor')).toBe(raw));

      // In another style
      const preserve = byId<HTMLInputElement>('opt-comments');
      const style = byId<HTMLSelectElement>('opt-comments-style');
      const wasStyle = style.value;
      preserve.checked = false;
      style.value = 'cdn-style';
      byId('format-btn').click();
      expect(cmText('editor')).toBe('# a\n\n# b\n/ c /');

      // Compact output has no comments, but the text isn't cleared
      byId<HTMLSelectElement>('opt-indent').value = '';
      byId('format-btn').click();
      expect(cmText('editor')).toBe('# a\n\n# b\n/ c /');

      preserve.checked = true; // restore
      style.value = wasStyle;
      byId<HTMLSelectElement>('opt-indent').value = '2';
    });

    test('record separators are not colored as errors, except within a literal', async () => {
      const colored = (color: string): (string | null)[] =>
        [...byId('editor').querySelectorAll(`.cdn-${color}`)].map(
          (el) => el.textContent
        );
      const load = (text: string): Promise<void> =>
        uploadTo(
          'cdn-import-input',
          new File([text], 'separated.cdn', { type: 'text/plain' })
        );

      await load('\x1e12\n\x1e"ab" # note\n\x1etrue\n');
      await vi.waitFor(() => expect(colored('atom')).toEqual(['true']));
      expect(colored('num')).toEqual(['12']);
      expect(colored('str')).toEqual(['"ab"']);
      expect(colored('comment')).toEqual(['# note']);
      expect(colored('invalid')).toEqual([]);

      await load('\x1e34\n\x1e"a\x1eb"\n');
      await vi.waitFor(() => expect(colored('num')).toEqual(['34']));
      expect(colored('str')).toEqual([]);
      expect(colored('invalid')).not.toEqual([]);
    });

    test('Compact indent ignores Keep blank lines between CBOR Sequence items', async () => {
      const raw = '{ "line": 1 }\n\n{ "line": 2 }';
      await uploadTo(
        'cdn-import-input',
        new File([raw], 'seq-blank-lines.cdn', { type: 'text/plain' })
      );
      // Waiting for the exact raw (blank-line-containing) text, not just a
      // substring like "line" that the pre-import editor content already
      // contains, confirms the async import landed before Format runs.
      await vi.waitFor(() => expect(cmText('editor')).toBe(raw));
      byId('format-opts-btn').click();
      expect(byId<HTMLInputElement>('opt-blank-lines').checked).toBe(true);
      byId<HTMLSelectElement>('opt-indent').value = ''; // Compact
      byId('format-btn').click();
      // Compact mode ignores Keep blank lines, same as it does for blank
      // lines inside a single item's own containers — the blank line
      // between the two Sequence items does not survive.
      expect(cmText('editor')).toBe('{"line":1}\n{"line":2}');
      byId<HTMLSelectElement>('opt-indent').value = '2'; // restore
    });

    test('individual preserve options sit directly in format-popover, not a nested submenu', () => {
      // Regression: these used to live inside their own "Individual preserve
      // options" submenu popover (a separate hideable element that needed
      // vertical room to open below the button). They're now plain checkboxes
      // in format-popover's own "Preserve" column, so no submenu element
      // exists at all.
      expect(byId('preserve-popover')).toBeNull();
      expect(byId('preserve-opts-btn')).toBeNull();

      byId('format-opts-btn').click();
      const formatPopover = byId('format-popover');
      expect(formatPopover.hidden).toBe(false);
      expect(formatPopover.contains(byId('opt-comments'))).toBe(true);
      expect(formatPopover.contains(byId('opt-preserve-all'))).toBe(true);

      // Clicking a preserve checkbox doesn't close format-popover.
      byId('opt-comments').click();
      expect(formatPopover.hidden).toBe(false);
      byId('opt-comments').click(); // restore

      // Clicking fully outside closes it.
      byId('editor').click();
      expect(formatPopover.hidden).toBe(true);
    });

    test('Preserve everything toggles all "Keep …" checkboxes together', () => {
      byId('format-opts-btn').click();
      const master = byId<HTMLInputElement>('opt-preserve-all');
      const ids = [
        'opt-comments',
        'opt-blank-lines',
        'opt-concat',
        'opt-byte-string',
        'opt-raw-string',
        'opt-number-format',
        'opt-app-sequence',
      ] as const;

      // Normalize to a known all-checked state first: earlier tests in this
      // file may have left individual boxes unchecked (the DOM is shared
      // across tests — see beforeAll above).
      for (const id of ids) {
        const box = byId<HTMLInputElement>(id);
        if (!box.checked) box.click();
      }
      expect(master.checked).toBe(true);
      expect(master.indeterminate).toBe(false);

      // Unchecking the master unchecks every "Keep …" checkbox.
      master.click();
      expect(master.checked).toBe(false);
      for (const id of ids)
        expect(byId<HTMLInputElement>(id).checked).toBe(false);

      // Checking the master re-checks every one.
      master.click();
      expect(master.checked).toBe(true);
      for (const id of ids)
        expect(byId<HTMLInputElement>(id).checked).toBe(true);

      // Unchecking a single option makes the master indeterminate.
      byId<HTMLInputElement>('opt-comments').click();
      expect(master.checked).toBe(false);
      expect(master.indeterminate).toBe(true);

      // Re-checking it makes the master fully checked again.
      byId<HTMLInputElement>('opt-comments').click();
      expect(master.checked).toBe(true);
      expect(master.indeterminate).toBe(false);
    });

    test('Choosing a notation unchecks the preserve option that would override it', async () => {
      byId('format-opts-btn').click();
      const master = byId<HTMLInputElement>('opt-preserve-all');
      if (!master.checked) master.click();
      const numberFormat = byId<HTMLInputElement>('opt-number-format');
      const byteString = byId<HTMLInputElement>('opt-byte-string');
      const choose = (id: string, value: string) => {
        const select = byId<HTMLSelectElement>(id);
        select.value = value;
        select.dispatchEvent(new Event('change'));
      };

      // intFormat → preserveNumberFormat, and Format now actually re-spells.
      await uploadTo(
        'cdn-import-input',
        new File(['[255, 1.5]'], 'nums.cdn', { type: 'text/plain' })
      );
      await vi.waitFor(() => expect(cmText('editor')).toContain('255'));
      byId<HTMLSelectElement>('opt-indent').value = '';
      choose('opt-int', 'hex');
      expect(numberFormat.checked).toBe(false);
      expect(byteString.checked).toBe(true);
      expect(master.indeterminate).toBe(true);
      byId('format-btn').click();
      expect(cmText('editor')).toBe('[0xff,1.5]');

      // Switching back does not re-check it (one-way).
      choose('opt-int', 'decimal');
      expect(numberFormat.checked).toBe(false);

      // floatFormat → preserveNumberFormat; bstrEncoding → preserveByteString.
      numberFormat.click();
      choose('opt-float', 'hex');
      expect(numberFormat.checked).toBe(false);
      choose('opt-bstr', 'base64');
      expect(byteString.checked).toBe(false);

      // encodingIndicators is deliberately not paired.
      numberFormat.click();
      choose('opt-enc-ind', 'always');
      expect(numberFormat.checked).toBe(true);

      choose('opt-float', 'decimal');
      choose('opt-bstr', 'hex');
      choose('opt-enc-ind', 'auto');
      if (!master.checked) master.click();
    });

    test('Copy button copies the CDN text to the clipboard', () => {
      const spy = vi.spyOn(Clipboard.prototype, 'writeText');
      byId('copy-cdn').click();
      expect(spy).toHaveBeenCalledWith(cmText('editor'));
    });

    test('Import replaces the editor text and resets the examples dropdown', async () => {
      byId<HTMLSelectElement>('examples').selectedIndex = 1;
      const file = new File(['{"greeting": "hi from import"}'], 'data.cdn', {
        type: 'text/plain',
      });
      await uploadTo('cdn-import-input', file);
      await vi.waitFor(
        () => expect(cmText('editor')).toContain('hi from import'),
        { timeout: 2000 }
      );
      expect(byId<HTMLSelectElement>('examples').selectedIndex).toBe(0);
    });

    test('Drag & drop a file onto the editor also imports it', async () => {
      const editorHost = byId('editor');
      const file = new File(['"dropped via drag and drop"'], 'dnd.cdn', {
        type: 'text/plain',
      });
      dispatchDrop(editorHost, file);
      await vi.waitFor(() =>
        expect(cmText('editor')).toContain('dropped via drag and drop')
      );
    });

    test('Export downloads a .cdn file with CRLF line endings', async () => {
      const dl = spyDownload();
      byId('cdn-export-btn').click();
      expect(dl.calls).toHaveLength(1);
      expect(dl.calls[0]!.filename).toBe('data.cdn');
      const text = await dl.calls[0]!.blob.text();
      expect(text).toBe(cmText('editor').replace(/\r\n?|\n/g, '\r\n'));
    });

    test('Share copies a #cdn= link that decodes back to the current text', () => {
      const spy = vi.spyOn(Clipboard.prototype, 'writeText');
      byId('share-btn').click();
      expect(location.hash).toMatch(/^#cdn=/);
      expect(spy).toHaveBeenCalledWith(location.href);
    });

    test('Extensions popover opens, locks built-ins, and persists a toggle', () => {
      const popover = byId('ext-popover');
      expect(popover.hidden).toBe(true);
      byId('ext-opts-btn').click();
      expect(popover.hidden).toBe(false);

      // Only the two static entries (h, b64 — core CDN syntax) are locked;
      // the rest of the "Built-in" group (dt, ip, cri, …) is togglable via
      // builtinExtensions, same as the "Additional" group.
      const builtinGroup = byId('ext-popover-builtin');
      const lockedChecks = builtinGroup.querySelectorAll(
        'input[type=checkbox][disabled]'
      );
      expect(lockedChecks.length).toBe(2);
      lockedChecks.forEach((c) =>
        expect((c as HTMLInputElement).checked).toBe(true)
      );
      expect(
        builtinGroup.querySelectorAll('input[type=checkbox]:not([disabled])')
          .length
      ).toBeGreaterThan(0);

      // e'...' groups with "Built-in", not "Additional", even though it's
      // not a fixed CborExtension like the rest of that group — see
      // EXTENSION_ENTRIES's own doc.
      expect(builtinGroup.contains(byId('ext-eref'))).toBe(true);
      expect(byId('ext-eref').closest('label')?.textContent?.trim()).toBe('e');

      const hashCheckbox = byId<HTMLInputElement>('ext-hash');
      expect(hashCheckbox.checked).toBe(true);
      hashCheckbox.click();
      expect(hashCheckbox.checked).toBe(false);

      // Outside click closes the popover; state survives the close.
      document.body.click();
      expect(popover.hidden).toBe(true);
      byId('ext-opts-btn').click();
      expect(byId<HTMLInputElement>('ext-hash').checked).toBe(false);

      // Restore default state for later tests.
      byId<HTMLInputElement>('ext-hash').click();
      document.body.click();
    });
  });

  describe('CBOR pane', () => {
    // Earlier CDN-pane tests leave arbitrary content loaded (imports,
    // drag & drop); reload the default example — a map, which several
    // assertions below depend on — before each test, back on Annotated.
    beforeEach(async () => {
      byId<HTMLSelectElement>('examples').value = EXAMPLES[0]!.name;
      byId<HTMLSelectElement>('examples').dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(cmText('editor')).toBe(EXAMPLES[0]!.cdn));
      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test('mode tabs switch the visible view', () => {
      const tabs =
        document.querySelectorAll<HTMLButtonElement>('.mode-tabs .tab');
      const byMode = (mode: string) =>
        [...tabs].find((t) => t.dataset.mode === mode)!;

      expect(byMode('annotated').getAttribute('aria-selected')).toBe('true');
      expect(byMode('annotated').tabIndex).toBe(0);
      expect(byMode('plain').getAttribute('aria-selected')).toBe('false');
      expect(byMode('plain').tabIndex).toBe(-1);

      // The tab labeled "Hex" is the `plain` mode; hexview stays visible
      // for both `annotated` and `plain` (renderBytesPane switches its
      // rendering, not its visibility, between the two).
      byMode('annotated').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
      expect(byId('hexview').hidden).toBe(false);
      expect(byId('js-view').hidden).toBe(true);
      expect(byMode('plain').classList.contains('is-active')).toBe(true);
      expect(byMode('plain').getAttribute('aria-selected')).toBe('true');
      expect(byMode('plain').tabIndex).toBe(0);
      expect(byMode('annotated').getAttribute('aria-selected')).toBe('false');
      expect(byMode('annotated').tabIndex).toBe(-1);

      byMode('js').click();
      expect(byId('js-view').hidden).toBe(false);
      expect(byId('hexview').hidden).toBe(true);
      expect(byMode('js').getAttribute('aria-selected')).toBe('true');

      byMode('edit').click();
      expect(byId('bytes-edit-wrap').hidden).toBe(false);
      expect(byId('copy-bytes').hasAttribute('disabled')).toBe(true);

      byMode('annotated').click();
      expect(byId('hexview').hidden).toBe(false);
      expect(byId('copy-bytes').hasAttribute('disabled')).toBe(false);
    });

    test('Copy bytes copies the annotated hex dump', () => {
      const spy = vi.spyOn(Clipboard.prototype, 'writeText');
      byId('copy-bytes').click();
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0]![0]).toContain('Map of length');
    });

    test('Import decodes a .cbor file into the CDN editor', async () => {
      const bytes = CBOR.encode({ imported: true, n: 7 });
      const file = new File([bytes.buffer as ArrayBuffer], 'data.cbor', {
        type: 'application/cbor',
      });
      await uploadTo('import-input', file);
      await vi.waitFor(() => expect(cmText('editor')).toContain('imported'), {
        timeout: 2000,
      });
      expect(cmText('editor')).toContain('true');
      await vi.waitFor(() =>
        expect(byId('byte-count').textContent).toMatch(
          new RegExp(`${bytes.length} bytes?`)
        )
      );
    });

    test('Drag & drop a .cbor file onto the hex view also imports it', async () => {
      const bytes = CBOR.encode('dropped bytes');
      const file = new File([bytes.buffer as ArrayBuffer], 'dnd.cbor', {
        type: 'application/cbor',
      });
      dispatchDrop(byId('hexview'), file);
      await vi.waitFor(() =>
        expect(cmText('editor')).toContain('dropped bytes')
      );
    });

    test('Export downloads a .cbor file matching the displayed byte count', () => {
      const dl = spyDownload();
      byId('export-btn').click();
      expect(dl.calls).toHaveLength(1);
      expect(dl.calls[0]!.filename).toBe('data.cbor');
      const displayed = byId('byte-count').textContent!;
      const expectedLength = Number(/(\d+) bytes?/.exec(displayed)![1]);
      expect(dl.calls[0]!.blob.size).toBe(expectedLength);
    });

    /**
     * The Edit tab is a CodeMirror instance (see hex-edit-highlight.ts), not
     * a plain <textarea>, so its content is driven through the same
     * `page.elementLocator(...).fill()` user-event path real typing goes
     * through — not `.value =` — to actually exercise CodeMirror's own
     * change pipeline (and therefore the app's onDocChanged listener).
     */
    function hexEditContent(): Element {
      return document.querySelector('#bytes-edit-host .cm-content')!;
    }

    test('Edit mode decodes a typed hex dump back into CDN', async () => {
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      const hex = bytesToHexString(CBOR.encode({ fromHex: 1 }));
      await page.elementLocator(hexEditContent()).fill(hex);
      await vi.waitFor(() => expect(cmText('editor')).toContain('fromHex'), {
        timeout: 2000,
      });
      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test('Pasting a hex dump onto the hex view converts it, or shows why not', async () => {
      byId<HTMLSelectElement>('opt-indent').value = '';
      const paste = (text: string): void => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        byId('hexview').dispatchEvent(
          new ClipboardEvent('paste', { clipboardData, cancelable: true })
        );
      };
      paste('82 01 -- not "cafe"\n   02');
      await vi.waitFor(() => expect(cmText('editor')).toBe('[1,2]'));
      paste('f8 01');
      expect(cmText('editor')).toBe('simple(1)');
      await vi.waitFor(() =>
        expect(byId('bytes-status').textContent).toMatch(/^1 warning — /)
      );
      paste('zz');
      expect(byId('bytes-status').textContent).toContain('Invalid hex token');
      expect(byId('byte-count').textContent).toBe('');
      expect(cmText('editor')).toBe('simple(1)');
    });

    test('a CBOR Sequence shows, copies and exports all of its items', async () => {
      const copied = vi.spyOn(Clipboard.prototype, 'writeText');
      const dl = spyDownload();
      const bytes = new Uint8Array([0x01, 0x61, 0x61, 0x81, 0xf5]);
      dispatchDrop(byId('hexview'), new File([bytes], 'a.cborseq'));
      await vi.waitFor(() =>
        expect(byId('byte-count').textContent).toBe('· 5 bytes (3 items)')
      );
      expect(cmText('editor')).toBe('1\n"a"\n[true]');
      byId('copy-bytes').click();
      const dump = copied.mock.calls[0]![0];
      expect(dump).toContain('Array of length 1');
      expect(
        [...CBOR.fromHexDumpSeq(dump)].flatMap((item) => [...item.toCBOR()])
      ).toEqual([...bytes]);
      byId('export-btn').click();
      expect(dl.calls[0]!.filename).toBe('data.cborseq');
      expect(dl.calls[0]!.blob.type).toBe('application/cbor-seq');
      expect(new Uint8Array(await dl.calls[0]!.blob.arrayBuffer())).toEqual(
        bytes
      );

      byId('tab-js').click();
      expect(byId('js-view').textContent).toBe(
        '1\n─────\n"a"\n─────\n[\n  true\n]'
      );
      expect(byId('js-view').querySelector('.cdn-str')!.textContent).toBe(
        '"a"'
      );
      byId('tab-annotated').click();
    });

    test('Edit mode colors the bytes of an annotated dump, not its comments', async () => {
      byId<HTMLSelectElement>('opt-indent').value = '';
      byId('tab-edit').click();
      await page
        .elementLocator(hexEditContent())
        .fill('82 # "cafe" ca fe\n 6161 / 61 / -- 02\n 02');
      await vi.waitFor(() => expect(cmText('editor')).toBe('["a",2]'), {
        timeout: 2000,
      });
      const colored = (): string[] =>
        [...byId('bytes-edit-host').querySelectorAll('.hex-span')].map(
          (span) => `${span.textContent} ${span.className}`
        );
      await vi.waitFor(() =>
        expect(colored()).toEqual([
          '82 hex-span mt4 role-head',
          '61 hex-span mt3 role-head',
          '61 hex-span mt3 role-payload',
          '02 hex-span mt0 role-head',
        ])
      );
      byId('tab-annotated').click();
    });

    describe('with the Edit tab open, the CDN keeps its comments and spellings', () => {
      const cdn = '# note\n[0x01, 2]';
      const cdnEditor = (): Element =>
        document.querySelector('#editor .cm-content')!;
      /** Longer than all debounces in a row: hex 300 ms, CDN and CDDL 200 ms. */
      const settle = (): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, 600));

      beforeEach(() => byId('tab-edit').click());

      afterEach(async () => {
        await settle();
        if (byId('cddl-toggle-btn').getAttribute('aria-pressed') === 'true')
          byId('cddl-toggle-btn').click();
        byId('tab-annotated').click();
      });

      test('when an example is selected', async () => {
        const example = EXAMPLES[1]!;
        expect(example.cdn).toContain('#');
        byId<HTMLSelectElement>('examples').value = example.name;
        byId('examples').dispatchEvent(new Event('change'));
        await settle();
        expect(cmText('editor')).toBe(example.cdn);
      });

      test('when the schema is opened, edited, replaced and closed', async () => {
        await page.elementLocator(cdnEditor()).fill(cdn);
        await settle();
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe(cdn);
        await page
          .elementLocator(document.querySelector('#cddl-editor .cm-content')!)
          .fill('a = any');
        await settle();
        expect(cmText('editor')).toBe(cdn);
        dispatchDrop(byId('cddl-editor'), new File(['b = any'], 'b.cddl'));
        await vi.waitFor(() => expect(cmText('cddl-editor')).toBe('b = any'));
        await settle();
        expect(cmText('editor')).toBe(cdn);
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe(cdn);
        expect(cmText('bytes-edit-host')).toBe('82 01 02');
      });

      test('when it cannot be parsed yet', async () => {
        await page.elementLocator(cdnEditor()).fill('[1, # note');
        await settle();
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe('[1, # note');
      });

      test.each([
        ['typed', () => page.elementLocator(cdnEditor()).fill(cdn)],
        [
          'loaded',
          () => dispatchDrop(byId('editor'), new File([cdn], 'a.cdn')),
        ],
      ])('when it is %s while typed hex still waits', async (_, change) => {
        await page.elementLocator(hexEditContent()).fill('83 01 02 03');
        await change();
        await settle();
        expect(cmText('editor')).toBe(cdn);
        expect(cmText('bytes-edit-host')).toBe('82 01 02');
      });

      const dropCbor = (...bytes: number[]): void =>
        dispatchDrop(
          byId('bytes-edit-wrap'),
          new File([new Uint8Array(bytes)], 'a.cbor')
        );
      const blur = (): void =>
        (document.activeElement as HTMLElement | null)?.blur();

      test('when a file cannot be decoded while typed hex still waits', async () => {
        await page.elementLocator(cdnEditor()).fill(cdn);
        await settle();
        await page.elementLocator(hexEditContent()).fill('83 01 02 03');
        dropCbor(0x82, 1);
        await settle();
        expect(byId('bytes-status').textContent).toContain('unexpected end');
        expect(cmText('editor')).toBe(cdn);
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe(cdn);
        expect(cmText('bytes-edit-host')).toBe('82 01 02');
      });

      test('when a file cannot be decoded after another one was', async () => {
        dropCbor(1);
        await vi.waitFor(() => expect(cmText('editor')).toBe('1'));
        dropCbor(0x82, 1);
        await vi.waitFor(() =>
          expect(byId('bytes-status').textContent).toContain('unexpected end')
        );
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe('1');
        expect(cmText('bytes-edit-host')).toBe('01');
      });

      test.each([
        ['.cdn', () => dispatchDrop(byId('editor'), new File([''], 'a.cdn'))],
        ['.cbor', () => dropCbor()],
      ])(
        'when an empty %s file replaces an empty text while typed hex waits',
        async (_, load) => {
          await page.elementLocator(cdnEditor()).fill('');
          await settle();
          await page.elementLocator(hexEditContent()).fill('03');
          load();
          await settle();
          expect(cmText('editor')).toBe('');
          expect(cmText('bytes-edit-host')).toBe('');
        }
      );

      test('when invalid hex is typed before an earlier change is shown', async () => {
        const typeInvalid = async (): Promise<void> => {
          await page.elementLocator(hexEditContent()).fill('zz');
          blur();
          await settle();
          expect(byId('bytes-status').textContent).toContain('Invalid hex');
          expect(cmText('bytes-edit-host')).toBe('zz');
        };
        // The change comes from hex itself, or from the CDN editor
        await page.elementLocator(hexEditContent()).fill('01');
        await vi.waitFor(() => expect(cmText('editor')).toBe('1'));
        await typeInvalid();
        expect(cmText('editor')).toBe('1');
        await page.elementLocator(cdnEditor()).fill(cdn);
        await typeInvalid();
        byId('cddl-toggle-btn').click();
        byId('ext-dt').click();
        byId('ext-dt').click();
        expect(cmText('bytes-edit-host')).toBe('zz');
        expect(cmText('editor')).toBe(cdn);
      });

      test('and typed hex still waiting survives a look at another tab', async () => {
        dropCbor(1);
        await vi.waitFor(() => expect(cmText('bytes-edit-host')).toBe('01'));
        await page.elementLocator(hexEditContent()).fill('02');
        byId('tab-js').focus();
        byId('tab-js').click();
        byId('tab-edit').click();
        expect(cmText('bytes-edit-host')).toBe('02');
        byId('cddl-toggle-btn').click();
        expect(cmText('editor')).toBe('2');
        await settle();
        expect(cmText('editor')).toBe('2');
        expect(cmText('bytes-edit-host')).toBe('02');
      });

      test('and an error is gone once the hex is cleared', async () => {
        await page.elementLocator(cdnEditor()).fill('');
        await settle();
        await page.elementLocator(hexEditContent()).fill('zz');
        await settle();
        expect(byId('bytes-status').hidden).toBe(false);
        await page.elementLocator(hexEditContent()).fill('');
        await settle();
        expect(byId('bytes-status').hidden).toBe(true);
      });

      test('when the hex is invalid, which stays as it was typed', async () => {
        await page.elementLocator(cdnEditor()).fill(cdn);
        await settle();
        await page.elementLocator(hexEditContent()).fill('83 01 zz');
        await vi.waitFor(() =>
          expect(byId('bytes-status').textContent).toContain('Invalid hex')
        );
        blur();
        for (let i = 0; i < 2; i++) {
          byId('cddl-toggle-btn').click();
          expect(cmText('bytes-edit-host')).toBe('83 01 zz');
          expect(cmText('editor')).toBe(cdn);
        }
        // Another tab shows the bytes of the CDN again, which end the typing
        byId('tab-js').click();
        byId('cddl-toggle-btn').click();
        byId('tab-edit').click();
        byId('cddl-toggle-btn').click();
        expect(cmText('bytes-edit-host')).toBe('82 01 02');
        expect(cmText('editor')).toBe(cdn);
      });
    });

    test('offsets are right in files with CRLF or CR line endings', async () => {
      dispatchDrop(
        byId('editor'),
        new File(['# note\r\n[123,456]'], 'crlf.cdn')
      );
      await vi.waitFor(() =>
        expect(cmText('editor')).toBe('# note\n[123,456]')
      );
      byId('hexview').querySelectorAll<HTMLElement>('.hex-bytes')[1]!.click();
      expect(getSelection()!.toString()).toBe('123');

      byId('cddl-toggle-btn').click();
      dispatchDrop(
        byId('cddl-editor'),
        new File(['; test\r\na = int'], 'crlf.cddl')
      );
      await vi.waitFor(() =>
        expect(cmText('cddl-editor')).toBe('; test\na = int')
      );
      expect(
        byId('cddl-editor').querySelector('.validation-error')!.textContent
      ).toBe('int');
      byId('cddl-toggle-btn').click();

      dispatchDrop(byId('editor'), new File(['# note\r1'], 'cr.cdn'));
      await vi.waitFor(() => expect(cmText('editor')).toBe('# note\n1'));
      expect(byId('byte-count').textContent).toBe('· 1 byte');
    });

    test('Edit mode shows the bytes of a file dropped onto it while it has the focus', async () => {
      byId<HTMLSelectElement>('opt-indent').value = '';
      byId('tab-edit').click();
      await page.elementLocator(hexEditContent()).fill('82 01 02');
      await vi.waitFor(() => expect(cmText('editor')).toBe('[1,2]'));
      dispatchDrop(
        byId('bytes-edit-wrap'),
        new File([new Uint8Array([0x83, 1, 2, 3])], 'a.cbor')
      );
      await vi.waitFor(() => expect(cmText('editor')).toBe('[1,2,3]'));
      expect(cmText('bytes-edit-host')).toBe('83 01 02 03');
      // Converts the bytes again under the new schema state
      byId('cddl-toggle-btn').click();
      expect(cmText('editor')).toBe('[1,2,3]');
      byId('cddl-toggle-btn').click();
      expect(cmText('editor')).toBe('[1,2,3]');
      byId('tab-annotated').click();
    });

    test('Edit mode honors the CDN format options (inline leaf containers, Compact indent)', async () => {
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      const hex = '84 18 74 19 03 af 18 ea 19 97 89';

      // A prior failed run of this test can leave opt-indent at Compact;
      // force the known starting state instead of assuming it.
      byId<HTMLSelectElement>('opt-indent').value = '2';

      // Default options have "Inline leaf containers" checked, so a flat
      // array of scalars decoded from pasted bytes must stay on one line.
      // (The default example's "IDs" field already contains this same array,
      // so wait for the exact single-line replacement rather than a substring
      // match, which the stale pre-conversion text would also satisfy.)
      await page.elementLocator(hexEditContent()).fill(hex);
      await vi.waitFor(
        () => expect(cmText('editor')).toBe('[116, 943, 234, 38793]'),
        { timeout: 2000 }
      );

      // Compact indent must also flow through to the bytes → CDN conversion.
      // Re-filling (rather than re-dispatching a bare 'input' event, which
      // doesn't apply to a CodeMirror doc with no textual change) is what
      // forces onDocChanged to re-run hexDumpToCdnText under the new option.
      byId('format-opts-btn').click();
      byId<HTMLSelectElement>('opt-indent').value = '';
      await page.elementLocator(hexEditContent()).fill('');
      await page.elementLocator(hexEditContent()).fill(hex);
      await vi.waitFor(
        () => expect(cmText('editor')).toBe('[116,943,234,38793]'),
        { timeout: 2000 }
      );

      byId<HTMLSelectElement>('opt-indent').value = '2';
      byId('format-opts-btn').click();
      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });
  });

  describe('CDDL pane', () => {
    test('the toggle switch opens the pane and validates the matching example', async () => {
      const toggle = byId('cddl-toggle-btn');
      const pane = document.querySelector('.pane-cddl')!;
      // A prior test may have left non-default CDN loaded; the default
      // example is what the initial CDDL schema was written to match.
      byId<HTMLSelectElement>('examples').value = EXAMPLES[0]!.name;
      byId<HTMLSelectElement>('examples').dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(cmText('editor')).toBe(EXAMPLES[0]!.cdn));

      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      toggle.click();
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(pane.hasAttribute('hidden')).toBe(false);
      // Toggling reflects into the URL, so reloading/copying it reproduces
      // the pane state.
      expect(new URLSearchParams(location.search).get('cddl')).toBe('1');

      const status = byId('cddl-status');
      expect(status.hidden).toBe(false);
      expect(status.className).toContain('ok');
      expect(status.textContent).toContain('valid');
    });

    test('Format + Compact/Pretty indent option reformats the schema', () => {
      const prettyLines = cmText('cddl-editor').split('\n').length;
      expect(prettyLines).toBeGreaterThan(3);

      byId('cddl-format-opts-btn').click();
      byId<HTMLSelectElement>('cddl-opt-indent').value = '';
      byId('cddl-format-btn').click();
      const compactLines = cmText('cddl-editor').split('\n').length;
      expect(compactLines).toBeLessThan(prettyLines);

      byId('cddl-format-opts-btn').click();
      byId<HTMLSelectElement>('cddl-opt-indent').value = '2';
      byId('cddl-format-btn').click();
      // Not necessarily the exact original line count: an inline comment
      // on a group entry (e.g. "; tag 1 = epoch-based date/time") can be
      // hoisted differently across a compact/pretty round trip (see
      // src/cddl/writer.ts's module doc) — only the direction matters here.
      expect(cmText('cddl-editor').split('\n').length).toBeGreaterThan(
        compactLines
      );
    });

    test('Copy button copies the schema text to the clipboard', () => {
      const spy = vi.spyOn(Clipboard.prototype, 'writeText');
      byId('copy-cddl').click();
      expect(spy).toHaveBeenCalledWith(cmText('cddl-editor'));
    });

    test('Import loads a new schema, resets examples, and re-validates', async () => {
      byId<HTMLSelectElement>('examples').selectedIndex = 2;
      const file = new File(
        ['root = { name: tstr, ? age: uint }'],
        'schema.cddl',
        { type: 'text/plain' }
      );
      await uploadTo('cddl-import-input', file);
      await vi.waitFor(
        () => expect(cmText('cddl-editor')).toContain('root ='),
        { timeout: 2000 }
      );
      expect(byId<HTMLSelectElement>('examples').selectedIndex).toBe(0);
      // The default example's CDN no longer satisfies this unrelated schema.
      const status = byId('cddl-status');
      expect(status.className).toContain('error');
    });

    test('Drag & drop a .cddl file onto the editor also imports it', async () => {
      const file = new File(['dropped-rule = tstr'], 'dnd.cddl', {
        type: 'text/plain',
      });
      dispatchDrop(byId('cddl-editor'), file);
      await vi.waitFor(() =>
        expect(cmText('cddl-editor')).toContain('dropped-rule')
      );
    });

    test('Export downloads a .cddl file with CRLF line endings', async () => {
      const dl = spyDownload();
      byId('cddl-export-btn').click();
      expect(dl.calls).toHaveLength(1);
      expect(dl.calls[0]!.filename).toBe('schema.cddl');
      const text = await dl.calls[0]!.blob.text();
      expect(text).toBe(cmText('cddl-editor').replace(/\r\n?|\n/g, '\r\n'));
    });

    test('the toggle switch closes the pane and clears the status', () => {
      const toggle = byId('cddl-toggle-btn');
      const pane = document.querySelector('.pane-cddl')!;
      toggle.click();
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(pane.hasAttribute('hidden')).toBe(true);
      expect(byId('cddl-status').hidden).toBe(true);
      expect(new URLSearchParams(location.search).get('cddl')).toBe('0');
    });

    test('selecting an example that requires CDDL opens the pane and persists ?cddl=1', async () => {
      // Starting state, left by the previous test: pane closed, ?cddl=0 —
      // exactly the state a user who manually closed the pane earlier would
      // be in (see the bug this guards against, below).
      expect(byId('cddl-toggle-btn').getAttribute('aria-pressed')).toBe(
        'false'
      );
      expect(new URLSearchParams(location.search).get('cddl')).toBe('0');

      const eRefExample = EXAMPLES.find((s) => s.requiresCddl);
      expect(eRefExample).toBeDefined();
      byId<HTMLSelectElement>('examples').value = eRefExample!.name;
      byId<HTMLSelectElement>('examples').dispatchEvent(new Event('change'));

      const toggle = byId('cddl-toggle-btn');
      const pane = document.querySelector('.pane-cddl')!;
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(pane.hasAttribute('hidden')).toBe(false);
      // Must be persisted the same way an explicit toggle click is (not just
      // opened in memory) — otherwise a stale ?cddl=0 from an earlier manual
      // close would win over the schema a Share link taken right after this
      // carries in its hash, and reloading that link would reproduce the
      // pane closed (e'...' unresolved) instead of what was actually shown.
      expect(new URLSearchParams(location.search).get('cddl')).toBe('1');

      const status = byId('cddl-status');
      expect(status.className).toContain('ok');
      expect(status.textContent).toContain('valid');
      // The e'...' external references convert cleanly once the schema is
      // active — no missing-extension warning on the bytes side either.
      expect(byId('bytes-status').hidden).toBe(true);
      // Nor as a lint squiggle in the CDN editor itself — this runs its own,
      // independent parse (see createCdnLinter()), which needs to be told
      // about the active schema separately from the bytes-pane conversion.
      await vi.waitFor(() => {
        expect(
          byId('editor').querySelector('.cm-lint-marker-warning')
        ).toBeNull();
      });

      // A Share link taken right now must carry the schema, so a fresh load
      // of it can reproduce this exact state (readCddlOpenParam prioritizes
      // ?cddl= over the hash's own presence — see main.ts's initCddlPane).
      const spy = vi.spyOn(Clipboard.prototype, 'writeText');
      byId('share-btn').click();
      expect(location.hash).toMatch(/^#cdn=[^&]*&cddl=/);
      expect(spy).toHaveBeenCalledWith(location.href);
    });

    test('JS tab: schema-named keys render by name, not as MapEntries', async () => {
      // Continues from the previous test: e-ref example's schema active.
      // The JS pane renders `binAsts` — decoded straight from the *encoded
      // bytes*, not the already-annotated CDN AST — so this only passes if
      // convertCdn() itself re-annotates the binary side too (see
      // annotateIfValid() in convert.ts); before that fix, none of the three
      // keys were object-eligible (still plain -1/-3/-4 CborNint) and
      // 'auto' fell back to `MapEntries [ [-1]: ... ]` instead of a plain
      // object with the schema's own names.
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=js]')!
        .click();
      // gp_enc_alg's and hkdf's own values are &(name: value) used as a
      // *value*'s own type (a closed choice of named integer constants),
      // not a member key — they stay the integer (10, 5) in toJS(), not
      // the name ("AES-CCM-16-64-128", "HMAC-256-256"); see
      // ToJSOptions.eRefKeys.
      expect(byId('js-view').textContent).toBe(
        '{\n' +
          '  "group_mode": true,\n' +
          '  "gp_enc_alg": 10,\n' +
          '  "hkdf": 5\n' +
          '}'
      );

      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test("unchecking the e'...' extension makes e'hkdf' unresolved even with the schema active", async () => {
      // Continues from the previous test: e-ref example loaded, pane open,
      // no squiggle. The e'...' checkbox (Extensions popover) gates
      // createERefExtension() registration independently of whether the
      // CDDL pane itself is open — see isERefEnabled() in ui/toolbar.ts.
      byId('ext-opts-btn').click();
      const erefCheckbox = byId<HTMLInputElement>('ext-eref');
      expect(erefCheckbox.checked).toBe(true);
      erefCheckbox.click();
      document.body.click();

      expect(byId('bytes-status').hidden).toBe(false);
      expect(byId('bytes-status').textContent).toContain(
        "app-string prefix 'e'"
      );
      await vi.waitFor(() => {
        expect(
          byId('editor').querySelector('.cm-lint-marker-warning')
        ).not.toBeNull();
      });

      // Re-checking it resolves e'...' again, same as before.
      byId('ext-opts-btn').click();
      byId<HTMLInputElement>('ext-eref').click();
      document.body.click();
      expect(byId('bytes-status').hidden).toBe(true);
      await vi.waitFor(() => {
        expect(
          byId('editor').querySelector('.cm-lint-marker-warning')
        ).toBeNull();
      });
    });

    test("Format respects the e'...' checkbox too, not just the live conversion", async () => {
      // Continues from the previous test: e-ref example's schema active,
      // e'...' checkbox re-checked. formatCdnText() (main.ts's format-btn
      // handler) used to always pass the library's own `cddl` option
      // directly, which registers/annotates e'...' unconditionally — this
      // exercises that it now goes through the same isERefEnabled() gate
      // convertCdn()/hexDumpToCdnText() already use.
      await uploadTo(
        'cdn-import-input',
        new File(['{-1: 5}'], 'bare.cdn', { type: 'text/plain' })
      );
      await vi.waitFor(() => expect(cmText('editor')).toContain('-1'));

      byId('ext-opts-btn').click();
      byId<HTMLInputElement>('ext-eref').click();
      document.body.click();

      byId('format-btn').click();
      // Not auto-annotated to e'hkdf' — e'...' is off, even though the
      // schema is still active and would otherwise annotate it.
      expect(cmText('editor').replace(/\s+/g, '')).toBe('{-1:5}');

      byId('ext-opts-btn').click();
      byId<HTMLInputElement>('ext-eref').click();
      document.body.click();

      byId('format-btn').click();
      expect(cmText('editor').replace(/\s+/g, '')).toBe(
        `{e'hkdf':e'HMAC-256-256'}`
      );
    });

    test('closing the CDDL pane brings back the missing-extension squiggle', async () => {
      // Continues from the previous test: e-ref example loaded, pane open,
      // no squiggle. Closing it should make e'hkdf' unresolved again, in
      // the editor's own lint pass just as much as in the bytes pane.
      byId('cddl-toggle-btn').click();
      expect(byId('cddl-toggle-btn').getAttribute('aria-pressed')).toBe(
        'false'
      );
      await vi.waitFor(() => {
        expect(
          byId('editor').querySelector('.cm-lint-marker-warning')
        ).not.toBeNull();
      });
      expect(byId('bytes-status').hidden).toBe(false);
      expect(byId('bytes-status').textContent).toContain(
        "app-string prefix 'e'"
      );

      // Reopening restores both.
      byId('cddl-toggle-btn').click();
      await vi.waitFor(() => {
        expect(
          byId('editor').querySelector('.cm-lint-marker-warning')
        ).toBeNull();
      });
      expect(byId('bytes-status').hidden).toBe(true);
    });

    test("Edit tab: typing bytes for a schema-named key annotates it as e'group_mode' in the CDN pane", async () => {
      // Continues from the previous test: e-ref example's schema active.
      // Typed hex decodes to {-3: true} — the bare integer key this same
      // schema names, with a plain bool *value* (group_mode's own value
      // type isn't an enum, so only the key annotates here — see the next
      // test for a value that does) — and hexDumpToCdnText() (unlike the
      // read-only Annotated/Hex views, which deliberately render raw values
      // via appPrefix: false) must annotate it the same way the CDN pane's
      // own conversion does. The CDN editor already contains "e'group_mode'"
      // from the still-loaded example text itself, so the wait below polls
      // for the exact expected result rather than a loose substring match
      // that the stale content would already satisfy.
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      await page
        .elementLocator(document.querySelector('#bytes-edit-host .cm-content')!)
        .fill('a1 22 f5');
      // Normalized against whitespace: an earlier CDN-pane test may have
      // left the Compact/Pretty indent option on Pretty, and this test
      // isn't about which one — only that the value itself annotated.
      await vi.waitFor(
        () =>
          expect(cmText('editor').replace(/\s+/g, '')).toBe(
            `{e'group_mode':true}`
          ),
        { timeout: 2000 }
      );

      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test("Edit tab: typing bytes for a schema-named value (a closed &(name: value) choice) annotates it as e'HMAC-256-256' too", async () => {
      // Continues from the previous test: e-ref example's schema active.
      // Typed hex decodes to {-1: 5} — hkdf's own value type is
      // &(HMAC-256-64: 4, HMAC-256-256: 5, …), a closed choice of named
      // integer constants, so annotateERefKeys() labels the *value* too,
      // not just the key — see eRefValueFor() in extensions/eref.ts.
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      await page
        .elementLocator(document.querySelector('#bytes-edit-host .cm-content')!)
        .fill('a1 20 05');
      await vi.waitFor(
        () =>
          expect(cmText('editor').replace(/\s+/g, '')).toBe(
            `{e'hkdf':e'HMAC-256-256'}`
          ),
        { timeout: 2000 }
      );

      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test('toggling CDDL while the Edit tab is active reconverts without corrupting the typed hex', async () => {
      // Continues from the previous test: e-ref example's schema active.
      // Stay on the Edit tab (not the previous test's own ending state —
      // re-establish it explicitly so this test doesn't depend on that).
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      const hex = 'a1 20 05';
      await page
        .elementLocator(document.querySelector('#bytes-edit-host .cm-content')!)
        .fill(hex);
      await vi.waitFor(() =>
        expect(cmText('editor').replace(/\s+/g, '')).toBe(
          `{e'hkdf':e'HMAC-256-256'}`
        )
      );
      expect(cmText('bytes-edit-host')).toBe(hex);
      // Explicitly blurred (not just "some other element gets clicked
      // next") — the corruption this test guards against only happens
      // while hexEditEditor.hasFocus is false (see main.ts's own
      // keepsHexEditText()), and a plain
      // DOM .click() below isn't guaranteed to shift focus as reliably as
      // a real user click would.
      (document.activeElement as HTMLElement | null)?.blur();

      // Closing the schema: the CDN side falls back to cpa999 (same as any
      // other unresolved app-extension without a registered handler), but
      // the reader's own typed hex must survive completely unchanged —
      // this is *their* input, not a reflection of whatever the CDN side
      // currently makes of it.
      byId('cddl-toggle-btn').click();
      await vi.waitFor(() =>
        expect(cmText('editor').replace(/\s+/g, '')).toBe(`{-1:5}`)
      );
      expect(cmText('bytes-edit-host')).toBe(hex);

      // Reopening restores the annotation — still without touching the hex.
      byId('cddl-toggle-btn').click();
      await vi.waitFor(() =>
        expect(cmText('editor').replace(/\s+/g, '')).toBe(
          `{e'hkdf':e'HMAC-256-256'}`
        )
      );
      expect(cmText('bytes-edit-host')).toBe(hex);

      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });

    test('emptying the Edit tab, then immediately toggling CDDL, leaves both it and the CDN pane empty', async () => {
      // Continues from the previous test: e-ref example's schema active.
      document
        .querySelector<HTMLButtonElement>('.mode-tabs .tab[data-mode=edit]')!
        .click();
      const hexLocator = page.elementLocator(
        document.querySelector('#bytes-edit-host .cm-content')!
      );
      await hexLocator.fill('a1 20 05');
      await vi.waitFor(() =>
        expect(cmText('editor').replace(/\s+/g, '')).toBe(
          `{e'hkdf':e'HMAC-256-256'}`
        )
      );

      // Empty is a legitimate value of the reader's own input, same as any
      // other — toggle right away, *before* the 300ms debounced
      // reconversion (convertHexEditText) has a chance to run, so this
      // exercises the exact race: the CDN editor still holds its old,
      // non-empty text at the moment onSchemaChanged's own update() call
      // reconverts it under the new schema state.
      await hexLocator.fill('');
      (document.activeElement as HTMLElement | null)?.blur();
      byId('cddl-toggle-btn').click();

      // Checked synchronously, not via vi.waitFor: onSchemaChanged's own
      // restore-and-reconvert is entirely synchronous (no debounce), so a
      // correct fix leaves both panes empty the instant click() returns.
      // Polling instead would also pass by coincidence once the *separate*,
      // unrelated ~500ms debounce chain (convertHexEditText's own 300ms +
      // the CDN editor's onDocChanged 200ms) eventually clears both panes
      // on its own — masking exactly the bug this guards against, which is
      // about that immediate synchronous instant, not eventual convergence.
      expect(cmText('bytes-edit-host')).toBe('');
      expect(cmText('editor')).toBe('');

      // Reopen — later tests in this describe (if any were added after this
      // one) shouldn't inherit a closed pane from this test specifically.
      byId('cddl-toggle-btn').click();
      document
        .querySelector<HTMLButtonElement>(
          '.mode-tabs .tab[data-mode=annotated]'
        )!
        .click();
    });
  });
});
