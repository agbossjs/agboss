import { errorRecordOf } from "../core/error-record.js";
import { CostReport } from "../finops/usage.js";
import type { EndedRunFacts } from "../reflection/run-facts.js";
import type { AppDeps } from "./app-deps.js";
import type { HistoryEnd } from "./execution-history.js";
import type { RecordedState } from "./recorded-state.js";
import { executionEventAt } from "./run-events.js";
import type { TreeState } from "./tree-move-types.js";

/** The build and profile of an instance that names none: what its rollups are keyed by (#1664). */
const NO_BUILD = "unknown";
const NO_PROFILE = "base";

/** The build and profile the instance runs. */
function identityOf(deps: AppDeps): Pick<EndedRunFacts, "buildId" | "profile"> {
  const identity = deps.expectations?.identity();
  return { buildId: identity?.buildId ?? NO_BUILD, profile: identity?.profile ?? NO_PROFILE };
}

/**
 * Hands the reflection recorder (#1664) the facts of a root that ended or rests at a pause: its checkpoint's steps and spend, the
 * thread's owner (an erasure by owner finds the sample by it), the instance's build and profile. A no-op when the instance does
 * not record. The recorder never throws; reading the owner is the one thing that can, so a failure there leaves the run as one
 * with no owner rather than failing what saved it.
 */
export async function reflectEnded(
  deps: AppDeps,
  state: TreeState,
  values: RecordedState,
  end: HistoryEnd,
  now: Date,
): Promise<void> {
  const { reflection } = deps;
  if (reflection === undefined) return;
  const workflow = executionEventAt(state, deps).workflow.name;
  const startedAt = values.startedAt === "" ? now : new Date(values.startedAt);
  const owner = await deps.turns
    .threadOwner(deps.config.name, state.tenantId, state.threadId)
    .catch(() => undefined);
  const facts: EndedRunFacts = {
    tenantId: state.tenantId,
    executionId: state.runId,
    threadId: state.threadId,
    ownerId: owner?.owner,
    workflow,
    ...identityOf(deps),
    isShadowDryRun: false,
    status: end.status,
    startedAt,
    endedAt: now,
    durationMs: now.getTime() - startedAt.getTime(),
    steps: values.stepRecords,
    path: values.path,
    spend: CostReport.fromUsage([...values.usage, ...(end.lostUsage ?? [])]),
    error: end.error === undefined ? undefined : errorRecordOf(end.error),
  };
  await reflection.recordEnded(facts);
}
