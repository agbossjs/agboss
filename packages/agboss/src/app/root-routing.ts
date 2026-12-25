import type { RoutedSubject } from "../experiments/experiment-router.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { PayloadCodec } from "../storage/payload-codec.js";
import type { RootQueuePayload } from "./root-queue-payload.js";
import type { SealKeys } from "./sealed-checkpointer.js";
import type { WorkflowApp } from "./workflow-app.js";

/** What the queue row of a routed root names: its experiment and variant, and the profile or the build it runs on. */
export type RootTarget = Pick<
  QueuedRootExecution,
  "experimentId" | "variantId" | "targetProfile" | "targetBuildId"
>;

/** A live root the queue took, as its mirrors are made of: its row, and its payload with what seals it. */
export interface MirroredRoot {
  readonly row: QueuedRootExecution;
  readonly payload: RootQueuePayload;
  readonly seal: SealKeys | undefined;
  readonly codec: PayloadCodec | undefined;
}

/** The calls that move a paused tree from outside. */
export type ResumeCalls = Pick<WorkflowApp, "resume" | "enqueueResume">;

/** What the moves of a tree ask of the instance's experiments. */
export interface TreePins {
  /** A tree of the instance begins outside the queue: a canary pins it to its own build. */
  readonly begun: (tree: ExecutionTree) => Promise<void>;
  /** Whether the instance's own workflows may move the tree: no when it is pinned to another build or to a profile. */
  readonly movesHere: (tree: ExecutionTree) => Promise<boolean>;
}

/** The instance's online experiments (#1665, ADR-0048) as a workflow's calls ask them. */
export interface RootRouting extends TreePins {
  /** What a new root runs on; empty for control, and when the experiments cannot be read. */
  readonly targetOf: (subject: RoutedSubject) => Promise<RootTarget>;
  /** Mirrors a root the queue took into the shadow variants it falls to: begun here, never waited for. */
  readonly mirrored: (root: MirroredRoot) => void;
  /** `work` on the calls of the workflow the pause's tree runs on: its variant's, else `own`. */
  readonly onPauseOf: <T>(
    pause: { readonly tenantId: string; readonly pauseId: string },
    workflow: string,
    own: ResumeCalls,
    work: (calls: ResumeCalls) => Promise<T>,
  ) => Promise<T>;
}
