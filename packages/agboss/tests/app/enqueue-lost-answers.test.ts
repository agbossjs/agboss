/**
 * #1609, PR review R1, R2, R4, R6, R7: `app.enqueue` when a store's answer is lost or a write fails around its commit point.
 * Nobody is answered a root that does not run, no refused call leaves a root its retry runs a second time, and what a replay
 * was answered is never taken away by the first call's failure. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { ms, seconds } from "../../src/units/index.js";
import { collectedTreesOf } from "./support/collected-trees.js";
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
import { erasedOn } from "../helpers/erased.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "lost-answers-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "lost-answers-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const INPUT = { text: "find", limit: 3 };
const KEYED = { idempotencyKey: "order:1" };
const BLINK = "the store blinked";

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

/** A store call that took effect, or may yet, and whose answer never came. */
const answerLost = (operation: string) =>
  new StoreError.OutcomeUnknown({
    store: "TestStore",
    operation,
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The ingress and the API instance ready, the worker not started yet; the ingress's stores. */
async function opened(apps: WorkflowFixtures["apps"]) {
  const [ingress, api, worker] = apps;
  if (ingress === undefined || api === undefined || worker === undefined)
    throw new Error("the cases run three instances");
  await ingress.ready();
  await api.ready();
  const records = ingress.resolve(ExecutionRecordRepository);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const statusOf = async (executionId: string) =>
    (await records.findByTenantIdAndRunId("default", executionId))?.status;
  const rowOf = (executionId: string) => queue.findByTenantIdAndExecutionId("default", executionId);
  return { ingress, api, worker, records, queue, statusOf, rowOf };
}

/** The queue's next `times` saves of the ingress commit and lose their answers; the id of the root they are of. */
function losingAnswers(queue: RootExecutionQueueRepository, times: number) {
  const enqueue = queue.enqueue.bind(queue);
  const lost = { executionId: "" };
  const spy = vi.spyOn(queue, "enqueue");
  for (let time = 0; time < times; time += 1)
    spy.mockImplementationOnce(async (row) => {
      lost.executionId = row.executionId;
      await enqueue(row);
      throw answerLost("enqueue");
    });
  return lost;
}

/** Both saves of the ingress's next root lose their answers and nothing is there yet; `land` lands the save, after the refusal. */
function landingLate(queue: RootExecutionQueueRepository) {
  const enqueue = queue.enqueue.bind(queue);
  const late = { executionId: "", land: (): Promise<unknown> => Promise.resolve() };
  vi.spyOn(queue, "enqueue")
    .mockImplementationOnce((row) => {
      late.executionId = row.executionId;
      late.land = () => enqueue(row);
      return Promise.reject(answerLost("enqueue"));
    })
    .mockRejectedValueOnce(answerLost("enqueue"));
  return late;
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: app.enqueue around a lost answer (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ERASURE_INSTANCES,
      });

    test()(
      "R1: a replay answered while the first call's thread write fails keeps its root: it runs, once, and the first call's retry replays it",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, api, worker, records, statusOf, rowOf } = await opened(apps);
        const replays: Awaited<ReturnType<typeof api.enqueue>>[] = [];
        vi.spyOn(records, "createThread").mockImplementationOnce(async () => {
          replays.push(await api.enqueue(SearchStart, INPUT as never, KEYED));
          throw new Error(BLINK);
        });

        await expect(ingress.enqueue(SearchStart, INPUT as never, KEYED)).rejects.toThrow(BLINK);

        const [replayed] = replays;
        if (replayed === undefined) throw new Error("the replay was not answered");
        expect(replayed).toMatchObject({ deduplicated: true, status: "queued" });
        expect(await rowOf(replayed.executionId)).toMatchObject({ status: "queued" });
        const again = await ingress.enqueue(SearchStart, INPUT as never, KEYED);
        expect(again).toMatchObject({ executionId: replayed.executionId, deduplicated: true });
        await worker.ready();
        await clock.advance(seconds(31));
        await poll(() => statusOf(replayed.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "R1: a replay of a root whose first call never wrote its thread writes it before it answers, so a cancel reaches the root",
      async ({ apps, clock }) => {
        const { ingress, api, worker, records, statusOf } = await opened(apps);
        vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error(BLINK));
        await expect(ingress.enqueue(SearchStart, INPUT as never, KEYED)).rejects.toThrow(BLINK);

        const replayed = await api.enqueue(SearchStart, INPUT as never, KEYED);

        expect(replayed).toMatchObject({ deduplicated: true, status: "queued" });
        expect(await api.cancel(replayed.threadId)).toEqual({
          cancelled: true,
          isUndoPending: false,
        });
        await worker.ready();
        await clock.advance(seconds(31));
        await clock.advance(seconds(31));
        expect(await statusOf(replayed.executionId)).toBe("cancelled");
        expect(seen.actions).toHaveLength(0);
      },
    );

    test()(
      "R1: a replay that cannot write the missing thread is refused, its root left as it is; a replay of an ended root writes none",
      async ({ apps }) => {
        const { ingress, records, queue } = await opened(apps);
        const create = vi.spyOn(records, "createThread");
        create.mockRejectedValueOnce(new Error(BLINK)).mockRejectedValueOnce(new Error("down"));
        await expect(ingress.enqueue(SearchStart, INPUT as never, KEYED)).rejects.toThrow(BLINK);
        await expect(ingress.enqueue(SearchStart, INPUT as never, KEYED)).rejects.toThrow("down");
        const claimed = await queue.claimNextQueued();
        expect(claimed).toMatchObject({ status: "running" });

        // the row ended with no record (a worker refused it): the replay says so, and brings no thread to life
        await queue.completeByTenantIdAndExecutionId(
          "default",
          String(claimed?.executionId),
          "failed" as never,
        );
        create.mockClear();
        expect(await ingress.enqueue(SearchStart, INPUT as never, KEYED)).toMatchObject({
          executionId: claimed?.executionId,
          deduplicated: true,
          status: "failed",
        });
        expect(create).not.toHaveBeenCalled();
      },
    );

    for (const [what, options] of [
      ["without a key", {}],
      ["with a business key", KEYED],
    ] as const) {
      test()(
        `R6: a queue save ${what} that commits and loses its answer is asked again: the call is answered its own root, run once, its files kept`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, queue, statusOf } = await opened(apps);
          const deleted = vi.spyOn(ingress.resolve(FileRepository), "deleteByOwner");
          const lost = losingAnswers(queue, 1);

          const root = await ingress.enqueue(SearchStart, INPUT as never, options);

          expect(root).toMatchObject({
            executionId: lost.executionId,
            deduplicated: false,
            status: "queued",
          });
          expect(await queue.countByStatus()).toMatchObject({ queued: 1 });
          expect(await statusOf(root.executionId)).toBe("queued");
          expect(deleted).not.toHaveBeenCalled();
          await worker.ready();
          await clock.advance(seconds(31));
          await poll(() => statusOf(root.executionId)).toBe("answered");
          expect(seen.actions).toHaveLength(1);
        },
      );
    }

    test()(
      "R6: a save that lands after its call was refused: the tree is marked, the root never runs, the caller's retry runs once",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, queue, statusOf } = await opened(apps);
        const deleted = vi.spyOn(ingress.resolve(FileRepository), "deleteByOwner");
        const lost = landingLate(queue);

        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        await lost.land();
        expect(deleted).not.toHaveBeenCalled();
        const again = await ingress.enqueue(SearchStart, INPUT as never);

        await worker.ready();
        await clock.advance(seconds(31));
        await poll(() => statusOf(again.executionId)).toBe("answered");
        await poll(() => statusOf(lost.executionId)).toBe("cancelled");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "R6: a keyed save whose outcome stays unknown is refused and not marked: a replay may hold it, and the retry under the key answers it",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, queue, statusOf } = await opened(apps);
        const lost = landingLate(queue);

        await expect(ingress.enqueue(SearchStart, INPUT as never, KEYED)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        await lost.land();
        const tree = { tenantId: "default", rootExecutionId: lost.executionId };
        expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(false);
        const again = await ingress.enqueue(SearchStart, INPUT as never, KEYED);

        expect(again).toMatchObject({ executionId: lost.executionId, deduplicated: true });
        await worker.ready();
        await clock.advance(seconds(31));
        await poll(() => statusOf(lost.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "R6: a mark that cannot be written either still refuses with the unknown outcome; a save the store refused is refused once, its files deleted",
      async ({ apps }) => {
        const { ingress, queue } = await opened(apps);
        const deleted = vi.spyOn(ingress.resolve(FileRepository), "deleteByOwner");
        landingLate(queue);
        vi.spyOn(ingress.resolve(ExecutionLeaseRepository), "requestCancel").mockRejectedValueOnce(
          new Error("no mark"),
        );
        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        expect(deleted).not.toHaveBeenCalled();

        const save = vi.spyOn(queue, "enqueue").mockClear();
        save.mockRejectedValueOnce(new Error("disk full"));
        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toThrow("disk full");
        expect(save).toHaveBeenCalledTimes(1);
        expect(deleted).toHaveBeenCalledTimes(1);
      },
    );

    test()(
      "R2: past the commit the ingress withdraws nothing: a record write that fails answers the root, which runs once",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, records, queue, statusOf } = await opened(apps);
        vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(answerLost("append"));
        const withdrawn = vi.spyOn(queue, "withdrawQueuedByExecutionId");

        const root = await ingress.enqueue(SearchStart, INPUT as never);

        expect(root).toMatchObject({ status: "queued", deduplicated: false });
        expect(withdrawn).not.toHaveBeenCalled();
        await worker.ready();
        await clock.advance(seconds(31));
        await poll(() => statusOf(root.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "R4: a worker stalled after its claim, the row put back, the call refused: thawed, the worker ends the refused root and runs no step",
      async ({ apps }) => {
        const { ingress, worker, records, queue, statusOf, rowOf } = await opened(apps);
        const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
        const append = Reflect.get(prototype, "appendIfRunAbsent");
        const stall = { isReached: false, thaw: (): void => undefined };
        const gate = new Promise<void>((resolve) => {
          stall.thaw = resolve;
        });
        vi.spyOn(prototype, "appendIfRunAbsent").mockImplementation(async function (
          this: ExecutionRecordRepository,
          ...args
        ) {
          stall.isReached = true;
          await gate;
          return append.apply(this, args);
        });
        const enqueue = queue.enqueue.bind(queue);
        const refused = { executionId: "" };
        vi.spyOn(queue, "enqueue")
          .mockImplementationOnce(async (row) => {
            refused.executionId = row.executionId;
            await enqueue(row);
            await worker.ready();
            await poll(() => stall.isReached).toBe(true);
            // what another worker's sweep does with a claim older than the lease
            const claimedAt = (await rowOf(row.executionId))?.claimedAt ?? new Date(0);
            expect(await queue.requeueIfClaimed("default", row.executionId, claimedAt)).toBe(true);
            throw answerLost("enqueue");
          })
          .mockImplementationOnce(() => {
            // the look for the row fails as well: the call is refused though the root is there
            vi.spyOn(queue, "findByTenantIdAndExecutionId").mockRejectedValueOnce(new Error(BLINK));
            return Promise.reject(answerLost("enqueue"));
          });

        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        stall.thaw();

        await poll(() => statusOf(refused.executionId)).toBe("cancelled");
        expect(seen.actions).toHaveLength(0);
      },
    );

    for (const [what, options] of [
      ["no business key", {}],
      ["a business key", KEYED],
    ] as const)
      test()(
        `#1689: a save asked again after its root ran and was collected queues nothing: told that the root was accepted and has ended (${what})`,
        async ({ apps }) => {
          const { ingress, queue, rowOf } = await opened(apps);
          const dropped = vi.spyOn(ingress.resolve(FileRepository), "deleteByOwner");
          const leases = ingress.resolve(ExecutionLeaseRepository);
          const accepted = { executionId: "" };
          vi.spyOn(queue, "enqueue").mockImplementationOnce(async ({ executionId }) => {
            accepted.executionId = executionId;
            // the row landed, a worker ran it, and the horizon passed: neither its row nor its lease is kept
            const lease = await leases.acquire("default", executionId, seconds(30));
            if (lease === undefined) throw new Error("the lease is free");
            await leases.release(lease);
            expect(await collectedTreesOf(ingress)).toEqual([executionId]);
            throw answerLost("enqueue");
          });

          const refusal: unknown = await ingress
            .enqueue(SearchStart, INPUT as never, options)
            .catch((error: unknown) => error);

          expect(refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
          expect(refusal).toMatchObject({
            details: { wasAccepted: true, executionId: accepted.executionId },
          });
          expect(await rowOf(accepted.executionId)).toBeUndefined();
          // they are the files of an execution that ran
          expect(dropped).not.toHaveBeenCalled();
        },
      );

    test()(
      "R7: a queued record whose row a dead instance had withdrawn is ended by the owner's erasure, which completes",
      async ({ apps }) => {
        const { ingress, api, queue, statusOf } = await opened(apps);
        const root = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-gone" });
        // an instance that died between the withdrawal of the row and the end of its record
        expect(await queue.withdrawQueuedByExecutionId("default", root.executionId)).toBe(true);
        expect(await statusOf(root.executionId)).toBe("queued");

        const report = await erasedOn(api, { ownerId: "owner-gone" }, { undoDrainTimeout: ms(0) });

        expect(report.status).toBe("completed");
        expect(await statusOf(root.executionId)).toBeUndefined();
      },
    );
  });
