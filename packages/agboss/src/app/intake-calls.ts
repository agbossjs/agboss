import type { AssembledWorkflow } from "../workflow.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { InlineFiles } from "../files/inline-offload.js";
import type { AppDeps, WorkflowDepsParts } from "./app-deps.js";
import { enqueueOf } from "./enqueue.js";
import type { ResumeParts } from "./resume.js";
import { enqueueResumeOf, resumeOf } from "./resume-calls.js";
import { reservedExecutionIdOf, runIdOf, type TreeControl } from "./tree-control.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { ResumeCalls, RootRouting } from "./root-routing.js";
import type { QueuedInterruptParts } from "./cancel-queued.js";
import type { ScheduleStarts } from "./scheduled-root.js";
import type { WorkflowApp } from "./workflow-app.js";
import { lazyLoad } from "../infrastructure/clock.js";

/** What the calls that take work in are made of: the workflow's deps and its parts of the instance. */
export interface IntakeParts extends Pick<
  EnqueueParts,
  "admit" | "accepting" | "inline" | "cancel"
> {
  readonly deps: AppDeps;
  /** The workflow: its graph holds the starts. */
  readonly bundle: Pick<AssembledWorkflow, "graph">;
  readonly contexts: RuntimeContexts;
  readonly parts: Pick<WorkflowDepsParts, "infrastructure" | "ownBuild" | "experiments">;
  readonly inline: InlineFiles;
  /** Its trees by id: where the ids transports reserve are kept (`runIdOf`). */
  readonly byId: Pick<TreeControl, "reservedIds">;
  /** What a resume's first phase is made of: the same for `resume` and `enqueueResume`. */
  readonly resuming: ResumeParts;
}

/** What queueing a root of the workflow is made of: `app.enqueue`'s, and a schedule's (#1615). */
export function enqueuePartsOf(intake: Omit<IntakeParts, "resuming">): EnqueueParts {
  const { deps, parts, byId } = intake;
  const { infrastructure } = parts;
  return {
    ...intake,
    graph: intake.bundle.graph,
    rootQueue: infrastructure.rootQueue,
    idGenerator: infrastructure.idGenerator,
    clock: infrastructure.clock,
    ownBuild: parts.ownBuild,
    experiments: parts.experiments,
    newRunId: (call, tenantId, threadId) =>
      runIdOf({ ...call, threadId }, tenantId, deps.executionIds, byId.reservedIds),
    treeGoneOf: (execution) => infrastructure.executionLeases.treeGoneOf(execution),
    closeUnused: async (call, execution) => {
      if (reservedExecutionIdOf(call) === undefined)
        await deps.executionIds?.closeUnused?.(execution);
    },
  };
}

/**
 * `execute`'s sisters (#1614): `resume` — both its phases —, and the two calls that run none of it in this process,
 * `enqueue` (a root accepted into the durable queue) and `enqueueResume` (a pause's answer recorded for a worker).
 */
export function intakeCallsOf(
  intake: IntakeParts,
): Pick<WorkflowApp, "enqueue" | "enqueueResume" | "resume"> {
  const { resuming } = intake;
  return {
    enqueue: enqueueOf(enqueuePartsOf(intake)),
    ...resumedOnVariant(intake.deps.config.name, intake.parts.experiments, {
      enqueueResume: enqueueResumeOf(resuming),
      resume: resumeOf(resuming),
    }),
  };
}

/** The answers of a pause, given to the workflow its tree runs on: the set of its variant's profile (#1665), else this one. */
function resumedOnVariant(
  workflow: string,
  experiments: RootRouting | undefined,
  own: ResumeCalls,
): ResumeCalls {
  if (experiments === undefined) return own;
  const pauseOf = (pauseId: string, tenantId = DEFAULT_TENANT_ID) => ({ pauseId, tenantId });
  return {
    resume: (request, call) =>
      experiments.onPauseOf(pauseOf(request.pauseId, call?.tenantId), workflow, own, (on) =>
        on.resume(request, call),
      ),
    enqueueResume: (request, call) =>
      experiments.onPauseOf(pauseOf(request.pauseId, call?.tenantId), workflow, own, (on) =>
        on.enqueueResume(request, call),
      ),
  };
}

/** The roots the schedules start (#1615), loaded with the first one. They take part in no experiment (#1665): only `app.enqueue`'s do. */
export const scheduledCallOf =
  (intake: Omit<IntakeParts, "resuming">, interrupt: QueuedInterruptParts) =>
  async (): Promise<ScheduleStarts> => {
    const { scheduledRootsOf } = await lazyLoad(import("./scheduled-root.js"));
    return scheduledRootsOf({ ...enqueuePartsOf(intake), experiments: undefined, interrupt });
  };
