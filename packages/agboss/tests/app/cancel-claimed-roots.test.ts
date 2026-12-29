/**
 * #1609: `app.cancel` and `app.stop` of a root a worker claimed. A root whose record was never written is reached by its row;
 * a claimer that stalled and moved the record while its row was withdrawn is asked to end the root; and a cancel that ended
 * nothing says so. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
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
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "claimed-roots-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "claimed-roots-idempotency-key");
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

const INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Worker },
  { role: ExecutionRole.Api },
] as const;

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

/** The ingress and the API instance ready, the worker not started; the ingress's stores. */
async function opened(apps: WorkflowFixtures["apps"]) {
  const [ingress, worker, api] = apps;
  if (ingress === undefined || worker === undefined || api === undefined)
    throw new Error("the cases run three instances");
  await ingress.ready();
  await api.ready();
  const records = ingress.resolve(ExecutionRecordRepository);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const statusOf = async (executionId: string) =>
    (await records.findByTenantIdAndRunId("default", executionId))?.status;
  return { ingress, api, worker, records, queue, statusOf };
}

type Opened = Awaited<ReturnType<typeof opened>>;

/** The next root the ingress queues is claimed by a worker that dies right after: in one turn, before any live worker is woken. */
function claimedAtOnce(queue: RootExecutionQueueRepository) {
  const enqueue = queue.enqueue.bind(queue);
  vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
    const [saved, claimed] = await Promise.all([enqueue(row), queue.claimNextQueued()]);
    expect(claimed).toMatchObject({ executionId: row.executionId });
    return saved;
  });
}

/** A root whose record write failed (its worker writes it), claimed by a worker that died right after. */
async function claimedWithoutRecord({ ingress, records, queue, statusOf }: Opened) {
  vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(new Error("the store blinked"));
  claimedAtOnce(queue);
  const root = await ingress.enqueue(SearchStart, INPUT as never);
  expect(await statusOf(root.executionId)).toBeUndefined();
  return root;
}

/** A gate a call waits at until it is opened. */
function gateOf() {
  const gate = { open: (): void => undefined, passed: Promise.resolve() };
  gate.passed = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  return gate;
}

/**
 * A worker stalled just before it moves the record of the root it claimed to `running`. The canceller's next withdrawal
 * finds the row put back by another worker's sweep, takes it, and only then the stalled worker's move lands; the
 * worker goes on once `goOn` is opened. The withdrawal answers when `isReached` says so.
 */
