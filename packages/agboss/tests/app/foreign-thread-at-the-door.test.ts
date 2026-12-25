/**
 * #1609: a thread id is a workflow's and an owner's. `app.enqueue`, `app.cancel` and `app.stop` with the id of a thread the caller
 * may not use are refused at the door with the error `app.execute` gives, nothing is queued, and the refusal does not say whose
 * thread it is. In-memory stores and SQLite, an application of two workflows.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  OtherSearchStart,
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  twoSearchesApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen, SearchStart, seen } from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "foreign-thread-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "foreign-thread-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const INPUT = { text: "find", limit: 3 };
const THREAD = "t-1";
const INSTANCES = [{ role: ExecutionRole.All }, { role: ExecutionRole.Worker }] as const;

/** The other workflow's thread, of `ownerId`, in the store. */
async function opened(apps: WorkflowFixtures["apps"], ownerId?: string) {
  const [app, worker] = apps;
  if (app === undefined || worker === undefined) throw new Error("two instances");
  await app.ready();
  const records = app.resolve(ExecutionRecordRepository);
  const queue = app.resolve(RootExecutionQueueRepository);
  await records.createThread({
    workflow: "other-search-workflow",
    tenantId: "default",
    threadId: THREAD,
    ownerId,
  });
  const saved: string[] = [];
  const save = queue.enqueue.bind(queue);
  vi.spyOn(queue, "enqueue").mockImplementation((row) => {
    saved.push(row.executionId);
    return save(row);
  });
  const refusalOf = async (call: Promise<unknown>) => {
    const error: unknown = await call.then(
      () => new Error("the call was not refused"),
      (refused: unknown) => refused,
    );
    if (!(error instanceof ExecutionError)) throw error;
    return { code: error.code, message: error.message };
  };
  return { app, worker, records, queue, saved, refusalOf };
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: a thread id of another workflow at the door (${storage})`, () => {
    const test = () =>
      testWith(twoSearchesApplication(storage), { storage: "listed", instances: INSTANCES });

    for (const [whose, ownerId] of [
      ["the caller's own", "me"],
      ["another owner's", "them"],
      ["nobody's", undefined],
    ] as const)
      test()(
        `enqueue on ${whose} thread of the other workflow is refused as execute refuses it, nothing queued, no owner named`,
        async ({ apps }) => {
          const { app, records, saved, refusalOf } = await opened(apps, ownerId);
          const on = { threadId: THREAD, ownerId: "me" };
          const byExecute = await refusalOf(app.execute(SearchStart, INPUT as never, on));

          const byEnqueue = await refusalOf(app.enqueue(SearchStart, INPUT as never, on));

          expect(byEnqueue).toEqual(byExecute);
          // SQLite compares the owner as it claims the execution's id, before the workflow is looked at
          const isOthers = storage === "sqlite" && ownerId === "them";
          expect(byEnqueue).toEqual(
            isOthers
              ? {
                  code: ExecutionError.ThreadOwnerMismatch.code,
                  message: `Thread "${THREAD}" belongs to another owner`,
                }
              : {
                  code: ExecutionError.UnknownThread.code,
                  message: `Unknown thread "${THREAD}" for "job-search-workflow"`,
                },
          );
          expect(saved).toEqual([]);
          expect(await records.lastTurns("default", THREAD, 10)).toEqual([]);
        },
      );

    test()(
      "with a business key: refused the same way, no step runs, the key is free for a thread of the caller's own",
      async ({ apps, clock }) => {
        const { app, worker, queue, saved, refusalOf } = await opened(apps, "me");
        const call = { ownerId: "me", idempotencyKey: "order-1" };

        const refused = app.enqueue(SearchStart, INPUT as never, { ...call, threadId: THREAD });
        expect((await refusalOf(refused)).code).toBe(ExecutionError.UnknownThread.code);
        // this instance is a worker too: it takes no root before the cancel of the second one
        const claims = vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
        const again = await app.enqueue(SearchStart, INPUT as never, { ...call, threadId: "mine" });

        expect(again).toMatchObject({ threadId: "mine", deduplicated: false });
        await app.cancel("mine", { ownerId: "me" });
        claims.mockRestore();
        await worker.ready();
        for (let look = 0; look < 2; look += 1) await clock.advance(seconds(31));
        const [first] = saved;
        await expect
          .poll(
            async () => (await queue.findByTenantIdAndExecutionId("default", first ?? ""))?.status,
          )
          .toBe("failed");
        expect(seen.actions).toEqual([]);
      },
    );

    test()(
      "a cancel and a stop go to the thread's own workflow; another owner is refused, and the thread's root stays queued",
      async ({ apps }) => {
        const { app, records, queue, refusalOf } = await opened(apps, "them");
        vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
        const theirs = { threadId: THREAD, ownerId: "them" };
        const root = await app.enqueue(OtherSearchStart, INPUT as never, theirs);

        for (const call of [
          () => app.cancel(THREAD, { ownerId: "me" }),
          () => app.stop(THREAD, { ownerId: "me" }),
        ]) {
          const refusal = await refusalOf(call());
          expect(refusal.code).toBe(ExecutionError.ThreadOwnerMismatch.code);
          expect(JSON.stringify(refusal)).not.toContain("them");
          expect(JSON.stringify(refusal)).not.toContain("other-search");
        }
        const row = () => queue.findByTenantIdAndExecutionId("default", root.executionId);
        expect((await row())?.status).toBe("queued");
        expect(await app.cancel(THREAD, { ownerId: "them" })).toEqual({
          cancelled: true,
          isUndoPending: false,
        });
        // its row went with the tree; the record is its end
        const record = await records.findByTenantIdAndRunId("default", root.executionId);
        expect(record?.status).toBe("cancelled");
      },
    );
  });
