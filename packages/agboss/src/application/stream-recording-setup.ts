import { lazyLoad } from "../infrastructure/clock.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import { infrastructureContractOf, type Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionStreamRepository } from "../infrastructure/execution-stream.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { minutes } from "../units/index.js";
import type { StreamRecording } from "../app/stream-recording.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * Whether an application records its execution streams (#1613): it opts in with `retention.executionStream`, or by listing an
 * `ExecutionStreamRepository` of its own in `providers`. Otherwise nothing is recorded and the model calls are made as before.
 */
export function recordsStreams(assembled: AssembledApplication): boolean {
  if (assembled.executionStreamRetention !== undefined) return true;
  return assembled.providers.some(
    (provider) =>
      typeof provider === "function" &&
      infrastructureContractOf(provider) === ExecutionStreamRepository,
  );
}

/** How long a stream of an application that listed a store and no retention is kept. */
const DEFAULT_STREAM_RETENTION = minutes(30);

/** The instance's recording and the observer that tells the timeline's events, or none when the application does not record. */
export async function streamRecordingOf(
  assembled: AssembledApplication,
  infrastructure: Infrastructure,
  log: FrameworkLog,
): Promise<
  { readonly recording: StreamRecording; readonly observer: ExecutionObserver } | undefined
> {
  if (!recordsStreams(assembled)) return undefined;
  const [{ StreamRecording: Recording }, { ExecutionStreamObserver }] = await Promise.all([
    lazyLoad(import("../app/stream-recording.js")),
    lazyLoad(import("../app/stream-observer.js")),
  ]);
  const { records } = infrastructure;
  const recording = new Recording({
    streams: infrastructure.executionStreams,
    clock: infrastructure.clock,
    log,
    retention: assembled.executionStreamRetention ?? DEFAULT_STREAM_RETENTION,
    maxEventsPerTree: assembled.maxStreamEventsPerTree,
    identityOf: async (tree) => {
      const turn = await records.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
      const threadId = tree.threadId === "" ? turn?.threadId : tree.threadId;
      const workflow = turn?.workflow ?? tree.workflow;
      if (threadId === undefined || workflow === "") return { threadId };
      const owner = await records.threadOwner(workflow, tree.tenantId, threadId);
      return { threadId, ownerId: owner?.owner };
    },
  });
  return { recording, observer: new ExecutionStreamObserver(recording) };
}
