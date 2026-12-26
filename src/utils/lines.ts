/** Finding out which line of a text a character is on. */

export interface LinePosition {
  /** 1-based. */
  line: number;
  /** 1-based, in UTF-16 code units. */
  column: number;
}

/**
 * The position of `offset` in `text`; offsets past its end clamp to that.
 *
 * Reads the text up to there, so use a `LineIndex` for more than one offset.
 */
export function positionAt(text: string, offset: number): LinePosition {
  const end = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

/** The lines of a text, looked through only once for any number of offsets. */
export class LineIndex {
  private starts: number[] | undefined;

  constructor(private readonly text: string) {}

  /** The 1-based line that the character at `offset` is on. */
  lineAt(offset: number): number {
    if (!this.starts) {
      this.starts = [0];
      for (let i = 0; i < this.text.length; i++)
        if (this.text.charCodeAt(i) === 0x0a) this.starts.push(i + 1);
    }
    // The end of the text belongs to the line of its last character
    const target = Math.max(0, Math.min(this.text.length - 1, offset));
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid]! <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
