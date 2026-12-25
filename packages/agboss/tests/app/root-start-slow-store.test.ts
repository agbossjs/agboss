/**
 * #1609, review L5: a store that does not answer in time just before a queued root starts. The root was accepted and ran no
 * step, so it is never ended failed for it: its row goes back to the queue, and it runs once — also when the write that was
 * given up on had been applied, or is applied later. In-memory stores and SQLite.
 */
import { BaseCheckpointSaver } from "../../src/langchain-adapter/index.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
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
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "slow-store-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "slow-store-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
// a spy on the shared prototype of a store would answer the next case with this one's closed store
afterEach(() => {
  vi.restoreAllMocks();
});

const INPUT = { text: "find", limit: 3 };

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

/** A store call given up on at its bound: it may have taken effect, or may yet. */
const givenUp = (operation: string) =>
  new StoreError.CallTimeout({
    store: "TestStore",
    operation,
    timeout: seconds(15),
    source: StoreOutcomeSource.Framework,
  });

/** A call that changed nothing: its connection was lost before it was sent. */
const lost = new Error("read ECONNRESET");
const unavailable = (operation: string) =>
  new StoreError.Unavailable({
    store: "TestStore",
    operation,
    source: StoreOutcomeSource.Transport,
    cause: lost,
  });
/** How a root ends whose store said so, by what it threw. */
const UNREACHED = [
  ["StoreError.Unavailable", unavailable, "answered", 1],
  ["SQLite's LockTimeout", () => new StoreError.LockTimeout(), "answered", 1],
  ["the driver's own error", () => lost, "failed", 0],
] as const;

type Complete = ExecutionRecordRepository["completeIfStatus"];

/** What the store made of the write that was given up on. */
const LATE = {
  "never applied": () => Promise.resolve(false),
  "applied, its answer lost": (apply: () => Promise<boolean>) => apply(),
} as const;

async function opened(apps: WorkflowFixtures["apps"]) {
  const [ingress, worker, other] = apps;
  if (ingress === undefined || worker === undefined || other === undefined)
    throw new Error("the cases run three instances");
  await ingress.ready();
  const records = ingress.resolve(ExecutionRecordRepository);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const statusOf = async (executionId: string) =>
    (await records.findByTenantIdAndRunId("default", executionId))?.status;
  const rowOf = async (executionId: string) =>
    (await queue.findByTenantIdAndExecutionId("default", executionId))?.status;
  return { ingress, worker, other, records, queue, statusOf, rowOf };
}

/** The next root the ingress queues is claimed by a worker that dies right after: in one turn, before any live worker is woken. */
function claimedAtOnce(queue: RootExecutionQueueRepository) {
  const enqueue = queue.enqueue.bind(queue);
  vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
    const [saved, claimed] = await Promise.all([enqueue(row), queue.claimNextQueued()]);
    expect(claimed).toMatchObject({ executionId: row.executionId });
    return saved;
  });
}

