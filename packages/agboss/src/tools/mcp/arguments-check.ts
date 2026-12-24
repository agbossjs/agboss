import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { McpArgumentsRefused } from "./call-failure.js";

/**
 * The arguments of a `tools/call` against the server's own `inputSchema`, before the call leaves
 * (#1843): a server that refuses them afterwards proves nothing (`-32602` comes after the work too), so
 * a wrong argument would leave a call of unknown outcome. Refused here, it certainly did not run.
 */

/** The dialects that are checked; a schema that names none is MCP's default, 2020-12. */
const DIALECTS: ReadonlyMap<string, typeof Ajv | typeof Ajv2020> = new Map([
  ["https://json-schema.org/draft/2020-12/schema", Ajv2020],
  ["http://json-schema.org/draft-07/schema", Ajv],
  ["http://json-schema.org/draft-06/schema", Ajv],
]);

/** How many differences the model is told. */
const TOLD = 5;

/** The check only refuses what the schema surely forbids: a `format` is an annotation, and 0.07 is a multiple of 0.01. */
const OPTIONS = {
  strict: false,
  validateSchema: false,
  validateFormats: false,
  multipleOfPrecision: 6,
  allErrors: true,
  logger: false,
} as const;

/** The compiled schema; throws for a dialect we do not know and a schema that does not compile. */
function compiled(schema: unknown): ValidateFunction {
  if (typeof schema !== "object" || schema === null) throw new TypeError("no schema");
  const named: unknown = Reflect.get(schema, "$schema") ?? [...DIALECTS.keys()][0];
  const Dialect = DIALECTS.get(String(named).replace(/#$/u, ""));
  if (Dialect === undefined) throw new TypeError("another dialect");
  // an instance per tool: two tools may use one `$id`
  const validate = new Dialect(OPTIONS).compile(schema);
  // an asynchronous schema answers with a promise, which is no answer here
  if (Reflect.get(validate, "$async") === true) throw new TypeError("an asynchronous schema");
  return validate;
}

/** One difference, for the model that wrote the arguments: where and what, never the value. */
function told(error: ErrorObject): string {
  const where = error.instancePath.slice(1).replaceAll("/", ".");
  const extra: unknown = Reflect.get(error.params as object, "additionalProperty");
  const what = `${error.message ?? "is not as the schema says"}${typeof extra === "string" ? `: "${extra}"` : ""}`;
  return `${where === "" ? "the arguments" : where} ${what}`;
}

/** Throws `McpArgumentsRefused` for arguments that the tool's `inputSchema` forbids. */
export type ArgumentsCheck = (tool: string, args: Record<string, unknown>) => void;

/** The check of one connected server: each tool's schema is compiled at its first call. */
export function argumentsCheckOf(
  server: string,
  listed: readonly { readonly name: string; readonly inputSchema: unknown }[],
  log: FrameworkLog | undefined,
): ArgumentsCheck {
  const schemas = new Map(listed.map((tool) => [tool.name, tool.inputSchema]));
  const checks = new Map<string, ValidateFunction | undefined>();
  const checkOf = (tool: string): ValidateFunction | undefined => {
    try {
      return compiled(schemas.get(tool));
    } catch {
      // the schema's own words stay out of the log: they are the server's
      log?.warn(
        "mcp.arguments-unchecked",
        `${server}.${tool}: the server's inputSchema is of a dialect that is not supported, or does not compile: ` +
          "the calls are sent without a check of their arguments, and one that the server refuses is of unknown outcome",
      );
      return undefined;
    }
  };
  return (tool, args) => {
    if (!checks.has(tool)) checks.set(tool, checkOf(tool));
    const validate = checks.get(tool);
    if (validate === undefined || validate(args)) return;
    throw new McpArgumentsRefused(
      `${server}.${tool}`,
      (validate.errors ?? []).slice(0, TOLD).map(told),
    );
  };
}
