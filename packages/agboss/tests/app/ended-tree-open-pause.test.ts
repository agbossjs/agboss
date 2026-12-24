/**
 * #1876: an execution can end while one of its pauses stays open (its instance died, or a store failed, before the cleanup).
 * The recovery sweep closes that pause under the tree's lease, so nothing of the tree the close needs goes before it did: not
 * the lease row, not the record. Judged by the application's own rule of what "ended" is, on both core stores. And a wait for
 * a lease that was removed says so at once.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { cancelledRecordOutcome } from "../../src/app/cancelled-run.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import {
  ExecutionError,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  PausedExecutionRepository,
  PauseResolution,
  PauseStatus,
} from "../../src/index.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-record.js";
import { callTool, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  WeekApplication,
  WeekCharge,
  WeekClerk,
  WeekSqliteApplication,
  WeekWorkflowStart,
  charged,
} from "./fixtures/ended-open-pause.workflow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();
beforeEach(() => {
  charged.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const STORES = [
  ["in memory", testWith(WeekApplication)],
  ["SQLite", testWith(WeekSqliteApplication, { storage: "listed" })],
] as const;

/** Past every retention of the fixture, and before the approval runs out: that would close the pause too. */
const PAST_HORIZON = hours(50);
const APPROVED = { decision: { approved: true }, actor: { id: "manager-17" } };

/** A tree that rests at its pause, and what its stores say of it. */
async function restingTree(app: TestApp) {
  const paused = await execute(app, WeekWorkflowStart, { text: "charge" });
  const pauseId = paused.pending[0]?.pauseId ?? "";
  const { executionId: root, threadId } = paused;
  const pauses = app.resolve(PausedExecutionRepository);
  const records = app.resolve(ExecutionRecordRepository);
  const leases = app.resolve(ExecutionLeaseRepository);
  const record = () => records.findByTenantIdAndRunId(DEFAULT_TENANT_ID, root);
  return {
    ...{ pauseId, root, pauses, leases, record },
    pause: () => pauses.findByTenantIdAndPauseId(DEFAULT_TENANT_ID, pauseId),
    /** The root's record ends, and the cleanup after it does not run. */
    ends: async () => {
      const turn = await record();
      if (turn === undefined) throw new Error("the pause has no record");
      const outcome = cancelledRecordOutcome(turn.route, turn.costUsd);
      await records.complete(turn.id, { ...outcome, status: "failed", stopReason: "it failed" });
    },
    /** Whether the tree's lease can still be taken: what the close of its pause needs. */
    isTakable: async () => {
      const lease = await leases.acquire(DEFAULT_TENANT_ID, root, seconds(1));
      if (lease !== undefined) await leases.release(lease);
      return lease !== undefined;
    },
  };
}

describe.each(STORES)("#1876: a tree that ended with an open pause, %s", (_store, test) => {
  for (const status of [PauseStatus.Pending, PauseStatus.Resolved] as const)
    test(`${status}: its lease row and its record stay past the horizon; once the pause is closed, both go`, async ({
      app,
      clock,
      mockModel,
    }) => {
      mockModel(WeekClerk).thenReturn(callTool(WeekCharge, { text: "10 USD" }));
      const tree = await restingTree(app);
      if (status === PauseStatus.Resolved)
        await tree.pauses.resolveByTenantIdAndPauseId(
          ...([DEFAULT_TENANT_ID, tree.pauseId, APPROVED, clock.now(), NO_RECIPIENTS] as const),
        );
      await tree.ends();
      // the look that closes such a pause has not reached this one yet
      const look = vi.spyOn(tree.pauses, "findOpenAfter");
      look.mockResolvedValue({ pauses: [], next: undefined });

      await clock.advance(PAST_HORIZON);

      expect(look).toHaveBeenCalled();
      expect((await tree.pause())?.status).toBe(status);
      expect(await tree.record()).toBeDefined();
      expect(await tree.isTakable()).toBe(true);

      look.mockRestore();
      await clock.advance(seconds(100));
      expect(await tree.pause()).toMatchObject({
        status: PauseStatus.Cancelled,
        resolution: PauseResolution.TreeEnded,
      });

      await clock.advance(PAST_HORIZON);
      expect(await tree.record()).toBeUndefined();
      expect(await tree.isTakable()).toBe(false);
      expect(charged).toEqual([]);
    });

  test("app.resume of a tree whose lease row was removed is refused at once, and says that it ended", async ({
    app,
    clock,
    mockModel,
  }) => {
    mockModel(WeekClerk).thenReturn(callTool(WeekCharge, { text: "10 USD" }));
    const tree = await restingTree(app);
    const removed = await tree.leases.deleteEndedTreeMetadataBefore(
      new Date("2999-01-01"),
      10,
      () => Promise.resolve(true),
    );
    expect(removed.map(({ rootExecutionId }) => rootExecutionId)).toEqual([tree.root]);

    const resumed = app.resume({ pauseId: tree.pauseId, decision: { approved: true } }).then(
      () => "resumed",
      (error: unknown) => error,
    );
    // a wait tries again every second: many tries, and it still waits
    const waited = async () => {
      for (let second = 0; second < 50; second += 1) await clock.advance(seconds(1));
      return "still waiting";
    };

    const refusal = await Promise.race([resumed, waited()]);
    expect(refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(String(refusal)).toContain(tree.root);
    expect(charged).toEqual([]);
  });
});
