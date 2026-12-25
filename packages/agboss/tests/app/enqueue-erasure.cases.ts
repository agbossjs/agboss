import { expect, vi, type TestAPI } from "vitest";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { ms, seconds } from "../../src/units/index.js";
import { collectedTreesOf } from "./support/collected-trees.js";
import { Searcher, SearchStart, seen, ShortlistDto } from "./fixtures/run-input.workflow.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { erasedOn, erasedWhileAtWork } from "../helpers/erased.js";

/**
 * #1614 AC4: `app.eraseData` and the durable root queue. Phase 1 withdraws the queued roots of the scope — by tenant, owner or
 * thread — and ends their records cancelled, so it never waits on a root that has not begun; a root a worker claimed is
 * cancelled by the mark and ends; nothing a root of an erased scope does after the erasure is kept. In-memory stores and SQLite.
 */

type Fixtures = Pick<WorkflowFixtures, "apps" | "clock">;

export const ERASURE_INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Worker },
] as const;

const INPUT = { text: "find", limit: 3 };

const instancesOf = ({ apps }: Pick<Fixtures, "apps">) => {
  const [ingress, api, worker] = apps;
  if (ingress === undefined || api === undefined || worker === undefined)
    throw new Error("the cases run three instances");
  return { ingress, api, worker };
};

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 8000, interval: 25 });

/** The scopes of an erasure, each as the selection and whether a root of an owner is in it. */
const SCOPES = [
  { name: "tenant", selection: () => ({ tenantId: "default" }) },
  { name: "owner", selection: () => ({ ownerId: "owner-gone" }) },
  { name: "thread", selection: (thread: string) => ({ threadId: thread }) },
] as const;

/** The next thread written waits for `gate` first. */
function frozenThread(prototype: ExecutionRecordRepository, gate: () => Promise<void>): void {
  const original = Reflect.get(prototype, "createThread");
  vi.spyOn(prototype, "createThread").mockImplementationOnce(async function (
    this: ExecutionRecordRepository,
    ...args
  ) {
    await gate();
    return original.apply(this, args);
  });
}

/** The next queued record written waits for `gate` first. */
function frozenRecord(prototype: ExecutionRecordRepository, gate: () => Promise<void>): void {
  const original = Reflect.get(prototype, "appendIfRunAbsent");
  vi.spyOn(prototype, "appendIfRunAbsent").mockImplementationOnce(async function (
    this: ExecutionRecordRepository,
    ...args
  ) {
    await gate();
    return original.apply(this, args);
  });
}

/** A scope's root as it waits: in the queue, or parked by `app.pause` (#1890). */
const WAITING = SCOPES.flatMap((scope) => [
  { scope, isPaused: false, roots: "queued roots" },
  { scope, isPaused: true, roots: "paused queued roots" },
]);