async function stalledClaim(
  { ingress, worker, records }: Opened,
  canceller: Opened["ingress"],
  reached: (executionId: string) => Promise<void>,
) {
  const queue = canceller.resolve(RootExecutionQueueRepository);
  const [stalled, move, goOn] = [gateOf(), gateOf(), gateOf()];
  const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
  const complete = Reflect.get(prototype, "completeIfStatus");
  vi.spyOn(prototype, "completeIfStatus").mockImplementation(async function (
    this: ExecutionRecordRepository,
    ...args
  ) {
    if (args[2].status !== "running") return complete.apply(this, args);
    stalled.open();
    await move.passed;
    const isMoved = await complete.apply(this, args);
    await goOn.passed;
    return isMoved;
  });
  const root = await ingress.enqueue(SearchStart, INPUT as never);
  await worker.ready();
  await stalled.passed;
  const looked = gateOf();
  const own = canceller.resolve(ExecutionRecordRepository);
  const open = own.findOpenRootsByThread.bind(own);
  vi.spyOn(own, "findOpenRootsByThread").mockImplementationOnce(async (...args) => {
    const roots = await open(...args);
    looked.open();
    return roots;
  });
  const look = queue.findOpenByThread.bind(queue);
  // the first look finds the row put back
  vi.spyOn(queue, "findOpenByThread").mockImplementationOnce(async (roots) =>
    (await look(roots)).map((row) => ({ ...row, status: ExecutionRecordStatus.Queued })),
  );
  const withdraw = queue.withdrawQueuedByExecutionId.bind(queue);
  vi.spyOn(queue, "withdrawQueuedByExecutionId").mockImplementationOnce(async (tenantId, id) => {
    const row = await queue.findByTenantIdAndExecutionId(tenantId, root.executionId);
    const claimedAt = row?.claimedAt ?? new Date(0);
    // both asked in one turn: the worker's own claimer, woken by the requeue, does not take the row in between
    const requeued = queue.requeueIfClaimed(tenantId, root.executionId, claimedAt);
    const isWithdrawn = await withdraw(tenantId, id);
    expect(await requeued).toBe(true);
    expect(isWithdrawn).toBe(true);
    // an instance that moves trees looks at the thread's running roots beside its queue: that look is over by now
    if (canceller !== ingress) await looked.passed;
    move.open();
    await reached(root.executionId);
    return isWithdrawn;
  });
  return { root, goOn };
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: a cancel of a claimed root (${storage})`, () => {
    // one application, and on SQLite one file, per case
    const test = () =>
      testWith(sealedJobSearchApplication(storage), { storage: "listed", instances: INSTANCES });

    test()(
      "gap 1: a claimed root with no record is asked to end: the cancel says so, and no step of it ever runs",
      async ({ apps, clock }) => {
        const parts = await opened(apps);
        const root = await claimedWithoutRecord(parts);

        expect(await parts.ingress.cancel(root.threadId)).toEqual({
          cancelled: true,
          isUndoPending: true,
        });

        await parts.worker.ready();
        for (let look = 0; look < 3; look += 1) await clock.advance(seconds(31));
        await poll(() => parts.statusOf(root.executionId)).toBe("cancelled");
        expect(seen.actions).toHaveLength(0);
      },
    );

    test()(
      "gap 1: a stop of a claimed root with no record is stopping, and the worker ends it stopped",
      async ({ apps, clock }) => {
        const parts = await opened(apps);
        const root = await claimedWithoutRecord(parts);

        expect(await parts.ingress.stop(root.threadId)).toEqual({ state: "stopping" });

        await parts.worker.ready();
        for (let look = 0; look < 3; look += 1) await clock.advance(seconds(31));
        await poll(() => parts.statusOf(root.executionId)).toBe("stopped");
        expect(seen.actions).toHaveLength(0);
      },
    );

    for (const failing of ["appendIfRunAbsent", "completeIfStatus"] as const)
      // no worker: the root waits
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: [INSTANCES[0]],
      })(
        `a cancel of a waiting root with no record that fails at ${failing} is asked again and ends it: the root never vanishes`,
        async ({ apps }) => {
          const [ingress] = apps;
          if (ingress === undefined) throw new Error("the case runs one instance");
          await ingress.ready();
          const records = ingress.resolve(ExecutionRecordRepository);
          const statusOf = async (executionId: string) =>
            (await records.findByTenantIdAndRunId("default", executionId))?.status;
          vi.spyOn(records, "appendIfRunAbsent").mockRejectedValueOnce(new Error("no record"));
          const root = await ingress.enqueue(SearchStart, INPUT as never);
          expect(await statusOf(root.executionId)).toBeUndefined();
          vi.spyOn(records, failing).mockRejectedValueOnce(new Error("the store blinked"));
          await expect(ingress.cancel(root.threadId)).rejects.toThrow("the store blinked");

          expect(await ingress.cancel(root.threadId)).toEqual({
            cancelled: true,
            isUndoPending: false,
          });

          expect(await statusOf(root.executionId)).toBe("cancelled");
          expect(await ingress.cancel(root.threadId)).toEqual({
            cancelled: false,
            isUndoPending: false,
          });
        },
      );

    for (const by of ["ingress", "api"] as const)
      test()(
        `gap 2: a stalled worker moves the record before the cancel that withdrew its row ends it: asked by the ${by}, the worker runs no step`,
        async ({ apps }) => {
          // no model is scripted: a root the cancel did not reach runs its action, and fails the case
          const parts = await opened(apps);
          const { root, goOn } = await stalledClaim(parts, parts[by], async (executionId) => {
            await poll(() => parts.statusOf(executionId)).toBe("running");
          });

          expect(await parts[by].cancel(root.threadId)).toEqual({
            cancelled: true,
            isUndoPending: true,
          });
          goOn.open();

          await poll(() => parts.statusOf(root.executionId)).not.toBe("running");
          expect(await parts.statusOf(root.executionId)).toBe("cancelled");
          expect(seen.actions).toHaveLength(0);
        },
      );

    test()(
      "gap 2: a stalled worker that ran the root to its end before the cancel ended its record: the cancel did nothing and says so",
      async ({ apps, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const parts = await opened(apps);
        const { root, goOn } = await stalledClaim(parts, parts.ingress, async (executionId) => {
          goOn.open();
          await poll(() => parts.statusOf(executionId)).toBe("answered");
        });

        expect(await parts.ingress.cancel(root.threadId)).toEqual({
          cancelled: false,
          isUndoPending: false,
        });

        expect(await parts.statusOf(root.executionId)).toBe("answered");
        expect(seen.actions).toHaveLength(1);
      },
    );
  });
