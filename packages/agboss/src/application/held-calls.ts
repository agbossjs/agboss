import { listHeldIn, type HoldSurface } from "../app/hold-commands.js";
import { cancelHeldIn, liftHeldIn } from "../app/hold-changes.js";
import type { BuiltApp } from "../app/create-app.js";
import type { HoldCommands } from "../app/hold-types.js";
import type { TenantContextBranded } from "../app/tenant-args.js";
import type { InstanceSurface } from "./compose-app.js";

/** What the commands over the held executions read and write, of an instance. */
export const holdSurfaceOf = (surface: InstanceSurface): HoldSurface => ({
  leases: surface.executionLeases,
  pauses: surface.pausedExecutions,
  trees: surface.executionTrees,
  calls: surface.outboundCalls,
  costLedger: surface.costLedger,
  log: surface.log,
  records: surface.records,
  clock: surface.clock,
  build:
    surface.ownBuild === undefined
      ? undefined
      : {
          rank: () => surface.ownBuild?.refreshedRank(true) ?? Promise.resolve(0),
          latestRank: async (tenantId, rootExecutionId) =>
            (await surface.records.builds.executionBuild(tenantId, rootExecutionId))?.latest
              .buildSequence,
        },
});

/** The executions the framework holds (#1458): the stores' own, the thread's workflow only for a cancel. */
export const heldCallsOf = (
  surface: InstanceSurface,
  ofThread: (thread: string, tenantId?: string) => Promise<BuiltApp>,
): HoldCommands<TenantContextBranded<false>> => ({
  listHeld: async (query) => listHeldIn(holdSurfaceOf(surface), query),
  liftHold: async (command) => liftHeldIn(holdSurfaceOf(surface), command),
  cancelHeld: async (command) =>
    cancelHeldIn(holdSurfaceOf(surface), command, async (threadId, options) =>
      (await ofThread(threadId, options.tenantId)).app.cancel(threadId, options),
    ),
});
