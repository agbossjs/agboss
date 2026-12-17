import { storedStartLine } from "../pii/final-output-mask.js";
import { executionVersions } from "../run/versions.js";
import type { NewTurn } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";

/**
 * The `queued` record of a root accepted into the durable queue (#1614): written once by whoever of the ingress and the
 * worker that claimed the row comes first (`appendIfRunAbsent`), so both build it the same way, from the same inputs.
 */
export async function queuedTurnOf(
  deps: AppDeps,
  root: {
    readonly executionId: string;
    readonly threadId: string;
    readonly tenantId: string;
    readonly start: string;
    /** The start's validated input. */
    readonly input: unknown;
  },
): Promise<NewTurn> {
  return {
    runId: root.executionId,
    threadId: root.threadId,
    tenantId: root.tenantId,
    workflow: deps.config.name,
    task: await storedStartLine(deps, root.start, root.input),
    replayOf: null,
    ...executionVersions(deps),
    replyWith: "",
    status: "queued",
    stopReason: "",
    route: [],
    steps: [],
    costUsd: usd(0),
  };
}
