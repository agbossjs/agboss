import { beforeEach, describe, expect, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import {
  ExecutionLeaseRepository,
  ExecutionStatus,
  RootExecutionQueueRepository,
} from "../../src/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  FarRootStart,
  NearRootStart,
  OwnTreeApplication,
  OwnTreeStart,
  ownTreeSeen,
  SqliteOwnTreeApplication,
} from "./fixtures/own-tree-call.workflow.js";

/**
 * #1857: a step calls the application about the tree it runs in. A pause, a stop and a cancel are marks its own pass
 * obeys; an unpause is refused and changes nothing: it starts no pass, undoes nothing and does not wait for its own step.
 */
sqliteFilePerTest();
beforeEach(() => {
  ownTreeSeen.steps.length = 0;
});

const MODES = [InterruptMode.AfterStep, InterruptMode.Immediate] as const;

/** The calling step runs `call` on its first run only, and takes an error as its answer. */
function calling(call: (threadId: string) => Promise<unknown>): Promise<{
  readonly threadId: string;
  readonly refusal: unknown;
}> {
  return new Promise((resolve) => {
    ownTreeSeen.call = async (threadId) => {
      ownTreeSeen.call = () => Promise.resolve();
      const refusal: unknown = await call(threadId).then(
        () => undefined,
        (error: unknown) => error,
      );
      resolve({ threadId, refusal });
    };
  });
}

/** What an unpause from a step of the same tree is refused with. */
const OWN_EXECUTION = { code: "pause.own-execution" };
const THREAD = "own-tree-thread";

const booked = (app: TestApp) => execute(app, OwnTreeStart, { seat: "1A" });

for (const [store, application] of [
  ["in memory", OwnTreeApplication],
  ["on SQLite", SqliteOwnTreeApplication],
] as const) {
  const test = testWith(application, { storage: "listed" });

  describe(`#1857: a step calls the application about its own tree, ${store}`, () => {
    test("an unpause of a tree nobody paused is refused, and the tree goes on", async ({ app }) => {
      const called = calling((threadId) => app.unpause(threadId));

      const output = await booked(app);

      expect((await called).refusal).toMatchObject(OWN_EXECUTION);
      expect(output.status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps).toEqual(["booked 1A", "called", "answered", "sent 1A"]);
    });

    test("the refused unpause does not touch the thread's queued roots either (#1890)", async ({
      app,
    }) => {
      await app.ready();
      const looks = vi.spyOn(app.resolve(RootExecutionQueueRepository), "findOpenByThread");
      const called = calling((threadId) => app.unpause(threadId));

      await booked(app);

      expect((await called).refusal).toMatchObject(OWN_EXECUTION);
      expect(looks).not.toHaveBeenCalled();
    });

    for (const mode of MODES) {
      test(`a pause (${mode}) parks the tree until an operator lifts it`, async ({ app }) => {
        const called = calling((threadId) => app.pause(threadId, { mode }));

        const output = await booked(app);
        const { threadId, refusal } = await called;

        expect(refusal).toBeUndefined();
        expect(output.status).toBe(ExecutionStatus.Paused);
        expect((await app.unpause(threadId)).status).toBe(ExecutionStatus.Finished);
        expect(ownTreeSeen.steps.filter((step) => step === "sent 1A")).toHaveLength(1);
        expect(ownTreeSeen.steps).not.toContain("released 1A");
      });

      test(`an unpause after a pause (${mode}) is refused: the tree stays paused and is not undone`, async ({
        app,
      }) => {
        const called = calling(async (threadId) => {
          await app.pause(threadId, { mode });
          await app.unpause(threadId);
        });

        const output = await booked(app);
        const { threadId, refusal } = await called;

        expect(refusal).toMatchObject(OWN_EXECUTION);
        expect(output.status).toBe(ExecutionStatus.Paused);
        expect(ownTreeSeen.steps).not.toContain("released 1A");
        expect((await app.unpause(threadId)).status).toBe(ExecutionStatus.Finished);
        expect(ownTreeSeen.steps.filter((step) => step === "sent 1A")).toHaveLength(1);
      });

      test(`a stop (${mode}) ends the tree and undoes nothing`, async ({ app }) => {
        const called = calling((threadId) => app.stop(threadId, { mode }));

        const output = await booked(app);

        expect((await called).refusal).toBeUndefined();
        expect(output.status).toBe(ExecutionStatus.Stopped);
        expect(ownTreeSeen.steps).not.toContain("sent 1A");
        expect(ownTreeSeen.steps).not.toContain("released 1A");
      });
    }

    for (const [place, start] of [
      ["in its parent's process", NearRootStart],
      ["on any instance", FarRootStart],
    ] as const)
      test(`a child ${place} does not lift the pause of its root`, async ({ app }) => {
        const called = calling(async () => {
          await app.pause(THREAD);
          await app.unpause(THREAD);
        });

        const output = await execute(app, start, { seat: "1A" }, { threadId: THREAD });

        expect((await called).refusal).toMatchObject(OWN_EXECUTION);
        expect(output.status).toBe(ExecutionStatus.Paused);
        expect(ownTreeSeen.steps).not.toContain("released 1A");
        expect((await app.unpause(THREAD)).status).toBe(ExecutionStatus.Finished);
      });

    test("a directive that also unpauses is refused before it is recorded", async ({ app }) => {
      const directive = { actor: { id: "op-1" }, instruction: "go on" };
      const called = calling(async (threadId) => {
        await app.pause(threadId);
        await app.steer(threadId, { ...directive, unpause: true });
      });

      const output = await booked(app);
      const { threadId, refusal } = await called;

      expect(refusal).toMatchObject(OWN_EXECUTION);
      expect(output.status).toBe(ExecutionStatus.Paused);
      const tree = { tenantId: DEFAULT_TENANT_ID, rootExecutionId: output.executionId };
      expect(await app.resolve(ExecutionLeaseRepository).pendingSteerOf(tree)).toBeUndefined();
      expect(await app.getStatusHistory(threadId)).not.toContainEqual(
        expect.objectContaining({ reason: expect.stringContaining("steer") as string }),
      );
    });

    test("a cancel ends the tree and undoes it once", async ({ app }) => {
      const called = calling((threadId) => app.cancel(threadId));

      const output = await booked(app);

      expect((await called).refusal).toBeUndefined();
      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(ownTreeSeen.steps).not.toContain("sent 1A");
      expect(ownTreeSeen.steps.filter((step) => step === "released 1A")).toHaveLength(1);
    });
  });
}
