/**
 * #1615: a root taken from the durable queue whose build stamp, the last write before its first checkpoint, gets no verdict from
 * the store. Nothing of it ran, so it is handed over and runs, once: it never ends failed. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { targetOf } from "../../src/app/store-call-bound.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { ERASURE_INSTANCES } from "./enqueue-erasure.cases.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import {
  resetSeen,
  Searcher,
  SearchStart,
  seen,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "unstamped-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "unstamped-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const lost = () =>
  new StoreError.OutcomeUnknown({
    store: "TestStore",
    operation: "stampExecution",
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The first stamp `app` makes under a root's lease (the enqueue's own has none) ends as `answer` says; the tokens of all such stamps. */
function firstLeasedStamp(app: TestApp, answer: () => Promise<never>): readonly number[] {
  const { builds } = targetOf(app.resolve(ExecutionRecordRepository)) as ExecutionRecordRepository;
  const stamp = builds.stampExecution.bind(builds);
  const tokens: number[] = [];
  vi.spyOn(builds, "stampExecution").mockImplementation((asked) => {
    if (asked.leaseToken === undefined) return stamp(asked);
    tokens.push(asked.leaseToken);
    return tokens.length === 1 ? answer() : stamp(asked);
  });
  return tokens;
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1615: a queued root whose build stamp gets no verdict (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ERASURE_INSTANCES,
      });

    for (const [name, answer] of [
      ["an unknown outcome", () => Promise.reject(lost())],
      ["no answer", () => new Promise<never>(() => undefined)],
    ] as const)
      test()(
        `${name}: the root runs once and is never failed`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const [ingress, , worker] = apps;
          if (ingress === undefined || worker === undefined) throw new Error("three instances run");
          for (const app of apps) await app.ready();
          const tokens = firstLeasedStamp(worker, answer);

          const { executionId } = await ingress.enqueue(SearchStart, {
            text: "find",
            limit: 3,
          } as never);

          const records = ingress.resolve(ExecutionRecordRepository);
          const queue = ingress.resolve(RootExecutionQueueRepository);
          await expect
            .poll(
              async () => {
                await clock.advance(seconds(5));
                const row = await queue.findByTenantIdAndExecutionId("default", executionId);
                const record = await records.findByTenantIdAndRunId("default", executionId);
                expect([row?.status, record?.status]).not.toContain("failed");
                return [row?.status, record?.status];
              },
              { timeout: 8000, interval: 25 },
            )
            .toEqual(["answered", "answered"]);
          expect(tokens.length).toBeGreaterThan(1);
          expect(seen.actions).toHaveLength(1);
        },
      );
  });
