import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { assertPausedRunInstants } from "../paused-run-instants.js";
import { idsOfColumns, readStoredRow } from "../../core/stored-json.js";
import { decodePausedRun, encodePausedRun, type PausedExecution } from "../../app/paused-runs.js";
import { NOT_ENDED } from "../late-paused-run.js";
import { hasTable } from "./sqlite-erase-by-map.js";
import { ActorShape, actorIdsOf } from "../../core/actors/actor-shapes.js";
import { PAUSED_RUNS_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";

const PausedRow = z.object({
  // the row's own key columns: they name a run whose text cannot be parsed
  thread_id: z.string().optional(),
  run_id: z.string().optional(),
  run: z.string(),
  workflow_version: z.string(),
  config_hash: z.string(),
});

function toPausedExecution(row: unknown): PausedExecution {
  const r = readStoredRow({
    what: "paused run",
    row,
    schema: PausedRow,
    ids: (columns) => idsOfColumns(columns, { threadId: "thread_id", runId: "run_id" }),
  });
  const run = decodePausedRun(r.run, { threadId: r.thread_id, runId: r.run_id });
  const tenantId: unknown = Reflect.get(run, "tenantId");
  return {
    run: typeof tenantId === "string" ? run : { ...run, tenantId: "default" },
    workflowVersion: r.workflow_version,
    configHash: r.config_hash,
  };
}

const NOT_ENDED_SQL = `(${NOT_ENDED.map((status) => `'${status}'`).join(", ")})`;
/** The run's root is over, or the thread keeps a run begun after it that is not (`isLatePausedRun`). */
const LATE = `SELECT 1 AS found FROM terns r WHERE r.tenant_id = ? AND r.run_id = ? AND (
  r.status NOT IN ${NOT_ENDED_SQL} OR EXISTS (SELECT 1 FROM paused_executions p
    JOIN terns n ON n.tenant_id = p.tenant_id AND n.run_id = p.run_id
    WHERE p.tenant_id = r.tenant_id AND p.thread_id = ? AND n.status IN ${NOT_ENDED_SQL} AND n.rowid > r.rowid))`;

/** The statements of the paused runs, on one connection's database. */
export class SqlitePausedRunRows {
  constructor(private readonly database: DatabaseSync) {}

  find(tenantId: string, threadId: string): PausedExecution | undefined {
    const row = this.database
      .prepare("SELECT * FROM paused_executions WHERE tenant_id = ? AND thread_id = ?")
      .get(tenantId, threadId);
    return row === undefined ? undefined : toPausedExecution(row);
  }

  /** Whether the run comes late (#1889): asked in the save's transaction. A file with no records knows no late run. */
  isLate({ run }: PausedExecution): boolean {
    if (!hasTable(this.database, "terns")) return false;
    const found = this.database.prepare(LATE).get(run.tenantId, run.runId, run.threadId);
    return found !== undefined;
  }

  save(paused: PausedExecution, at: Date): void {
    assertPausedRunInstants(paused);
    const actors = actorsOf(this.database);
    const run = actors.guard.value(paused.run.tenantId, ActorShape.PausedRun, paused.run);
    this.database
      .prepare("INSERT OR REPLACE INTO paused_executions VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        run.tenantId,
        run.threadId,
        run.runId,
        encodePausedRun(run),
        paused.workflowVersion,
        paused.configHash,
        at.toISOString(),
      );
    actors.index(
      PAUSED_RUNS_ACTORS,
      run.tenantId,
      [run.threadId],
      actorIdsOf(ActorShape.PausedRun, run),
    );
  }

  delete(tenantId: string, threadId: string): void {
    this.database
      .prepare("DELETE FROM paused_executions WHERE tenant_id = ? AND thread_id = ?")
      .run(tenantId, threadId);
  }

  /** Removes the thread's paused run only when it is `runId`'s: one statement. */
  deleteOfRun(tenantId: string, threadId: string, runId: string): void {
    this.database
      .prepare("DELETE FROM paused_executions WHERE tenant_id = ? AND thread_id = ? AND run_id = ?")
      .run(tenantId, threadId, runId);
  }
}
