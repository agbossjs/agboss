import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { DemandQuery } from "../wake-demand.js";
import {
  refusalWaitOf,
  WakeRefusalKind,
  WakeRefusalReason,
  type RefusedWork,
  type WakeRefusal,
  type WakeRow,
} from "../wake-refusals.js";

/**
 * The refusals (#786) on a SQLite file: a row of `agboss_wake_refusals` hides one row of one source of the wake demand until
 * `next_attempt_at`, from the pool of the build that refused it, or from every pool when `build_id` is empty.
 */
export const WAKE_REFUSALS_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_wake_refusals (
  tenant_id TEXT NOT NULL, kind TEXT NOT NULL, row_id TEXT NOT NULL, application_name TEXT NOT NULL,
  build_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, build_sequence INTEGER NOT NULL,
  row_version TEXT NOT NULL, reason TEXT NOT NULL, attempts INTEGER NOT NULL,
  refused_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, kind, row_id, application_name, build_id));
CREATE INDEX IF NOT EXISTS agboss_wake_refusals_tree ON agboss_wake_refusals (tenant_id, root_execution_id);`;

/** An ISO instant in a column, as its ms in text. */
const msOf = (column: string): string =>
  `CAST(CAST(ROUND((julianday(${column}) - 2440587.5) * 86400000.0) AS INTEGER) AS TEXT)`;

/** The version of a row, over the alias its source has in the demand's queries. */
export const VERSION_SQL: Readonly<Record<WakeRefusalKind, string>> = {
  [WakeRefusalKind.Root]: "CAST(COALESCE(l.lease_epoch, 0) AS TEXT)",
  [WakeRefusalKind.Ending]: "CAST(COALESCE(l.lease_epoch, 0) AS TEXT)",
  [WakeRefusalKind.QueuedRoot]: "CAST(q.queued_at AS TEXT)",
  [WakeRefusalKind.QueuedChild]: "CAST(c.queued_at AS TEXT)",
  [WakeRefusalKind.Expiry]: msOf("p.expires_at"),
  [WakeRefusalKind.Reminder]: msOf("p.remind_at"),
  [WakeRefusalKind.Poll]: msOf("p.next_poll_at"),
  [WakeRefusalKind.Resend]: msOf(
    "(CASE WHEN json_valid(p.pause) THEN json_extract(p.pause, '$.askedAt') END)",
  ),
  [WakeRefusalKind.Notice]: msOf("n.head_written_at"),
  [WakeRefusalKind.Erasure]: "CAST(j.epoch AS TEXT)",
};
const LEASE_OF_ROW =
  "SELECT 1 FROM (SELECT ? AS tenant_id, ? AS id) o LEFT JOIN execution_leases l ON l.tenant_id = o.tenant_id AND l.root_execution_id = o.id";
/** The row a mark is of, by its tenant and id. */
const ROW_SQL: Readonly<Record<WakeRefusalKind, string>> = {
  [WakeRefusalKind.Root]: LEASE_OF_ROW,
  [WakeRefusalKind.Ending]: LEASE_OF_ROW,
  [WakeRefusalKind.QueuedRoot]:
    "SELECT 1 FROM root_execution_queue q WHERE q.tenant_id = ? AND q.execution_id = ?",
  [WakeRefusalKind.QueuedChild]:
    "SELECT 1 FROM child_execution_queue c WHERE c.tenant_id = ? AND c.execution_id = ?",
  [WakeRefusalKind.Expiry]: "SELECT 1 FROM pauses p WHERE p.tenant_id = ? AND p.pause_id = ?",
  [WakeRefusalKind.Reminder]: "SELECT 1 FROM pauses p WHERE p.tenant_id = ? AND p.pause_id = ?",
  [WakeRefusalKind.Poll]: "SELECT 1 FROM pauses p WHERE p.tenant_id = ? AND p.pause_id = ?",
  [WakeRefusalKind.Resend]: "SELECT 1 FROM pauses p WHERE p.tenant_id = ? AND p.pause_id = ?",
  [WakeRefusalKind.Notice]:
    "SELECT 1 FROM pause_notices n WHERE n.tenant_id = ? AND n.pause_id || ':' || n.recipient = ?",
  [WakeRefusalKind.Erasure]:
    "SELECT 1 FROM agboss_erasure_jobs j WHERE j.tenant_id = ? AND j.job_id = ? AND j.status NOT IN ('completed', 'cancelled')",
};

const Version = z.object({ version: z.string().nullable() });

/** What the row is now; `undefined` when it is gone or has no such time any more. */
export function wakeVersionOn(
  database: DatabaseSync,
  { kind, tenantId, rowId }: WakeRow,
): string | undefined {
  const sql = ROW_SQL[kind].replace("SELECT 1", `SELECT ${VERSION_SQL[kind]} AS version`);
  const row = database.prepare(sql).get(tenantId, rowId);
  return row === undefined ? undefined : (Version.parse(row).version ?? undefined);
}

/** `AND …`: no mark hides the row `at` (its tenant and id, in SQL) from the asked pool. */
export function notRefused(
  kind: WakeRefusalKind,
  /** `kind`: SQL for one of two kinds of the same version. */
  at: { readonly tenant: string; readonly row: string; readonly kind?: string },
  { buildId, primaryBuildId }: DemandQuery,
  now: number,
): { readonly sql: string; readonly values: readonly SQLInputValue[] } {
  const own = buildId ?? primaryBuildId;
  // a mark of a build counts for its own pool only, and only with the rank it had then: `snapshots activate` changes that
  const ofBuild =
    own === undefined
      ? ""
      : ` OR (x.build_id = ? AND x.build_sequence = (SELECT b.build_sequence FROM agboss_builds b
          WHERE b.application_name = x.application_name AND b.build_id = x.build_id))`;
  return {
    sql: ` AND NOT EXISTS (SELECT 1 FROM agboss_wake_refusals x WHERE x.tenant_id = ${at.tenant}
      AND x.kind = ${at.kind ?? `'${kind}'`} AND x.row_id = ${at.row} AND x.row_version = ${VERSION_SQL[kind]}
      AND x.next_attempt_at > ? AND (x.build_id = ''${ofBuild}))`,
    values: own === undefined ? [now] : [now, own],
  };
}

const Known = z.object({
  attempts: z.number(),
  next_attempt_at: z.number(),
  row_version: z.string(),
  build_sequence: z.number(),
});

/** `ExecutionLeaseRepository.refuseWake`, inside the caller's transaction. */
export function refusedOn(database: DatabaseSync, refusal: WakeRefusal, now: number): boolean {
  if (wakeVersionOn(database, refusal) !== refusal.version) return false;
  const { kind, tenantId, rowId, application, build, version } = refusal;
  const key = [tenantId, kind, rowId, application, build?.buildId ?? ""];
  const sequence = build?.buildSequence ?? 0;
  const found = database
    .prepare(
      `SELECT attempts, next_attempt_at, row_version, build_sequence FROM agboss_wake_refusals
       WHERE tenant_id = ? AND kind = ? AND row_id = ? AND application_name = ? AND build_id = ?`,
    )
    .get(...key);
  const known = found === undefined ? undefined : Known.parse(found);
  const isSame =
    known !== undefined &&
    (known.row_version === version || known.row_version === refusal.versionBefore) &&
    known.build_sequence === sequence;
  if (isSame && known.next_attempt_at > now) {
    database
      .prepare(
        `UPDATE agboss_wake_refusals SET row_version = ?
         WHERE tenant_id = ? AND kind = ? AND row_id = ? AND application_name = ? AND build_id = ?`,
      )
      .run(version, ...key);
    return true;
  }
  const attempts = isSame ? known.attempts + 1 : 1;
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_wake_refusals (tenant_id, kind, row_id, application_name, build_id,
         root_execution_id, build_sequence, row_version, reason, attempts, refused_at, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...key,
      ...[refusal.rootExecutionId, sequence, version, refusal.reason, attempts, now],
      now + refusalWaitOf(attempts, refusal.wait),
    );
  return true;
}

const Mark = z.object({
  tenant_id: z.string(),
  kind: z.enum(WakeRefusalKind),
  row_id: z.string(),
  row_version: z.string(),
  reason: z.enum(WakeRefusalReason),
});
const rowOf = (mark: z.infer<typeof Mark>): WakeRow => ({
  kind: mark.kind,
  tenantId: mark.tenant_id,
  rowId: mark.row_id,
});

/** `ExecutionLeaseRepository.countRefusedWork` at `now` (ms): a row that two builds refused is one piece of work. */
export function refusedWorkOn(database: DatabaseSync, now: number): readonly RefusedWork[] {
  const counts = new Map<string, RefusedWork>();
  const marks = database
    .prepare(
      `SELECT DISTINCT tenant_id, kind, row_id, row_version, reason FROM agboss_wake_refusals
       WHERE next_attempt_at > ?`,
    )
    .all(now);
  for (const one of marks) {
    const mark = Mark.parse(one);
    if (wakeVersionOn(database, rowOf(mark)) !== mark.row_version) continue;
    const { kind, reason } = mark;
    const key = `${kind}:${reason}`;
    counts.set(key, { kind, reason, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

/** `ExecutionLeaseRepository.sweepWakeRefusals`, inside the caller's transaction. */
export function sweptRefusalsOn(database: DatabaseSync): number {
  let removed = Number(
    database
      .prepare(
        `DELETE FROM agboss_wake_refusals WHERE build_id <> '' AND NOT EXISTS (SELECT 1 FROM agboss_builds b
           WHERE b.application_name = agboss_wake_refusals.application_name AND b.build_id = agboss_wake_refusals.build_id)`,
      )
      .run().changes,
  );
  const forget = database.prepare(
    "DELETE FROM agboss_wake_refusals WHERE tenant_id = ? AND kind = ? AND row_id = ? AND row_version = ?",
  );
  const marks = database
    .prepare(
      "SELECT DISTINCT tenant_id, kind, row_id, row_version, reason FROM agboss_wake_refusals",
    )
    .all();
  for (const one of marks) {
    const mark = Mark.parse(one);
    if (wakeVersionOn(database, rowOf(mark)) === mark.row_version) continue;
    removed += Number(forget.run(mark.tenant_id, mark.kind, mark.row_id, mark.row_version).changes);
  }
  return removed;
}

/** The marks of a tree that ended or was erased. */
export const forgetTreeRefusals = (database: DatabaseSync, tree: ExecutionTree): void => {
  database
    .prepare("DELETE FROM agboss_wake_refusals WHERE tenant_id = ? AND root_execution_id = ?")
    .run(tree.tenantId, tree.rootExecutionId);
};

/** The marks of an erasure that ended. */
export const forgetErasureRefusals = (database: DatabaseSync, jobId: string): void => {
  database
    .prepare("DELETE FROM agboss_wake_refusals WHERE kind = 'erasure' AND row_id = ?")
    .run(jobId);
};
