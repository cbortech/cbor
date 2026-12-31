import { MT_BYTES } from '../cbor/constants';
import { concatBytes } from '../utils/bytes';
import { CborByteString } from './CborByteString';
import {
  CborIndefiniteString,
  type IndefiniteStringKind,
} from './CborIndefiniteString';

// Frozen, since all strings of this type share it
const KIND: IndefiniteStringKind = Object.freeze({
  majorType: MT_BYTES,
  name: 'byte string',
  prefix: 'ilbs',
  empty: "''_",
});

/** CBOR Major Type 2 — indefinite-length byte string (chunked). */
export class CborIndefiniteByteString extends CborIndefiniteString<CborByteString> {
  override get _kind(): IndefiniteStringKind {
    return KIND;
  }

  override _joinChunks(): Uint8Array {
    return concatBytes(this.chunks, (c) => c.value);
  }

  override _toDefinite(): CborByteString {
    return new CborByteString(this._joinChunks());
  }
}
