import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { McpArgumentsRefused } from "./call-failure.js";
import { checkableOf, STEP, type Reading } from "./checkable-schema.js";

/**
 * The arguments of a `tools/call` against the server's own `inputSchema`, before the call leaves
 * (#1843): a server that refuses them afterwards proves nothing (`-32602` comes after the work too), so
 * a wrong argument would leave a call of unknown outcome. Refused here, it certainly did not run.
 *
 * The principle: it refuses only what the server's schema certainly refuses. Whenever we are not sure, the call goes
 * out: a refusal of ours is final, the server's own check still follows.
 */

/** The dialects that are checked; a schema that names none is MCP's default, 2020-12. */
// Stryker disable next-line ArrayDeclaration: equivalent: draft-07 has no foreign keywords
const DRAFT_07_FOREIGN: readonly string[] = [];
const DIALECTS: ReadonlyMap<string, Reading & { readonly Dialect: typeof Ajv | typeof Ajv2020 }> =
  new Map([
    [
      "https://json-schema.org/draft/2020-12/schema",
      { Dialect: Ajv2020, refIsAlone: false, foreign: ["dependencies"] },
    ],
    [
      "http://json-schema.org/draft-07/schema",
      { Dialect: Ajv, refIsAlone: true, foreign: DRAFT_07_FOREIGN },
    ],
    [
      "http://json-schema.org/draft-06/schema",
      { Dialect: Ajv, refIsAlone: true, foreign: ["if", "then", "else"] },
    ],
  ]);

/** How many differences the model is told. */
const TOLD = 5;

/**
 * How many schemas one check may visit. A few references to one another can ask for more than would ever end, and a
 * check holds up every run of this process.
 */
const MOST_STEPS = 20_000;

/**
 * Longer arguments (as JSON) are not checked: a step takes as long as its text or list is. With both limits the
 * worst schema that we know holds the process for less than 200 ms; with a text of 1 MB it was 8 s.
 */
export const MOST_CHARACTERS = 20_000;

/** `ownProperties`: `constructor` is no argument that somebody gave. */
const OPTIONS = {
  strict: false,
  validateSchema: false,
  validateFormats: false,
  ownProperties: true,
  inlineRefs: false,
  allErrors: true,
  logger: false,
} as const;

/** Whether the arguments are as the schema says; throws when that cannot be told. */
type Check = (args: Record<string, unknown>) => readonly ErrorObject[];

/** The compiled schema; throws for a dialect we do not know and a schema that does not compile. */
function compiled(schema: unknown): Check {
  if (typeof schema !== "object" || schema === null) throw new TypeError("no schema");
  // an asynchronous schema answers with a promise, which is no answer here
  if (Reflect.get(schema, "$async") === true) {
    // Stryker disable next-line StringLiteral: equivalent: tried() discards the thrown error message
    throw new TypeError("an asynchronous schema");
  }
  const named: unknown = Reflect.get(schema, "$schema") ?? [...DIALECTS.keys()][0];
  const reading = DIALECTS.get(String(named).replace(/#$/u, ""));
  // Stryker disable next-line StringLiteral: equivalent: tried() discards the thrown error message
  if (reading === undefined) throw new TypeError("another dialect");
  // an instance per tool: two tools may use one `$id`
  const ajv = new reading.Dialect(OPTIONS);
  let steps = 0;
  ajv.addKeyword({
    keyword: STEP,
    // Stryker disable next-line BooleanLiteral: equivalent: validateSchema is false and validate ignores its arguments
    schema: false,
    validate: () => {
      steps += 1;
      // Stryker disable next-line StringLiteral: equivalent: tried() discards the thrown error message
      if (steps > MOST_STEPS) throw new RangeError("too many steps");
      return true;
    },
  });
  const validate: ValidateFunction = ajv.compile(checkableOf(schema, reading) as object);
  return (args) => {
    // Stryker disable next-line StringLiteral: equivalent: tried() discards the thrown error message
    if (JSON.stringify(args).length > MOST_CHARACTERS) throw new RangeError("too large");
    steps = 0;
    if (validate(args)) return [];
    // Stryker disable next-line ArrayDeclaration: equivalent: Ajv always sets errors when validate() returns false
    return validate.errors ?? [];
  };
}

/** One difference, for the model that wrote the arguments: where and what, never the value. */
function told(error: ErrorObject): string {
  const where = error.instancePath.slice(1).replaceAll("/", ".");
  const extra: unknown = Reflect.get(error.params as object, "additionalProperty");
  const what = `${
    error.message ??
    // Stryker disable next-line StringLiteral: Ajv errors used here always provide a message string
    "is not as the schema says"
  }${typeof extra === "string" ? `: "${extra}"` : ""}`;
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
  const checks = new Map<string, Check | undefined>();
  const unchecked = new Set<string>();
  /** What `judge` says, or `undefined` when nobody can tell: said once per tool, without the schema's own words. */
  const tried = <T>(tool: string, judge: () => T): T | undefined => {
    try {
      return judge();
    } catch {
      if (!unchecked.has(tool))
        log?.warn(
          "mcp.arguments-unchecked",
          `${server}.${tool}: the server's inputSchema is of a dialect that is not supported, does not compile, or takes too long to check (large arguments do): ` +
            "such calls are sent without a check of their arguments, and one that the server refuses is of unknown outcome",
        );
      unchecked.add(tool);
      return undefined;
    }
  };
  return (tool, args) => {
    if (!checks.has(tool))
      checks.set(
        tool,
        tried(tool, () => compiled(schemas.get(tool))),
      );
    const check = checks.get(tool);
    const errors = check === undefined ? undefined : tried(tool, () => check(args));
    if (errors === undefined || errors.length === 0) return;
    throw new McpArgumentsRefused(`${server}.${tool}`, errors.slice(0, TOLD).map(told));
  };
}
