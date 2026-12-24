/**
 * #1689 (review of the fence GC): a child on another instance that waits for a person longer than the retention horizon is
 * resumed all the same. It paused with its lease released under its OWN execution id; the sweep of ended trees' leases must
 * read "ended" of the child's root, which still waits — else the child is barred for good and its tree hangs.
 */
import { afterEach, describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { callTool, replyWith, testWith, type ModelRequest } from "../../../src/testing/index.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { days, seconds } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { passLive } from "../../helpers/live-time.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { ItemReviewedWorkflowFinish } from "./fixtures/children.workflow.js";
import { ItemResultDto } from "./fixtures/fan-out.workflow.js";
import {
  PatientApplication,
  PatientParentWorkflowStart,
  PatientReviewTool,
  PatientReviewerAgent,
  PatientSqliteApplication,
} from "./fixtures/long-approval.workflow.js";

sqliteFilePerTest();

/** Asks for the approval of its one tool call, then answers. */
const reviewer = (request: ModelRequest) =>
  request.kind === "chat" && request.messages.some((line) => line.role === "tool")
    ? replyWith(ItemResultDto, { name: "b" })
    : callTool(PatientReviewTool, { name: "b" });

const instance = (apps: readonly TestApp[], index: number): TestApp => {
  const found = apps[index];
  if (found === undefined) throw new Error(`the test runs no instance ${String(index)}`);
  return found;
};

/** The leases every sweep of the test removed, by the execution id that held them. */
function sweptLeases(
  store: typeof InMemoryExecutionLeaseRepository | typeof SqliteExecutionLeaseRepository,
): { readonly keys: () => Promise<string[]> } {
  const sweep = vi.spyOn(store.prototype, "deleteEndedTreeMetadataBefore");
  return {
    keys: async () => {
      const gone = await Promise.all(
        sweep.mock.results.map(({ value }) => value as Promise<readonly ExecutionTree[]>),
      );
      return gone.flat().map(({ rootExecutionId }) => rootExecutionId);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([
  ["in memory", PatientApplication, InMemoryExecutionLeaseRepository],
  ["on SQLite", PatientSqliteApplication, SqliteExecutionLeaseRepository],
] as const)(
  "#1689: a remote child's approval answered after the horizon, %s",
  (_name, app, store) => {
    const test = testWith(app, { storage: "listed", instances: 2 });

    test("the child is taken again after 40 days and its tree finishes; an ended tree beside it was swept", async ({
      apps,
      clock,
      mockModel,
    }) => {
      const swept = sweptLeases(store);
      const isAsking = { value: false };
      mockModel(PatientReviewerAgent).respondWith((request) =>
        isAsking.value ? reviewer(request) : replyWith(ItemResultDto, { name: "a" }),
      );
      await instance(apps, 1).ready();
      await instance(apps, 0).ready();
      const item = (name: string) => ({ name, delay: 0, outcome: "ok" as const });
      const ended = await execute(instance(apps, 0), PatientParentWorkflowStart, item("a"));
      expect(ended).toFinishWith(ItemReviewedWorkflowFinish, { name: "a" });
      isAsking.value = true;
      const paused = await execute(instance(apps, 0), PatientParentWorkflowStart, item("b"));
      expect(paused.status).toBe(ExecutionStatus.Paused);
      const [pending] = paused.pending;
      expect(pending?.childExecutionId).toBeDefined();

      for (let tenDays = 0; tenDays < 4; tenDays += 1) await clock.advance(days(10));

      const keys = await swept.keys();
      expect(keys).toContain(ended.executionId);
      expect(keys).not.toContain(pending?.childExecutionId);
      expect(keys).not.toContain(paused.executionId);
      const resumed = instance(apps, 1).resume({
        pauseId: pending?.pauseId ?? "",
        decision: { approved: true },
      });
      const seen = { isSettled: false };
      const settled = resumed.finally(() => {
        seen.isSettled = true;
      });
      for (let look = 0; look < 20 && !seen.isSettled; look += 1)
        await passLive(clock, seconds(31));
      expect(await settled).toFinishWith(ItemReviewedWorkflowFinish, { name: "b" });
    });
  },
);
