/**
 * The values of number tokens.
 */

import type { FloatPrecision } from '../../ast/CborFloat';
import { parseHexFloat } from '../../utils/hexfloat';

/** Strip an optional _0/_1/_2/_3/_i encoding-indicator suffix from a raw
 *  integer token value and return both the numeric string and the width. */
export function parseIntegerRaw(raw: string): {
  numStr: string;
  rawSuffix: string | undefined;
} {
  let numStr = raw;
  let rawSuffix: string | undefined;
  if (/[_][0-7i]$/.test(raw)) {
    rawSuffix = raw[raw.length - 1]!;
    numStr = raw.slice(0, -2);
  }
  return { numStr, rawSuffix };
}

export function parseBigInt(raw: string): bigint {
  if (raw.startsWith('-')) return -BigInt(raw.slice(1));
  return BigInt(raw);
}

export function parseFloatToken(
  raw: string,
  onRecoverableError?: (msg: string) => void
): {
  value: number;
  precision: FloatPrecision | undefined;
} {
  // Strip any invalid encoding indicator first, before NaN/Infinity checks,
  // so that e.g. "NaN_7" still resolves to NaN after the suffix is removed.
  if (raw.endsWith('_i') || raw.endsWith('_0')) {
    const msg =
      '_0 and _i encoding indicators are not valid for floating-point values';
    if (onRecoverableError) {
      onRecoverableError(msg);
      raw = raw.slice(0, -2);
    } else {
      throw new SyntaxError(`EDN parse error: ${msg}`);
    }
  } else if (/[_][4567]$/.test(raw)) {
    const suffix = raw[raw.length - 1]!;
    const msg =
      suffix === '7'
        ? 'indefinite-length encoding (_7) is not valid for floating-point values'
        : `encoding indicator _${suffix} (AI ${Number(suffix) + 24}) is reserved and not valid`;
    if (onRecoverableError) {
      onRecoverableError(msg);
      raw = raw.slice(0, -2);
    } else {
      throw new SyntaxError(`EDN parse error: ${msg}`);
    }
  }

  if (raw === 'NaN') return { value: NaN, precision: undefined };
  if (raw === 'Infinity') return { value: Infinity, precision: undefined };
  if (raw === '-Infinity') return { value: -Infinity, precision: undefined };

  let numStr = raw;
  let precision: FloatPrecision | undefined;
  if (raw.endsWith('_1')) {
    precision = 'half';
    numStr = raw.slice(0, -2);
  } else if (raw.endsWith('_2')) {
    precision = 'single';
    numStr = raw.slice(0, -2);
  } else if (raw.endsWith('_3')) {
    precision = 'double';
    numStr = raw.slice(0, -2);
  }

  // Hex float literal: 0x[hex]p[exp] or -0x[hex]p[exp]
  if (/^-?0[xX]/.test(numStr))
    return { value: parseHexFloat(numStr), precision };

  return { value: parseFloat(numStr), precision };
}
