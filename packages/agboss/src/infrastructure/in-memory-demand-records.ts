import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { StoredMailbox } from "./pause-mailboxes.js";
import type { PauseRecord } from "./pause-record.js";

/** A root's record as the wake demand reads it (#786). */
export interface DemandRecord extends ExecutionTree {
  readonly threadId: string;
  readonly workflow: string;
  readonly status: string;
  /** Its place among the records: a later one has a higher. */
  readonly place: number;
}

/**
 * What the in-memory record store shows the other in-memory stores of its records (#786): the queues and the pauses count a
 * tree's work beside its root's status, which only the record store knows.
 */
export interface DemandRecords {
  withStatus(status: string): readonly DemandRecord[];
  recordOf(tree: ExecutionTree): DemandRecord | undefined;
  /** The build that took the tree last (#1465). */
  buildOf(tree: ExecutionTree): string | undefined;
  /** The rank of a registered build. */
  sequenceOf(application: string, buildId: string): number | undefined;
}

/** What the in-memory pause store shows the other in-memory stores (#786). */
export interface PauseRows {
  pauses(): readonly PauseRecord[];
  mailboxes(): readonly StoredMailbox[];
  /** Whether a pause of the tree is pending or resolved. */
  hasOpen(tree: ExecutionTree): boolean;
}

const Row = z.object({
  tenant_id: z.string(),
  run_id: z.string(),
  thread_id: z.string(),
  bundle: z.string(),
  status: z.string(),
  place: z.number(),
});
const recordOf = (row: unknown): DemandRecord => {
  const read = Row.parse(row);
  return {
    tenantId: read.tenant_id,
    rootExecutionId: read.run_id,
    threadId: read.thread_id,
    workflow: read.bundle,
    status: read.status,
    place: read.place,
  };
};
const COLUMNS = "SELECT tenant_id, run_id, thread_id, bundle, status, rowid AS place FROM terns";

/** The reader over the record store's own database, asked through `onDatabase`. */
export const demandRecordsOn = (
  onDatabase: <T>(work: (database: DatabaseSync) => T) => T,
): DemandRecords => ({
  withStatus: (status) =>
    onDatabase((db) =>
      db.prepare(`${COLUMNS} WHERE status = ? AND run_id IS NOT NULL`).all(status).map(recordOf),
    ),
  recordOf: ({ tenantId, rootExecutionId }) =>
    onDatabase((db) => {
      const row = db
        .prepare(`${COLUMNS} WHERE tenant_id = ? AND run_id = ? LIMIT 1`)
        .get(tenantId, rootExecutionId);
      return row === undefined ? undefined : recordOf(row);
    }),
  buildOf: ({ tenantId, rootExecutionId }) =>
    onDatabase((db) => {
      const row = db
        .prepare(
          "SELECT latest_build_id FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?",
        )
        .get(tenantId, rootExecutionId);
      return row === undefined
        ? undefined
        : z.object({ latest_build_id: z.string() }).parse(row).latest_build_id;
    }),
  sequenceOf: (application, buildId) =>
    onDatabase((db) => {
      const row = db
        .prepare(
          "SELECT build_sequence FROM agboss_builds WHERE application_name = ? AND build_id = ?",
        )
        .get(application, buildId);
      return row === undefined
        ? undefined
        : z.object({ build_sequence: z.number() }).parse(row).build_sequence;
    }),
});
