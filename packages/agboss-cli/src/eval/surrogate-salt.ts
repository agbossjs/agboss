import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CommandContext } from "../cli/context.js";

/** The project's committed surrogate salt (`eval/surrogate.salt`, #885), when it has one: what `mine-traces` drafts and `shadow-replay` surrogates under. */
export function surrogateSaltOverride(context: CommandContext): string | undefined {
  const file = resolve(context.io.cwd, "eval", "surrogate.salt");
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}
