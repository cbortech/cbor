import { describe, expect, test } from 'vitest';
import { bytesEqual, concatBytes } from './bytes';

const bytes = (...values: number[]) => Uint8Array.from(values);

describe('bytesEqual()', () => {
  test('compares the length and every byte', () => {
    expect(bytesEqual(bytes(), bytes())).toBe(true);
    expect(bytesEqual(bytes(1, 2), bytes(1, 2))).toBe(true);
    expect(bytesEqual(bytes(1, 2), bytes(1, 3))).toBe(false);
    expect(bytesEqual(bytes(1, 2), bytes(1, 2, 3))).toBe(false);
    expect(bytesEqual(bytes(1, 2, 3), bytes(1, 2))).toBe(false);
  });
});

describe('concatBytes()', () => {
  test('joins the parts in order', () => {
    expect(concatBytes([])).toEqual(bytes());
    const parts = [bytes(1, 2), bytes(), bytes(3)];
    expect(concatBytes(parts)).toEqual(bytes(1, 2, 3));
  });

  test('can take the bytes out of the parts itself', () => {
    const parts = [{ value: bytes(1, 2) }, { value: bytes(3) }];
    expect(concatBytes(parts, (part) => part.value)).toEqual(bytes(1, 2, 3));
    expect(concatBytes([], () => bytes(1))).toEqual(bytes());
  });

  test('uses only the part of a buffer that a view is of', () => {
    const view = bytes(1, 2, 3, 4).subarray(1, 3);
    expect(concatBytes([view, view])).toEqual(bytes(2, 3, 2, 3));
  });

  test('returns a copy of a single part', () => {
    const part = bytes(1, 2);
    const joined = concatBytes([part]);
    joined[0] = 9;
    expect(part).toEqual(bytes(1, 2));
  });
});
