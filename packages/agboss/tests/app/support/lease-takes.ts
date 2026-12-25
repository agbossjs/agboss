import { vi } from "vitest";
import { ApplicationContext, ExecutionLeaseRepository } from "../../../src/index.js";
import type { ExecutionLease } from "../../../src/infrastructure/execution-lease.repository.js";
import type { TestApp } from "../../../src/testing/test-app.js";

type Acquire = (...args: readonly unknown[]) => Promise<ExecutionLease | undefined>;

/** The class in `store`'s chain that has `acquire`: the instances of one test share it. */
function acquiringClassOf(store: object): { acquire: Acquire } {
  let at: object | null = store;
  while (at !== null && !Object.hasOwn(at, "acquire"))
    at = Object.getPrototypeOf(at) as object | null;
  if (at === null) throw new Error("the lease store has no acquire");
  return at as { acquire: Acquire };
}

/**
 * The instances that take the lease of the tree `rootOf()` names from now on, in order, whichever application of the test they are:
 * what says that a parent was taken over. A read of its child does not, since a worker looks at waiting children too.
 */
export function leaseTakes(app: TestApp, rootOf: () => string): readonly string[] {
  const takers: string[] = [];
  const store = acquiringClassOf(app.resolve(ExecutionLeaseRepository));
  const { acquire } = store;
  vi.spyOn(store, "acquire").mockImplementation(async function (this: unknown, ...args) {
    const lease = await acquire.apply(this, args);
    if (lease?.rootExecutionId === rootOf()) takers.push(lease.holderInstanceId);
    return lease;
  });
  return takers;
}

export const instanceIdOf = (app: TestApp): string => app.resolve(ApplicationContext).instanceId;
