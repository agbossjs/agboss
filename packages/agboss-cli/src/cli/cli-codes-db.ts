import type { CliCode } from "./cli-codes.js";

/** Why the database and this build do not go together (#1624, #1849): code, what it means, what to do. */
const ROWS: readonly (readonly [string, string, string?])[] = [
  [
    "db.migration-pending",
    "the database is behind this build: a migration is pending",
    "agboss db migrate, or agboss db check --online-only when every pending step may run beside the previous build",
  ],
  [
    "db.stop-required",
    "a pending migration step needs the instances stopped (--online-only refuses it)",
    "stop the instances, then agboss db migrate",
  ],
  [
    "db.schema-missing",
    "the database is not there, or its schema is not one this command may read; a read-only server neither creates nor migrates one",
    "agboss db status says what it is at; the application's own start or agboss db migrate brings it to this build's schema",
  ],
  [
    "db.schema-too-new",
    "a newer build migrated the database: deploy that build, a migration is not rolled back",
  ],
  [
    "db.deployment-unsupported",
    "the store cannot be used as it is deployed: its server is of a kind or version agboss does not support, or this process may not read the database file or write to its folder",
    "the message names the cause; give the user of the process access, or run the command as the application's user",
  ],
  [
    "db.schema-incompatible",
    "the database's schema is not one this build can migrate",
    "recreate or restore it",
  ],
  [
    "db.migration-incomplete",
    "a migration stopped half way",
    "agboss db migrate finishes it where the driver can, else repair it by hand",
  ],
];

/** The refusals of `agboss db` and of every command that opens the storage: exit 6. */
export const DATABASE_CODES: readonly CliCode[] = ROWS.map(([code, means, fix]) => ({
  code,
  kind: "compatibility",
  means,
  ...(fix === undefined ? {} : { fix }),
}));
