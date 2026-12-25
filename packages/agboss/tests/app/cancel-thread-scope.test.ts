/**
 * #1609, the scan of PR #1760 (S4): a cancel or a stop by a thread id reaches the caller's own queued roots of that thread and
 * nothing else — not another owner's, another workflow's or another tenant's with the same id, before the thread exists or after —
 * and never tells the caller that somebody else has a root there. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import {
  OtherSearchStart,
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  twoSearchesApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen, SearchStart } from "./fixtures/run-input.workflow.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { erasedOn } from "../helpers/erased.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "thread-scope-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "thread-scope-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const INPUT = { text: "find", limit: 3 };
const SHARED = "t-shared";
const OPERATOR = { actor: { id: "op-1" }, anyOwner: true } as const;
/** No worker: every root waits. */
const INSTANCES = [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Api }] as const;

interface Who {
  readonly ownerId?: string;
  readonly tenantId?: string;
  readonly start?: typeof SearchStart;
}

async function opened([ingress, api]: WorkflowFixtures["apps"]) {
  if (ingress === undefined || api === undefined) throw new Error("the cases run two instances");
  await ingress.ready();
  await api.ready();
  const records = ingress.resolve(ExecutionRecordRepository);
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const save = queue.enqueue.bind(queue);
  const saved = { id: "", keys: 0 };
  vi.spyOn(queue, "enqueue").mockImplementation((row) => {
    saved.id = row.executionId;
    return save(row);
  });
  /** A root whose call was refused between its row and its thread: queued, the thread not there. */
  const queuedWithoutThread = async ({
    start = SearchStart,
    tenantId = "default",
    ...who
  }: Who): Promise<string> => {
    vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));
    saved.keys += 1;
    const tenant = { tenantId };
    const options = { ...who, tenant, idempotencyKey: `k:${String(saved.keys)}`, threadId: SHARED };
    await expect(ingress.enqueue(start, INPUT as never, options)).rejects.toThrow("blinked");
    return saved.id;
  };
  const statusOf = async (executionId: string, tenantId = "default") =>
    (await queue.findByTenantIdAndExecutionId(tenantId, executionId))?.status;
  return { ingress, api, records, queue, queuedWithoutThread, statusOf };
}