/** The next moves of a record to `running`, on any instance, answered by `answers` in turn; how many were asked. */
function movesAnswered(
  records: ExecutionRecordRepository,
  ...answers: ((apply: () => Promise<boolean>) => Promise<boolean>)[]
) {
  const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
  const complete = Reflect.get<ExecutionRecordRepository, "completeIfStatus">(
    prototype,
    "completeIfStatus",
  );
  const moves = { asked: 0 };
  vi.spyOn(prototype, "completeIfStatus").mockImplementation(function (
    this: ExecutionRecordRepository,
    ...args
  ) {
    const apply = () => complete.apply(this, args);
    if (args[2].status !== "running") return apply();
    const answer = answers[moves.asked];
    moves.asked += 1;
    return answer === undefined ? apply() : answer(apply);
  });
  return moves;
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609, L5: a slow store before a queued root starts (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ROOT_WORKER_INSTANCES,
      });

    for (const [what, late] of Object.entries(LATE))
      test()(
        `L5: the record's move to running given up on, ${what}: the root goes back to the queue and runs once`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, records, statusOf, rowOf } = await opened(apps);
          const moves = movesAnswered(records, async (apply) => {
            await late(apply);
            throw givenUp("completeIfStatus");
          });
          const root = await ingress.enqueue(SearchStart, INPUT as never);

          await worker.ready();
          await poll(() => moves.asked).toBeGreaterThan(0);
          for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));

          await poll(() => statusOf(root.executionId)).not.toBe("running");
          expect(await statusOf(root.executionId)).toBe("answered");
          await poll(() => rowOf(root.executionId)).toBe("answered");
          expect(seen.actions).toHaveLength(1);
        },
      );

    for (const isApplied of [false, true])
      test()(
        `L5: the first checkpoint given up on, ${isApplied ? "applied" : "never applied"}: the root is ended by no recovery, and runs once`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, statusOf, rowOf } = await opened(apps);
          const saver = ingress.resolve(BaseCheckpointSaver);
          const prototype = Object.getPrototypeOf(saver) as BaseCheckpointSaver;
          const put = Reflect.get(prototype, "put");
          const puts = vi.spyOn(prototype, "put").mockImplementationOnce(async function (
            this: BaseCheckpointSaver,
            ...args
          ) {
            if (isApplied) await put.apply(this, args);
            throw givenUp("put");
          });
          const root = await ingress.enqueue(SearchStart, INPUT as never);

          await worker.ready();
          await poll(() => puts.mock.calls.length).toBeGreaterThan(0);
          for (let look = 0; look < 6; look += 1) await clock.advance(seconds(31));

          await poll(() => statusOf(root.executionId)).not.toBe("running");
          expect(await statusOf(root.executionId)).toBe("answered");
          await poll(() => rowOf(root.executionId)).toBe("answered");
          expect(seen.actions).toHaveLength(1);
        },
      );

    for (const [what, thrown, status, actions] of UNREACHED) {
      test()(
        `the store not reached for the record's move to running, said by ${what}: the root ends ${status}`,
        async ({ apps, clock, mockModel }) => {
          if (actions > 0)
            mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, records, statusOf, rowOf } = await opened(apps);
          const moves = movesAnswered(records, () => Promise.reject(thrown("completeIfStatus")));
          const root = await ingress.enqueue(SearchStart, INPUT as never);

          await worker.ready();
          await poll(() => moves.asked).toBeGreaterThan(0);
          for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));

          await poll(() => statusOf(root.executionId)).toBe(status);
          await poll(() => rowOf(root.executionId)).toBe(status);
          expect(seen.actions).toHaveLength(actions);
        },
      );

      test()(
        `the store not reached for the first checkpoint, said by ${what}: the root ends ${status}`,
        async ({ apps, clock, mockModel }) => {
          if (actions > 0)
            mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, statusOf, rowOf } = await opened(apps);
          const saver = ingress.resolve(BaseCheckpointSaver);
          const puts = vi
            .spyOn(Object.getPrototypeOf(saver) as BaseCheckpointSaver, "put")
            .mockRejectedValueOnce(thrown("put"));
          const root = await ingress.enqueue(SearchStart, INPUT as never);

          await worker.ready();
          await poll(() => puts.mock.calls.length).toBeGreaterThan(0);
          for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));

          await poll(() => statusOf(root.executionId)).toBe(status);
          await poll(() => rowOf(root.executionId)).toBe(status);
          expect(seen.actions).toHaveLength(actions);
        },
      );
    }

    test()(
      "a long outage before the first checkpoint: the root waits through it, however often it was tried, and runs once",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, statusOf, rowOf } = await opened(apps);
        const saver = ingress.resolve(BaseCheckpointSaver);
        const prototype = Object.getPrototypeOf(saver) as BaseCheckpointSaver;
        const put = Reflect.get(prototype, "put");
        const outage = { isOver: false, met: 0 };
        vi.spyOn(prototype, "put").mockImplementation(function (
          this: BaseCheckpointSaver,
          ...args
        ) {
          if (outage.isOver) return put.apply(this, args);
          outage.met += 1;
          return Promise.reject(unavailable("put"));
        });
        const root = await ingress.enqueue(SearchStart, INPUT as never);
        await worker.ready();

        await poll(async () => {
          await clock.advance(seconds(31));
          return outage.met;
        }).toBeGreaterThan(11);
        expect(["queued", "running"]).toContain(await statusOf(root.executionId));
        outage.isOver = true;

        await poll(async () => {
          await clock.advance(seconds(31));
          return statusOf(root.executionId);
        }).toBe("answered");
        await poll(() => rowOf(root.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "the store not reached for a later checkpoint, again and again: the tree is handed over each time, and the recovery finishes it",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, statusOf, rowOf } = await opened(apps);
        const saver = ingress.resolve(BaseCheckpointSaver);
        const prototype = Object.getPrototypeOf(saver) as BaseCheckpointSaver;
        const put = Reflect.get(prototype, "put");
        let asked = 0;
        vi.spyOn(prototype, "put").mockImplementation(function (
          this: BaseCheckpointSaver,
          ...args
        ) {
          asked += 1;
          return asked > 1 && asked < 13
            ? Promise.reject(unavailable("put"))
            : put.apply(this, args);
        });
        const root = await ingress.enqueue(SearchStart, INPUT as never);

        await worker.ready();
        await poll(async () => {
          await clock.advance(seconds(31));
          return statusOf(root.executionId);
        }).toBe("answered");
        expect(asked).toBeGreaterThan(12);
        await poll(() => rowOf(root.executionId)).toBe("answered");
      },
    );

    test()(
      "L5: the move given up on lands only after the row went back and was claimed again: the root still runs once",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, records, statusOf, rowOf } = await opened(apps);
        const late: { apply?: () => Promise<boolean> } = {};
        const moves = movesAnswered(
          records,
          (apply) => {
            late.apply = apply;
            return Promise.reject(givenUp("completeIfStatus"));
          },
          async (apply) => {
            expect(await late.apply?.()).toBe(true);
            return apply();
          },
        );
        const root = await ingress.enqueue(SearchStart, INPUT as never);

        await worker.ready();
        await poll(() => moves.asked).toBeGreaterThan(0);
        for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));

        await poll(() => statusOf(root.executionId)).not.toBe("running");
        expect(await statusOf(root.executionId)).toBe("answered");
        await poll(() => rowOf(root.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "L5: a worker that died after the move and before the first checkpoint: the recovery leaves the root to the queue, which runs it once",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, records, queue, statusOf, rowOf } = await opened(apps);
        claimedAtOnce(queue);
        const root = await ingress.enqueue(SearchStart, INPUT as never);
        const turn = await records.findByTenantIdAndRunId("default", root.executionId);
        const running = { ...turn, status: "running" } as never;
        expect(await records.completeIfStatus(turn?.id ?? "", "queued" as never, running)).toBe(
          true,
        );

        await worker.ready();
        for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));

        await poll(() => statusOf(root.executionId)).not.toBe("running");
        expect(await statusOf(root.executionId)).toBe("answered");
        await poll(() => rowOf(root.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "L5: a cancel of a root put back this way holds: the next worker ends it with no step run",
      async ({ apps, clock }) => {
        const { ingress, worker, records, statusOf } = await opened(apps);
        const moves = movesAnswered(records, async (apply) => {
          await apply();
          throw givenUp("completeIfStatus");
        });
        const root = await ingress.enqueue(SearchStart, INPUT as never);
        await worker.ready();
        await poll(() => moves.asked).toBeGreaterThan(0);

        // an ingress only writes the request: the root is a worker's to end
        expect(await ingress.cancel(root.threadId)).toEqual({
          cancelled: true,
          isUndoPending: true,
        });

        for (let look = 0; look < 4; look += 1) await clock.advance(seconds(31));
        await poll(() => statusOf(root.executionId)).toBe("cancelled");
        expect(seen.actions).toHaveLength(0);
      },
    );
  });
