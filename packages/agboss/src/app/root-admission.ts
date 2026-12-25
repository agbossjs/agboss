import type { RestingPoint } from "../resume/resume-problems.js";
import type { IncompatibleResumePolicy, ResumeVersions } from "../run/resume-guard.js";
import type { Turn } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { OwnBuild } from "./own-build.js";
import { restingPointOfRoot } from "./resting-point.js";
import { decideResume } from "./resume-gate.js";

/**
 * Whether this build may continue a root (#1465, #1614): one question for whoever moves a tree that is not its own already — a recovery,
 * an expiry, an answer, an unpause. Asked before the lease it spares a take that would be refused; only the answer given under the lease
 * counts, since its last holder may have been of another build.
 */

/** The root a build would continue, as its record says it. */
export type AdmittedRoot = Pick<Turn, "tenantId" | "threadId"> &
  Partial<Pick<Turn, "configVersion" | "configHash">> & { readonly runId: string };

/** The lease a build is written under: still trusted here, and proven by its token in the store's own transaction. */
export type AdmittingLease = Pick<HeldExecutionLease, "assertHeld" | "token">;

export interface RootAdmission {
  /** Rejects with `ExecutionError.IncompatibleResume` when this build may not continue the root; writes nothing. */
  readonly check: () => Promise<void>;
  /** The same decision on the root as it is under its lease, and this build written on it as the one that took it last. */
  readonly under: (lease: AdmittingLease) => Promise<void>;
}

export type RootAdmissionOf = (
  root: AdmittedRoot,
  point?: () => Promise<RestingPoint | undefined>,
) => RootAdmission;

/** What the decision reads: this build, the versions it runs and the project's policy. */
export interface AdmissionParts {
  readonly deps: AppDeps;
  /** The workflow version and config hash this instance runs. */
  readonly current: ResumeVersions;
  readonly policy: IncompatibleResumePolicy | undefined;
  /** The instance's build, for the relation with the one that wrote the checkpoint (#1465); absent: the 0.1.1 rule. */
  readonly ownBuild?: OwnBuild | undefined;
}

export const rootAdmissionOf =
  ({ deps, current, policy, ownBuild }: AdmissionParts): RootAdmissionOf =>
  ({ tenantId, runId, threadId, configVersion, configHash }, point) => {
    const rootWorkflow = deps.config.name;
    const request = {
      tenantId,
      rootExecutionId: runId,
      threadId,
      paused: { workflowVersion: configVersion ?? "", configHash: configHash ?? "" },
      current,
      policy,
      rootWorkflow,
      point: point ?? (() => restingPointOfRoot(deps, { tenantId, runId, workflow: rootWorkflow })),
    };
    return {
      check: () => decideResume(ownBuild, request, { stamps: false }),
      under: (lease) => decideResume(ownBuild, request, { lease }),
    };
  };
