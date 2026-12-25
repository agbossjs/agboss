import { createHash } from "node:crypto";
import { expect, vi, type TestAPI } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { openedQueuedPayload } from "../../src/app/root-queue-payload.js";
import { withReservedExecutionId } from "../../src/app/tree-control.js";
import type { WorkflowFixtures } from "../../src/testing/index.js";
import type { Class } from "../../src/components/injection.js";
import type { FileDto } from "../../src/dto/standard/file.js";
import type { EnqueueOptions } from "../../src/app/enqueue-types.js";
import type { NewTurn } from "../../src/turns/index.js";
import { usd } from "../../src/units/index.js";
import { EnqueueFiles } from "./fixtures/enqueue.fixture.js";
import { erasedOn } from "../helpers/erased.js";

/**
 * #1614 AC2, AC4: `app.enqueue` on one set of stores — the queued root's row, thread and `queued` record, the business key's
 * deduplication, the order of its writes, a late ingress and a sealed payload. Run on the in-memory stores and on SQLite.
 */

/** What a variant of the application is: its start, and the key its sealed payloads open with (none: nothing sealed). */
export interface EnqueueVariant {
  readonly Start: Class;
  readonly sealKey?: string | undefined;
}

type Fixtures = Pick<WorkflowFixtures, "app" | "apps" | "clock">;

const bytesOf = (kilobytes: number, seed = "a"): Buffer =>
  Buffer.from(seed.repeat(kilobytes * 1024));

const fileOf = (bytes: Buffer): FileDto => ({
  mediaType: "text/plain",
  filename: "f.txt",
  inline: bytes.toString("base64"),
  sha256: createHash("sha256").update(bytes).digest("hex"),
  sizeBytes: bytes.byteLength,
});

/** A bundle input: a small file that stays inline, and the note. */
const bundleOf = (note: string, kilobytes = 1) => ({ document: fileOf(bytesOf(kilobytes)), note });

/** What a payload's seal is bound to, from the row that holds it. */
const siteOf = (
  executionId: string,
  row:
    { ownerId?: string | undefined; threadId: string; workflow: string; start: string } | undefined,
) => ({
  tenantId: "default",
  executionId,
  ownerId: row?.ownerId,
  threadId: row?.threadId ?? "",
  workflow: row?.workflow ?? "",
  start: row?.start ?? "",
});

type Enqueuer = Pick<Fixtures["app"], "enqueue">;

const enqueue = (
  app: Enqueuer,
  variant: EnqueueVariant,
  input: unknown,
  options?: EnqueueOptions,
) => app.enqueue(variant.Start, input as never, ...([options] as [never]));

/** The turn of a root as a worker that claimed it writes it: the same run, in another status. */
const turnOf = (
  row: { readonly executionId: string; readonly threadId: string; readonly workflow: string },
  status: NewTurn["status"],
): NewTurn => ({
  runId: row.executionId,
  threadId: row.threadId,
  tenantId: "default",
  workflow: row.workflow,
  task: "worker",
  replyWith: "",
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p",
  modelVersion: "m",
  replayOf: null,
  configVersion: "1.0.0",
  configHash: "h",
});

