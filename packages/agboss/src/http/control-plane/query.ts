import { ControlPlaneRefusal } from "./refusal.js";

/** How a route's query is read: each name is a text, a whole number, a flag or a list (repeated). */
export interface QuerySpec {
  readonly texts?: readonly string[];
  readonly numbers?: readonly string[];
  readonly flags?: readonly string[];
  readonly lists?: readonly string[];
  /** Names the route reads itself (the tenant's scope, the probe). */
  readonly own?: readonly string[];
}

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.query-invalid", message);

/**
 * The query's values by name, only the ones given. A name the route does not know, a number that is not a whole
 * one, a flag that is not `true` or `false`: `400` — a misspelt filter never reads as "no filter".
 */
export function queryOf(query: URLSearchParams, spec: QuerySpec): Record<string, unknown> {
  const known = new Set([
    ...(spec.texts ?? []),
    ...(spec.numbers ?? []),
    ...(spec.flags ?? []),
    ...(spec.lists ?? []),
    ...(spec.own ?? []),
  ]);
  for (const name of query.keys())
    if (!known.has(name)) throw invalid("the query names a parameter this route does not take");
  const values: Record<string, unknown> = {};
  for (const name of spec.texts ?? []) {
    const value = query.get(name);
    if (value !== null) values[name] = value;
  }
  for (const name of spec.numbers ?? []) {
    const value = query.get(name);
    if (value === null) continue;
    if (!/^\d{1,15}$/u.test(value)) throw invalid("a number in the query is not a whole number");
    values[name] = Number(value);
  }
  for (const name of spec.flags ?? []) {
    const value = query.get(name);
    if (value === null) continue;
    if (value !== "true" && value !== "false")
      throw invalid("a flag in the query is true or false");
    values[name] = value === "true";
  }
  for (const name of spec.lists ?? []) {
    const value = query.getAll(name);
    if (value.length > 0) values[name] = value;
  }
  return values;
}
