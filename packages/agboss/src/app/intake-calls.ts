import type { AssembledWorkflow } from "../workflow.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { InlineFiles } from "../files/inline-offload.js";
import type { AppDeps, WorkflowDepsParts } from "./app-deps.js";
import { enqueueOf } from "./enqueue.js";
import type { ResumeParts } from "./resume.js";
import { enqueueResumeOf, resumeOf } from "./resume-calls.js";
import { reservedExecutionIdOf, runIdOf, type TreeControl } from "./tree-control.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { WorkflowApp } from "./workflow-app.js";

/** What the calls that take work in are made of: the workflow's deps and its parts of the instance. */
export interface IntakeParts extends Pick<
  EnqueueParts,
  "admit" | "accepting" | "inline" | "cancel"
> {
  readonly deps: AppDeps;
  /** The workflow: its graph holds the starts. */
  readonly bundle: Pick<AssembledWorkflow, "graph">;
  readonly contexts: RuntimeContexts;
  readonly parts: Pick<WorkflowDepsParts, "infrastructure" | "ownBuild">;
  readonly inline: InlineFiles;
  /** Its trees by id: where the ids transports reserve are kept (`runIdOf`). */
  readonly byId: Pick<TreeControl, "reservedIds">;
  /** What a resume's first phase is made of: the same for `resume` and `enqueueResume`. */
  readonly resuming: ResumeParts;
}

/**
 * `execute`'s sisters (#1614): `resume` — both its phases —, and the two calls that run none of it in this process,
 * `enqueue` (a root accepted into the durable queue) and `enqueueResume` (a pause's answer recorded for a worker).
 */
export function intakeCallsOf(
  intake: IntakeParts,
): Pick<WorkflowApp, "enqueue" | "enqueueResume" | "resume"> {
  const { deps, parts, byId, resuming } = intake;
  const { infrastructure } = parts;
  return {
    enqueue: enqueueOf({
      ...intake,
      graph: intake.bundle.graph,
      rootQueue: infrastructure.rootQueue,
      idGenerator: infrastructure.idGenerator,
      clock: infrastructure.clock,
      ownBuild: parts.ownBuild,
      newRunId: (call, tenantId, threadId) =>
        runIdOf({ ...call, threadId }, tenantId, deps.executionIds, byId.reservedIds),
      treeGoneOf: (execution) => infrastructure.executionLeases.treeGoneOf(execution),
      closeUnused: async (call, execution) => {
        if (reservedExecutionIdOf(call) === undefined)
          await deps.executionIds?.closeUnused?.(execution);
      },
    }),
    enqueueResume: enqueueResumeOf(resuming, infrastructure.rootQueue),
    resume: resumeOf(resuming),
  };
}
