import type { z } from "zod";
import { StoreError } from "./error-families/store-errors.js";

/**
 * The cause of a text that is no JSON: a parser's own message quotes the text it failed on
 * (`startInput`, the caller's PII, #906 D4), so the cause keeps only what is no content — that it
 * is no JSON, and where the parser stopped.
 */
function noJsonCause(parseError: unknown): SyntaxError {
  const position = /at position (\d+)/.exec(
    parseError instanceof Error ? parseError.message : "",
  )?.[1];
  return new SyntaxError(
    `the text is not valid JSON${position === undefined ? "" : ` (at position ${position})`}`,
  );
}

/** The deepest nesting a stored JSON text may have (#1230): deeper is unreadable, never walked. */
export const MAX_STORED_JSON_DEPTH = 512;

/** The ids of a row as an error names them: `key id` per id, `undefined` ones left out. */
const idsTextOf = (ids: Readonly<Record<string, string | undefined>>): string =>
  Object.entries(ids)
    .flatMap(([key, id]) => (id === undefined ? [] : [`${key} ${id}`]))
    .join(", ");

/** The failing field paths of a schema's error: paths only, never a value. */
const fieldsOf = (error: z.ZodError): string =>
  [...new Set(error.issues.map((issue) => issue.path.join(".") || "(the value)"))].join(", ");

/** A string (with its escapes) or a bracket: the only tokens that matter to nesting. */
const NESTING_TOKEN = /"(?:[^"\\]|\\.)*"|[[\]{}]/gs;

/**
 * Whether a JSON text nests deeper than `limit`: one pass over its strings and brackets, no recursion, so a
 * 100 000-deep text costs a loop and never a stack (#1230). Brackets inside a string are not nesting.
 */
function isDeeperThan(text: string, limit: number): boolean {
  let depth = 0;
  for (const [token] of text.matchAll(NESTING_TOKEN)) {
    if (token === "[" || token === "{") depth += 1;
    else if (token === "]" || token === "}") depth -= 1;
    if (depth > limit) return true;
  }
  return false;
}

/**
 * `value` read with `schema`, or unreadable (#1230): a value of the wrong type is
 * `StoreError.UnreadableRecord` naming `what`, the ids and the failing field paths — never a value.
 * The schema's own error, which names paths and expectations only, is the `cause`.
 */
export function readStoredValue<S extends z.ZodType>(options: {
  readonly what: string;
  readonly value: unknown;
  readonly schema: S;
  readonly ids?: Readonly<Record<string, string | undefined>>;
}): z.output<S> {
  const { what, value, schema, ids = {} } = options;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new StoreError.UnreadableRecord({
    record: what,
    ids: idsTextOf(ids),
    fields: fieldsOf(parsed.error),
    cause: parsed.error,
  });
}

/** The ids a raw row names, by label and column: a column that is no text names none (#1230). */
export const idsOfColumns = (
  columns: Readonly<Record<string, unknown>>,
  names: Readonly<Record<string, string>>,
): Readonly<Record<string, string | undefined>> =>
  Object.fromEntries(
    Object.entries(names).map(([label, column]) => {
      const id = columns[column];
      return [label, typeof id === "string" ? id : undefined];
    }),
  );

/**
 * A row as a SQL driver gave it, read with `schema` (#1230): a column of the wrong type — a BLOB where the
 * schema wants text, a number — is `StoreError.UnreadableRecord`, not the schema's own error. `ids` names the
 * row's keys from its raw columns (`undefined` ones left out).
 */
export function readStoredRow<S extends z.ZodType>(options: {
  readonly what: string;
  readonly row: unknown;
  readonly schema: S;
  readonly ids?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, string | undefined>>;
}): z.output<S> {
  const { what, row, schema, ids } = options;
  const columns: Readonly<Record<string, unknown>> =
    typeof row === "object" && row !== null ? (row as Record<string, unknown>) : {};
  return readStoredValue({ what, value: row, schema, ids: ids?.(columns) ?? {} });
}

/**
 * The text a store kept as JSON (#1121), or unreadable: a text that is no JSON is refused as a value
 * that fails its schema is — `StoreError.UnreadableRecord`, `what` and `ids` (the store's own keys of
 * the row, `undefined` ones left out) named, never the text. The `cause` is a `SyntaxError` of the
 * parse without the text the parser quotes. A text nested deeper than `MAX_STORED_JSON_DEPTH` is
 * unreadable too, and a value that fails `schema` (when given) is (#1230).
 */
export function parsedStoredJson<S extends z.ZodType>(
  options: ParsedStoredJsonOptions & { readonly schema: S },
): z.output<S>;
export function parsedStoredJson(options: ParsedStoredJsonOptions): unknown;
export function parsedStoredJson(
  options: ParsedStoredJsonOptions & { readonly schema?: z.ZodType },
): unknown {
  const { what, text, ids = {}, reviver, schema } = options;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, reviver) as unknown;
  } catch (error) {
    throw new StoreError.UnreadableRecord({
      record: what,
      ids: idsTextOf(ids),
      fields: "(the text)",
      cause: noJsonCause(error),
      isNotJson: true,
    });
  }
  if (isDeeperThan(text, MAX_STORED_JSON_DEPTH))
    throw new StoreError.UnreadableRecord({
      record: what,
      ids: idsTextOf(ids),
      fields: "(the text, nested too deep)",
    });
  return schema === undefined ? parsed : readStoredValue({ what, value: parsed, schema, ids });
}

export interface ParsedStoredJsonOptions {
  /** What the text is (`"outbound call record"`), as an error names it. */
  readonly what: string;
  readonly text: string;
  /** The store's own keys of the row, `undefined` ones left out of the error; none → no ids. */
  readonly ids?: Readonly<Record<string, string | undefined>>;
  readonly reviver?: (key: string, value: unknown) => unknown;
}
