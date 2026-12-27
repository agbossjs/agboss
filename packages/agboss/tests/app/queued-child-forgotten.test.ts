/**
 * #1872: a worker whose child's tree may have ended while it stopped (`forgottenIfTreeEnded`). A tree is forgotten in
 * the order rows, checkpoint, keys, so what the worker sees of the first two says who deletes what it kept.
 */
import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import { forgottenIfTreeEnded } from "../../src/app/remote/queued-child-pass.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROW = asFixture<QueuedChildExecution>({
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
});

function depsWith(found: { readonly row?: object; readonly checkpoint?: object }) {
  const findRow = vi.fn(() => Promise.resolve(found.row));
  const getTuple = vi.fn(() => Promise.resolve(found.checkpoint));
  const deleteAllInTree = vi.fn(() => Promise.resolve());
  const warn = vi.fn();
  const deps = asFixture<AppDeps>({
    compensation: { trees: { deleteAllInTree } },
    pause: { checkpointer: { getTuple } },
    remoteChildren: { queue: { findByTenantIdAndExecutionId: findRow } },
    log: { warn },
  });
  return { deps, findRow, getTuple, deleteAllInTree, warn };
}

describe("#1872: what a worker kept of a child whose tree ended", () => {
  it("the row and the root's checkpoint are gone: the tree's keys go too", async () => {
    const { deps, findRow, getTuple, deleteAllInTree, warn } = depsWith({});

    await forgottenIfTreeEnded(deps, ROW);

    expect(findRow).toHaveBeenCalledWith("acme", "child-1");
    expect(getTuple).toHaveBeenCalledWith({
      configurable: { tenant_id: "acme", thread_id: "root-1" },
    });
    expect(deleteAllInTree).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["the row is there: the tree goes on", { row: {} }],
    [
      "the checkpoint is there: the keys that say which undos ran are still read",
      { checkpoint: {} },
    ],
  ])("%s, and nothing is deleted", async (_case, found) => {
    const { deps, deleteAllInTree } = depsWith(found);

    await forgottenIfTreeEnded(deps, ROW);

    expect(deleteAllInTree).not.toHaveBeenCalled();
  });

  it("a store that fails is told in the log, never the child's failure", async () => {
    const { deps, findRow, warn } = depsWith({});
    findRow.mockRejectedValue(new Error("the store is away"));

    await forgottenIfTreeEnded(deps, ROW);

    expect(warn).toHaveBeenCalledWith(
      "cost.lost-spend-unkept",
      expect.stringMatching(/child-1.*the store is away/),
      { executionId: "child-1", tenantId: "acme" },
    );
  });

  it.each(["compensation", "pause", "remoteChildren"])(
    "without %s nothing is looked up",
    async (part) => {
      const { deps, findRow, getTuple, deleteAllInTree, warn } = depsWith({});

      await forgottenIfTreeEnded(asFixture<AppDeps>({ ...deps, [part]: undefined }), ROW);

      expect(findRow).not.toHaveBeenCalled();
      expect(getTuple).not.toHaveBeenCalled();
      expect(deleteAllInTree).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  const FORGETTING = ["row", "checkpoint", "keys"] as const;
  const orders = [0, 1, 2, 3].flatMap((saved) =>
    [0, 1, 2, 3].filter((looked) => looked >= saved).map((looked) => [saved, looked] as const),
  );
  it.each(orders)(
    "saved after %i of the tree's three deletions and looked after %i: no key is left, and none goes before the checkpoint",
    async (saved, looked) => {
      const there = new Set<string>(["row", "checkpoint", "undone-mark"]);
      const { deps, findRow, getTuple, deleteAllInTree } = depsWith({});
      findRow.mockImplementation(() => Promise.resolve(there.has("row") ? {} : undefined));
      getTuple.mockImplementation(() => Promise.resolve(there.has("checkpoint") ? {} : undefined));
      const forgetKeys = () => {
        there.delete("lost-spend");
        there.delete("undone-mark");
        return Promise.resolve();
      };
      deleteAllInTree.mockImplementation(forgetKeys);

      for (let done = 0; done <= FORGETTING.length; done += 1) {
        if (done === saved) there.add("lost-spend");
        if (done === looked) await forgottenIfTreeEnded(deps, ROW);
        // the marks say which undos ran: a checkpoint without them reads as one whose undos are all open
        if (there.has("checkpoint")) expect(there).toContain("undone-mark");
        const next = FORGETTING[done];
        if (next === "keys") await forgetKeys();
        else if (next !== undefined) there.delete(next);
      }

      expect([...there]).toEqual([]);
    },
  );
});
