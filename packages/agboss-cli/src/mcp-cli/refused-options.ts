import type { LeafCommandSpec } from "../cli/command-spec.js";

/**
 * The options a restricted command does not have, whatever their value, and why: `vcr-node` records; `fuzz` and `chaos`
 * run a workflow no test covers in the application itself, and `chaos` its actions' own code with nothing mocked — a
 * database or a file they write is written. A plain run stays: it is what the project's own tests do.
 */
const REFUSED_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["vcr-node", "records"],
  ["fuzz", "runs the application's own code"],
  ["chaos", "runs the application's own code"],
]);

/**
 * The options a command does not have in a `--read-only` server, and why: those above for a restricted one, and for any
 * the ones that write, over whatever file of the project they name (`describe --output`), though the command changes nothing.
 */
export function refusedOptionsOf(
  spec: LeafCommandSpec,
  restricted: boolean,
): ReadonlyMap<string, string> {
  const writing = spec.options.flatMap(({ name, writes }) =>
    writes === true ? [[name, "writes a file"] as const] : [],
  );
  return new Map([...(restricted ? REFUSED_OPTIONS : []), ...writing]);
}
