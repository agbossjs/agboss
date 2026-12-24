import { WakeRefusalKind } from "../infrastructure/wake-refusals.js";
import type { WakeRefuser } from "./wake-refuser.js";
import { DEFAULT_EXECUTION_ROLE, runsForeground } from "../app/execution-role.js";
import type { Class } from "../components/injection.js";
import type { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { unwrappedSaverOf } from "../app/compressing-checkpointer.js";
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
  | "rootQueue"
  | "fencedEffects"
  | "outboundCalls"
  | "executionStreams"
  | "actorKeyring"
>;

/** The saver the application listed, under the sealing and ordering wrappers the instance reads through. */
const rawSaverOf = (saver: BaseCheckpointSaver): BaseCheckpointSaver => {
  const ordered = unwrappedSaverOf(saver);
  return ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered;
};

/** The application's knowledge bases (`@Rag`) with their instances, read when an erasure runs (#1471). */
export const ragTargetsOf =
  (
    assembled: AssembledApplication,
    resolve: (token: Class) => unknown,
  ): (() => readonly RagTarget[]) =>
  () =>
    [...new Set(assembled.workflows.flatMap((workflow) => workflow.ragClasses ?? []))].map(
      (cls) => ({
        name: ragMeta(cls).name,
        scope: ragMeta(cls).scope,
        source: resolve(cls) as object,
      }),
    );

/** What the engine erases through on an instance: its stores, its lease store the jobs' home, its execution control. */
const eraseSurfaceOf = (surface: InstanceSurface, app: () => AnyTenantApp): EraseSurface => ({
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
    rootQueue: surface.rootQueue,
    fencedEffects: surface.fencedEffects,
    outboundCalls: surface.outboundCalls,
    executionStreams: surface.executionStreams,
    auditLog: surface.auditLog,
  },
  control: executionControlOf(app()),
  rags: surface.rags(),
  clock: surface.clock,
  newJobId: () => surface.idGenerator.newExecutionId(),
  keyring: surface.actorKeyring,
});

/** The surface of a request made on this instance: it also moves the pauses a sole assignee leaves (before its job is opened). */
const erasureSurfaceOf = (
  surface: InstanceSurface,
  app: () => AnyTenantApp,
  ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>,
): EraseSurface => ({
  ...eraseSurfaceOf(surface, app),
  // an ingress opens the request and leaves its run to a worker's sweep (#1614)
  runsJobs: runsForeground(surface.role ?? DEFAULT_EXECUTION_ROLE),
  reassign: async (tenantId, pauseId, assignee) => {
    await (await ofPause(pauseId, tenantId)).reassignForErasure({ tenantId, pauseId, assignee });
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
    return eraseDataIn(erasureSurfaceOf(surface, app, ofPause), selection, options);
  },
  cancelErasure: async (jobId) => {
    const { cancelErasureIn } = await lazyLoad(import("../app/erase-jobs.js"));
    return cancelErasureIn(erasureSurfaceOf(surface, app, ofPause), jobId);
  },
  erasureStatus: async (jobId) => {
    const { erasureStatusIn } = await lazyLoad(import("../app/erase-jobs.js"));
    return erasureStatusIn(erasureSurfaceOf(surface, app, ofPause), jobId);
  },
});

/**
 * What the recovery sweep calls (#1471): the erasures no instance runs are taken and finished here. It does
 * nothing until the application exists (the sweep starts first), and finds the jobs the engine leaves.
 */
export const erasureResumeOf = (
  surface: InstanceSurface,
  app: () => AnyTenantApp,
  refuser?: WakeRefuser,
): ErasureResume => {
  // the jobs this instance could not finish, and when: asked again after a while, never in front of the others
  const failed = new Map<string, number>();
  return async (onFailure) => {
    const { resumedErasures } = await lazyLoad(import("../app/erase-data.js"));
    return resumedErasures(eraseSurfaceOf(surface, app), {
      failed,
      onFailure,
      // #786: one that is not finished wakes no pool until its next attempt
      onLeft: async ({ jobId, selector: { tenantId } }, reason) => {
        const row = { kind: WakeRefusalKind.Erasure, tenantId, rowId: jobId, rootExecutionId: "" };
        await refuser?.failed(row, reason);
      },
    });
  };
};
