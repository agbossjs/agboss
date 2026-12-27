import type { DatabaseSync } from "node:sqlite";
import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
} from "./storage-driver.js";
import { hasPendingTurnMigration } from "../turns/index.js";
import { hasWholeBaseline } from "../infrastructure/sqlite/sqlite-baseline-schema.js";
import {
  EFFECT_UNDO_STAMP,
  EXPERIMENTS_STAMP,
  holdsAgbossTables,
  LIVE_FORK_STAMP,
  MIGRATED_FROM,
  minReaderOf,
  SQLITE_MIN_READER_VERSION,
  SQLITE_SCHEMA_VERSION,
  TREE_FENCES_UNDOS_STAMP,
} from "../infrastructure/sqlite/sqlite-schema-version.js";

/** The step the open of a `MIGRATED_FROM` file applies (#1529): older builds refuse the stamp above theirs. */
const PENDING_STEER: MigrationStepInfo = {
  version: MIGRATED_FROM + 1,
  name: "tree-fences-pending-steer",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: MIGRATED_FROM + 1,
};

/** The table of the root queue (#1614): the released 0.1.3 stamps `108` and refuses a file above it, so its file is stop-required. */
const ROOT_QUEUE: MigrationStepInfo = {
  version: 109,
  name: "root-execution-queue",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 109,
};

/** The step every open of an older file ends with (#1617): the column `min_reader_version`, which a build at the min reader never needs. */
const MIN_READER_COLUMN: MigrationStepInfo = {
  version: 110,
  name: "schema-min-reader-version",
  safety: MigrationSafety.OnlineSafe,
  // the step's own fact: a later stop-required step raises the constant, not this
  minReaderVersion: 109,
};

/**
 * The step that keeps the trees' ends (#1689): a collected tree's last token and its collected fence row. Stop-required: an older
 * build would ignore them and take a collected tree again at token 1, so it refuses the file once it is applied.
 */
const TREE_ENDS: MigrationStepInfo = {
  version: 111,
  name: "tree-ends-fence-gc",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 111,
};

/** What the wake demand reads (#786): the table of the refused work and `agboss_tree_fences.hold_action_at`; an older build uses neither. */
const WAKE_DEMAND: MigrationStepInfo = {
  version: 112,
  name: "wake-refusals",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: 111,
};

/**
 * The step of an operator's word on an outbound call (#1843): its indexes, and the triggers of who settled it. Stop-required: an
 * older build's erasure and anonymisation would leave the actor and the reason in the call's record.
 */
const CALL_SETTLEMENT: MigrationStepInfo = {
  version: 113,
  name: "outbound-call-settlement",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 113,
};

/**
 * What the fair claims of both queues keep (#1616): the levels' virtual times, a row's wait and its charge. Stop-required: an older build
 * would claim past a tenant's cap and leave a stale wait or charge on the rows it moves.
 */
const FAIR_CLAIMS: MigrationStepInfo = {
  version: 114,
  name: "fair-queue-claims",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 114,
};

/**
 * The tables of the reflection rollups (#1664). Stop-required: they hold samples and scores of a person's runs, which an older build's
 * erasure would leave and its collection of fence rows would not ask for.
 */
const REFLECTION: MigrationStepInfo = {
  version: 115,
  name: "reflection-rollups",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: 115,
};

/**
 * The tables of the online experiments (#1665). Stop-required: a sticky pin names an owner and a thread, and an older build's erasure
 * would leave it.
 */
const EXPERIMENTS: MigrationStepInfo = {
  version: EXPERIMENTS_STAMP,
  name: "online-experiments",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EXPERIMENTS_STAMP,
};

/**
 * The marks of an effect's undo (#1621): the columns of both effect tables. Stop-required: an older build would answer with an effect
 * that was undone, and undo one that another execution relies on.
 */
const EFFECT_UNDO: MigrationStepInfo = {
  version: EFFECT_UNDO_STAMP,
  name: "effect-undo-marks",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: EFFECT_UNDO_STAMP,
};

