// Recognises and reads the instances of some built-in classes, including those
// of another realm, such as an iframe or a `vm` context of Node.js.
//
// Something can also inherit from such a class without being a real instance:
// - a `Proxy`, whose methods may have been made to work, or else fail;
// - any other object, which has no contents but its own properties.
//
// Recognising a value calls none of its methods or getters, as they could
// fail, or return something else when the value is converted. Even getting a
// method runs code of a `Proxy`, so
// - what a value may be is found out without that;
// - a method is got only if that isn't enough, or to read the contents, and the
//   method that was got is the one to be called, also if a replacer comes first
//   (see `withMethodCache()`).

type ClassName = 'Map' | 'Set' | 'Date';
type NativeName = ClassName | 'BigInt';
type Entry = [key: unknown, value: unknown];
type Method = (...args: never[]) => unknown;

/** What `value` contains is more than its own properties. */
export type BuiltinObject =
  | {
      readonly name: 'Map';
      /**
       * Missing if nothing can read them, as is usual for a `Proxy`. They are
       * in an array, as the `Map` can get new ones while they are converted.
       */
      readonly readEntries?: () => Entry[];
    }
  | { readonly name: 'Set' | 'Date'; readonly readEntries?: undefined };

const CLASS_NAMES: readonly ClassName[] = ['Map', 'Set', 'Date'];

/** For each class, a method that fails for what isn't a real instance. */
const CHECKS: Record<ClassName, Method> = {
  Map: Map.prototype.has,
  Set: Set.prototype.has,
  Date: Date.prototype.getTime,
};

/** For each class, the methods that give the contents, best first. */
const READERS: Record<ClassName, readonly PropertyKey[]> = {
  Map: ['entries', Symbol.iterator],
  Set: ['values', Symbol.iterator],
  Date: ['getTime'],
};

/**
 * What was found out in one conversion about the objects that aren't real
 * instances. It stays like that even if a replacer changes their properties.
 */
export interface MethodCache {
  recognized?: Map<object, Recognized>;
}

interface Recognized {
  /** The class that the object inherited from then. */
  readonly name: ClassName;
  /** Otherwise it has no contents. */
  readonly isProxy: boolean;
  /** What reads the contents, if it was got or is known to be another one. */
  readonly reader?: Method;
}

let currentCache: MethodCache | undefined;

/**
 * Lets `action`, which is all or a part of a conversion, use `cache`. That
 * can't be a parameter, as extensions call the functions below as well. Another
 * conversion that is started meanwhile, e.g. by a replacer, has its own.
 */
export function withMethodCache<T>(cache: MethodCache, action: () => T): T {
  const outer = currentCache;
  currentCache = cache;
  try {
    return action();
  } finally {
    currentCache = outer;
  }
}

/**
 * Whether `builtinObjectOf()` may return a `Map`; `false` only if it certainly
 * doesn't. Gets none of the methods.
 */
export function mayBeMap(value: unknown): boolean {
  const inherited = inheritedClassOf(value);
  if (inherited?.name !== 'Map') return false;
  return inherited.proto === undefined || isProxy(value as object) !== false;
}

/**
 * `undefined` for an object that only inherits from one of the classes. Can get
 * the methods that read the contents, so don't call it for a value that an
 * extension may convert. `beforeGet` is called first then, and can throw.
 */
export function builtinObjectOf(
  value: unknown,
  beforeGet?: () => void
): BuiltinObject | undefined {
  const inherited = inheritedClassOf(value);
  if (inherited === undefined) return undefined;
  const object = value as object;
  const { name, proto } = inherited;
  if (proto === undefined) {
    if (name !== 'Map') return { name };
    // Not its own methods, as a subclass may iterate over something else
    return {
      name,
      readEntries: () => [
        ...(Reflect.apply(
          Map.prototype.entries,
          object,
          []
        ) as Iterable<Entry>),
      ],
    };
  }
  const recognized = recognize(object, name, proto, beforeGet);
  if (!recognized.isProxy) return undefined;
  const { reader } = recognized;
  if (name !== 'Map' || reader === undefined) return { name };
  return { name, readEntries: () => readEntriesWith(reader, object) };
}