const unknown = expect.objectContaining({ code: ExecutionError.UnknownThread.code }) as unknown;

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: a cancel reaches the caller's own queued roots (${storage})`, () => {
    const test = () =>
      testWith(twoSearchesApplication(storage), { storage: "listed", instances: INSTANCES });

    for (const by of ["ingress", "api"] as const)
      test()(
        `two owners' roots wait on one thread id, no thread yet: each cancels its own (by the ${by})`,
        async ({ apps }) => {
          const parts = await opened(apps);
          const mine = await parts.queuedWithoutThread({ ownerId: "me" });
          const theirs = await parts.queuedWithoutThread({ ownerId: "them" });

          expect(await parts[by].cancel(SHARED, { ownerId: "me" })).toEqual({
            cancelled: true,
            isUndoPending: false,
          });

          expect(await parts.statusOf(mine)).toBe("cancelled");
          expect(await parts.statusOf(theirs)).toBe("queued");
        },
      );

    test()("a stop leaves the other owner's root as a cancel does", async ({ apps }) => {
      const parts = await opened(apps);
      const mine = await parts.queuedWithoutThread({ ownerId: "me" });
      const theirs = await parts.queuedWithoutThread({ ownerId: "them" });

      expect(await parts.ingress.stop(SHARED, { ownerId: "me" })).toEqual({ state: "stopped" });

      expect(await parts.statusOf(mine)).toBe("cancelled");
      expect(await parts.statusOf(theirs)).toBe("queued");
    });

    test()(
      "a root of no owner is no owner's: a caller with an owner does not reach it, nor the other way round",
      async ({ apps }) => {
        const parts = await opened(apps);
        const open = await parts.queuedWithoutThread({});
        await expect(parts.api.cancel(SHARED, { ownerId: "me" })).rejects.toEqual(unknown);
        const mine = await parts.queuedWithoutThread({ ownerId: "me" });

        expect(await parts.api.cancel(SHARED)).toEqual({ cancelled: true, isUndoPending: false });

        expect(await parts.statusOf(open)).toBe("cancelled");
        expect(await parts.statusOf(mine)).toBe("queued");
      },
    );

    test()(
      "another owner's root alone: the caller is told what it is told of a thread nobody has",
      async ({ apps }) => {
        const parts = await opened(apps);
        const theirs = await parts.queuedWithoutThread({ ownerId: "them" });
        const refusal = (threadId: string) =>
          parts.api.cancel(threadId, { ownerId: "me" }).then(
            () => "cancelled",
            (error: unknown) => {
              const { code, message } = error as ExecutionError;
              return { code, message: message.replaceAll(threadId, "<thread>") };
            },
          );

        const answer = await refusal(SHARED);

        expect(answer).toMatchObject({ code: ExecutionError.UnknownThread.code });
        expect(answer).toEqual(await refusal("t-nobody"));
        expect(await parts.statusOf(theirs)).toBe("queued");
      },
    );

    for (const [name, mineOf, theirsOf] of [
      ["the first workflow's", SearchStart, OtherSearchStart],
      ["the second workflow's", OtherSearchStart, SearchStart],
    ] as const)
      test()(
        `two workflows' roots wait on one thread id: ${name} owner cancels its own`,
        async ({ apps }) => {
          const parts = await opened(apps);
          const theirs = await parts.queuedWithoutThread({ ownerId: "them", start: theirsOf });
          const mine = await parts.queuedWithoutThread({ ownerId: "me", start: mineOf });

          expect(await parts.api.cancel(SHARED, { ownerId: "me" })).toEqual({
            cancelled: true,
            isUndoPending: false,
          });

          expect(await parts.statusOf(mine)).toBe("cancelled");
          expect(await parts.statusOf(theirs)).toBe("queued");
        },
      );

    test()("two tenants' roots on one thread id: the other tenant's stays", async ({ apps }) => {
      const parts = await opened(apps);
      const mine = await parts.queuedWithoutThread({ ownerId: "me", tenantId: "acme" });
      const theirs = await parts.queuedWithoutThread({ ownerId: "me", tenantId: "other" });

      expect(await parts.api.cancel(SHARED, { ownerId: "me", tenantId: "acme" })).toEqual({
        cancelled: true,
        isUndoPending: false,
      });

      expect(await parts.statusOf(mine, "acme")).toBe("cancelled");
      expect(await parts.statusOf(theirs, "other")).toBe("queued");
    });

    test()(
      "an operator with anyOwner reaches every owner's root of the workflow, and no other workflow's",
      async ({ apps }) => {
        const parts = await opened(apps);
        const first = await parts.queuedWithoutThread({ ownerId: "me" });
        const second = await parts.queuedWithoutThread({ ownerId: "them" });
        const other = await parts.queuedWithoutThread({ ownerId: "me", start: OtherSearchStart });

        expect(await parts.api.cancel(SHARED, OPERATOR)).toEqual({
          cancelled: true,
          isUndoPending: false,
        });

        expect(await parts.statusOf(first)).toBe("cancelled");
        expect(await parts.statusOf(second)).toBe("cancelled");
        expect(await parts.statusOf(other)).toBe("queued");
      },
    );

    test()(
      "the thread is the caller's, another owner's root was saved on it meanwhile: the cancel leaves that row to its worker",
      async ({ apps }) => {
        const parts = await opened(apps);
        const theirs = await parts.queuedWithoutThread({ ownerId: "them" });
        const mine = await parts.ingress.enqueue(SearchStart, INPUT as never, {
          ownerId: "me",
          threadId: SHARED,
        });

        expect(await parts.api.cancel(SHARED, { ownerId: "me" })).toEqual({
          cancelled: true,
          isUndoPending: false,
        });

        expect(await parts.statusOf(mine.executionId)).toBeUndefined();
        expect(await parts.statusOf(theirs)).toBe("queued");
      },
    );

    for (const [name, taken] of [
      ["another owner", { workflow: "job-search-workflow", ownerId: "them" }],
      ["another workflow", { workflow: "other-search-workflow", ownerId: "them" }],
      ["another workflow for the same owner", { workflow: "other-search-workflow", ownerId: "me" }],
    ] as const)
      test()(
        `the thread is created by ${name} while the cancel looks: refused as unknown, nothing withdrawn`,
        async ({ apps }) => {
          const parts = await opened(apps);
          const mine = await parts.queuedWithoutThread({ ownerId: "me" });
          const own = parts.api.resolve(ExecutionRecordRepository);
          const create = own.createThread.bind(own);
          vi.spyOn(own, "createThread").mockImplementationOnce(async (thread) => {
            await create({ ...taken, tenantId: "default", threadId: SHARED });
            return create(thread);
          });

          await expect(parts.api.cancel(SHARED, { ownerId: "me" })).rejects.toEqual(unknown);

          expect(await parts.statusOf(mine)).toBe("queued");
        },
      );

    test()(
      "the thread is created by another owner while an operator's cancel looks: the operator's cancel holds",
      async ({ apps }) => {
        const parts = await opened(apps);
        const root = await parts.queuedWithoutThread({ ownerId: "me" });
        const own = parts.api.resolve(ExecutionRecordRepository);
        const create = own.createThread.bind(own);
        const theirs = { workflow: "job-search-workflow", ownerId: "them", tenantId: "default" };
        vi.spyOn(own, "createThread").mockImplementationOnce(async (thread) => {
          await create({ ...theirs, threadId: SHARED });
          return create(thread);
        });

        expect(await parts.api.cancel(SHARED, OPERATOR)).toEqual({
          cancelled: true,
          isUndoPending: false,
        });
        expect(await parts.statusOf(root)).toBe("cancelled");
      },
    );

    test()(
      "an erasure of one owner leaves another owner's root of the same thread id waiting",
      async ({ apps }) => {
        const parts = await opened(apps);
        const mine = await parts.queuedWithoutThread({ ownerId: "me" });
        const theirs = await parts.queuedWithoutThread({ ownerId: "them" });

        const report = await erasedOn(parts.api, { ownerId: "me" });

        expect(report.status).toBe("completed");
        expect(await parts.queue.findByTenantIdAndExecutionId("default", mine)).toMatchObject({
          erased: true,
        });
        const row = await parts.queue.findByTenantIdAndExecutionId("default", theirs);
        expect(row).toMatchObject({ status: "queued" });
        expect(row?.erased).not.toBe(true);
        expect(row?.payload).not.toBeNull();
      },
    );
  });
