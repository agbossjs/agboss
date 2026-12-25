import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { restedRunOf } from "../run/rested-run.js";
import type { AgentExecutionDeps } from "../run/types.js";
import type { PausedRunBook } from "./paused-runs.js";

/** The statuses of a record whose execution may wait: at rest, or moving under the lease its caller holds. */
const AT_REST: readonly string[] = [ExecutionRecordStatus.Paused];
const AT_REST_OR_HELD: readonly string[] = [...AT_REST, ExecutionRecordStatus.Running];

/**
 * The paused run of an execution the store keeps none of (#1889): the thread's row is a newer execution's. Read from its
 * root's record — the build it runs under, whether it is over — and its last checkpoint; `undefined` for one that ended,
 * is of another thread, or waits at no pause.
 */
export const rebuiltRunOf =
  (deps: AgentExecutionDeps<string>): PausedRunBook["find"] =>
  async ({ tenantId, threadId }, of) => {
    if (of === undefined) return undefined;
    const record = await deps.turns.findByTenantIdAndRunId(tenantId, of.runId);
    if (record?.threadId !== threadId) return undefined;
    const waiting = of.isAtRest === true ? AT_REST : AT_REST_OR_HELD;
    if (!waiting.includes(record.status)) return undefined;
    const run = await restedRunOf(deps, record, of.runId);
    if (run === undefined) return undefined;
    const { configVersion, configHash } = record;
    return { run, workflowVersion: configVersion ?? "", configHash: configHash ?? "" };
  };
