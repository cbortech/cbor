/**
 * Opening a shared link whose text has CRLF line endings. The editor
 * normalizes them, so the first conversion must use the editor's text for its
 * offsets to be right. Needs its own boot: `playground.browser.test.ts` always
 * starts from a plain URL.
 */
import { expect, test, vi } from 'vitest';
import { encodeShareHash } from './ui/toolbar';

test('offsets are right in a shared text with CRLF line endings', async () => {
  history.replaceState(
    null,
    '',
    encodeShareHash({ cdn: '# note\r\n[123,456]' })
  );
  const html = await (await fetch('/index.html')).text();
  document.body.innerHTML = new DOMParser().parseFromString(
    html,
    'text/html'
  ).body.innerHTML;
  await import('./main');

  const rows = await vi.waitFor(() => {
    const found = document.querySelectorAll<HTMLElement>('#hexview .hex-bytes');
    expect(found).toHaveLength(3);
    return found;
  });
  rows[1]!.click();
  expect(getSelection()!.toString()).toBe('123');
});
