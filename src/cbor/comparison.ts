/**
 * What a `CborWriter` collects besides the bytes when nodes are compared.
 *
 * @internal
 */

import { MT_BYTES } from './constants';
import { writeHead, type CborWriter, type EncodingWidth } from './encode';

/** Where in a writer's output a node was written. */
export interface ByteSpan {
  start: number;
  end: number;
}

/** What a mark is for: a fraction, which is added to an offset. */
const WIDTH_MARKS = { i: 1 / 16, 0: 2 / 16, 1: 3 / 16, 2: 4 / 16, 3: 5 / 16 };
const EMBEDDED_MARK = 8 / 16;

/**
 * Nodes that can't be encoded can be compared too: what can't be written is
 * replaced, and `failure` is set. The output is no CBOR to be used then.
 */
export class Comparison {
  /**
   * What the bytes don't tell, in ascending order: the offset of each head for
   * which a width was given, as `1_i` and `1000_1` have the same bytes as `1`
   * and `1000`, and of each `<<...>>`, which could also be an `h'...'`. Only
   * to be used after `CborWriter.finish()`.
   */
  readonly marks: number[] = [];

  /** The first thing thrown, or that would be when not comparing. */
  failure?: { error: unknown };

  /** For each mark, how many heads are before it. */
  private readonly headsBeforeMarks: number[] = [];

  /**
   * The heads of `<<...>>`, whose length is only known after the content. They
   * are inserted at the end, all at once, as moving the content each time would
   * take quadratic time for nested ones.
   */
  private readonly heads: { offset: number; bytes: Uint8Array }[] = [];
  private headsLength = 0;

  /** The spans, and how many heads are before the start and the end. */
  private readonly found: {
    span: ByteSpan;
    headsBeforeStart: number;
    headsBeforeEnd: number;
  }[] = [];

  /**
   * @param spans The span of each key in here is filled in, although the
   * offsets are only right after `CborWriter.finish()`.
   */
  constructor(private readonly spans?: Map<object, ByteSpan | undefined>) {}

  /** Whether `finish()` has anything to do. */
  get hasHeads(): boolean {
    return this.heads.length > 0;
  }

  /** Add a mark that already has its fraction. */
  addMark(offset: number): void {
    this.marks.push(offset);
    this.headsBeforeMarks.push(this.heads.length);
  }

  addWidth(offset: number, width: EncodingWidth): void {
    this.addMark(offset + WIDTH_MARKS[width]);
  }

  /** Returns what to call after writing `node`, if its span is asked for. */
  startSpan(node: object, writer: CborWriter): (() => void) | undefined {
    if (!this.spans?.has(node)) return undefined;
    const start = writer.length;
    const headsBeforeStart = this.heads.length;
    return () => {
      const span = { start, end: writer.length };
      this.spans!.set(node, span);
      const headsBeforeEnd = this.heads.length;
      this.found.push({ span, headsBeforeStart, headsBeforeEnd });
    };
  }

  /** Write a byte string with what `writeContent()` writes to `writer`. */
  writeEmbedded(
    writer: CborWriter,
    writeContent: () => void,
    width: EncodingWidth | undefined
  ): void {
    const offset = writer.length;
    if (width !== undefined) this.addWidth(offset, width);
    this.addMark(offset + EMBEDDED_MARK);
    const head = { offset, bytes: new Uint8Array(0) as Uint8Array };
    this.heads.push(head);
    const before = this.headsLength;
    writeContent();
    const length = writer.length - offset + this.headsLength - before;
    try {
      head.bytes = writeHead(MT_BYTES, length, width);
    } catch (error) {
      this.failure ??= { error };
      head.bytes = writeHead(MT_BYTES, length);
    }
    this.headsLength += head.bytes.length;
  }

  /** `written` with the heads. The marks and spans then follow these too. */
  finish(written: Uint8Array): Uint8Array {
    const bytes = new Uint8Array(written.length + this.headsLength);
    /** For each number of heads, how long these are. */
    const lengths = [0];
    let from = 0;
    let length = 0;
    for (const head of this.heads) {
      bytes.set(written.subarray(from, head.offset), from + length);
      bytes.set(head.bytes, head.offset + length);
      from = head.offset;
      length += head.bytes.length;
      lengths.push(length);
    }
    bytes.set(written.subarray(from), from + length);

    const { marks, headsBeforeMarks } = this;
    for (let i = 0; i < marks.length; i++)
      marks[i]! += lengths[headsBeforeMarks[i]!]!;
    for (const { span, headsBeforeStart, headsBeforeEnd } of this.found) {
      span.start += lengths[headsBeforeStart]!;
      span.end += lengths[headsBeforeEnd]!;
    }
    return bytes;
  }
}