export function enqueueErasureCases(makeTest: () => TestAPI<WorkflowFixtures>): void {
  for (const { scope, isPaused, roots } of WAITING)
    makeTest()(
      `AC4: eraseData by ${scope.name}: its ${roots} are withdrawn and their records cancelled in phase 1, with no worker and no wait; the others stay`,
      async ({ apps }) => {
        const { ingress, api } = instancesOf({ apps });
        await Promise.all([ingress.ready(), api.ready()]);
        const gone = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-gone" });
        const other =
          scope.name === "tenant"
            ? undefined
            : await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-stays" });
        if (isPaused)
          expect(await ingress.pause(gone.threadId, { ownerId: "owner-gone" })).toEqual({
            state: "paused",
          });
        const records = api.resolve(ExecutionRecordRepository);
        const ended = vi.spyOn(records, "completeIfStatus");

        const report = await erasedOn(api, scope.selection(gone.threadId));

        expect(report.status).toBe("completed");
        expect(report.unfinishedUndo).toEqual([]);
        // phase 1 moved the queued record to cancelled by compare-and-set, before the record store was erased
        expect(
          ended.mock.calls.filter(
            ([, from, outcome]) => (from as string) === "queued" && outcome.status === "cancelled",
          ),
        ).toHaveLength(1);
        const queue = api.resolve(RootExecutionQueueRepository);
        expect(
          await queue.findByTenantIdAndExecutionId("default", gone.executionId),
        ).toBeUndefined();
        if (other !== undefined) {
          expect(
            await queue.findByTenantIdAndExecutionId("default", other.executionId),
          ).toMatchObject({
            status: "queued",
          });
          expect((await records.findByTenantIdAndRunId("default", other.executionId))?.status).toBe(
            "queued",
          );
        }
        expect(seen.actions).toHaveLength(0);
      },
    );

  makeTest()(
    "AC4: a queued root with a business key is tombstoned by eraseData: a cancelled row, no payload, never claimed",
    async ({ apps }) => {
      const { ingress, api, worker } = instancesOf({ apps });
      await Promise.all([ingress.ready(), api.ready()]);
      const root = await ingress.enqueue(SearchStart, INPUT as never, {
        ownerId: "owner-gone",
        idempotencyKey: "gdpr:key",
      });

      await erasedOn(api, { ownerId: "owner-gone" });

      const queue = api.resolve(RootExecutionQueueRepository);
      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toMatchObject({
        status: "cancelled",
        payload: null,
        erased: true,
      });
      expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
      await worker.ready();
      expect(seen.actions).toHaveLength(0);
    },
  );

  makeTest()(
    "AC4: a row claimed by a worker that died before it began: phase 1 marks it, the sweep puts it back, a worker ends it cancelled, the erasure completes",
    async ({ apps, clock }) => {
      const { ingress, api, worker } = instancesOf({ apps });
      await Promise.all([ingress.ready(), api.ready()]);
      const root = await ingress.enqueue(SearchStart, INPUT as never, { ownerId: "owner-gone" });
      const queue = api.resolve(RootExecutionQueueRepository);
      expect(await queue.claimNextQueued()).toMatchObject({ executionId: root.executionId });
      await worker.ready();

      const progress = { isDone: false };
      const erasing = api
        .eraseData({ ownerId: "owner-gone" }, { undoDrainTimeout: seconds(300) })
        .finally(() => {
          progress.isDone = true;
        });
      for (let turn = 0; turn < 40 && !progress.isDone; turn += 1) {
        await clock.advance(seconds(5));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const report = await erasing;

      expect(report.status).toBe("completed");
      expect(seen.actions).toHaveLength(0);
      expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
    },
  );

  makeTest()(
    "AC4: a worker frozen right after its claim when the erasure completes: it writes nothing of the erased root, and the row is not left running",
    async ({ apps }) => {
      const { ingress, api, worker } = instancesOf({ apps });
      await Promise.all([ingress.ready(), api.ready()]);
      const root = await ingress.enqueue(SearchStart, INPUT as never, {
        ownerId: "owner-gone",
        idempotencyKey: "gdpr:frozen",
      });
      const records = ingress.resolve(ExecutionRecordRepository);
      const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
      const original = Reflect.get(prototype, "appendIfRunAbsent");
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let frozen = false;
      vi.spyOn(prototype, "appendIfRunAbsent").mockImplementation(async function (
        this: ExecutionRecordRepository,
        ...args
      ) {
        frozen = true;
        await gate;
        return original.apply(this, args);
      });
      await worker.ready();
      await poll(() => frozen).toBe(true);

      const report = await erasedOn(
        api,
        { ownerId: "owner-gone" },
        { undoDrainTimeout: ms(0), abandonUndo: true },
      );
      expect(report.status).toBe("completed");
      release();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(seen.actions).toHaveLength(0);
      const queue = api.resolve(RootExecutionQueueRepository);
      expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
      expect(await queue.findByTenantIdAndExecutionId("default", root.executionId)).toMatchObject({
        erased: true,
        payload: null,
      });
      // the erased tree's record is not written again by the thawed worker
      expect(await records.findByTenantIdAndRunId("default", root.executionId)).toBeUndefined();
    },
  );
  for (const [when, freeze] of [
    ["before the queue's commit", frozenThread],
    ["after the queue's commit", frozenRecord],
  ] as const)
    makeTest()(
      `I-3: an ingress frozen ${when} while the owner's erasure completes: it brings back no thread, record or build stamp, and its enqueue is refused as erased`,
      async ({ apps, clock }) => {
        const { ingress, api, worker } = instancesOf({ apps });
        await Promise.all([ingress.ready(), api.ready()]);
        const records = ingress.resolve(ExecutionRecordRepository);
        const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let frozen = false;
        // the ingress's write waits at the gate: the erasure's own writes pass
        freeze(prototype, () => {
          frozen = true;
          return gate;
        });
        const enqueued = ingress
          .enqueue(SearchStart, INPUT as never, { ownerId: "owner-gone", threadId: "t-late" })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        await poll(() => frozen).toBe(true);

        const erasure = await erasedWhileAtWork(api, { ownerId: "owner-gone" });
        release();

        const refusal = await enqueued;
        expect((await erasure.completed()).status).toBe("completed");
        expect(refusal).toBeInstanceOf(ExecutionError.Erased);
        expect(
          await records.threadOwner("job-search-workflow", "default", "t-late"),
        ).toBeUndefined();
        expect(await records.lastTurns("default", "t-late", 10)).toEqual([]);
        const executionId = (refusal as ExecutionError.Erased).rootExecutionId;
        expect(executionId).toEqual(expect.any(String));
        expect(await records.builds.executionBuild("default", String(executionId))).toBeUndefined();
        // a worker that looks finds nothing to run of the erased root
        await worker.ready();
        await clock.advance(seconds(31));
        await clock.advance(seconds(31));
        expect(seen.actions).toHaveLength(0);
      },
    );

  makeTest()(
    "I-3: a worker frozen right after its claim, before the thread, when the erasure completes: it brings back neither the thread nor the record",
    async ({ apps }) => {
      const { ingress, api, worker } = instancesOf({ apps });
      await Promise.all([ingress.ready(), api.ready()]);
      const root = await ingress.enqueue(SearchStart, INPUT as never, {
        ownerId: "owner-gone",
        threadId: "t-worker",
      });
      const records = ingress.resolve(ExecutionRecordRepository);
      const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
      const original = Reflect.get(prototype, "createThread");
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let frozen = false;
      vi.spyOn(prototype, "createThread").mockImplementationOnce(async function (
        this: ExecutionRecordRepository,
        ...args
      ) {
        frozen = true;
        await gate;
        return original.apply(this, args);
      });
      await worker.ready();
      await poll(() => frozen).toBe(true);

      const report = await erasedOn(
        api,
        { ownerId: "owner-gone" },
        { undoDrainTimeout: ms(0), abandonUndo: true },
      );
      expect(report.status).toBe("completed");
      release();

      const queue = api.resolve(RootExecutionQueueRepository);
      await poll(async () => (await queue.countByStatus()).running).toBe(0);
      expect(seen.actions).toHaveLength(0);
      expect(await records.findByTenantIdAndRunId("default", root.executionId)).toBeUndefined();
      expect(
        await records.threadOwner("job-search-workflow", "default", "t-worker"),
      ).toBeUndefined();
    },
  );

  for (const [what, freeze, options] of [
    ["its record", frozenRecord, {}],
    ["the thread of a business key", frozenThread, { idempotencyKey: "order:late" }],
  ] as const)
    makeTest()(
      `#1689: an enqueue that stood still before ${what} until its root ran and was collected: told that the root was accepted and has ended, not that it was erased`,
      async ({ apps, mockModel }) => {
        mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
        const { ingress, api, worker } = instancesOf({ apps });
        // the worker is not started yet
        await ingress.ready();
        await api.ready();
        const records = ingress.resolve(ExecutionRecordRepository);
        const prototype = Object.getPrototypeOf(records) as ExecutionRecordRepository;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let isFrozen = false;
        freeze(prototype, () => {
          isFrozen = true;
          return gate;
        });
        const enqueued = ingress
          .enqueue(SearchStart, INPUT as never, { ...options, threadId: "t-frozen" })
          .catch((error: unknown) => error);
        await poll(() => isFrozen).toBe(true);
        // the worker runs beside the call that stands still: it writes the thread and the record itself
        await worker.ready();
        await poll(() => seen.actions.length).toBe(1);
        await poll(async () => (await collectedTreesOf(worker)).length).toBe(1);
        release();

        const refusal: unknown = await enqueued;
        expect(refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
        expect((refusal as Error).message).toContain("was accepted and its execution has ended");
        expect((refusal as Error).message).toContain("could be a second execution");
        expect(refusal).toMatchObject({ details: { wasAccepted: true, threadId: "t-frozen" } });
        expect(seen.actions).toHaveLength(1);
      },
    );
}
