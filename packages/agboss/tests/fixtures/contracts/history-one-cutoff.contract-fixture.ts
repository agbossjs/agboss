// #1318: the history contract's retention cases against stores written before a workflow had a cutoff of its own —
// one that ignores the second argument and says nothing, and one that says it reads it and does not.
import type { StoreDescriptor } from "../../../src/index.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { executionHistoryContract } from "../../../src/testing/contracts/index.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";

/** Sweeps by the application's cutoff only, and declares nothing. */
class SilentHistory extends InMemoryExecutionHistoryRepository {
  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  override deleteExpired(cutoff: Date): Promise<number> {
    return super.deleteExpired(cutoff);
  }
}

/** Sweeps by the application's cutoff only, and claims the opposite. */
class ClaimingHistory extends InMemoryExecutionHistoryRepository {
  override deleteExpired(cutoff: Date): Promise<number> {
    return super.deleteExpired(cutoff);
  }
}

for (const [name, Store] of [
  ["one cutoff, undeclared", SilentHistory],
  ["one cutoff, claiming more", ClaimingHistory],
] as const)
  executionHistoryContract({ ...inMemoryTarget(({ database }) => new Store(database)), name });
