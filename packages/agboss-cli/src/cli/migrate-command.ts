import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, DRY_RUN, flag, PROFILE } from "./options.js";

/** `agboss migrate imports | db`: the import rewrite (#195) and the database migration (#1321f). */
export const MIGRATE_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "migrate imports (rewrite deprecated entries to @agboss/core's) or the application's database (db)",
  description:
    "imports [<path>…] rewrites the imports of deprecated entries to the current ones in the files given (--dry-run shows what would change). db loads the application and migrates its database to the schema of this version: run it before the new version starts, as a Kubernetes Job; a second run changes nothing.",
  usage:
    "agboss migrate <imports|db> [<path>…] [--dry-run] [--application <path>] [--profile <list>] [--allow-live-leases]",
  positionals:
    "imports [<path>…] | db (imports takes paths and --dry-run, db the application options)",
  options: [
    DRY_RUN,
    APPLICATION,
    PROFILE,
    flag(
      "allow-live-leases",
      "db: migrate although execution leases are live (refused with store.live-leases otherwise)",
    ),
  ],
  examples: [
    {
      command: "agboss migrate imports src --dry-run --json",
      description: "what would be rewritten",
    },
    {
      command: "agboss migrate db --json",
      description: "the database, before the new version starts",
    },
  ],
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "writes-store",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
  seeAlso: ["agboss check"],
};
