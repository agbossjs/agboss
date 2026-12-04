import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { SealingCheckpointSaver } from "../app/sealed-checkpointer.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { EraseCommands } from "../app/erase-types.js";
import { executionControlOf, type ExecutionControl } from "../app/execution-control.js";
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
>;

/** The saver the application listed, under the sealing and ordering wrappers the instance reads through. */
const rawSaverOf = (saver: BaseCheckpointSaver): BaseCheckpointSaver => {
  const ordered = saver instanceof SealingCheckpointSaver ? saver.saver : saver;
  return ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered;
};

/** `app.eraseData` of an instance (#1471): over the instance's stores, its lease store the job's home. */
export const eraseCallsOf = (surface: InstanceSurface, app: () => AnyTenantApp): EraseCommands => ({
  eraseData: async (selection, options) => {
    const control: ExecutionControl | undefined = executionControlOf(app());
    const { eraseDataIn } = await lazyLoad(import("../app/erase-data.js"));
    return eraseDataIn(
      {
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
        control,
        clock: surface.clock,
        newJobId: () => surface.idGenerator.newExecutionId(),
      },
      selection,
      options,
    );
  },
});
