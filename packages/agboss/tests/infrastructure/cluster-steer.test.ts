/**
 * #1529: under `@ClusterStorage` an operator's pending directive is the database's alone — the cluster
 * composition hands `recordSteer`, `pendingSteerOf`, `claimSteer` and `clearSteer` to the database's lease store
 * as they are, never to the cluster (no lease mark is pushed for it).
 */
import { describe, expect, it, vi } from "vitest";
import { ClusterExecutionLeaseRepository } from "../../src/infrastructure/cluster-lease.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" };
const STEER = { steerId: "s-1", maskedInstruction: "x", createdAt: "t" };

describe("#1529: a directive under a cluster's leases", () => {
  it("each operation goes to the database with its arguments and answers its answer; the cluster is never asked", async () => {
    const recording = {
      steer: STEER,
      transition: { tenantId: "default", threadId: "t", actor: "a", reason: "r" },
    };
    const database = {
      recordSteer: vi.fn(() => Promise.resolve({ superseded: undefined })),
      pendingSteerOf: vi.fn(() => Promise.resolve(STEER)),
      claimSteer: vi.fn(() => Promise.resolve({ steer: STEER, isFirst: true })),
      clearSteer: vi.fn(() => Promise.resolve(STEER)),
    };
    const cluster = new Proxy(
      {},
      {
        get: () => {
          throw new Error("the cluster is asked nothing of a directive");
        },
      },
    );
    const leases = new ClusterExecutionLeaseRepository(cluster as never, database as never);

    expect(await leases.recordSteer(TREE, recording)).toStrictEqual({ superseded: undefined });
    expect(await leases.pendingSteerOf(TREE)).toBe(STEER);
    expect(await leases.claimSteer(TREE, "s-1", "k")).toStrictEqual({
      steer: STEER,
      isFirst: true,
    });
    expect(await leases.clearSteer(TREE, "s-1")).toBe(STEER);
    expect(database.recordSteer).toHaveBeenCalledWith(TREE, recording);
    expect(database.pendingSteerOf).toHaveBeenCalledWith(TREE);
    expect(database.claimSteer).toHaveBeenCalledWith(TREE, "s-1", "k");
    expect(database.clearSteer).toHaveBeenCalledWith(TREE, "s-1");
  });
});
