import { executionVersions } from "../run/versions.js";
import { runConfig } from "../run/paused.js";
import { readingGraphOf } from "../run/run-budgets.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { assertRestoredValuesFit } from "../flow/runtime/restored-values.js";
import type { AppDeps } from "./app-deps.js";
import type { TreeState } from "./tree-move-types.js";

/**
 * A tree continued under another configuration than the one that wrote its checkpoint (#1458, ADR-0040): the
 * root's record keeps the `configHash` it started under; when it is not the build's own, the values the nodes
 * will read are checked against their DTOs before any node does (`RestoredValueInvalidError` holds the tree,
 * `heldByBuildId` the build's `configHash`). The same configuration — every pass inside one version — reads
 * nothing here but the record: the write validated the value.
 */
export async function assertRestoredValuesFitOf(deps: AppDeps, state: TreeState): Promise<void> {
  const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  const written = record?.configHash;
  if (written === undefined || written === null || written === executionVersions(deps).configHash)
    return;
  const snapshot = await readingGraphOf(deps).getState(runConfig(state.runId, state.tenantId));
  // LangGraph boundary: a checkpoint's values are the flow's own state
  const { scope } = snapshot.values as Partial<ExecutionStateType>;
  if (scope !== undefined) assertRestoredValuesFit(deps.graph, scope);
}
