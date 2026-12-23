import { AGBossError } from "@agboss/core";
import { StoreError, StoreErrorKind } from "@agboss/core/stores";
import {
  inspectedDatabaseOf,
  migratedDatabaseOf,
  MigrationRefusal,
  MigrationRefusedError,
  refusalOfMigration,
  uninspectableDatabaseOf,
  type DatabaseMigrationRun,
} from "@agboss/core/internal";
import type { StorageSchemaReport } from "@agboss/core/stores";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { reasonOf } from "./operator/redact.js";

/**
 * `agboss db status | check | migrate` (#1624, #1617): the application's database schema read, judged and migrated
 * with the expand/contract rules of the N-1 rollout — an `online-safe` step is applied with the previous build still
 * running, a `stop-required` one only once nothing reads the old schema. `agboss migrate db` forwards here.
 */

const COMMAND = "db";

/** A refusal of a migration, as the CLI's kind and code: a contract no build can meet (exit 6), or what is live (exit 4). */
const REFUSED: Readonly<Record<MigrationRefusal, readonly [CliError["kind"], string]>> = {
  [MigrationRefusal.StopRequired]: ["compatibility", "db.stop-required"],
  [MigrationRefusal.SchemaIncompatible]: ["compatibility", "db.schema-incompatible"],
  [MigrationRefusal.MigrationIncomplete]: ["compatibility", "db.migration-incomplete"],
  [MigrationRefusal.Uninspectable]: ["compatibility", "db.uninspectable"],
  [MigrationRefusal.LiveInstances]: ["conflict", "store.live-instances"],
};

/** A refusal of a migration as the CLI says it. */
function refusedAs(error: MigrationRefusedError): CliError {
  const [kind, code] = REFUSED[error.reason];
  return new CliError(kind, code, error.message);
}

/** What a refusal of the core is as the CLI says it: a contract no build can meet (exit 6), or what is live (exit 4). */
export function dbErrorOf(error: unknown): unknown {
  if (error instanceof MigrationRefusedError) return refusedAs(error);
  if (error instanceof StoreError && error.kind === StoreErrorKind.SchemaTooNew)
    return new CliError("compatibility", "db.schema-too-new", error.message);
  if (error instanceof StoreError && error.kind === StoreErrorKind.LiveLeases)
    return new CliError("conflict", "store.live-leases", error.message, {
      hint: "stop the instances, or pass --allow-live-leases",
    });
  if (error instanceof AGBossError || error instanceof CliError) return error;
  return new CliError(
    "conflict",
    "store.unreachable",
    `the database cannot be reached (${reasonOf(error)}): check its settings and that it is up`,
  );
}

/** The assembled storage of the application the options name. */
async function storageOf(context: CommandContext) {
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(
    context,
    loaded,
    textOption(context.values, "profile"),
  );
  return assembled.storage;
}

/** The report as `--json` carries it: what a driver said, nothing else. */
const shown = (report: StorageSchemaReport): StorageSchemaReport => ({ ...report });

function statusLines(context: CommandContext, report: StorageSchemaReport): void {
  context.say(`${report.backend}: ${report.target}`);
  context.say(
    `schema ${String(report.appliedVersion)} of ${String(report.expectedVersion)}: ${report.rollout}`,
  );
  for (const step of report.pending)
    context.say(
      `  pending ${step.name} (${step.safety}, readers from schema ${String(step.minReaderVersion)})`,
    );
  if (report.liveLeases > 0 || report.liveInstances > 0)
    context.say(
      `live: ${String(report.liveLeases)} leases, ${String(report.liveInstances)} instances`,
    );
}

/** `agboss db status`: what the schema is, and what stands between it and this build's; never fails on what it finds. */
async function status(context: CommandContext): Promise<CommandOutcome> {
  const report = await inspectedDatabaseOf(await storageOf(context), context.io.env);
  if (report === undefined) {
    context.say(
      "the application's database driver reports no schema (it keeps none, or cannot read it)",
    );
    return { result: { backend: null, rollout: "unknown" } };
  }
  statusLines(context, report);
  return { result: shown(report) };
}

/**
 * `agboss db check [--online-only]`: exit 0 when the database is ready for this build, else a compatibility failure (exit 6).
 * A driver that migrates a schema it cannot inspect is never said to be ready (`ready: null`), and `--online-only` refuses it.
 */
async function check(context: CommandContext): Promise<CommandOutcome> {
  const onlineOnly = flagOption(context.values, "online-only");
  const storage = await storageOf(context);
  const report = await inspectedDatabaseOf(storage, context.io.env);
  if (report === undefined) {
    const uninspectable = uninspectableDatabaseOf(storage);
    if (uninspectable !== undefined && onlineOnly) throw dbErrorOf(uninspectable);
    if (uninspectable !== undefined) {
      context.say(
        "the application's database driver cannot inspect its schema: whether a migration is pending is not known",
      );
      return { result: { backend: null, rollout: "unknown", ready: null } };
    }
    context.say("the application's database driver reports no schema: nothing to check");
    return { result: { backend: null, rollout: "unknown", ready: true } };
  }
  statusLines(context, report);
  const refusal = refusalOfMigration(report, { allowLiveLeases: true, onlineOnly });
  if (refusal !== undefined) throw dbErrorOf(refusal);
  const isPending = report.rollout !== "current";
  if (isPending && !onlineOnly)
    throw new CliError(
      "compatibility",
      "db.migration-pending",
      `the ${report.backend} database is at schema ${String(report.appliedVersion)}; this build expects ${String(report.expectedVersion)} (${String(report.pending.length)} pending step(s))`,
      { nextCommand: "agboss db migrate --json" },
    );
  return { result: { ...shown(report), ready: true } };
}

/** `agboss db migrate [--online-only] [--allow-live-leases] [--dry-run]`. */
async function migrate(context: CommandContext): Promise<CommandOutcome> {
  const run = await migratedDatabaseOf(await storageOf(context), context.io.env, {
    allowLiveLeases: flagOption(context.values, "allow-live-leases"),
    onlineOnly: flagOption(context.values, "online-only"),
    dryRun: flagOption(context.values, "dry-run"),
  });
  return migrated(context, run);
}

function migrated(context: CommandContext, run: DatabaseMigrationRun | undefined): CommandOutcome {
  if (run === undefined) {
    context.say("Nothing to migrate: the application's database driver migrates nothing.");
    return { result: { backend: null, applied: [], dryRun: false } };
  }
  for (const step of run.applied) context.say(`  ${step}`);
  context.say(
    `Database ${run.dryRun ? "would be migrated" : "migrated"} (${run.backend}): ${String(run.applied.length)} steps ${run.dryRun ? "pending" : "applied"}`,
  );
  return { result: run };
}

const VERBS: Readonly<Record<string, (context: CommandContext) => Promise<CommandOutcome>>> = {
  status,
  check,
  migrate,
};

export const handle: CommandHandler = async (context) => {
  const verb = VERBS[String(context.positionals[0])];
  if (verb === undefined || context.positionals.length > 1)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss db <status|check|migrate>"',
    );
  try {
    return await verb(context);
  } catch (error) {
    throw dbErrorOf(error);
  }
};

/** What `agboss migrate db` runs: `db migrate`, with the deprecation told in the envelope. */
export async function migrateDatabase(context: CommandContext): Promise<CommandOutcome> {
  const warning =
    "agboss migrate db is deprecated: use agboss db migrate (and agboss db status | check)";
  context.warn(warning);
  try {
    const outcome = await migrate(context);
    return { ...outcome, warnings: [warning] };
  } catch (error) {
    throw dbErrorOf(error);
  }
}
