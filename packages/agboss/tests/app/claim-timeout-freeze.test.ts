/**
 * #1897: the parent's process freezes between its look at its lease and the withdrawal of its child. Another instance took the tree over
 * and waits for that child: the late withdrawal takes nothing away, and the former parent stops as one that lost its lease.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ChildExecutionQueueRepository } from "../../src/index.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { instance, rejectionOf, settle } from "./fixtures/fence-takeover.js";
import { instanceIdOf, leaseTakes } from "./support/lease-takes.js";
import {
  FailingStart,
  lost,
  PatientApplication,
  PatientSqliteApplication,
  resetLost,
} from "./fixtures/lost-other-worker.workflow.js";

sqliteFilePerTest();
beforeEach(resetLost);
afterEach(() => vi.restoreAllMocks());

const ITEM = { name: "a", delay: 0, outcome: "ok" };

async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

describe.each([
  ["in memory", PatientApplication, {}],
  ["on SQLite", PatientSqliteApplication, { storage: "listed" }],
] as const)(
  "#1897 a parent that freezes as it gives its child up, %s",
  (_store, application, stores) => {
    const test = testWith(application, { ...stores, instances: 2 });

    test("withdraws nothing once the tree is another instance's, whose child then runs", async ({
      apps,
      clock,
      leases,
    }) => {
      lost.isLong = false;
      const [first, second] = [instance(apps, 0), instance(apps, 1)];
      const gate = { isShut: true };
      const ids: { readonly root: string; readonly child: string }[] = [];
      for (const app of [first, second]) {
        await app.ready();
        const queue = app.resolve(ChildExecutionQueueRepository);
        const claim = queue.claimFirstByStatusQueuedOrderByDepthDesc.bind(queue);
        vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockImplementation((...args) =>
          gate.isShut ? Promise.resolve(undefined) : claim(...args),
        );
        const save = queue.saveIfAbsent.bind(queue);
        vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
          ids.push({ root: row.rootExecutionId, child: row.executionId });
          return save(row);
        });
      }
      // the first instance has looked at its lease; its withdrawal does not reach the store before `thaw`
      let thaw = (): void => undefined;
      const frozen = new Promise<void>((resolve) => {
        thaw = resolve;
      });
      const queue = first.resolve(ChildExecutionQueueRepository);
      const withdraw = queue.withdrawByTenantIdAndExecutionIdIfQueued.bind(queue);
      const late: Promise<unknown>[] = [];
      vi.spyOn(queue, "withdrawByTenantIdAndExecutionIdIfQueued").mockImplementation((...args) => {
        const withdrawal = frozen.then(() => withdraw(...args));
        late.push(rejectionOf(withdrawal));
        return withdrawal;
      });
      const call = execute(first, FailingStart, ITEM);
      const ended = rejectionOf(call);
      await until(() => ids.length > 0, "the child is queued");
      const { root = "", child = "" } = ids[0] ?? {};
      const takes = leaseTakes(second, () => root);
      await pass(clock, 70);
      expect(late).toHaveLength(1);
      expect(takes).toEqual([]);

      leases.freeze(first);
      for (let look = 0; look < 62 && takes.length === 0; look += 1) await pass(clock, 1);
      expect(takes).toEqual([instanceIdOf(second)]);
      thaw();

      expect(await late[0]).toBeInstanceOf(ExecutionError.Fenced);
      leases.thaw(first);
      const row = await second
        .resolve(ChildExecutionQueueRepository)
        .findByTenantIdAndExecutionId("default", child);
      expect(row?.status).toBe(ExecutionRecordStatus.Queued);

      gate.isShut = false;
      remoteChildSignals.queued();
      await pass(clock, 40);
      // handed over: the first instance's call says so, the tree finishes on the second one
      expect(await ended).toMatchObject({ code: expect.stringMatching(/^execution\./u) as string });
      const records = second.resolve(ExecutionRecordRepository);
      const statusOf = async () => (await records.findByTenantIdAndRunId("default", root))?.status;
      await until(
        async () => (await statusOf()) === ExecutionRecordStatus.Answered,
        "the root ends",
      );
      expect(lost.ran).toEqual(["book", "long", "done", "after"]);
    });
  },
);
