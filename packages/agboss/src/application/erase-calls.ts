import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { SealingCheckpointSaver } from "../app/sealed-checkpointer.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ErasureResume } from "../infrastructure/execution-erasure.js";
import type { EraseCommands } from "../app/erase-types.js";
import { executionControlOf } from "../app/execution-control.js";
import type { EraseSurface } from "../app/erase-surface.js";
import type { RagTarget } from "../app/erase-rags.js";
import type { BuiltApp } from "../app/create-app.js";
import { ragMeta } from "../components/rag.js";
import type { AssembledApplication } from "./assemble.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { InstanceSurface } from "./compose-app.js";

/** What `app.eraseData` reaches of an instance beyond the stores `InstanceSurface` has (#1471). */
export type EraseStores = Pick<
  Infrastructure,
  | "idGenerator"
  | "executionTrees"
  | "checkpointer"
  | "meshRequests"
  | "a2aTasks"
  | "a2aFiles"
  | "a2aDirectMessages"
  | "childQueue"
  | "fencedEffects"
  | "outboundCalls"
  | "actorKeyring"
>;

/** The saver the application listed, under the sealing and ordering wrappers the instance reads through. */
const rawSaverOf = (saver: BaseCheckpointSaver): BaseCheckpointSaver => {
  const ordered = saver instanceof SealingCheckpointSaver ? saver.saver : saver;
  return ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered;
};

/** The application's knowledge bases (`@Rag`) with their instances, read when an erasure runs (#1471). */
export const ragTargetsOf =
  (assembled: AssembledApplication, workflows: readonly BuiltApp[]): (() => readonly RagTarget[]) =>
  () => {
    const [first] = workflows;
    const classes = new Set(assembled.workflows.flatMap((workflow) => workflow.ragClasses ?? []));
    return first === undefined
      ? []
      : [...classes].map((cls) => ({
          name: ragMeta(cls).name,
          scope: ragMeta(cls).scope,
          source: first.app.resolve(cls) as object,
        }));
  };

/** What the engine erases through on an instance: its stores, its lease store the jobs' home, its execution control. */
const eraseSurfaceOf = (
  surface: InstanceSurface,
  app: () => AnyTenantApp,
  ofPause?: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
): EraseSurface => ({
  leases: surface.executionLeases,
  stores: {
    records: surface.records,
    pausedExecutions: surface.pausedExecutions,
    executionTrees: surface.executionTrees,
    checkpointer: rawSaverOf(surface.checkpointer),
    meshRequests: surface.meshRequests,
    a2aTasks: surface.a2aTasks,
    a2aFiles: surface.a2aFiles,
    a2aDirectMessages: surface.a2aDirectMessages,
    executionHistory: surface.executionHistory,
    childQueue: surface.childQueue,
    fencedEffects: surface.fencedEffects,
    outboundCalls: surface.outboundCalls,
    auditLog: surface.auditLog,
  },
  control: executionControlOf(app()),
  rags: surface.rags?.(),
  clock: surface.clock,
  newJobId: () => surface.idGenerator.newExecutionId(),
  keyring: surface.actorKeyring,
  // only a request made on this instance moves pauses (before its job is opened): a resumed job needs no reassignment
  reassign:
    ofPause === undefined
      ? undefined
      : async (tenantId, pauseId, assignee) => {
          await (
            await ofPause(pauseId, tenantId)
          ).reassignForErasure({ tenantId, pauseId, assignee });
        },
});

/** `app.eraseData` of an instance (#1471): over the instance's stores, its lease store the job's home. */
export const eraseCallsOf = (
  surface: InstanceSurface,
  app: () => AnyTenantApp,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
): EraseCommands => ({
  eraseData: async (selection, options) => {
    const { eraseDataIn } = await lazyLoad(import("../app/erase-data.js"));
    return eraseDataIn(eraseSurfaceOf(surface, app, ofPause), selection, options);
  },
  cancelErasure: async (jobId) => {
    const { cancelErasureIn } = await lazyLoad(import("../app/erase-jobs.js"));
    return cancelErasureIn(eraseSurfaceOf(surface, app, ofPause), jobId);
  },
  erasureStatus: async (jobId) => {
    const { erasureStatusIn } = await lazyLoad(import("../app/erase-jobs.js"));
    return erasureStatusIn(eraseSurfaceOf(surface, app, ofPause), jobId);
  },
});

/**
 * What the recovery sweep calls (#1471): the erasures no instance runs are taken and finished here. It does
 * nothing until the application exists (the sweep starts first), and loads the engine only when a job is left.
 */
export const erasureResumeOf = (
  surface: InstanceSurface,
  app: () => AnyTenantApp,
): ErasureResume => {
  // the jobs this instance could not finish, and when: asked again after a while, never in front of the others
  const failed = new Map<string, number>();
  return async (onFailure) => {
    // Stryker disable next-line ConditionalExpression: equivalent — with no job left the engine finds none and answers 0 too; this only skips loading it
    if ((await surface.executionLeases.unfinishedErasures(1)).length === 0) return 0;
    const { resumedErasures } = await lazyLoad(import("../app/erase-data.js"));
    return resumedErasures(eraseSurfaceOf(surface, app), { failed, onFailure });
  };
};
