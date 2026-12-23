import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, DRY_RUN, flag, PROFILE } from "./options.js";

/** `agboss migrate imports | db`: the import rewrite (#195) and the database migration (#1321f). */
export const MIGRATE_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "migrate imports (rewrite deprecated entries to @agboss/core's); db, the application's database, is agboss db migrate now (deprecated here)",
  description:
    "imports [<path>…] rewrites the imports of deprecated entries to the current ones in the files given (--dry-run shows what would change). db forwards to agboss db migrate and says so in the envelope's warnings: the schema of the database is agboss db's (status, check, migrate), the source upgrade is this command's. A Kubernetes Job that ran agboss migrate db keeps working.",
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
      description: "the database, as agboss db migrate (deprecated alias)",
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
