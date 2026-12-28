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

const wholeNumber = (text: string): number => {
  if (!/^\d{1,15}$/u.test(text)) throw invalid("a number in the query is not a whole number");
  return Number(text);
};

const flag = (text: string): boolean => {
  if (text !== "true" && text !== "false") throw invalid("a flag in the query is true or false");
  return text === "true";
};

/** The parameters `names` the query gives, each read by `read`. */
const readEach = (
  query: URLSearchParams,
  names: readonly string[] | undefined,
  read: (text: string) => unknown,
): [string, unknown][] =>
  // Stryker disable next-line ArrayDeclaration: refuseUnknown runs first and rejects any param not listed in spec
  (names ?? []).flatMap((name) => {
    const value = query.get(name);
    return value === null ? [] : [[name, read(value)]];
  });

/** The query names nothing `spec` does not: else `400`. */
function refuseUnknown(query: URLSearchParams, spec: QuerySpec): void {
  const known = new Set(Object.values(spec).flat());
  for (const name of query.keys())
    if (!known.has(name)) throw invalid("the query names a parameter this route does not take");
}

/**
 * The query's values by name, only the ones given. A name the route does not know, a number that is not a whole
 * one, a flag that is not `true` or `false`: `400` — a misspelt filter never reads as "no filter".
 */
export function queryOf(query: URLSearchParams, spec: QuerySpec): Record<string, unknown> {
  refuseUnknown(query, spec);
  return Object.fromEntries([
    ...readEach(query, spec.texts, (text) => text),
    ...readEach(query, spec.numbers, wholeNumber),
    ...readEach(query, spec.flags, flag),
    // Stryker disable next-line ArrayDeclaration: refuseUnknown runs first and rejects any param not listed in spec
    ...(spec.lists ?? [])
      .filter((name) => query.has(name))
      .map((name): [string, unknown] => [name, query.getAll(name)]),
  ]);
}
