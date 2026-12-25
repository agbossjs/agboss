/** The failure that began an undo binds the next holder: what was undone is never followed by a success. */
import { beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionHistoryRepository, ExecutionLeaseRepository } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { readyAll } from "./fixtures/child-end-freeze.js";
import { rejectionOf, settle } from "./fixtures/fence-takeover.js";
import { item } from "./fixtures/finished-work.js";
import { atUndo, resetUndoOnce, undoOnceSeen, UndoPoint } from "./fixtures/undo-once.actions.js";
import {
  failsOnce,
  RerunJoinWorkflowStart,
  RerunStepWorkflowStart,
  UndoRerunApplication,
} from "./fixtures/undo-rerun.workflow.js";

const test = testWith(UndoRerunApplication, { instances: 2, storage: "listed" });

// loaded once before: a first load is real I/O the virtual clock does not wait for
beforeAll(async () => {
  await Promise.all([
    import("../../src/app/unwinding-takeover.js"),
    import("../../src/flow/runtime/compensation/join-unwind.js"),
    import("../../src/flow/runtime/compensation/step-error-undo.js"),
    import("../../src/flow/runtime/compensation/visit-entries.js"),
  ]);
});

beforeEach(() => {
  resetUndoOnce();
  resetLogged();
  failsOnce.runs = 0;
});

describe("the holder is lost once its undo is marked done, and the failed step would now succeed", () => {
  for (const [shape, start, finish] of [
    ["a failed join", RerunJoinWorkflowStart, "rerun-join-failed-workflow-finish"],
    ["a failed step after a child", RerunStepWorkflowStart, "rerun-step-failed-workflow-finish"],
  ] as const)
    test(`${shape}: the tree still ends on the side path`, async ({ apps, clock, leases }) => {
      const [a] = apps;
      if (a === undefined) throw new Error("two instances");
      const byId = await readyAll(apps);
      let thaw = (): void => undefined;
      const thawed = new Promise<void>((resolve) => {
        thaw = resolve;
      });
      let isFrozen = false;
      atUndo(UndoPoint.MarkAfter, 1, async (instanceId) => {
        isFrozen = true;
        const app = byId.get(instanceId);
        if (app !== undefined) leases.freeze(app);
        await thawed;
      });
      const call = rejectionOf(execute(a, start, item("rerun", "ok"), { threadId: "thread-r" }));
      await until(() => isFrozen, "the undo's done mark");
      for (let step = 0; step < 24 && undoOnceSeen.roots.length === 0; step += 1) {
        await clock.advance(seconds(10));
        await settle();
      }
      await until(() => undoOnceSeen.roots.length > 0, "the tree's end where it was taken over");
      thaw();
      await settle();
      for (const app of apps) leases.thaw(app);
      await call;

      const [record] = await a
        .resolve(ExecutionHistoryRepository)
        .findAllByExecutionId("execution-1");
      expect(undoOnceSeen.refunds).toHaveLength(1);
      expect({ finish: record?.finish?.name, runs: failsOnce.runs }).toEqual({ finish, runs: 1 });
    });

  for (const [shape, start, finish] of [
    ["a failed join", RerunJoinWorkflowStart, "rerun-join-failed-workflow-finish"],
    ["a failed step after a child", RerunStepWorkflowStart, "rerun-step-failed-workflow-finish"],
  ] as const)
    test(`${shape}: the failure still binds after finishUndo dropped the row's entry`, async ({
      apps,
      clock,
      leases,
    }) => {
      const [a, b] = apps;
      if (a === undefined || b === undefined) throw new Error("two instances");
      const byId = await readyAll(apps);
      let thaw = (): void => undefined;
      const thawed = new Promise<void>((resolve) => {
        thaw = resolve;
      });
      let dropped = false;
      const leaseRepo = a.resolve(ExecutionLeaseRepository);
      const original = leaseRepo.finishUndo.bind(leaseRepo);
      const spy = vi
        .spyOn(leaseRepo, "finishUndo")
        .mockImplementation(async (tree, lease, undoId) => {
          const ok = await original(tree, lease, undoId);
          if (!dropped) {
            dropped = true;
            const holder = byId.get(lease.holderInstanceId);
            if (holder !== undefined) leases.freeze(holder);
            await thawed;
          }
          return ok;
        });
      try {
        const call = rejectionOf(execute(a, start, item("rerun", "ok"), { threadId: "thread-d" }));
        await until(() => dropped, "finishUndo dropped the entry");
        const marks = await b
          .resolve(ExecutionLeaseRepository)
          .markedOf({ tenantId: "default", rootExecutionId: "execution-1" });
        expect(marks.undos).toBeUndefined();
        for (let step = 0; step < 24 && undoOnceSeen.roots.length === 0; step += 1) {
          await clock.advance(seconds(10));
          await settle();
        }
        await until(() => undoOnceSeen.roots.length > 0, "the tree's end after takeover");
        thaw();
        await settle();
        for (const app of apps) leases.thaw(app);
        await call;

        const [record] = await a
          .resolve(ExecutionHistoryRepository)
          .findAllByExecutionId("execution-1");
        expect(undoOnceSeen.refunds).toHaveLength(1);
        expect({ finish: record?.finish?.name, runs: failsOnce.runs }).toEqual({ finish, runs: 1 });
      } finally {
        spy.mockRestore();
      }
    });
});
