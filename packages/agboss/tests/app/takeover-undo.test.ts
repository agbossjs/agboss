/**
 * #1878: an undo that takes its process down each time. The passes that finish a tree's undo count like those that run its steps; at the
 * limit the tree is held with what it still owes, never given up and never ended as cancelled.
 */
import { beforeEach, describe, expect, type Mocked } from "vitest";
import { ExecutionRecordRepository, ExecutionRecordStatus, HoldReason } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import { kill, levers, resetRecovery, seen } from "../infrastructure/fixtures/recovery.workflow.js";
import { UndoDesk, UndoDeskError } from "../flow/runtime/fixtures/undo.workflow.js";
import {
  UnwindGate,
  unwindSeen,
  UnwindWorkflowStart,
} from "../flow/runtime/fixtures/unwind.workflow.js";
import { UnwindRecoveryApplication } from "../flow/runtime/fixtures/unwind-recovery.workflow.js";

const five = testWith(UnwindRecoveryApplication, { storage: "listed", instances: 5 });
const THREAD = { threadId: "t-1" };

/** What an undo was asked for, in order; an id in `deadly` never comes back. */
const undone: string[] = [];
const deadly = new Set<string>();

beforeEach(() => {
  resetRecovery();
  unwindSeen.undos.length = 0;
  unwindSeen.errors.length = 0;
  undone.length = 0;
  deadly.clear();
});

function deskIn(desk: Mocked<UndoDesk>, gate: Mocked<UnwindGate>): void {
  desk.reserve.mockImplementation((kind: string) => Promise.resolve(`${kind}-1`));
  desk.release.mockImplementation((id: string) => {
    undone.push(id);
    return deadly.has(id) ? new Promise<void>(() => undefined) : Promise.resolve();
  });
  gate.wait.mockRejectedValue(new UndoDeskError("the gate is down"));
}

const alive = (apps: readonly TestApp[]): TestApp => {
  const app = apps.find((_, at) => !levers.dead.has(`instance-${String(at + 1)}`));
  if (app === undefined) throw new Error("no instance is alive");
  return app;
};

async function crash(clock: VirtualClock): Promise<void> {
  kill(String(seen.leases.at(-1)?.holderInstanceId));
  // less than the undo's own timeout of 30 s after the next take
  await passLive(clock, seconds(31));
}

const statusOf = async (app: TestApp, executionId: string): Promise<string | undefined> =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
    ?.status;

/** The tree whose undo of the seat took three processes down, held. */
async function heldInUndo(apps: readonly TestApp[], clock: VirtualClock): Promise<TestApp> {
  deadly.add("seat-1");
  for (const app of apps) await app.ready();
  const [first] = apps;
  if (first === undefined) throw new Error("the test runs no instance");
  execute(first, UnwindWorkflowStart, { guest: "ada" }, THREAD).catch(() => undefined);
  for (const deaths of [1, 2, 3]) {
    await until(
      () => undone.filter((id) => id === "seat-1").length >= deaths,
      `the undo of the seat began ${String(deaths)} times`,
    );
    await crash(clock);
  }
  const app = alive(apps);
  await until(async () => (await app.listHeld()).items.length > 0, "a held tree");
  return app;
}

describe("#1878: an undo that takes its process down each time", () => {
  five(
    "is held at the third takeover with what it owes; a lift undoes the rest, once",
    async ({ apps, clock, mockService }) => {
      deskIn(mockService(UndoDesk), mockService(UnwindGate));
      const app = await heldInUndo(apps, clock);
      await passLive(clock, seconds(120));

      const [held] = (await app.listHeld()).items;
      expect(held).toMatchObject({
        reason: HoldReason.TakeoverLimit,
        detail: expect.stringMatching(
          /lost its process 3 times in the undo release-seat-action, without finishing an undo in between$/,
        ),
      });
      const executionId = held?.executionId ?? "";
      expect(undone).toEqual(["room-1", "seat-1", "seat-1", "seat-1"]);
      expect(unwindSeen.errors).toEqual([]);
      expect(await statusOf(app, executionId)).toBe(ExecutionRecordStatus.Paused);

      deadly.clear();
      await app.liftHold({ executionId });
      await passLive(clock, seconds(62));
      await until(() => unwindSeen.errors.length > 0, "the end of the tree");
      expect(undone).toEqual(["room-1", "seat-1", "seat-1", "seat-1", "seat-1"]);
      expect(await statusOf(app, executionId)).toBe(ExecutionRecordStatus.Failed);
    },
  );

  five(
    "a stop ends the held tree and undoes nothing more",
    async ({ apps, clock, mockService }) => {
      deskIn(mockService(UndoDesk), mockService(UnwindGate));
      const app = await heldInUndo(apps, clock);
      const [held] = (await app.listHeld()).items;

      await app.stop(THREAD.threadId);

      expect(await statusOf(app, held?.executionId ?? "")).toBe(ExecutionRecordStatus.Stopped);
      expect(undone).toEqual(["room-1", "seat-1", "seat-1", "seat-1"]);
    },
  );
});
