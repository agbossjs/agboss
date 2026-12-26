/**
 * #1604: an erased tree's marks on the core's two lease stores — in memory and SQLite (two instances, two connections to
 * one file) — through the published contract's own cases (`LEASE_ERASED_MARK_CASES`), as an external store runs them:
 * a pause, a cancel, a stop, an unpause, the framework's hold raised, latched and cleared, a directive cleared, each refused with
 * `ExecutionError.Erased` and nothing written — and each refusal names its writer, never a value.
 */
import { describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { UndoScope } from "../../src/infrastructure/execution-undo.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { pingOf, registerContract } from "../../src/testing/contracts/define.js";
import { LEASE_ERASED_MARK_CASES } from "../../src/testing/contracts/execution-lease-erased-marks.cases.js";
import { inMemoryStores, sqliteStores } from "./contracts/core-store-sets.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";

for (const stores of [inMemoryStores(), sqliteStores()]) {
  if (stores.executionLease === undefined) throw new Error("the core's stores have a lease store");
  registerContract(
    "lease contract",
    stores.executionLease as never,
    [{ title: "an erased tree's marks (#1604)", cases: LEASE_ERASED_MARK_CASES }],
    pingOf,
  );
}

const context = applicationContextOf({
  name: "erased-marks-application",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

/** The refusal's facts: the tree and the writer it names, never a value. */
const refusalOf = (writer: string) => ({
  code: "execution.erased",
  details: expect.objectContaining({
    scopeKey: "write",
    tenantId: TREE.tenantId,
    rootExecutionId: TREE.rootExecutionId,
    leaseExecutionId: TREE.rootExecutionId,
    token: 0,
    effect: writer,
  }),
});

const TREE = { tenantId: "acme", rootExecutionId: "root-1" } as const;

/** The core's two lease stores, each built when its case runs. */
const LEASE_STORES: readonly (readonly [string, () => ExecutionLeaseRepository])[] = [
  [
    "in-memory",
    () =>
      new InMemoryExecutionLeaseRepository(
        storeClockOf(new VirtualClock()),
        context,
        new InMemoryDatabase(),
      ),
  ],
  [
    "SQLite",
    () => {
      const path = temporarySqlitePath();
      return new SqliteExecutionLeaseRepository(
        connectionTo(path),
        storeClockOf(new VirtualClock()),
        applicationOn(path),
      );
    },
  ],
];

describe("#1604: each refused mark names its writer, on both stores", () => {
  it.each(LEASE_STORES)("%s", async (_name, build) => {
    const leases = build();
    await leases.markErased(TREE);
    const hold = { reason: HoldReason.CheckpointUnreadable };
    await expect(
      leases.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: "r" }),
    ).rejects.toMatchObject(refusalOf("requestPause"));
    await expect(leases.unpause(TREE)).rejects.toMatchObject(refusalOf("unpause"));
    await expect(leases.requestCancel(TREE)).rejects.toMatchObject(refusalOf("requestCancel"));
    await expect(leases.requestStop(TREE, InterruptMode.AfterStep)).rejects.toMatchObject(
      refusalOf("requestStop"),
    );
    await expect(leases.raiseFrameworkHold(TREE, hold)).rejects.toMatchObject(
      refusalOf("raiseFrameworkHold"),
    );
    await expect(leases.clearFrameworkHold(TREE)).rejects.toMatchObject(
      refusalOf("clearFrameworkHold"),
    );
    await expect(leases.latchHoldLift(TREE)).rejects.toMatchObject(refusalOf("latchHoldLift"));
    await expect(leases.clearSteer(TREE, "s-1")).rejects.toMatchObject(refusalOf("clearSteer"));
    const lease = { leaseExecutionId: TREE.rootExecutionId, token: 1, holderInstanceId: "i-1" };
    await expect(
      leases.beginUndo(TREE, lease, { undoId: "u-1", scope: UndoScope.Part }),
    ).rejects.toMatchObject(refusalOf("beginUndo"));
    await expect(leases.finishUndo(TREE, lease, "u-1")).rejects.toMatchObject(
      refusalOf("finishUndo"),
    );
  });
});
