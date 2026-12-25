import { ForkError } from "../core/error-families/fork-errors.js";
import type {
  ExecutionGraphProof,
  ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import { graphProofOf } from "../run/graph-proof.js";
import { executionVersions } from "../run/versions.js";
import type { BuiltApp } from "./create-app.js";
import type { ForkProvenance, ForkRehydrated } from "./fork-types.js";

/**
 * Whether the workflow is the one the source ran (#1621). A fork goes on from steps it does not run again, so what they were
 * must be what they are: a node before the fork's step that changed means something else now. What changed behind the step
 * is what a fork is for.
 */

type Deps = BuiltApp["deps"];

/** The nodes that are not what the source ran: changed, gone or new; `undefined` when the record cannot tell. */
function changesOf(
  proof: ExecutionGraphProof | undefined,
  current: ExecutionGraphProof,
  parts: readonly ("component" | "exits")[],
): ReadonlySet<string> | undefined {
  if (proof === undefined) return undefined;
  const ids = new Set([...Object.keys(proof), ...Object.keys(current)]);
  return new Set(
    [...ids].filter((id) => parts.some((part) => proof[id]?.[part] !== current[id]?.[part])),
  );
}

/** The workflow the source ran beside the one the fork runs. */
export function workflowsOf(
  record: ExecutionHistoryRecord,
  deps: Deps,
): ForkProvenance["workflow"] {
  const source = { version: record.workflow.version, configHash: record.workflow.configHash };
  const { configHash } = executionVersions(deps);
  const current = { version: deps.config.version, configHash };
  const changed =
    source.configHash === configHash
      ? undefined
      : changesOf(record.graph, graphProofOf(deps), ["component", "exits"]);
  return {
    source,
    current,
    isChanged: source.version !== current.version || source.configHash !== configHash,
    changedNodes: [...(changed ?? [])].sort(),
  };
}

/** `node#2`, a copy in a parallel launch, is a visit of `node`. */
const nodeOfCopy = (nodeId: string): string => nodeId.split("#")[0] ?? nodeId;

/** Whether every step of the source ran on the configuration its record names: a deploy in the middle leaves the earlier ones unknown. */
async function isOfOneBuild(
  { workflow, tenantId, executionId }: ExecutionHistoryRecord,
  { turns }: Deps,
): Promise<boolean> {
  if (workflow.startedVersion !== workflow.version) return false;
  const turn = await turns.findByTenantIdAndRunId(tenantId, executionId);
  return turn?.configHash === workflow.configHash;
}

/**
 * Refuses a live fork over nodes that are not provably what the source ran: `fork.graph-changed` names them. The step it starts
 * from counts with what it is, not with where it leads.
 */
export async function assertSameGraph(
  record: ExecutionHistoryRecord,
  deps: Deps,
  { target }: ForkRehydrated,
): Promise<void> {
  const skipped = new Set(
    record.steps.slice(0, target.index).map(({ step }) => nodeOfCopy(step.nodeId)),
  );
  // from the start nothing is skipped, so there is nothing to prove
  if (skipped.size === 0) return;
  const isSame = record.workflow.configHash === executionVersions(deps).configHash;
  const isOne = await isOfOneBuild(record, deps);
  if (isSame && isOne) return;
  const current = graphProofOf(deps);
  const proof = isOne ? record.graph : undefined;
  const changed = changesOf(proof, current, ["component", "exits"]);
  const own = changesOf(proof, current, ["component"]);
  const nodes = [...skipped].filter((id) => changed?.has(id) ?? true);
  if (!skipped.has(target.nodeId) && (own?.has(target.nodeId) ?? true)) nodes.push(target.nodeId);
  if (nodes.length > 0) throw new ForkError.GraphChanged({ nodes });
}
