/**
 * #1614 AC2: the ended roots of the root queue do not stay for ever: the recovery sweep removes an ended row that holds no
 * business key at its next look, and one that holds a key once the key ran out (until then it is the replay's answer).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { hours, seconds } from "../../src/units/index.js";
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

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "root-retention-pii-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "root-retention-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

const test = testWith(sealedJobSearchApplication("memory"), {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

describe("#1614 AC2: the ended roots of the queue are swept", () => {
  test("AC2: an unkeyed ended root goes at the next look; a keyed one stays until its key ran out", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(Searcher).thenReturn(
      replyWith(ShortlistDto, { text: "one" }),
      replyWith(ShortlistDto, { text: "two" }),
    );
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    await ingress.ready();
    await worker.ready();
    const queue = worker.resolve(RootExecutionQueueRepository);
    const input = { text: "find", limit: 3 };
    const plain = await ingress.enqueue(SearchStart, input as never);
    const keyed = await ingress.enqueue(SearchStart, input as never, { idempotencyKey: "order:1" });
    await expect.poll(() => seen.actions.length, { timeout: 8000 }).toBe(2);
    await expect.poll(async () => (await queue.countByStatus()).running, { timeout: 8000 }).toBe(0);

    await clock.advance(seconds(31));
    await clock.advance(seconds(31));

    expect(await queue.findByTenantIdAndExecutionId("default", plain.executionId)).toBeUndefined();
    expect(await queue.findByTenantIdAndExecutionId("default", keyed.executionId)).toMatchObject({
      status: "answered",
    });
    // the key is still the replay's answer
    expect(
      await ingress.enqueue(SearchStart, input as never, { idempotencyKey: "order:1" }),
    ).toMatchObject({
      deduplicated: true,
      executionId: keyed.executionId,
      status: "answered",
    });

    await clock.advance(hours(25));
    await clock.advance(seconds(31));

    expect(await queue.findByTenantIdAndExecutionId("default", keyed.executionId)).toBeUndefined();
  });
});