/**
 * Whether `valueOf()` is to be called to get a bigint: for what `Object(1n)`
 * returns, and for anything else that inherits from `BigInt`, where it may
 * fail, unless that certainly has no value. Doesn't get the method.
 */
export function isBoxedBigInt(value: unknown): value is { valueOf(): bigint } {
  if (typeof value !== 'object' || value === null) return false;
  const firstProto = Object.getPrototypeOf(value) as object | null;
  if (firstProto === Object.prototype || firstProto === null) return false;
  let proto: object | undefined = BigInt.prototype;
  if (!(value instanceof BigInt)) {
    if (value instanceof Object) return false;
    proto = secondLastPrototype(firstProto);
    if (!proto || tagOfPrototype(proto) !== 'BigInt') return false;
  }
  if (succeeds(() => Reflect.apply(BigInt.prototype.valueOf, value, [])))
    return true;
  if (!isPrototypeOfBuiltin(proto, 'BigInt')) return false;
  const method = findProperty(value, 'valueOf');
  const builtin = Object.getOwnPropertyDescriptor(proto, 'valueOf');
  return method?.value !== builtin?.value || isProxy(value) !== false;
}

/** `value instanceof Date`, but also for those of another realm. */
export function isDate(value: unknown): value is Date {
  return timeReaderOf(value) !== undefined;
}

/** What calls `getTime()`, if `isDate(value)`. */
export function timeReaderOf(value: unknown): (() => number) | undefined {
  if (value instanceof Date) return () => value.getTime();
  const inherited = inheritedClassOf(value);
  if (inherited?.name !== 'Date') return undefined;
  const date = value as Date;
  if (inherited.proto !== undefined) {
    const { isProxy, reader } = recognize(date, 'Date', inherited.proto);
    if (!isProxy) return undefined;
    if (reader) return () => Reflect.apply(reader, date, []) as number;
  }
  return () => date.getTime();
}

/** For a `value` that inherits from the class, but isn't a real instance. */
function recognize(
  value: object,
  name: ClassName,
  proto: object,
  beforeGet?: () => void
): Recognized {
  const cached = currentCache?.recognized?.get(value);
  if (cached?.name === name) return cached;
  // The methods of a Map are needed anyway
  let known = name === 'Map' ? undefined : isProxy(value);
  let reader: Method | undefined;
  if (known === undefined) {
    beforeGet?.();
    reader = changedMethodOf(value, READERS[name]);
    known = reader !== undefined || isProxy(value) === true;
  }
  if (known && name === 'Map')
    reader ??= ownMethodOf(value, READERS.Map, proto);
  const result = { name, isProxy: known, reader };
  if (currentCache) (currentCache.recognized ??= new Map()).set(value, result);
  return result;
}

/** With the `proto` that it inherits from if it isn't a real instance. */
function inheritedClassOf(
  value: unknown
): { name: ClassName; proto?: object } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const firstProto = Object.getPrototypeOf(value) as object | null;
  // Most objects; the rest is for the others
  if (firstProto === Object.prototype || firstProto === null) return undefined;
  let proto: object | undefined;
  let name: ClassName | undefined;
  if (value instanceof Map) [name, proto] = ['Map', Map.prototype];
  else if (value instanceof Set) [name, proto] = ['Set', Set.prototype];
  else if (value instanceof Date) [name, proto] = ['Date', Date.prototype];
  else if (value instanceof Object || Array.isArray(value)) return undefined;
  else {
    proto = secondLastPrototype(firstProto);
    name = proto && supposedClassOf(proto);
  }
  if (name === undefined || proto === undefined) return undefined;
  if (isReal(value, name)) return { name };
  // The prototypes can have been changed
  const realName = CLASS_NAMES.find((other) => isReal(value, other));
  if (realName !== undefined) return { name: realName };
  return isPrototypeOfBuiltin(proto, name) ? { name, proto } : undefined;
}

