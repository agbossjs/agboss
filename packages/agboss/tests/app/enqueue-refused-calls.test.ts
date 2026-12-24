/**
 * #1609, PR review r3 S2, S3, S4, S7: what a refused, a resent and a cancelled `app.enqueue` leave behind. A root that is there is
 * answered, never refused; a cancel answered as done holds against a resend; a queued root with no thread yet can be cancelled by
 * its owner; a call refused because its thread is another owner's gives its business key back. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../src/testing/index.js";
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
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "refused-calls-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "refused-calls-idempotency-key");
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
const lost = () =>
  new StoreError.OutcomeUnknown({
    store: "TestStore",
    operation: "enqueue",
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The ingress and the API instance ready, the worker not started yet; the ingress's stores. */
/** Runs `then` once this instance's next call that withdraws a row has withdrawn it. */
function afterWithdrawal(app: WorkflowFixtures["apps"][number], then: () => void): void {
  const queue = app.resolve(RootExecutionQueueRepository);
  const withdraw = queue.withdrawQueuedByExecutionId.bind(queue);
  vi.spyOn(queue, "withdrawQueuedByExecutionId").mockImplementationOnce(async (...args) => {
    const isWithdrawn = await withdraw(...args);
    expect(isWithdrawn).toBe(true);
    then();
    return isWithdrawn;
  });
}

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

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: what a refused, a resent and a cancelled enqueue leave (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ERASURE_INSTANCES,
      });

    test()(
      "S2: a save that commits and loses both answers while a worker runs the root to its end: the call is answered that root",
      async ({ apps, clock, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, worker, queue, statusOf } = await opened(apps);
        const enqueue = queue.enqueue.bind(queue);
        const first = { id: "" };
        vi.spyOn(queue, "enqueue")
          .mockImplementationOnce(async (row) => {
            first.id = row.executionId;
            await enqueue(row);
            throw lost();
          })
          .mockImplementationOnce(async () => {
            await worker.ready();
            await clock.advance(seconds(31));
            await poll(() => statusOf(first.id)).toBe("answered");
            throw lost();
          });

        const root = await ingress.enqueue(SearchStart, INPUT as never);

        expect(root).toMatchObject({ executionId: first.id, deduplicated: false });
        const tree = { tenantId: "default", rootExecutionId: first.id };
        expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(false);
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "S2: a save that stays unknown and whose row is not there, or cannot be read, is refused and marked; one of an erased tree is refused as erased",
      async ({ apps }) => {
        const { ingress, queue } = await opened(apps);
        const marked = vi.spyOn(ingress.resolve(ExecutionLeaseRepository), "requestCancel");
        const save = vi.spyOn(queue, "enqueue");
        save.mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost());
        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        expect(marked).toHaveBeenCalledTimes(1);

        const read = vi.spyOn(queue, "findByTenantIdAndExecutionId");
        read.mockRejectedValueOnce(new Error(BLINK));
        save.mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost());
        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          StoreError.OutcomeUnknown,
        );
        expect(marked).toHaveBeenCalledTimes(2);

        save.mockImplementationOnce((row) => {
          read.mockResolvedValueOnce({ ...row, payload: null, erased: true });
          return Promise.reject(lost());
        });
        save.mockRejectedValueOnce(lost());
        await expect(ingress.enqueue(SearchStart, INPUT as never)).rejects.toBeInstanceOf(
          ExecutionError.Erased,
        );
        expect(marked).toHaveBeenCalledTimes(2);
      },
    );

    test()(
      "S3: a cancel that withdrew the row holds against the resend that saves it anew: claimed before its record ends, the root is ended by the cancel's mark",
      async ({ apps, clock }) => {
        const { ingress, api, worker, queue, statusOf } = await opened(apps);
        const apiRecords = api.resolve(ExecutionRecordRepository);
        const hold = { isReached: false, thaw: (): void => undefined };
        const gate = new Promise<void>((resolve) => {
          hold.thaw = resolve;
        });
        const find = apiRecords.findByTenantIdAndRunId.bind(apiRecords);
        const enqueue = queue.enqueue.bind(queue);
        const cancelling: ReturnType<typeof api.cancel>[] = [];
        vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
          await enqueue(row);
          afterWithdrawal(api, () => {
            vi.spyOn(apiRecords, "findByTenantIdAndRunId").mockImplementationOnce(
              async (...args) => {
                const record = await find(...args);
                hold.isReached = true;
                await gate;
                return record;
              },
            );
          });
          // withdraws the row, and is held before it ends the record
          cancelling.push(api.cancel("t-named"));
          await poll(() => hold.isReached).toBe(true);
          throw lost();
        });
        // the worker is past its last look at the marks (the second: the first is before the record's move) and before the
        // root's first step
        const leases = ingress.resolve(ExecutionLeaseRepository);
        const marks = { isRead: false, go: (): void => undefined };
        const read = new Promise<void>((resolve) => {
          marks.go = resolve;
        });
        const prototype = Object.getPrototypeOf(leases) as ExecutionLeaseRepository;
        const marksOf = Reflect.get(prototype, "markedOf");
        const looks = vi.spyOn(prototype, "markedOf");
        looks.mockImplementationOnce(function (this: ExecutionLeaseRepository, ...args) {
          return marksOf.apply(this, args);
        });
        looks.mockImplementationOnce(async function (this: ExecutionLeaseRepository, ...args) {
          const found = await marksOf.apply(this, args);
          marks.isRead = true;
          await read;
          return found;
        });

        const root = await ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-named" });
        await worker.ready();
        await poll(() => statusOf(root.executionId)).toBe("running");
        hold.thaw();
        expect(await Promise.all(cancelling)).toEqual([{ cancelled: true }]);
        marks.go();

        await poll(async () => {
          await clock.advance(seconds(8));
          return statusOf(root.executionId);
        }).toBe("cancelled");
        expect(seen.actions).toEqual([]);
      },
    );

    test()(
      "S3: that root ended before the cancel could end it: the cancel says it did nothing",
      async ({ apps, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, api, worker, queue, statusOf } = await opened(apps);
        const apiRecords = api.resolve(ExecutionRecordRepository);
        const hold = { isReached: false, thaw: (): void => undefined };
        const gate = new Promise<void>((resolve) => {
          hold.thaw = resolve;
        });
        const find = apiRecords.findByTenantIdAndRunId.bind(apiRecords);
        const enqueue = queue.enqueue.bind(queue);
        const cancelling: ReturnType<typeof api.cancel>[] = [];
        vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
          await enqueue(row);
          afterWithdrawal(api, () => {
            vi.spyOn(apiRecords, "findByTenantIdAndRunId").mockImplementationOnce(
              async (...args) => {
                hold.isReached = true;
                await gate;
                return find(...args);
              },
            );
          });
          cancelling.push(api.cancel("t-named"));
          await poll(() => hold.isReached).toBe(true);
          throw lost();
        });
        const root = await ingress.enqueue(SearchStart, INPUT as never, { threadId: "t-named" });
        await worker.ready();
        await poll(() => statusOf(root.executionId)).toBe("answered");
        hold.thaw();

        expect(await Promise.all(cancelling)).toEqual([{ cancelled: false }]);
        expect(seen.actions).toHaveLength(1);
      },
    );

    test()(
      "S4: a keyed call refused on its thread leaves a root its owner can cancel or stop by the thread it named, and nobody else",
      async ({ apps, clock }) => {
        const { ingress, api, worker, records, statusOf, queue } = await opened(apps);
        const saved = vi.spyOn(queue, "enqueue");
        const refusedOn = async (threadId: string, idempotencyKey: string) => {
          vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error(BLINK));
          const options = { idempotencyKey, threadId, ownerId: "me" };
          await expect(ingress.enqueue(SearchStart, INPUT as never, options)).rejects.toThrow(
            BLINK,
          );
          return String(saved.mock.lastCall?.[0].executionId);
        };
        const first = await refusedOn("t-first", "k:1");
        const second = await refusedOn("t-second", "k:2");

        // the refusal of a thread nobody has: it does not tell that somebody else has a root there
        await expect(api.cancel("t-first", { ownerId: "other" })).rejects.toBeInstanceOf(
          ExecutionError.UnknownThread,
        );
        await expect(api.cancel("t-none", { ownerId: "me" })).rejects.toBeInstanceOf(
          ExecutionError.UnknownThread,
        );
        expect(await api.cancel("t-first", { ownerId: "me" })).toEqual({ cancelled: true });
        expect(await ingress.stop("t-second", { ownerId: "me" })).toMatchObject({
          state: "stopped",
        });

        await worker.ready();
        await clock.advance(seconds(31));
        await clock.advance(seconds(31));
        expect(await statusOf(first)).toBe("cancelled");
        expect(await statusOf(second)).toBe("stopped");
        expect(seen.actions).toEqual([]);
      },
    );

    for (const by of ["the call", "a worker, the call dead after its row"] as const)
      test()(
        `S7: a keyed root refused because its thread is another owner's gives the key back (by ${by}): the retry on another thread is a new root, run once`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const { ingress, worker, records, queue, statusOf, rowOf } = await opened(apps);
          const enqueue = queue.enqueue.bind(queue);
          const refused = { id: "" };
          vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
            refused.id = row.executionId;
            const other = { workflow: row.workflow, tenantId: "default", ownerId: "other" };
            await records.createThread({ ...other, threadId: "t-taken" });
            const outcome = await enqueue(row);
            if (by !== "the call") {
              await worker.ready();
              await poll(async () => (await rowOf(row.executionId))?.status).toBe("failed");
            }
            return outcome;
          });
          const call = { ...KEYED, ownerId: "me" };
          await expect(
            ingress.enqueue(SearchStart, INPUT as never, { ...call, threadId: "t-taken" }),
          ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);

          const again = await ingress.enqueue(SearchStart, INPUT as never, {
            ...call,
            threadId: "t-mine",
          });

          expect(again).toMatchObject({ deduplicated: false, threadId: "t-mine" });
          expect(again.executionId).not.toBe(refused.id);
          await worker.ready();
          await clock.advance(seconds(31));
          await poll(() => statusOf(again.executionId)).toBe("answered");
          await poll(async () => (await rowOf(refused.id))?.status).toMatch(/failed|cancelled/);
          expect(await statusOf(refused.id)).toBeUndefined();
          expect(seen.actions).toHaveLength(1);
          // the key is the new root's now
          await expect(
            ingress.enqueue(SearchStart, { text: "else", limit: 1 } as never, call),
          ).rejects.toBeInstanceOf(IdempotencyError.KeyConflict);
        },
      );

    test()(
      "S7: a refused root that cannot be marked cancelled keeps its key: a second root could run beside it",
      async ({ apps }) => {
        const { ingress, records, queue } = await opened(apps);
        const enqueue = queue.enqueue.bind(queue);
        vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
          const other = { workflow: row.workflow, tenantId: "default", ownerId: "other" };
          await records.createThread({ ...other, threadId: "t-taken" });
          return enqueue(row);
        });
        vi.spyOn(ingress.resolve(ExecutionLeaseRepository), "requestCancel").mockRejectedValueOnce(
          new Error(BLINK),
        );
        const call = { ...KEYED, ownerId: "me" };
        await expect(
          ingress.enqueue(SearchStart, INPUT as never, { ...call, threadId: "t-taken" }),
        ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
        await expect(
          ingress.enqueue(SearchStart, INPUT as never, { ...call, threadId: "t-mine" }),
        ).rejects.toBeInstanceOf(IdempotencyError.KeyConflict);
      },
    );
  });
