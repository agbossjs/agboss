import { ComponentOptions } from "../components/component-options.js";
import type { Class } from "../components/injection.js";
import { Ttl } from "../units/index.js";
import { compactedRecordOf } from "../infrastructure/execution-history-compaction.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  historyKeeperOf,
  type ExecutionHistoryKeeper,
  type ExecutionHistoryParts,
  type HistorySources,
} from "./app-deps-parts.js";

/** Where a workflow's executions are kept, and where an earlier version of it kept them. */
export interface HistoryKeepers {
  /** What keeps each root execution's record (#401), when the application keeps them. */
  readonly executionHistory?: ExecutionHistoryKeeper | undefined;
  /** The same store for a workflow that keeps none (`Ttl.None`, #1318): only a row that is there already gets its end in it. */
  readonly earlierHistory?: ExecutionHistoryKeeper | undefined;
}

/** What a workflow is built from, as far as its history goes. */
interface HistoryBundle {
  readonly componentOptions?: ComponentOptions | undefined;
  readonly graph: { readonly type: Class };
}

/**
 * What a workflow's history keeper reads (#1318): the application's history store, unless the workflow
 * keeps none — its `historyTtl` under the profiles it was assembled with is `Ttl.None`, so no record of
 * its trees is saved and the thread's status history goes with its tree.
 */
export function historySourcesOf<TSources extends HistorySources>(
  sources: TSources,
  bundle: HistoryBundle,
): TSources {
  const options = bundle.componentOptions ?? ComponentOptions.none;
  return options.historyTtlOf(bundle.graph.type) === Ttl.None
    ? { ...sources, executionHistory: undefined }
    : sources;
}

/** The keeper of a workflow's executions; for one that keeps none, the store an earlier version of it may have left rows in. */
export function historyPartsOf(
  sources: HistorySources,
  bundle: HistoryBundle,
  parts: ExecutionHistoryParts,
): HistoryKeepers {
  const kept = historyKeeperOf(historySourcesOf(sources, bundle), parts);
  if (kept.executionHistory !== undefined) return kept;
  return { earlierHistory: historyKeeperOf(sources, parts).executionHistory };
}

/** A tree that ended, whose workflow keeps no history. */
interface EndedUnkept {
  readonly tenantId: string;
  readonly executionId: string;
  readonly status: ExecutionHistoryStatus;
}

/**
 * The row an earlier version of the workflow kept of a run that rested paused when `Ttl.None` came (#1318): the sweep takes
 * only rows with an end, so when the run ends its row gets one, without its payload, and the sweep's next look removes it.
 * A store that fails is a warning, never the execution's failure.
 */
export async function earlierRowEnded(
  { repository, clock }: ExecutionHistoryKeeper,
  log: FrameworkLog,
  { tenantId, executionId, status }: EndedUnkept,
): Promise<void> {
  try {
    const row = await repository.findByTenantIdAndExecutionId(tenantId, executionId);
    if (row === undefined || row.endedAt !== undefined) return;
    const endedAt = clock.now().toISOString();
    await repository.save({ ...compactedRecordOf(row), status, endedAt });
  } catch (error) {
    const text = `the history an earlier version kept of execution ${executionId} could not be ended, so it stays: ${String(error)}`;
    log.warn("execution-history.failed", text, { executionId, tenantId });
  }
}
