/**
 * Review 0.1.4 A5 (and PR review R1's keyed refusal): a replayed `app.enqueue` answers the first root's status as it is now — its record's — never the end of its
 * first pass the queue row keeps: a root that rested `paused` and was answered since replays `answered`. In-memory and SQLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { usd } from "../../src/units/index.js";
import { ERASURE_INSTANCES } from "./enqueue-erasure.cases.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen, SearchStart } from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "root-replay-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "root-replay-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

const INPUT = { text: "find", limit: 3 };

const outcomeOf = (status: ExecutionRecordStatus) => ({
  replyWith: "",
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
});

for (const storage of ["memory", "sqlite"] as const)
  describe(`review 0.1.4 A5: the status of a replayed enqueue (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ERASURE_INSTANCES,
      });

    test()(
      "A5: a root whose first pass rested paused and that was answered since replays answered",
      async ({ apps }) => {
        const [ingress] = apps;
        if (ingress === undefined) throw new Error("an ingress instance");
        await ingress.ready();
        const options = { idempotencyKey: "order:replay" };
        const root = await ingress.enqueue(SearchStart, INPUT as never, options);
        // its first pass rests paused: the row's end, written once by the worker that ran it
        const queue = ingress.resolve(RootExecutionQueueRepository);
        const claimed = await queue.claimNextQueued();
        expect(claimed).toMatchObject({ executionId: root.executionId });
        expect(
          await queue.completeIfClaimed(
            "default",
            root.executionId,
            claimed?.claimedAt ?? new Date(),
            ExecutionRecordStatus.Paused,
          ),
        ).toBe(true);
        // its record moved on: running, paused, then resumed and answered
        const records = ingress.resolve(ExecutionRecordRepository);
        const turn = await records.findByTenantIdAndRunId("default", root.executionId);
        const id = turn?.id ?? "";
        const { Queued, Paused, Answered } = ExecutionRecordStatus;
        expect(await records.completeIfStatus(id, Queued, outcomeOf(Paused))).toBe(true);
        expect(await records.completeIfStatus(id, Paused, outcomeOf(Answered))).toBe(true);

        const replayed = await ingress.enqueue(SearchStart, INPUT as never, options);

        expect(replayed).toMatchObject({
          executionId: root.executionId,
          deduplicated: true,
          status: "answered",
        });
      },
    );
    test()(
      "R1: a keyed root refused past the commit (its thread failed) keeps its root: a retry under the key replays it, never a second root",
      async ({ apps }) => {
        const [ingress] = apps;
        if (ingress === undefined) throw new Error("an ingress instance");
        await ingress.ready();
        const records = ingress.resolve(ExecutionRecordRepository);
        vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));
        const options = { idempotencyKey: "order:refused" };

        await expect(ingress.enqueue(SearchStart, INPUT as never, options)).rejects.toThrow(
          "the store blinked",
        );
        const again = await ingress.enqueue(SearchStart, INPUT as never, options);

        expect(again).toMatchObject({ deduplicated: true, status: "queued" });
        const queue = ingress.resolve(RootExecutionQueueRepository);
        expect(await queue.countByStatus()).toMatchObject({ queued: 1, running: 0 });
        expect(
          await queue.findByTenantIdAndExecutionId("default", again.executionId),
        ).toMatchObject({
          status: "queued",
        });
      },
    );
  });
