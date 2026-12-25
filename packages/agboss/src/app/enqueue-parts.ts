import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { InlineFiles } from "../files/inline-offload.js";
import type { Clock, IdGenerator } from "../infrastructure/clock.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import type { ClaimedExecution, TreeGone } from "../infrastructure/tree-gone.js";
import type { AppDeps } from "./app-deps.js";
import type { CancelParts } from "./cancel-requests.js";
import type { OwnBuild } from "./own-build.js";
import type { RootRouting } from "./root-routing.js";
import type { ExecutionRequest } from "./run-events.js";

/** What `app.enqueue` of one workflow is made of (#1614). */
export interface EnqueueParts {
  readonly deps: AppDeps;
  readonly graph: RuntimeGraph;
  readonly contexts: RuntimeContexts;
  readonly rootQueue: RootExecutionQueueRepository;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly inline: InlineFiles;
  readonly ownBuild?: OwnBuild | undefined;
  /** The instance's online experiments (#1665); absent = every root runs on control. */
  readonly experiments?: RootRouting | undefined;
  /** Where the durable cancel mark of a refused root is written (#1609). */
  readonly cancel: Pick<CancelParts, "leases" | "trees">;
  /** Observes a refused request (`onExecutionRejected`) and rethrows. */
  readonly admit: <T>(request: ExecutionRequest, checks: () => Promise<T>) => Promise<T>;
  /** Throws once `app.close()` began or the instance registers no build. */
  readonly accepting: () => void;
  /** A new root's id, claimed in the lease store (an erasure block on its tenant, owner or thread refuses it). */
  readonly newRunId: (call: object, tenantId: string, threadId: string) => Promise<string>;
  /** Whether a root's tree was erased, or ended and was collected (#1689): which of the two refused a write of it. */
  readonly treeGoneOf: (execution: ClaimedExecution) => Promise<TreeGone | undefined>;
  /** Closes the id of a root the queue did not take (#1689), unless a transport reserved it: that id is its task's. */
  readonly closeUnused: (call: object, execution: ClaimedExecution) => Promise<void>;
}
