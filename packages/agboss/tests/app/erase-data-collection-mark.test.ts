/**
 * #1689 with #1831: an erasure and the collection mark of the fence-row GC. The GC marks a page of ended trees while it asks the
 * stores; the mark must not fail an erasure of the owner, nor may the one a dead sweep left behind.
 */
import { beforeEach, expect } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { Clerk, ReceiptDto, resetSeen, Start } from "./fixtures/run-context.workflow.js";
import { erasedOn } from "../helpers/erased.js";

sqliteFilePerTest();
beforeEach(resetSeen);
const test = testWith(SqliteCheckoutApplication, { storage: "listed" });

/** After every lease end a test writes. */
const LATER = new Date(8.64e15);

test("a sweep's collection mark on an ended tree does not fail the erasure of its owner", async ({
  app,
  mockModel,
}) => {
  mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
  await app.ready();
  await execute(app, Start, { text: "go" }, { ownerId: "ann" });
  // what the sweep writes before it asks the stores
  app.resolve(SqliteConnection).database.exec("UPDATE execution_ids SET fence_collected = 1");

  expect((await erasedOn(app, { ownerId: "ann" })).status).toBe(EraseStatus.Completed);
});

test.for([{ isErasedBetween: false }, { isErasedBetween: true }])(
  "the mark a dead sweep left does not bar the owner's erasure (also asked for before the next sweep: $isErasedBetween)",
  async ({ isErasedBetween }, { app, mockModel }) => {
    mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
    await app.ready();
    await execute(app, Start, { text: "go" }, { ownerId: "ann" });
    const { database } = app.resolve(SqliteConnection);
    database.exec("DELETE FROM execution_leases; UPDATE agboss_tree_fences SET lease_ended_at = 1");
    const leases = app.resolve(ExecutionLeaseRepository);
    // a lifted mark is kept below 0, so that the next one is greater
    const marks = (): unknown[] =>
      database
        .prepare("SELECT COALESCE(fence_collected >= 0, 0) AS marked FROM execution_ids")
        .all()
        .map((row) => row.marked);
    // the process dies while the stores are asked: the page is marked, and nothing settles it
    await new Promise<void>((asked) => {
      void leases.deleteCollectableFencesBefore?.(LATER, 10, () => {
        asked();
        return new Promise(() => undefined);
      });
    });
    expect(marks()).toEqual([1]);

    if (isErasedBetween)
      expect((await erasedOn(app, { ownerId: "ann" })).status).toBe(EraseStatus.Completed);
    // the next sweep, healthy: twice, since its cursor stands behind the row of the dead one and the second ask starts over
    for (let ask = 0; ask < 2; ask += 1)
      await leases.deleteCollectableFencesBefore?.(LATER, 10, (trees) =>
        Promise.resolve(trees.map(() => true)),
      );
    // the healthy sweep lifts the dead one's mark with its own; an erased tree is no candidate any more
    expect(marks()).toEqual([isErasedBetween ? 1 : 0]);

    expect((await erasedOn(app, { ownerId: "ann" })).status).toBe(EraseStatus.Completed);
  },
);
