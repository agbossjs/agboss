/**
 * #1865: the process that queued a root wakes its own root claims after the commit, whatever the store offers. The clock stands
 * still in every case: a root that began was woken for, never found by the sweep.
 */
import { afterEach, beforeEach, describe, expect, vi, type TestAPI } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Application, SqliteDriver } from "../../src/index.js";
import { DatabaseStorage } from "../../src/storage/index.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import {
  ClaimRoomBatchWorkflow,
  ClaimRoomBatchWorkflowStart,
  ClaimRoomItemWorkflow,
  releaseItem,
  resetRoomLog,
  roomItemsOf,
  roomLog,
} from "./fixtures/claim-room.workflow.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import {
  replyWith,
  TestConcurrency,
  testWith,
  type WorkflowFixtures,
} from "../../src/testing/index.js";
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

beforeEach(() => {
  resetSeen();
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "own-wake-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "own-wake-idempotency-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

@DatabaseStorage({
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class OwnWakeStorage {}

const INPUT = { text: "find", limit: 3 } as never;
const poll = <T>(read: () => T) => expect.poll(read, { timeout: 8000, interval: 10 });

/** The application started and its claims at rest: the last sweep's look found nothing, and the clock stands still from here. */
async function atRest(app: TestApp, clock: VirtualClock): Promise<RootExecutionQueueRepository> {
  await app.ready();
  const queue = app.resolve(RootExecutionQueueRepository);
  const looks = vi.spyOn(queue, "claimNextQueued");
  await clock.advance(SWEEP_EVERY);
  await poll(() => looks.mock.settledResults.at(-1)).toEqual({
    type: "fulfilled",
    value: undefined,
  });
  return queue;
}

/** The in-memory store as one whose watch tells nothing: neither way to hear of a queued root. */
const watchSilenced = (): void => {
  vi.spyOn(InMemoryRootExecutionQueueRepository.prototype, "watchQueued").mockResolvedValue({
    close: () => Promise.resolve(),
  });
};

const answering = (mockModel: WorkflowFixtures["mockModel"]) =>
  mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));

function ownWakeCases(
  makeTest: () => TestAPI<WorkflowFixtures>,
  prepared: () => void = () => undefined,
): void {
  beforeEach(prepared);
  makeTest()("AC1: a root of app.enqueue begins at once", async ({ app, clock, mockModel }) => {
    answering(mockModel);
    await atRest(app, clock);

    await app.enqueue(SearchStart, INPUT);

    await poll(() => seen.actions.length).toBe(1);
  });

  makeTest()(
    "AC2: a root whose first call died before the wake-up begins when a call under its key is answered it",
    async ({ app, clock, mockModel }) => {
      answering(mockModel);
      const queue = await atRest(app, clock);
      const commit = queue.enqueue.bind(queue);
      vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
        await commit(row);
        throw new Error("the process died");
      });
      const keyed = { idempotencyKey: "order-1" };
      await expect(app.enqueue(SearchStart, INPUT, keyed)).rejects.toThrow("the process died");

      const again = await app.enqueue(SearchStart, INPUT, keyed);

      expect(again.deduplicated).toBe(true);
      await poll(() => seen.actions.length).toBe(1);
    },
  );

  makeTest()("AC4: the wake-up comes after the row's commit", async ({ app, clock, mockModel }) => {
    answering(mockModel);
    const queue = await atRest(app, clock);
    const saves = vi.spyOn(queue, "enqueue");
    const committedAtWake: boolean[] = [];
    const stop = remoteChildSignals.onRootQueued(() => {
      committedAtWake.push(saves.mock.settledResults.every(({ type }) => type === "fulfilled"));
    });

    await app.enqueue(SearchStart, INPUT);
    stop();

    expect(committedAtWake).toEqual([true]);
    await poll(() => seen.actions.length).toBe(1);
  });
}

describe("#1865 own wake-up: in-memory stores", () => {
  ownWakeCases(() => testWith(sealedJobSearchApplication("memory")));
});

describe("#1865 own wake-up: SQLite stores", () => {
  ownWakeCases(() => testWith(sealedJobSearchApplication("sqlite"), { storage: "listed" }));
});

describe("#1865 own wake-up: a store that tells nobody", () => {
  ownWakeCases(() => testWith(sealedJobSearchApplication("memory")), watchSilenced);
});

@Application({
  name: "own-wake-children-application",
  version: "1.0.0",
  workflows: [ClaimRoomBatchWorkflow, ClaimRoomItemWorkflow],
  budgets: TEST_BUDGETS,
  storage: OwnWakeStorage,
})
class OwnWakeChildrenApplication {}

describe("#1865 AC3: a queued child does not wait for the sweep either", () => {
  beforeEach(resetRoomLog);
  afterEach(resetRoomLog);

  testWith(OwnWakeChildrenApplication, { storage: "listed", concurrency: TestConcurrency.Real })(
    "on SQLite its own process begins it at once, the clock standing still",
    async ({ app, clock }) => {
      await app.ready();
      const from = clock.now();

      const call = execute(app, ClaimRoomBatchWorkflowStart, roomItemsOf(2));

      await vi.waitFor(() => {
        expect(roomLog.atWork.size).toBe(2);
      });
      expect(clock.now()).toEqual(from);
      for (const item of [...roomLog.gates.keys()]) releaseItem(item);
      await call;
    },
  );
});

describe("#1865 AC5: an instance that takes no roots", () => {
  testWith(sealedJobSearchApplication("sqlite"), {
    storage: "listed",
    instances: [{ role: ExecutionRole.Ingress }],
  })("is not made to claim by the wake-up", async ({ app }) => {
    await app.ready();
    const claims = vi.spyOn(app.resolve(RootExecutionQueueRepository), "claimNextQueued");

    await app.enqueue(SearchStart, INPUT);
    await new Promise((resolve) => setImmediate(resolve));

    expect(claims).not.toHaveBeenCalled();
    expect(seen.actions).toHaveLength(0);
  });
});
