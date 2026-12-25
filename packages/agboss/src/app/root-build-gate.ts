import type { PauseRecord } from "../infrastructure/pause-record.js";
import { ExecutionOperation } from "../core/observability.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { IncompatibleResumePolicy, ResumeVersions } from "../run/resume-guard.js";
import type { Turn } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import type { OwnBuild } from "./own-build.js";
import type { AdmittingLease } from "./root-admission.js";
import { decideResume } from "./resume-gate.js";
import type { RestingPoint } from "../resume/resume-problems.js";
import { pausePointsOf, restingPointOfRoot } from "./resting-point.js";
import type { ExecutionRequest } from "./run-events.js";
import type { TreeState } from "./tree-move-types.js";

/** What judging a root by its record needs from its workflow's app. */
export interface RootGateParts {
  readonly deps: AppDeps;
  /** The workflow version and config hash this instance runs. */
  readonly current: ResumeVersions;
  readonly policy: IncompatibleResumePolicy | undefined;
  /** The instance's build, for the relation with the one that wrote the checkpoint (#1465); absent: the 0.1.1 rule. */
  readonly ownBuild?: OwnBuild | undefined;
}

/** The root as its record names it: its ids, and what it was started under. */
export type GatedRoot = Pick<Turn, "tenantId" | "threadId"> &
  Partial<Pick<Turn, "configVersion" | "configHash">> & { readonly runId: string };

/**
 * Whether this build may continue a root, judged by its record and its checkpoint: the one check of recovery, of the expiry look
 * and of a resume that found no stored paused run (#1925). `stamps: false` only asks; otherwise the build is written on the tree,
 * which its caller does under the lease; `isPointKnown: false` leaves a decision that needs the checkpoint to that second ask. Rejects with `ExecutionError.IncompatibleResume`.
 */
export const rootGateOf =
  ({ deps, current, policy, ownBuild }: RootGateParts) =>
  (
    root: GatedRoot,
    options?: Parameters<typeof decideResume>[2],
    point?: () => Promise<RestingPoint | undefined>,
  ): Promise<void> => {
    const { tenantId, threadId, runId, configVersion, configHash } = root;
    const workflow = deps.config.name;
    const request = {
      ...{ tenantId, threadId, rootExecutionId: runId, current, policy, rootWorkflow: workflow },
      paused: { workflowVersion: configVersion ?? "", configHash: configHash ?? "" },
      point: point ?? (() => restingPointOfRoot(deps, { tenantId, runId, workflow })),
    };
    return decideResume(ownBuild, request, options);
  };

/** The refusal of a build whose caller's answer is recorded already: it says so, for the answer is not to be sent again. */
const withAnswerKept = (error: unknown): unknown => {
  if (!(error instanceof ExecutionError.IncompatibleResume)) return error;
  const { threadId, executionId, paused, current, problems } = error;
  const facts = { threadId, executionId, paused, current, isAnswerRecorded: true as const };
  return new ExecutionError.IncompatibleResume(
    problems === undefined ? facts : { ...facts, problems },
  );
};

/**
 * The check of a resume that recorded its answer without knowing the build's word (#1925): under the lease, before the tree
 * moves. A refusal is observed like that of every resume; the answer stays for a build that may continue the execution.
 */
export const answeredRootGateOf = (
  parts: RootGateParts,
  admit: <T>(request: ExecutionRequest, checks: () => Promise<T>) => Promise<T>,
): ((
  state: TreeState,
  lease?: AdmittingLease,
  pauses?: readonly Pick<PauseRecord, "workflow" | "nodeId">[],
) => Promise<void>) => {
  const gate = rootGateOf(parts);
  return async ({ tenantId, threadId, runId }, lease, pauses) => {
    const record = await parts.deps.turns.findByTenantIdAndRunId(tenantId, runId);
    const root = { ...record, tenantId, threadId, runId };
    const options = lease === undefined ? {} : { lease };
    const [first, ...rest] = pausePointsOf(pauses);
    await admit({ operation: ExecutionOperation.Resume, tenantId, threadId }, async () => {
      try {
        for (const point of rest) await gate(root, { stamps: false }, () => Promise.resolve(point));
        await gate(root, options, first === undefined ? undefined : () => Promise.resolve(first));
      } catch (error: unknown) {
        throw withAnswerKept(error);
      }
    });
  };
};
