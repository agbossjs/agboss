/** The JSON values the protocol's messages are read from (#1625). */

/** Whether a value is a plain object: not null, not an array, not a scalar. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

/** A field of a value that may be an object: `undefined` for anything else. */
export const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;
