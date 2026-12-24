/** The values of a call to the control plane (#1626) as its query and its body write them. */

type QueryValue = string | number | boolean | readonly string[] | undefined;

/** A value as a query parameter: an instant as ISO text, a list as repeated names; nothing for an absent one. */
const param = (value: unknown): QueryValue => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(String);
  return value === undefined || value === null ? undefined : (value as string | number | boolean);
};

export const paramsOf = (query: object): Readonly<Record<string, QueryValue>> =>
  Object.fromEntries(Object.entries(query).map(([name, value]) => [name, param(value)]));

/** The fields of a request that are given, as a body. */
export const bodyOf = (fields: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]: [string, unknown]) => value !== undefined),
  );
