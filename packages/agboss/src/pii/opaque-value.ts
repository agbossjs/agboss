/** What a walk reads of an object that is no plain data: its bytes, what it writes itself as, an error's fields. */

/** Bytes: a mask reads text only. */
export const isBytes = (value: object): value is ArrayBufferView | ArrayBuffer =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/** What an object is written as: one value in its place (`as`), else its own fields. */
interface Written {
  readonly as?: { readonly value: unknown };
  readonly entries: readonly (readonly [string, unknown])[];
}

/**
 * What an object writes itself as: its `toJSON` (the state it keeps private is in it), a pattern and a text object their text;
 * else its own fields. A DTO's `toJSON` reads the fields of the copy, so only one of the object's own counts there.
 */
export function writtenOf(value: object, isPlain: boolean): Written {
  if (value instanceof RegExp || value instanceof String)
    return { as: { value: String(value) }, entries: [] };
  const hasToJson = isPlain ? Object.hasOwn(value, "toJSON") : "toJSON" in value;
  const toJson: unknown = hasToJson ? Reflect.get(value, "toJSON") : undefined;
  return typeof toJson === "function"
    ? { as: { value: Reflect.apply(toJson, value, [""]) as unknown }, entries: [] }
    : { entries: Object.entries(value) };
}

/** One field of an error, and whether it is listed (`Object.keys`). */
interface ErrorField {
  readonly name: string;
  readonly value: unknown;
  readonly enumerable: boolean;
}

/** The getters of an error's classes below `Error`: they may read what the error keeps private, which a copy does not have. */
function gettersOf(error: Error): string[] {
  const names: string[] = [];
  for (
    let proto = Object.getPrototypeOf(error) as object | null;
    proto !== null && proto !== Error.prototype && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  )
    for (const name of Object.getOwnPropertyNames(proto))
      if (typeof Object.getOwnPropertyDescriptor(proto, name)?.get === "function") names.push(name);
  return names;
}

/** An error's fields: its message and stack, its own ones and what its classes' getters give. */
export function errorFieldsOf(error: Error): ErrorField[] {
  const names = new Set([
    "message",
    "stack",
    ...Object.getOwnPropertyNames(error),
    ...gettersOf(error),
  ]);
  return [...names].map((name) => ({
    name,
    value: Reflect.get(error, name) as unknown,
    enumerable: Object.prototype.propertyIsEnumerable.call(error, name),
  }));
}

/** An error of `original`'s class with the fields given. */
export function errorLike(original: Error, fields: readonly ErrorField[]): Error {
  const copy = likeError(original);
  for (const { name, value, enumerable } of fields)
    Object.defineProperty(copy, name, { value, enumerable, writable: true, configurable: true });
  return copy;
}

const likeError = (original: Error): Error => {
  const copy = new Error();
  Object.setPrototypeOf(copy, Object.getPrototypeOf(original) as object | null);
  return copy;
};