export function enqueueCases(test: TestAPI<WorkflowFixtures>, variant: EnqueueVariant): void {
  const stores = async (app: Fixtures["app"]) => {
    await app.ready();
    return {
      queue: app.resolve(RootExecutionQueueRepository),
      records: app.resolve(ExecutionRecordRepository),
      leases: app.resolve(ExecutionLeaseRepository),
    };
  };

  test("AC2: app.enqueue answers at once: a queue row, the thread and a queued record, one status history row", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { queue, records } = await stores(app);

    const queued = await enqueue(app, variant, bundleOf("hello"), { ownerId: "owner-1" });

    expect(queued).toMatchObject({ status: "queued", deduplicated: false, tenantId: "default" });
    const row = await queue.findByTenantIdAndExecutionId("default", queued.executionId);
    expect(row).toMatchObject({
      status: "queued",
      threadId: queued.threadId,
      ownerId: "owner-1",
      workflow: queued.workflow,
      start: queued.start,
    });
    expect(row?.queuedAt).toEqual(queued.queuedAt);
    const record = await records.findByTenantIdAndRunId("default", queued.executionId);
    expect(record).toMatchObject({ status: "queued", threadId: queued.threadId });
    expect(await records.threadOwner(queued.workflow, "default", queued.threadId)).toEqual({
      owner: "owner-1",
    });
    const history = await app.getStatusHistory(queued.threadId);
    expect(history.map((one) => [one.fromStatus, one.toStatus, one.trigger])).toEqual([
      [null, "queued", "enqueue"],
    ]);
    expect(await records.builds.executionBuild("default", queued.executionId)).toBeDefined();
  });

  test("AC2: a caller's thread id is the root's thread; an owner of another thread is refused with nothing queued", async ({
    app,
  }) => {
    const { queue } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("a"), {
      threadId: "thread-mine",
      ownerId: "owner-1",
    });

    await expect(
      enqueue(app, variant, bundleOf("b"), { threadId: "thread-mine", ownerId: "owner-2" }),
    ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);

    expect(first.threadId).toBe("thread-mine");
    expect((await queue.countByStatus()).queued).toBe(1);
  });

  test("AC2: two owners racing one named thread id: exactly one root is queued, the other is refused with nothing left", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { queue, records } = await stores(app);

    const settled = await Promise.allSettled([
      enqueue(app, variant, bundleOf("a"), { threadId: "thread-race", ownerId: "owner-1" }),
      enqueue(app, variant, bundleOf("b"), { threadId: "thread-race", ownerId: "owner-2" }),
    ]);

    const won = settled.filter((one) => one.status === "fulfilled");
    const lost = settled.filter((one) => one.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    expect((await queue.countByStatus()).queued).toBe(1);
    const winner = won[0] as PromiseFulfilledResult<{ readonly executionId: string }>;
    expect(await records.lastTurns("default", "thread-race", 10)).toHaveLength(1);
    expect(
      (await queue.findByTenantIdAndExecutionId("default", winner.value.executionId))?.status,
    ).toBe("queued");
  });

  test("AC2: a thread taken by another owner between the check and the thread's creation is refused and its row withdrawn", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const created = records.createThread.bind(records);
    // the other owner creates the thread in the window between this enqueue's check and its own create
    vi.spyOn(records, "createThread").mockImplementationOnce(async (thread) => {
      await created({ ...thread, ownerId: "owner-other" });
      return created(thread);
    });

    const refused = await enqueue(app, variant, bundleOf("late"), {
      threadId: "thread-window",
      ownerId: "owner-1",
    }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    expect((await queue.countByStatus()).queued).toBe(0);
    expect(await records.lastTurns("default", "thread-window", 10)).toHaveLength(0);
  });

  test("AC2: another owner replaying a business key gets KeyConflict and learns no id", async ({
    app,
  }) => {
    const { queue } = await stores(app);
    await enqueue(app, variant, bundleOf("same"), {
      idempotencyKey: "order:9",
      ownerId: "owner-1",
    });

    const replay = await enqueue(app, variant, bundleOf("same"), {
      idempotencyKey: "order:9",
      ownerId: "owner-2",
    }).catch((error: unknown) => error);

    expect(replay).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect((await queue.countByStatus()).queued).toBe(1);
  });

  test("AC2: the same owner replaying a business key on a different named thread gets KeyConflict", async ({
    app,
  }) => {
    const first = await enqueue(app, variant, bundleOf("same"), {
      idempotencyKey: "order:10",
      ownerId: "owner-1",
    });

    const replay = await enqueue(app, variant, bundleOf("same"), {
      idempotencyKey: "order:10",
      ownerId: "owner-1",
      threadId: "thread-other",
    }).catch((error: unknown) => error);
    const same = await enqueue(app, variant, bundleOf("same"), {
      idempotencyKey: "order:10",
      ownerId: "owner-1",
      threadId: first.threadId,
    });

    expect(replay).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect(same).toMatchObject({ deduplicated: true, executionId: first.executionId });
  });

  test("AC2: a payload's inline file over the cap is offloaded under the execution id", async ({
    app,
  }) => {
    EnqueueFiles.reset();

    const queued = await enqueue(app, variant, bundleOf("big", 70));

    expect(EnqueueFiles.saved).toEqual([queued.executionId]);
  });

  test("#1689: redelivered webhooks leave one fence row, the first root's: the ids claimed for the replayed and the refused ones are collected", async ({
    app,
  }) => {
    const call = { idempotencyKey: "webhook:7", ownerId: "owner-7" };
    const first = await enqueue(app, variant, bundleOf("same"), call);
    const leases = app.resolve(ExecutionLeaseRepository);
    for (let delivery = 2; delivery <= 5; delivery += 1)
      expect((await enqueue(app, variant, bundleOf("same"), call)).deduplicated).toBe(true);
    await expect(enqueue(app, variant, bundleOf("other"), call)).rejects.toBeInstanceOf(
      IdempotencyError.KeyConflict,
    );
    const located = async () =>
      (
        await leases.treesOfScope(
          { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-7" },
          { limit: 100 },
        )
      ).items.map(({ rootExecutionId }) => rootExecutionId);
    expect(await located()).toHaveLength(6);

    // the horizon went by: the stores hold nothing of any tree here, so only what counts as ended decides
    await leases.deleteCollectableFencesBefore?.(new Date(8.64e15), 100, (trees) =>
      Promise.resolve(trees.map(() => false)),
    );

    expect(await located()).toEqual([first.executionId]);
  });

  test("#1689: a webhook delivered again after its owner was erased leaves no fence row that names the owner, only the erased tree's", async ({
    app,
  }) => {
    const call = { idempotencyKey: "webhook:9", ownerId: "owner-9" };
    const first = await enqueue(app, variant, bundleOf("same"), call);
    const leases = app.resolve(ExecutionLeaseRepository);
    await erasedOn(app, { tenantId: "default", ownerId: "owner-9" });
    for (let delivery = 2; delivery <= 4; delivery += 1)
      await expect(enqueue(app, variant, bundleOf("same"), call)).rejects.toBeInstanceOf(
        ExecutionError.Erased,
      );

    await leases.deleteCollectableFencesBefore?.(new Date(8.64e15), 100, (trees) =>
      Promise.resolve(trees.map(() => false)),
    );

    const { items } = await leases.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-9" },
      { limit: 100 },
    );
    expect(items.map(({ rootExecutionId }) => rootExecutionId)).toEqual([first.executionId]);
  });

  test("#1689: the id a transport reserved for its task stays the task's when its enqueue is a replay: its fence row is not closed", async ({
    app,
  }) => {
    const call = { idempotencyKey: "webhook:8", ownerId: "owner-8" };
    const first = await enqueue(app, variant, bundleOf("same"), call);
    const reserved = withReservedExecutionId({ ...call }, "task-8");

    const again = await enqueue(app, variant, bundleOf("same"), reserved);

    expect(again.executionId).toBe(first.executionId);
    const leases = app.resolve(ExecutionLeaseRepository);
    const gone = await leases.deleteCollectableFencesBefore?.(new Date(8.64e15), 100, (trees) =>
      Promise.resolve(trees.map(() => false)),
    );
    expect(gone).toEqual([]);
  });

  test("AC2: an idempotencyKey replay answers the first root with deduplicated: true and queues nothing", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("same"), { idempotencyKey: "order:42" });

    const again = await enqueue(app, variant, bundleOf("same"), { idempotencyKey: "order:42" });

    expect(again).toMatchObject({
      deduplicated: true,
      executionId: first.executionId,
      threadId: first.threadId,
      status: "queued",
    });
    expect(first.deduplicated).toBe(false);
    expect((await queue.countByStatus()).queued).toBe(1);
    expect(await records.lastTurns("default", first.threadId, 10)).toHaveLength(1);
  });

  test("AC2: a replay deletes the blobs its attempt offloaded and keeps the first root's", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const first = await enqueue(app, variant, bundleOf("same", 70), { idempotencyKey: "big:1" });

    const again = await enqueue(app, variant, bundleOf("same", 70), { idempotencyKey: "big:1" });

    expect(again.executionId).toBe(first.executionId);
    const attempt = EnqueueFiles.saved.find((owner) => owner !== first.executionId);
    expect(attempt).toBeDefined();
    expect(EnqueueFiles.deleted).toEqual([attempt]);
  });

  test("AC4: app.cancel of a queued root with a business key leaves a cancelled row with no payload, and its record cancelled", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("keyed"), {
      idempotencyKey: "order:cancel",
    });

    expect(await app.cancel(first.threadId)).toEqual({ cancelled: true, isUndoPending: false });

    expect(await queue.findByTenantIdAndExecutionId("default", first.executionId)).toMatchObject({
      status: "cancelled",
      payload: null,
    });
    expect((await records.findByTenantIdAndRunId("default", first.executionId))?.status).toBe(
      "cancelled",
    );
    expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
  });

  test("AC2: a keyed replay of a cancelled root answers its own status, reopens no queued record and deletes the duplicate blobs", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { queue, records } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("same", 70), { idempotencyKey: "order:cx" });
    expect(first.status).toBe("queued");
    expect(await app.cancel(first.threadId)).toEqual({ cancelled: true, isUndoPending: false });

    const again = await enqueue(app, variant, bundleOf("same", 70), { idempotencyKey: "order:cx" });

    expect(again).toMatchObject({
      deduplicated: true,
      executionId: first.executionId,
      threadId: first.threadId,
      status: "cancelled",
    });
    expect((await records.findByTenantIdAndRunId("default", first.executionId))?.status).toBe(
      "cancelled",
    );
    expect(await records.lastTurns("default", first.threadId, 10)).toHaveLength(1);
    expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
    const attempt = EnqueueFiles.saved.find((owner) => owner !== first.executionId);
    expect(attempt).toBeDefined();
    expect(EnqueueFiles.deleted).toContain(attempt);
  });

  test("AC2: the same key with another input is IdempotencyError.KeyConflict, nothing queued, its blobs deleted", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { queue } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("one", 70), { idempotencyKey: "order:7" });

    const conflict = await enqueue(app, variant, bundleOf("two", 70), {
      idempotencyKey: "order:7",
    }).catch((error: unknown) => error);

    expect(conflict).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect((await queue.countByStatus()).queued).toBe(1);
    const attempt = EnqueueFiles.saved.find((owner) => owner !== first.executionId);
    expect(EnqueueFiles.deleted).toEqual([attempt]);
  });

  test("AC2: a business key is per tenant: another tenant's same key is another root", async ({
    app,
  }) => {
    const one = await enqueue(app, variant, bundleOf("x"), { idempotencyKey: "k" });
    const other = await enqueue(app, variant, bundleOf("x"), {
      idempotencyKey: "k",
      tenant: { tenantId: "tenant-2" },
    });

    expect(other.deduplicated).toBe(false);
    expect(other.executionId).not.toBe(one.executionId);
    expect(other.tenantId).toBe("tenant-2");
  });

  test("AC2: a bad business key is refused before anything is written", async ({ app }) => {
    const { queue } = await stores(app);

    await expect(
      enqueue(app, variant, bundleOf("x"), { idempotencyKey: "" }),
    ).rejects.toBeInstanceOf(IdempotencyError.InvalidKey);
    await expect(
      enqueue(app, variant, bundleOf("x"), { idempotencyKey: "k", idempotencyTtl: 1000 as never }),
    ).rejects.toThrow("idempotencyTtl");

    expect((await queue.countByStatus()).queued).toBe(0);
  });

  test("AC2: an invalid input is refused with no row and no record", async ({ app }) => {
    const { queue } = await stores(app);

    await expect(enqueue(app, variant, { note: "no document" })).rejects.toMatchObject({
      code: "validation.dto-invalid",
    });

    expect((await queue.countByStatus()).queued).toBe(0);
  });

  test("AC2: the file blobs exist before the queue row is written", async ({ app }) => {
    EnqueueFiles.reset();
    const { queue } = await stores(app);
    const original = queue.enqueue.bind(queue);
    const seenSaved: string[][] = [];
    const spy = vi.spyOn(queue, "enqueue").mockImplementation((row) => {
      seenSaved.push([...EnqueueFiles.saved]);
      return original(row);
    });

    const queued = await enqueue(app, variant, bundleOf("order", 70));

    spy.mockRestore();
    expect(seenSaved).toEqual([[queued.executionId]]);
  });

  test("AC2: the queue row is written before the thread and the queued record, and the workers are told last", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const order: string[] = [];
    const enqueueOriginal = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue").mockImplementation((row) => {
      order.push("queue");
      return enqueueOriginal(row);
    });
    const appendOriginal = records.appendIfRunAbsent.bind(records);
    vi.spyOn(records, "appendIfRunAbsent").mockImplementation((turn, context) => {
      order.push("record");
      return appendOriginal(turn, context);
    });
    // the in-memory queue has no push wake-up of its own: the hook is the one a PostgreSQL queue's `NOTIFY` is
    (queue as { notifyWorkAvailable?: () => Promise<void> }).notifyWorkAvailable = () => {
      order.push("notify");
      return Promise.resolve();
    };

    await enqueue(app, variant, bundleOf("order"));

    vi.restoreAllMocks();
    expect(order).toEqual(["queue", "record", "notify"]);
  });

  test("AC2: a late ingress after a worker moved the record to running does not regress it, nor add a second record", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const original = queue.enqueue.bind(queue);
    // the worker claims the row and writes its `running` record in the instant between the ingress's two writes
    vi.spyOn(queue, "enqueue").mockImplementation(async (row) => {
      const outcome = await original(row);
      await records.createThread({
        workflow: row.workflow,
        tenantId: row.tenantId,
        threadId: row.threadId,
      });
      await records.appendIfRunAbsent(turnOf(row, "running"));
      return outcome;
    });

    const queued = await enqueue(app, variant, bundleOf("racing"));

    vi.restoreAllMocks();
    const record = await records.findByTenantIdAndRunId("default", queued.executionId);
    expect(record?.status).toBe("running");
    expect(await records.lastTurns("default", queued.threadId, 10)).toHaveLength(1);
    const history = await app.getStatusHistory(queued.threadId);
    expect(history.map((one) => one.toStatus)).toEqual(["running"]);
  });

  test("AC2: a late ingress after a worker answered the root leaves it answered", async ({
    app,
  }) => {
    const { queue, records } = await stores(app);
    const original = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue").mockImplementation(async (row) => {
      const outcome = await original(row);
      await records.createThread({
        workflow: row.workflow,
        tenantId: row.tenantId,
        threadId: row.threadId,
      });
      const { turn } = await records.appendIfRunAbsent(turnOf(row, "running"));
      await records.complete(turn.id, {
        replyWith: "done",
        status: "answered",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
      });
      return outcome;
    });

    const queued = await enqueue(app, variant, bundleOf("racing"));

    vi.restoreAllMocks();
    expect((await records.findByTenantIdAndRunId("default", queued.executionId))?.status).toBe(
      "answered",
    );
    expect(await records.lastTurns("default", queued.threadId, 10)).toHaveLength(1);
  });

  test("AC4: a tenant, owner or thread under an erasure refuses an enqueue before anything is written", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { queue, leases } = await stores(app);
    await leases.openErasure({
      jobId: "job-owner",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "gone-owner" },
      options: "{}",
    });
    await leases.openErasure({
      jobId: "job-thread",
      selector: { kind: ErasureKind.Thread, tenantId: "default", threadId: "gone-thread" },
      options: "{}",
    });
    await leases.openErasure({
      jobId: "job-tenant",
      selector: { kind: ErasureKind.Tenant, tenantId: "tenant-gone" },
      options: "{}",
    });

    for (const options of [
      { ownerId: "gone-owner" },
      { threadId: "gone-thread" },
      { tenant: { tenantId: "tenant-gone" } },
    ])
      await expect(enqueue(app, variant, bundleOf("x", 70), options)).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );

    expect((await queue.countByStatus()).queued).toBe(0);
    expect(EnqueueFiles.saved).toEqual([]);
    // another owner's and another tenant's go through
    expect((await enqueue(app, variant, bundleOf("ok"), { ownerId: "someone" })).deduplicated).toBe(
      false,
    );
  });

  test("AC4: a key whose first root was erased is refused (erased), never replayed, and its blobs deleted", async ({
    app,
  }) => {
    EnqueueFiles.reset();
    const { leases } = await stores(app);
    const first = await enqueue(app, variant, bundleOf("one"), { idempotencyKey: "gdpr:1" });
    await leases.markErased({
      tenantId: "default",
      rootExecutionId: first.executionId,
      threadId: first.threadId,
      ownerId: undefined,
    });

    const refused = await enqueue(app, variant, bundleOf("one", 70), {
      idempotencyKey: "gdpr:1",
    }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ExecutionError.Erased);
    expect(EnqueueFiles.deleted).toHaveLength(1);
    expect(EnqueueFiles.deleted[0]).not.toBe(first.executionId);
  });

  test("AC2: the stored payload is the {input, contexts} envelope, sealed under piiSecret when there is one", async ({
    app,
  }) => {
    const { queue } = await stores(app);
    const queued = await enqueue(app, variant, bundleOf("top-secret-note"), {
      deadline: 60_000 as never,
      execution: undefined,
    });
    const row = await queue.findByTenantIdAndExecutionId("default", queued.executionId);
    const stored = row?.payload ?? "";
    const site = siteOf(queued.executionId, row);

    const keys = variant.sealKey === undefined ? undefined : { key: variant.sealKey };
    const opened = await openedQueuedPayload(keys, site, stored);

    if (variant.sealKey === undefined) expect(stored.startsWith("{")).toBe(true);
    else {
      expect(stored).not.toContain("top-secret-note");
      expect(stored.startsWith("{")).toBe(false);
    }
    expect(opened?.input).toMatchObject({ note: "top-secret-note" });
    expect(opened?.contexts).toMatchObject({
      tenant: { tenantId: "default" },
      deadline: { deadline: 60_000 },
    });
    // bound to its row: moved to another execution it does not open
    if (variant.sealKey !== undefined) {
      expect(
        await openedQueuedPayload(keys, { ...site, executionId: "another" }, stored),
      ).toBeUndefined();
      expect(
        await openedQueuedPayload(keys, { ...site, tenantId: "other" }, stored),
      ).toBeUndefined();
      expect(await openedQueuedPayload({ key: "wrong" }, site, stored)).toBeUndefined();
      expect(
        await openedQueuedPayload(keys, { ...site, threadId: "another" }, stored),
      ).toBeUndefined();
      expect(
        await openedQueuedPayload(keys, { ...site, ownerId: "another" }, stored),
      ).toBeUndefined();
    }
  });
}