function isReal(value: object, name: ClassName): boolean {
  return succeeds(() => Reflect.apply(CHECKS[name], value, []));
}

/**
 * The built-in classes inherit directly from the `Object` of their realm,
 * whose prototype is the last one.
 */
function secondLastPrototype(proto: object): object | undefined {
  let result: object | undefined;
  for (;;) {
    const next = Object.getPrototypeOf(proto) as object | null;
    if (next === null) return result;
    result = proto;
    proto = next;
  }
}

/** A quick check, as `isReal()` is slow if it fails. */
function supposedClassOf(proto: object): ClassName | undefined {
  const tag = tagOfPrototype(proto);
  if (tag === 'Map' || tag === 'Set') return tag;
  return hasOwn(proto, Symbol.toPrimitive) && hasOwn(proto, 'getTime')
    ? 'Date'
    : undefined;
}

function tagOfPrototype(proto: object): unknown {
  return Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value;
}

/** Other classes can have the same methods, but not a native constructor. */
function isPrototypeOfBuiltin(proto: object, name: NativeName): boolean {
  if (proto === globalThis[name].prototype) return true;
  const constructor: unknown = Object.getOwnPropertyDescriptor(
    proto,
    'constructor'
  )?.value;
  return (
    typeof constructor === 'function' &&
    new RegExp(`^\\s*function ${name}\\(\\)\\s*\\{\\s*\\[native code\\]`).test(
      Function.prototype.toString.call(constructor)
    )
  );
}

/**
 * The first method with one of the `keys` that isn't the one that the property
 * has. Only a `Proxy` can have such a method.
 */
function changedMethodOf(
  value: object,
  keys: readonly PropertyKey[]
): Method | undefined {
  for (const key of keys) {
    const property = findProperty(value, key);
    // Not to be called
    if (property && !('value' in property)) continue;
    const method = (value as Record<PropertyKey, unknown>)[key];
    if (typeof method === 'function' && method !== property?.value)
      return method as Method;
  }
  return undefined;
}

/**
 * The first method with one of the `keys` that isn't the one of the built-in
 * class with the prototype `proto`, which only works for real instances.
 */
function ownMethodOf(
  value: object,
  keys: readonly PropertyKey[],
  proto: object
): Method | undefined {
  for (const key of keys) {
    const method: unknown = findProperty(value, key)?.value;
    const builtin: unknown = findProperty(proto, key)?.value;
    if (typeof method === 'function' && method !== builtin)
      return method as Method;
  }
  return undefined;
}

function findProperty(
  value: object,
  key: PropertyKey
): PropertyDescriptor | undefined {
  let object: object | null = value;
  while (object !== null) {
    const property = Object.getOwnPropertyDescriptor(object, key);
    if (property) return property;
    object = Object.getPrototypeOf(object) as object | null;
  }
  return undefined;
}

function readEntriesWith(reader: Method, value: object): Entry[] {
  const iterator = Reflect.apply(reader, value, []) as Iterator<Entry>;
  const entries = [...{ [Symbol.iterator]: () => iterator }];
  // It may iterate over something else, and a string could be destructured
  if (!entries.every((entry) => Array.isArray(entry) && entry.length === 2))
    throw new TypeError(
      'fromJS: the iterator of a Map returned something other than [key, value]'
    );
  return entries;
}

/**
 * `undefined` if that can't be found out. Only a `Proxy` can't be cloned if its
 * properties can. But cloning calls getters, also those of nested objects, so
 * it isn't tried if there may be any.
 */
function isProxy(value: object): boolean | undefined {
  const properties = Object.values(Object.getOwnPropertyDescriptors(value));
  const isSimple = properties.every(
    (property) =>
      !property.enumerable ||
      ('value' in property &&
        (property.value === null ||
          !['object', 'function', 'symbol'].includes(typeof property.value)))
  );
  return isSimple ? !succeeds(() => structuredClone(value)) : undefined;
}

function hasOwn(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function succeeds(action: () => unknown): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}
