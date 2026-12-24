/**
 * #1614 security: a worker runs only a queued root whose payload is sealed for exactly its row. With `piiSecret` configured a
 * plain JSON payload (a downgrade: anyone with store write access could inject an input and contexts) and a sealed payload
 * copied onto a row of another owner, thread or workflow are refused — nothing runs — while an intact row runs.
 * In-memory stores and SQLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { openedQueuedPayload } from "../../src/app/root-queue-payload.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import {
  Searcher,
  SearchStart,
  seen,
  ShortlistDto,
  resetSeen,
} from "./fixtures/run-input.workflow.js";

const KEY = "root-worker-seal-key";
beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, KEY);
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "root-worker-seal-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

const INSTANCES = [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }] as const;
const INPUT = { text: "find", limit: 3 };

for (const on of ["memory", "sqlite"] as const) {
  const test = testWith(sealedJobSearchApplication(on), {
    storage: "listed",
    instances: INSTANCES,
  });

  describe(`#1614 AC2: seal binding: ${on} stores`, () => {
    test("AC2 (security): an intact sealed row runs; a plain payload and a seal moved to another owner, thread or workflow are refused", async ({
      apps,
      clock,
      mockModel,
    }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const [ingress, worker] = apps;
      if (ingress === undefined || worker === undefined) throw new Error("two instances");
      const real = await ingress.enqueue(SearchStart, INPUT as never);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const row = await queue.findByTenantIdAndExecutionId("default", real.executionId);
      if (row?.payload == null) throw new Error("no row");
      const site = { ...row };
      const plain = JSON.stringify(await openedQueuedPayload({ key: KEY }, site, row.payload));
      // a row edited in place by someone with store write access: same ids and seal, another owner, thread or workflow
      const edits = [
        { ownerId: "mallory" },
        { threadId: "other-thread" },
        { workflow: "other-workflow" },
      ];
      const forged = [{ executionId: "forged-plain", payload: plain }];
      for (const edit of edits) {
        const copy = await ingress.enqueue(SearchStart, INPUT as never);
        const stored = await queue.findByTenantIdAndExecutionId("default", copy.executionId);
        if (stored === undefined) throw new Error("no row");
        expect(await queue.withdrawQueuedByExecutionId("default", copy.executionId)).toBe(true);
        forged.push({ ...stored, ...edit } as never);
      }
      for (const change of forged)
        expect(await queue.enqueue({ ...row, ...change })).toMatchObject({ kind: "enqueued" });

      await worker.ready();
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));

      const records = worker.resolve(ExecutionRecordRepository);
      await expect
        .poll(
          async () => (await records.findByTenantIdAndRunId("default", real.executionId))?.status,
          {
            timeout: 8000,
          },
        )
        .toBe("answered");
      // the refused rows are claimed and put back, never run: let every look the worker makes pass
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      await expect
        .poll(async () => (await queue.countByStatus()).running, { timeout: 8000 })
        .toBe(0);
      expect(seen.actions).toHaveLength(1);
      expect((await queue.countByStatus()).queued).toBe(forged.length);
      for (const { executionId } of forged)
        expect(
          [undefined, "queued"].includes(
            (await records.findByTenantIdAndRunId("default", executionId))?.status,
          ),
        ).toBe(true);
    });
  });
}
