/** What the panes share for their elements, status lines and files. */

export const el = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

export type SetStatus = (
  kind: 'ok' | 'info' | 'warning' | 'error' | null,
  message?: string
) => void;

/** Returns the function that sets a pane's status line; `null` hides it. */
export function initStatus(target: HTMLElement): SetStatus {
  return (kind, message = '') => {
    target.hidden = kind === null;
    target.className = `bytes-status ${kind ?? ''}`;
    target.textContent = message;
  };
}

/**
 * Import files with a button, which opens the file dialog of `input`, or by
 * dropping them onto one of `dropTargets`.
 */
export function initFileImport(
  button: HTMLElement,
  input: HTMLInputElement,
  dropTargets: readonly HTMLElement[],
  onFile: (file: File) => void
): void {
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';
    onFile(file);
  });
  for (const target of dropTargets) initFileDrop(target, onFile);
}

/** Accept files dropped onto `target`, with a visual drop-zone cue. */
function initFileDrop(target: HTMLElement, onFile: (file: File) => void): void {
  const hasFiles = (event: DragEvent): boolean =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files');

  target.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    target.classList.add('is-file-dragover');
  });
  target.addEventListener('dragleave', (event) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !target.contains(next)) {
      target.classList.remove('is-file-dragover');
    }
  });
  target.addEventListener(
    'drop',
    (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      target.classList.remove('is-file-dragover');
      const file = event.dataTransfer?.files[0];
      if (!file) return;
      onFile(file);
    },
    true
  );
}

export function downloadFile(
  content: BlobPart,
  type: string,
  filename: string
): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Save text as UTF-8, with the CRLF line endings of a text file. */
export function downloadText(text: string, filename: string): void {
  downloadFile(
    text.replace(/\r\n?|\n/g, '\r\n'),
    'text/plain;charset=utf-8',
    filename
  );
}
