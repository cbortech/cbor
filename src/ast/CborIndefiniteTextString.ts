import { MT_TEXT } from '../cbor/constants';
import {
  CborIndefiniteString,
  type IndefiniteStringKind,
} from './CborIndefiniteString';
import { CborTextString } from './CborTextString';

// Frozen, since all strings of this type share it
const KIND: IndefiniteStringKind = Object.freeze({
  majorType: MT_TEXT,
  name: 'text string',
  prefix: 'ilts',
  empty: '""_',
});

/** CBOR Major Type 3 — indefinite-length UTF-8 text string (chunked). */
export class CborIndefiniteTextString extends CborIndefiniteString<CborTextString> {
  override get _kind(): IndefiniteStringKind {
    return KIND;
  }

  override _joinChunks(): string {
    // Not with `+=`: in V8, the result would keep all the parts in memory
    return this.chunks.map((c) => c.value).join('');
  }

  override _toDefinite(): CborTextString {
    return new CborTextString(this._joinChunks());
  }
}
