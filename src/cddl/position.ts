import { positionAt as findPosition } from '../utils/lines';

/**
 * Convert a character offset (as carried by CDDL AST nodes, CddlWarning,
 * and CddlValidationError.schemaStart/schemaEnd or start/end for CDN input)
 * into a 1-based line/column position, for CLI-style `file:line:col`
 * reporting.
 *
 * Offsets are JS string indices (UTF-16 code units), matching everything
 * else in this library. Offsets past the end of the text clamp to its end.
 */
export function positionAt(
  text: string,
  offset: number
): { line: number; column: number } {
  return findPosition(text, offset);
}
