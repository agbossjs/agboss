/**
 * #1609: an accepted root that a cancel takes out of the queue always leaves a visible end, or it is not taken out. The record
 * of the root could not be written when it was queued, and the cancel cannot write it either: the cancel fails, the root waits
 * as before, and the cancel asked again ends it. And a worker that cannot read whether its root was cancelled does not begin it.
 * In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionCancelOutcome, executionControlOf } from "../../src/app/execution-control.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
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

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "withdrawn-roots-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "withdrawn-roots-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const INPUT = { text: "find", limit: 3 };
const THREAD = { threadId: "t-1", ownerId: "me" };
const INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Worker },
] as const;

const refused = () => Promise.reject(new Error("the records are down"));
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

/** The ingress and the API instance ready, the worker not started; the stores each one asks. */
async function opened(apps: WorkflowFixtures["apps"]) {
  const [ingress, api, worker] = apps;
  if (ingress === undefined || api === undefined || worker === undefined)
    throw new Error("the cases run three instances");
  await ingress.ready();
  await api.ready();
  const queue = api.resolve(RootExecutionQueueRepository);
  const records = api.resolve(ExecutionRecordRepository);
  const statusOf = async (id: string) =>
    (await records.findByTenantIdAndRunId("default", id))?.status;
  const rowOf = async (id: string) =>
    (await queue.findByTenantIdAndExecutionId("default", id))?.status;
  return { ingress, api, worker, queue, records, statusOf, rowOf };
}

type Opened = Awaited<ReturnType<typeof opened>>;

/** A root accepted although its record could not be written. */
async function acceptedWithoutRecord({ ingress, statusOf }: Opened): Promise<string> {
  const own = ingress.resolve(ExecutionRecordRepository);
  vi.spyOn(own, "appendIfRunAbsent").mockImplementationOnce(refused);
  const { executionId } = await ingress.enqueue(SearchStart, INPUT as never, THREAD);
  expect(await statusOf(executionId)).toBeUndefined();
  return executionId;
}

const byThread = ({ api }: Opened) => api.cancel(THREAD.threadId, { ownerId: THREAD.ownerId });
const byId = ({ api }: Opened, rootExecutionId: string) =>
  executionControlOf(api)?.cancelExecution({ tenantId: "default", rootExecutionId, ...THREAD });

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: a withdrawn root leaves a trace (${storage})`, () => {
    const test = () =>
      testWith(sealedJobSearchApplication(storage), { storage: "listed", instances: INSTANCES });

    for (const [by, cancel] of [
      ["its thread", (at: Opened) => byThread(at)],
      ["its id", (at: Opened, id: string) => byId(at, id)],
    ] as const)
      test()(
        `both writes of its record fail: a cancel by ${by} rejects and the root waits on; asked again, it ends cancelled`,
        async ({ apps }) => {
          const at = await opened(apps);
          const id = await acceptedWithoutRecord(at);
          const failing = vi.spyOn(at.records, "appendIfRunAbsent").mockImplementation(refused);

          await expect(cancel(at, id)).rejects.toThrow("the records are down");
          expect(await at.rowOf(id)).toBe("queued");

          failing.mockRestore();
          await cancel(at, id);
          expect(await at.statusOf(id)).toBe("cancelled");
          expect(await at.rowOf(id)).toBeUndefined();
        },
      );

    test()(
      "a root queued after the cancel's look, both writes failing: it is not taken out without a record",
      async ({ apps }) => {
        const at = await opened(apps);
        const look = at.queue.findOpenByThread.bind(at.queue);
        let id = "";
        vi.spyOn(at.queue, "findOpenByThread").mockImplementationOnce(async (roots) => {
          const rows = await look(roots);
          id = await acceptedWithoutRecord(at);
          return rows;
        });
        await at.ingress.enqueue(SearchStart, INPUT as never, THREAD);
        const append = at.records.appendIfRunAbsent.bind(at.records);
        const failing = vi
          .spyOn(at.records, "appendIfRunAbsent")
          .mockImplementation((turn, ...rest) =>
            turn.runId === id ? refused() : append(turn, ...rest),
          );

        await expect(byThread(at)).rejects.toThrow("the records are down");
        expect(await at.rowOf(id)).toBe("queued");

        failing.mockRestore();
        expect(await byThread(at)).toEqual({ cancelled: true, isUndoPending: false });
        expect(await at.statusOf(id)).toBe("cancelled");
      },
    );

    test()(
      "the record's end fails after the withdrawal: the record is there, and the cancel asked again ends it",
      async ({ apps }) => {
        const at = await opened(apps);
        const id = await acceptedWithoutRecord(at);
        vi.spyOn(at.records, "completeIfStatus").mockImplementationOnce(refused);

        await expect(byId(at, id)).rejects.toThrow("the records are down");
        expect(await at.statusOf(id)).toBe("queued");

        expect(await byId(at, id)).toBe(ExecutionCancelOutcome.Ended);
        expect(await at.statusOf(id)).toBe("cancelled");
      },
    );

    for (const [end, isMarked] of [
      ["cancelled", true],
      ["answered", false],
    ] as const)
      test()(
        `a worker cannot read the root's cancel mark once: nothing begins, the row goes back, and the root ends ${end}`,
        async ({ apps, clock, mockModel }) => {
          mockModel(Searcher).thenReturnAlways(replyWith(ShortlistDto, { text: "roles" }));
          const at = await opened(apps);
          await at.worker.ready();
          const marks = at.api.resolve(ExecutionLeaseRepository);
          const leases = at.worker.resolve(ExecutionLeaseRepository);
          // the cancel lands on the claimed root, and the worker's read of it is refused
          vi.spyOn(leases, "markedOf").mockImplementationOnce(async (tree) => {
            if (isMarked) await marks.requestCancel(tree);
            return refused();
          });
          const queue = at.worker.resolve(RootExecutionQueueRepository);
          const requeue = queue.requeueIfClaimed.bind(queue);
          const seenThen: unknown[] = [];
          vi.spyOn(queue, "requeueIfClaimed").mockImplementationOnce(async (...row) => {
            seenThen.push(await at.statusOf(row[1]), ...seen.events);
            return requeue(...row);
          });

          const { executionId } = await at.ingress.enqueue(SearchStart, INPUT as never, THREAD);
          // the row goes back after a pause, and is claimed again
          await poll(async () => {
            await clock.advance(seconds(1));
            return seenThen;
          }).toEqual(["queued"]);
          await clock.advance(seconds(2));
          await poll(() => at.statusOf(executionId)).toBe(end);

          const calls = seen.events.filter((event) => event.startsWith("model-start"));
          expect(calls.length > 0).toBe(!isMarked);
        },
      );
  });
