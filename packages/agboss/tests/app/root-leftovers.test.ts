/**
 * #1609: a `queued` record whose root left the queue and that nobody ended — whoever withdrew the row died before it. The root
 * workers' sweep ends it when two looks in a row found it so, and touches no record a live call may still end. In-memory
 * stores and SQLite end to end; the look itself on fakes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueuedLeftovers } from "../../src/app/remote/root-leftovers.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen, SearchStart, seen } from "./fixtures/run-input.workflow.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "leftovers-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "leftovers-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const REASON = "its root left the queue and the call that took it out did not end it";
const INPUT = { text: "find", limit: 3 };
const recordOf = (runId: string | null, workflow = "wf") => ({
  id: `turn-${String(runId)}`,
  runId,
  workflow,
  tenantId: "acme",
});

/** The look on fakes: the pages of `queued` records, and each root's row status. */
function rig(pages: ReturnType<typeof recordOf>[][], rows: Record<string, string> = {}) {
  const findByStatus = vi.fn(({ cursor }: { readonly cursor?: string }) => {
    const at = cursor === undefined ? 0 : Number(cursor);
    const next = at + 1 < pages.length ? { nextCursor: String(at + 1) } : {};
    return Promise.resolve({ items: pages[at] ?? [], ...next });
  });
  const completeIfStatus = vi.fn((..._call: unknown[]) => Promise.resolve(true));
  const find = vi.fn((_tenant: string, id: string) =>
    Promise.resolve(rows[id] === undefined ? undefined : { status: rows[id] }),
  );
  const warn = vi.fn();
  const leftovers = new QueuedLeftovers(
    {
      queue: { findByTenantIdAndExecutionId: find } as never,
      records: { findByStatus, completeIfStatus } as never,
      log: { info: vi.fn(), warn, error: vi.fn() },
    },
    (workflow) => workflow === "wf",
  );
  const ended = () => completeIfStatus.mock.calls.map(([id]) => id);
  return { leftovers, findByStatus, completeIfStatus, find, warn, ended, rows };
}

describe("#1609: the look at the records left queued", () => {
  it("one with no row, or a row that is over, is ended at the second look; an open row, another application's and a record of no run are left", async () => {
    const made = rig(
      [
        [
          recordOf("gone"),
          recordOf("withdrawn"),
          recordOf("failed"),
          recordOf("waits"),
          recordOf("claimed"),
          recordOf("foreign", "other"),
          recordOf(null),
        ],
      ],
      { withdrawn: "cancelled", failed: "failed", waits: "queued", claimed: "running" },
    );

    await made.leftovers.look();
    expect(made.ended()).toEqual([]);

    // a row that was still queued at look 1 is NOT ended on its first look as withdrawn
    const becameGone = rig([[recordOf("r-open")]], { "r-open": "queued" });
    await becameGone.leftovers.look();
    delete becameGone.rows["r-open"];
    await becameGone.leftovers.look();
    expect(becameGone.ended()).toEqual([]);
    await becameGone.leftovers.look();
    expect(becameGone.ended()).toEqual(["turn-r-open"]);
    await made.leftovers.look();

    expect(made.ended()).toEqual(["turn-gone", "turn-withdrawn", "turn-failed"]);
    const [first, , failed] = made.completeIfStatus.mock.calls;
    expect(first?.[2]).toMatchObject({
      status: "cancelled",
      stopReason: "the run was cancelled",
      route: [],
    });
    expect(first?.[3]).toStrictEqual({ reason: REASON });
    expect(failed?.[2]).toMatchObject({ status: "failed", stopReason: REASON });
    expect(failed?.[3]).toStrictEqual({ reason: REASON });
    expect(made.warn).toHaveBeenCalledTimes(3);
    expect(made.warn).toHaveBeenCalledWith("root-queue.leftover-ended", `root gone: ${REASON}`, {
      executionId: "gone",
      tenantId: "acme",
    });
    expect(made.find.mock.calls.map(([, id]) => id)).not.toContain("foreign");
  });

  it("one whose row is there again at the second look is left; one another call ended meanwhile is not told", async () => {
    const back = rig([[recordOf("r-1")]]);
    await back.leftovers.look();
    back.rows["r-1"] = "queued";
    await back.leftovers.look();
    expect(back.ended()).toEqual([]);

    const raced = rig([[recordOf("r-1")]]);
    raced.completeIfStatus.mockResolvedValue(false);
    await raced.leftovers.look();
    await raced.leftovers.look();
    expect(raced.ended()).toEqual(["turn-r-1"]);
    expect(raced.warn).not.toHaveBeenCalled();
  });

  it("each look reads one page of 100, after the last one's, and begins again past the end", async () => {
    const made = rig([[recordOf("r-1")], [recordOf("r-2")]]);

    for (let look = 0; look < 3; look += 1) await made.leftovers.look();

    expect(made.findByStatus.mock.calls.map(([query]) => query)).toStrictEqual([
      { status: "queued", limit: 100 },
      { status: "queued", limit: 100, cursor: "1" },
      { status: "queued", limit: 100 },
    ]);
    expect(made.ended()).toEqual(["turn-r-1", "turn-r-2"]);
  });

  it("a store that fails is told, and the next look goes on", async () => {
    const made = rig([[recordOf("r-1")]]);
    made.findByStatus.mockRejectedValueOnce(new Error("down"));

    await made.leftovers.look();
    expect(made.warn).toHaveBeenCalledWith(
      "root-queue.failed",
      "the queued records could not be looked at: Error: down",
      {},
    );
    await made.leftovers.look();
    await made.leftovers.look();
    expect(made.ended()).toEqual(["turn-r-1"]);
  });
});

for (const storage of ["memory", "sqlite"] as const)
  testWith(sealedJobSearchApplication(storage), {
    storage: "listed",
    instances: ROOT_WORKER_INSTANCES,
  })(
    `#1609: a canceller that died between the row and the record (${storage}): the record ends cancelled, a root that waits is untouched, no step runs`,
    async ({ apps, clock }) => {
      const [ingress, worker] = apps;
      if (ingress === undefined || worker === undefined) throw new Error("two instances");
      await ingress.ready();
      const records = ingress.resolve(ExecutionRecordRepository);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      const root = await ingress.enqueue(SearchStart, INPUT as never);
      expect(await queue.withdrawQueuedByExecutionId("default", root.executionId)).toBe(true);
      const record = () => records.findByTenantIdAndRunId("default", root.executionId);
      expect((await record())?.status).toBe("queued");

      await worker.ready();
      await expect
        .poll(
          async () => {
            await clock.advance(seconds(31));
            return (await record())?.status;
          },
          { timeout: 8000 },
        )
        .toBe("cancelled");
      expect(seen.actions).toEqual([]);
    },
  );
