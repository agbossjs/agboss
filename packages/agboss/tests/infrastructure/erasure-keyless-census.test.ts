/**
 * #1471 — a tree whose first claim carried no key (its thread is minted afterwards and the process died before the
 * claim that names it) has no fence row, yet a tenant erasure finds it through `execution_ids`, marks it erased and
 * so refuses every later claim of it; an owner's or a thread's erasure does not select it.
 */
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import {
  settleInMemoryFenceCollected,
  unkeyedTrees,
} from "../../src/infrastructure/in-memory-erasure-reach.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = () =>
  applicationContextOf({
    name: "erasure-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

const make = {
  "in memory": (): ExecutionLeaseRepository =>
    new InMemoryExecutionLeaseRepository(
      storeClockOf(new VirtualClock()),
      context(),
      new InMemoryDatabase(),
    ),
  SQLite: (): ExecutionLeaseRepository =>
    new SqliteExecutionLeaseRepository(
      connectionTo(temporarySqlitePath()),
      storeClockOf(new VirtualClock()),
      context(),
    ),
};

const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "default" };
const owner: ErasureScope = { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u1" };

describe.each(Object.entries(make))(
  "#1471: a tree with no fence row, on the %s lease store",
  (_n, build) => {
    it("is found by a tenant scope through execution_ids, and not by an owner scope", async () => {
      const leases = build();
      await leases.claimExecutionId({ executionId: "keyless", tenantId: "default" });
      await leases.claimExecutionId({ executionId: "other", tenantId: "elsewhere" });
      await leases.claimExecutionId({
        executionId: "keyed",
        tenantId: "default",
        ownerId: "u1",
        threadId: "t1",
      });
      const ids = async (scope: ErasureScope) =>
        (await leases.treesOfScope(scope, { limit: 10 })).items.map((one) => one.rootExecutionId);
      expect(await ids(tenant)).toStrictEqual(["keyed", "keyless"]);
      expect(await ids(owner)).toStrictEqual(["keyed"]);
    });

    it("a child claimed under that root is the same tree, listed once", async () => {
      const leases = build();
      await leases.claimExecutionId({ executionId: "root", tenantId: "default" });
      await leases.claimExecutionId({
        executionId: "child",
        tenantId: "default",
        rootExecutionId: "root",
      });
      const page = await leases.treesOfScope(tenant, { limit: 10 });
      expect(page.items.map((one) => one.rootExecutionId)).toStrictEqual(["root"]);
    });

    it("pages in the order of the root ids", async () => {
      const leases = build();
      for (const id of ["c", "a", "b"])
        await leases.claimExecutionId({ executionId: id, tenantId: "default" });
      const first = await leases.treesOfScope(tenant, { limit: 2 });
      expect(first.items.map((one) => one.rootExecutionId)).toStrictEqual(["a", "b"]);
      const second = await leases.treesOfScope(tenant, { limit: 2, after: first.next });
      expect(second.items.map((one) => one.rootExecutionId)).toStrictEqual(["c"]);
    });

    it("is marked erased for good: the mark makes its row, and a claim of the tree is then refused", async () => {
      const leases = build();
      await leases.claimExecutionId({ executionId: "keyless", tenantId: "default" });
      expect(await leases.markErased({ tenantId: "default", rootExecutionId: "keyless" })).toBe(
        true,
      );
      const [tree] = (await leases.treesOfScope(tenant, { limit: 10 })).items;
      expect(tree?.isErased).toBe(true);
      await expect(
        leases.claimExecutionId({
          executionId: "child",
          tenantId: "default",
          rootExecutionId: "keyless",
        }),
      ).rejects.toMatchObject({ code: "execution.erased" });
    });
  },
);

describe("#1471: unkeyedTrees filters by tenant, cursor, fence presence, and collection", () => {
  it("returns only unkeyed, uncollected roots of the tenant strictly after the cursor", () => {
    const database = new InMemoryDatabase();
    database.rootTenants.set("a", "default");
    database.rootTenants.set("b", "default");
    database.rootTenants.set("c", "default");
    database.rootTenants.set("d", "default");
    database.treeFences.set(treeKeyOf("default", "d"), { ownerId: "u1" });
    database.rootTenants.set("e", "default");
    settleInMemoryFenceCollected(database, { tenantId: "default", rootExecutionId: "e" });
    database.rootTenants.set("z", "other");

    expect(unkeyedTrees(database, "default", "b")).toStrictEqual([
      { tenantId: "default", rootExecutionId: "c", isCancelRequested: false, isErased: false },
    ]);
    expect(unkeyedTrees(database, "default", undefined)).toStrictEqual([
      { tenantId: "default", rootExecutionId: "a", isCancelRequested: false, isErased: false },
      { tenantId: "default", rootExecutionId: "b", isCancelRequested: false, isErased: false },
      { tenantId: "default", rootExecutionId: "c", isCancelRequested: false, isErased: false },
    ]);
  });
});
