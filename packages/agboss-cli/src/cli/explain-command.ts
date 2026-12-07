import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag } from "./options.js";

/** `agboss explain <code>` (#1325c): needs no application. */
export const EXPLAIN_COMMAND: CommandSpec = {
  category: "Language & Verification",
  summary: "what an assembly rule, check code or error code means, and how to fix it",
  description:
    "Reads the catalog of rule and error codes: what the code found, the guarantee a rule serves, its layer and the exit code a command ends with when it fails on it, and how to fix it. With --list: every code with its layer and exit code, for a script. Loads no application and needs no key.",
  usage: "agboss explain <code> [--json]    |    agboss explain --list [--json]",
  positionals: "<code>",
  options: [
    flag("list", "list every code that can be explained, each with its layer and exit code"),
  ],
  examples: [
    { command: "agboss explain flow.path-too-deep --json", description: "one code, for a script" },
    {
      command: "agboss explain --list --json",
      description: "every code with its layer and exit code",
    },
  ],
  layer: "language",
  cost: "free",
  network: "offline",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage],
  seeAlso: ["agboss check", "agboss gate check <trigger>"],
};