/**
 * The source of a live fork (#1621): `agboss_tree_fences.forked_from` and its index. Stop-required: an older build would collect
 * a source's fence row and erase without following its live forks.
 */
const LIVE_FORK: MigrationStepInfo = {
  version: LIVE_FORK_STAMP,
  name: "live-fork-source",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: LIVE_FORK_STAMP,
};

/**
 * A tree's begun undos and held stop on `agboss_tree_fences` (`undos`, `is_held_stop`, #1341).
 * Stop-required: an older build would ignore them, so a stop could undo finished work or miss a held stop.
 */
const TREE_FENCES_UNDOS: MigrationStepInfo = {
  version: TREE_FENCES_UNDOS_STAMP,
  name: "tree-fences-undos",
  safety: MigrationSafety.StopRequired,
  minReaderVersion: TREE_FENCES_UNDOS_STAMP,
};

/**
 * What an interrupted migration left to do: the stamp is there, a table or column of it is not (a process was killed between them).
 * Online-safe: every older build refuses the stamp already. `agboss db migrate` does it, and so does the next start,
 * its Turn part only in an application that keeps turns.
 */
const UNFINISHED: MigrationStepInfo = {
  version: SQLITE_SCHEMA_VERSION,
  name: "finish-interrupted-migration",
  safety: MigrationSafety.OnlineSafe,
  minReaderVersion: SQLITE_MIN_READER_VERSION,
};

const STEPS = [
  PENDING_STEER,
  ROOT_QUEUE,
  MIN_READER_COLUMN,
  TREE_ENDS,
  WAKE_DEMAND,
  CALL_SETTLEMENT,
  FAIR_CLAIMS,
  REFLECTION,
  EXPERIMENTS,
  EFFECT_UNDO,
  LIVE_FORK,
  TREE_FENCES_UNDOS,
];

const isFinished = (database: DatabaseSync): boolean =>
  hasWholeBaseline(database) && !hasPendingTurnMigration(database);

export interface SchemaStanding {
  readonly rollout: SchemaRolloutState;
  readonly pending: readonly MigrationStepInfo[];
}

/**
 * Where a stamp stands against this build's (#1624, #1617): a file of this build's stamp with every table and column of it, or
 * a newer one it may read (its `min_reader_version` at most this build's), is `current`; a newer one it may not is `too-new`.
 * This build's stamp without them has the one step that finishes the migration. An older file from the 0.1.2 baseline (`MIGRATED_FROM`) on has every step above its stamp, and is `online-safe` only from
 * `SQLITE_MIN_READER_VERSION`: a build below it — the released 0.1.2 (`107`) and 0.1.3 (`108`) — refuses the file once it is
 * migrated, so it is `stop-required`. Below the baseline, a file with one of its tables is `incompatible`, and one with
 * none, `uninitialized`.
 */
export function standingOf(database: DatabaseSync, applied: number): SchemaStanding {
  if (applied === SQLITE_SCHEMA_VERSION && !isFinished(database))
    return { rollout: "online-safe", pending: [UNFINISHED] };
  if (applied >= SQLITE_SCHEMA_VERSION)
    return {
      rollout: minReaderOf(database) > SQLITE_SCHEMA_VERSION ? "too-new" : "current",
      pending: [],
    };
  if (applied >= MIGRATED_FROM)
    return {
      // Stryker disable next-line ConditionalExpression,EqualityOperator,StringLiteral: unreachable while SQLITE_MIN_READER_VERSION === SQLITE_SCHEMA_VERSION (line 189 handles applied >= SQLITE_SCHEMA_VERSION); active when a future online-safe step bumps SQLITE_SCHEMA_VERSION above SQLITE_MIN_READER_VERSION
      rollout: applied >= SQLITE_MIN_READER_VERSION ? "online-safe" : "stop-required",
      pending: STEPS.filter((step) => step.version > applied),
    };
  const isNew = applied === 0 && !holdsAgbossTables(database);
  return { rollout: isNew ? "uninitialized" : "incompatible", pending: [] };
}
