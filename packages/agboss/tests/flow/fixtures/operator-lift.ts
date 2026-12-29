import { liftedTree } from "../../../src/app/hold-changes.js";
import type { HeldCommand } from "../../../src/app/hold-types.js";
import type { HoldSurface } from "../../../src/app/hold-commands.js";
import { StoreClock, StoreTimeSource, type Clock } from "../../../src/infrastructure/clock.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import type { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { applicationOn } from "../../infrastructure/contracts/store-kinds.js";

/** The stores a lift of the tree reads and writes besides its lease store. */
export interface LiftStores {
  readonly pauses: PausedExecutionRepository;
  readonly trees: ExecutionTreeRepository;
  /** The clock of the instance that lifts. */
  readonly clock: Pick<Clock, "now">;
}

/** Holds `tree` and lifts it with the real command (`liftedTree`), as `app.liftHold` or the hold policy does. */
export async function heldAndLifted(
  stores: LiftStores,
  tree: ExecutionTree,
  command: HeldCommand = {},
): Promise<void> {
  const leases = new InMemoryExecutionLeaseRepository(
    new StoreClock(StoreTimeSource.Test, stores.clock),
    applicationOn(":memory:"),
    new InMemoryDatabase(),
  );
  const surface: HoldSurface = {
    leases,
    pauses: stores.pauses,
    trees: stores.trees,
    records: {
      findByTenantIdAndRunId: () => Promise.resolve(undefined),
      findOpenRootsByThread: () => Promise.resolve([]),
    },
    clock: stores.clock,
  };
  const hold = await leases.raiseFrameworkHold(tree, { reason: HoldReason.RequiredInputMissing });
  if (!(await liftedTree(surface, { ...tree, hold }, command)))
    throw new Error("the tree was held: its lift lifts it");
}
