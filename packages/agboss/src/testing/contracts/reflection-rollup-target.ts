import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractTarget } from "./instance-context.js";

/**
 * The reflection rollup store under test (#1664): besides the store, how the test marks a tree erased on its backing store —
 * the fence row's `erased_at`, which the lease store writes in an application — so the contract proves the store looks at it.
 */
export interface ReflectionRollupTarget extends ContractTarget<ReflectionRollupRepository> {
  /** Marks the tree erased, as the lease store's `markErased` does; called after both instances' stores were built. */
  markTreeErased(tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }): void | Promise<void>;
}
