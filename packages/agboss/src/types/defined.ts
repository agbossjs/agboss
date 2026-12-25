/**
 * An object without its `undefined` fields: optional fields stay absent under
 * `exactOptionalPropertyTypes`, so records keep one shape whatever was left out.
 */
export const withoutUndefined = <TValue extends object>(value: TValue): TValue =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as TValue;

/** The object without its field `key`, one that may be absent; the same object when it has none. */
export const withoutField = <TValue extends object>(value: TValue, key: keyof TValue): TValue =>
  key in value
    ? (Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)) as TValue)
    : value;
