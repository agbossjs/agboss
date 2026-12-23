import type { RoutedSubject } from "../experiments/experiment-router.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { WorkflowApp } from "./workflow-app.js";

/** What the queue row of a routed root names: its experiment and variant, and the profile or the build it runs on. */
export type RootTarget = Pick<
  QueuedRootExecution,
  "experimentId" | "variantId" | "targetProfile" | "targetBuildId"
>;

/** The calls that move a paused tree from outside. */
export type ResumeCalls = Pick<WorkflowApp, "resume" | "enqueueResume">;

/** The instance's online experiments (#1665, ADR-0048) as a workflow's calls ask them. */
export interface RootRouting {
  /** What a new root runs on; empty for control, and when the experiments cannot be read. */
  readonly targetOf: (subject: RoutedSubject) => Promise<RootTarget>;
  /** `work` on the calls of the workflow the pause's tree runs on: its variant's, else `own`. */
  readonly onPauseOf: <T>(
    pause: { readonly tenantId: string; readonly pauseId: string },
    workflow: string,
    own: ResumeCalls,
    work: (calls: ResumeCalls) => Promise<T>,
  ) => Promise<T>;
}
