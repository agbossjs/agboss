import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { areItsCallsSettled } from "./held-effects.js";
import { liftedTree } from "./hold-changes.js";
import type { HoldSurface } from "./hold-commands.js";
import type { HeldCommand } from "./hold-types.js";
import { bookCompletedTreePrices } from "./settle-price-booking.js";

/** Lifts the hold of `tree` when it stands for calls that all ended; `true` when this call lifted it. */
export async function liftedOnceSettled(
  surface: HoldSurface,
  { tenantId, rootExecutionId }: ExecutionTree,
  command: HeldCommand,
): Promise<boolean> {
  const { hold } = await surface.leases.pauseOf({ tenantId, rootExecutionId });
  const held = hold === undefined ? undefined : { tenantId, rootExecutionId, hold };
  if (held === undefined || !(await areItsCallsSettled(surface, held))) return false;
  if (
    surface.costLedger !== undefined &&
    surface.log !== undefined &&
    // Stryker disable next-line OptionalChaining: equivalent: areItsCallsSettled returns true only when surface.calls is defined
    surface.calls?.findAllByTenantIdAndRootExecutionId !== undefined
  ) {
    await bookCompletedTreePrices(
      {
        costLedger: surface.costLedger,
        log: surface.log,
        outboundCalls: {
          findAllByTenantIdAndRootExecutionId:
            surface.calls.findAllByTenantIdAndRootExecutionId.bind(surface.calls),
        },
      },
      { tenantId, rootExecutionId },
    );
  }
  return liftedTree(surface, held, command);
}
