/** What the sabotage tests of the published contracts share: a store broken in one member, and which cases then fail. */
import type {
  ErasureContractTarget,
  ErasureStores,
} from "../../../src/testing/contracts/erasure-data.js";
import { treeDataProbeCases } from "../../../src/testing/contracts/tree-data-probe.contract.js";

/** `store` with its member `name` replaced. */
export function overriding<T extends object>(store: T, name: string, replacement: unknown): T {
  return new Proxy(store, {
    get: (target, key) => {
      if (key === name) return replacement;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" && key !== "constructor"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** `target` with `change` applied to the stores of each world. */
export const broken = (
  target: ErasureContractTarget,
  change: (stores: ErasureStores) => ErasureStores,
): ErasureContractTarget => ({
  ...target,
  name: `broken ${target.name}`,
  world: async (context) => {
    const world = await target.world(context);
    return { ...world, stores: change(world.stores) };
  },
});

/** The messages of the probe contract's cases that failed on `target`, by case name. */
export async function failuresOf(
  target: ErasureContractTarget,
): Promise<ReadonlyMap<string, string>> {
  const failures = new Map<string, string>();
  for (const one of treeDataProbeCases(target))
    await one.run().catch((error: unknown) => {
      failures.set(one.name, (error as Error).message);
    });
  return failures;
}
