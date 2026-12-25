import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { areItsCallsSettled } from "./held-effects.js";
import { liftedTree } from "./hold-changes.js";
import type { HoldSurface } from "./hold-commands.js";
import type { HeldCommand } from "./hold-types.js";

/** Lifts the hold of `tree` when it stands for calls that all ended; `true` when this call lifted it. */
export async function liftedOnceSettled(
  surface: HoldSurface,
  { tenantId, rootExecutionId }: ExecutionTree,
  command: HeldCommand,
): Promise<boolean> {
  const { hold } = await surface.leases.pauseOf({ tenantId, rootExecutionId });
  const held = hold === undefined ? undefined : { tenantId, rootExecutionId, hold };
  if (held === undefined || !(await areItsCallsSettled(surface, held))) return false;
  return liftedTree(surface, held, command);
}
