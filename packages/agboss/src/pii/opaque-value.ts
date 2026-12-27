import { MASK_FAILED } from "./detector-timeout.js";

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

/** One field of an error or an instance, and whether it is listed (`Object.keys`). */
export interface OwnField {
  readonly name: string;
  readonly value: unknown;
  readonly enumerable: boolean;
}

/** The getters of a value's classes below `Error`: they may read what the value keeps private, which a copy does not have. */
function gettersOf(value: object): string[] {
  const names: string[] = [];
  for (
    let proto = Object.getPrototypeOf(value) as object | null;
    proto !== null && proto !== Error.prototype && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  )
    for (const name of Object.getOwnPropertyNames(proto))
      // Stryker disable next-line OptionalChaining: equivalent — `name` comes from `getOwnPropertyNames(proto)`, so its descriptor is always defined
      if (typeof Object.getOwnPropertyDescriptor(proto, name)?.get === "function") names.push(name);
  return names;
}

/** An error's fields: its message and stack, its own ones and what its classes' getters give. */
export function errorFieldsOf(error: Error): OwnField[] {
  const names = new Set([
    "message",
    "stack",
    ...Object.getOwnPropertyNames(error),
    ...gettersOf(error),
  ]);
  return [...names].map((name) => ({
    name,
    value: fieldOf(error, name),
    enumerable: Object.prototype.propertyIsEnumerable.call(error, name),
  }));
}

/** A field's value; one that throws when it is read costs the error only that field. */
function fieldOf(error: Error, name: string): unknown {
  try {
    return Reflect.get(error, name) as unknown;
  } catch {
    return MASK_FAILED;
  }
}

/** What tells how an exchange went (a `Response`, a client's reply), by the names in use: the getters worth reading on a copy. */
const STATUS_NAMES: ReadonlySet<string> = new Set([
  "status",
  "statusCode",
  "statusText",
  "statusMessage",
  "ok",
  "code",
  "type",
  "url",
  "method",
  "redirected",
]);

/**
 * The status an instance gives by getters, as fields of its copy: the copy has no private state, so its class's getters throw there. Only
 * these names, and only a text, a number or a boolean: another getter of a project's class may load data when it is read.
 */
export function statusFieldsOf(value: object): OwnField[] {
  const names = new Set(gettersOf(value).filter((name) => STATUS_NAMES.has(name)));
  return [...names]
    .filter((name) => !Object.hasOwn(value, name))
    .map((name) => ({ name, value: Reflect.get(value, name) as unknown, enumerable: false }))
    .filter((field) => ["string", "number", "boolean"].includes(typeof field.value));
}

/** An error of `original`'s class with the fields given. */
export const errorLike = (original: Error, fields: readonly OwnField[]): Error =>
  withFields(likeError(original), fields);

/** `copy` with the fields given as its own. */
export function withFields<T extends object>(copy: T, fields: readonly OwnField[]): T {
  for (const { name, value, enumerable } of fields)
    Object.defineProperty(copy, name, { value, enumerable, writable: true, configurable: true });
  return copy;
}

const likeError = (original: Error): Error => {
  const copy = new Error();
  Object.setPrototypeOf(copy, Object.getPrototypeOf(original) as object | null);
  return copy;
};
