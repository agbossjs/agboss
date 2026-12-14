/**
 * #1601: the erasure contract sweeps a cluster lease store's cluster too. A coordinator whose erasure does nothing keeps
 * the pause's free-text reason it was pushed, and the contract names it in the cluster's rows; the core's double passes.
 */
import { describe, expect, it } from "vitest";
import type { ClusterLeaseCoordinator } from "../../../src/infrastructure/cluster-lease.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import { erasureCases } from "../../../src/testing/contracts/erasure-cases.js";
import type { ErasureContractTarget } from "../../../src/testing/contracts/erasure-data.js";
import {
  ClusterOnlyLeases,
  sqliteClusterErasureTarget,
} from "../../infrastructure/contracts/erasure-world.js";

/** The failure messages of the erasure cases (no faults) of `target` whose names match `only`. */
const failuresOf = async (target: ErasureContractTarget, only: RegExp): Promise<string> => {
  const cases = erasureCases(target, false).filter(
    (one) => one.knownFailing === undefined && only.test(one.name),
  );
  expect(cases.length, "no case matched").toBeGreaterThan(0);
  const failures: string[] = [];
  for (const one of cases)
    await one.run().catch((error: unknown) => {
      failures.push((error as Error).message);
    });
  return failures.join("\n");
};

/** A coordinator whose erasure does nothing: the cluster keeps what it was pushed. */
const forgetful = (coordinator: ClusterLeaseCoordinator): ClusterLeaseCoordinator =>
  Object.assign(Object.create(coordinator) as object, {
    markErased: (tree: ExecutionTree) => {
      expect(tree.rootExecutionId).not.toBe("");
      return Promise.resolve();
    },
  }) as ClusterLeaseCoordinator;

describe("#1601: the erasure contract reads what a cluster lease store's cluster keeps", () => {
  it("a coordinator whose erasure does nothing leaves the pause reason in the cluster's rows, named", async () => {
    const target = sqliteClusterErasureTarget(
      (coordinator, database) => new ClusterOnlyLeases(forgetful(coordinator), database),
    );

    const text = await failuresOf(target, /^(a tenant's|an owner's|a thread's) erasure/);

    for (const scope of ["t-a/o-1", "t-a/o-2"])
      expect(text).toContain(`leases.pauseReason of ${scope} @ cluster_lease_marks.pause_reason`);
    expect(text).not.toContain("agboss_tree_fences");
  });

  it("the plan reaches the cluster's reason, and the core's double passes every case that sweeps it", async () => {
    const target = sqliteClusterErasureTarget();

    expect(await failuresOf(target, /erasure|the plan plants|no undeclared/)).toBe("");
  });
});
