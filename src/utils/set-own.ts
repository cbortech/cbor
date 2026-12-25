/**
 * Set `obj[key] = value` as an own, enumerable property for *any* key.
 *
 * Plain assignment to `__proto__` runs the setter inherited from
 * `Object.prototype` instead: the key is lost, and an object value becomes
 * the prototype of `obj`.
 */
export function setOwn(
  obj: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (key === '__proto__')
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  else obj[key] = value;
}
