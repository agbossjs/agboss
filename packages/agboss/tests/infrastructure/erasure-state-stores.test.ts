import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
/**
 * #1471 (ADR-0037) — the erasure state of the lease store, asked of the in-memory and the SQLite
 * stores through their public methods: the block of an unfinished request refuses a claim for its
 * keys (and no one else's), the claim records the tree's owner and thread, one unfinished request
 * per selector, a runner fenced by its epoch, the block released with the completion, the trees of
 * a scope, and `erased_at` set once with the pause reason cleared.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureScope,
} from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = () =>
  applicationContextOf({
    name: "erasure-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

interface Backend {
  readonly leases: ExecutionLeaseRepository;
  readonly clock: VirtualClock;
  readonly reasonOf: (root: string) => unknown;
}

function inMemory(): Backend {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    clock,
    leases: new InMemoryExecutionLeaseRepository(storeClockOf(clock), context(), database),
    reasonOf: (root) => database.treeFences.get(`default\u0000${root}`)?.externalPause?.reason,
  };
}

function sqlite(): Backend {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  return {
    clock,
    leases: new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), context()),
    reasonOf: (root) => {
      const stored = (
        connection.database
          .prepare(
            "SELECT external_pause_reason AS r FROM agboss_tree_fences WHERE root_execution_id = ?",
          )
          .get(root) as { r: unknown } | undefined
      )?.r;
      return typeof stored === "string" ? (JSON.parse(stored) as unknown) : undefined;
    },
  };
}

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("expected a value");
  return value;
};

const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "default",
  ownerId,
});
const thread = (threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId: "default",
  threadId,
});
const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "default" };

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("#1471: the erasure state of the %s lease store", (_name, make) => {
  it("a claim records its owner and thread, and a scope reaches exactly its trees", async () => {
    const { leases } = make();
    await leases.claimExecutionId({
      executionId: "a",
      tenantId: "default",
      ownerId: "u1",
      threadId: "t1",
    });
    await leases.claimExecutionId({
      executionId: "b",
      tenantId: "default",
      ownerId: "u1",
      threadId: "t2",
    });
    await leases.claimExecutionId({
      executionId: "c",
      tenantId: "default",
      ownerId: "u2",
      threadId: "t3",
    });
    await leases.claimExecutionId({
      executionId: "d",
      tenantId: "other",
      ownerId: "u1",
      threadId: "t1",
    });
    const ids = async (scope: ErasureScope) =>
      (await leases.treesOfScope(scope, { limit: 10 })).items.map((one) => one.rootExecutionId);
    expect(await ids(owner("u1"))).toStrictEqual(["a", "b"]);
    expect(await ids(thread("t3"))).toStrictEqual(["c"]);
    expect(await ids(tenant)).toStrictEqual(["a", "b", "c"]);
    expect(await ids(owner("nobody"))).toStrictEqual([]);
  });

  it("a child claim is under its root's owner and thread", async () => {
    const { leases } = make();
    await leases.claimExecutionId({
      executionId: "root",
      tenantId: "default",
      ownerId: "u1",
      threadId: "t1",
    });
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await expect(
      leases.claimExecutionId({
        executionId: "child",
        tenantId: "default",
        rootExecutionId: "root",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("pages of trees keep their order and name where the next begins", async () => {
    const { leases } = make();
    for (const id of ["a", "b", "c"])
      await leases.claimExecutionId({ executionId: id, tenantId: "default", ownerId: "u1" });
    const first = await leases.treesOfScope(owner("u1"), { limit: 2 });
    expect(first.items.map((one) => one.rootExecutionId)).toStrictEqual(["a", "b"]);
    const second = await leases.treesOfScope(owner("u1"), { limit: 2, after: first.next });
    expect(second.items.map((one) => one.rootExecutionId)).toStrictEqual(["c"]);
    expect(second.next).toBeUndefined();
  });

  it("an unfinished request blocks the claims of its keys, and no others'", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const claim = (
      executionId: string,
      ownerId?: string,
      threadId?: string,
      tenantId = "default",
    ) => leases.claimExecutionId({ executionId, tenantId, ownerId, threadId });
    await expect(claim("a", "u1")).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(await claim("b", "u2")).toBe(true);
    expect(await claim("c")).toBe(true);
    expect(await claim("d", "u1", undefined, "other")).toBe(true);
    // a refused start leaves nothing: the id is still free
    expect(
      await leases.claimExecutionId({ executionId: "a", tenantId: "default", ownerId: "u2" }),
    ).toBe(true);
  });

  it("a thread block refuses its thread and a tenant block everything of the tenant", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "t", selector: thread("t1"), options: "{}" });
    await expect(
      leases.claimExecutionId({ executionId: "a", tenantId: "default", threadId: "t1" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(
      await leases.claimExecutionId({ executionId: "b", tenantId: "default", threadId: "t2" }),
    ).toBe(true);
    await leases.openErasure({ jobId: "all", selector: tenant, options: "{}" });
    await expect(
      leases.claimExecutionId({ executionId: "c", tenantId: "default" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("an actor's request deletes nothing and blocks no start", async () => {
    const { leases } = make();
    await leases.openErasure({
      jobId: "a",
      selector: { kind: ErasureKind.Actor, tenantId: "default", lookupHash: "h" },
      options: "{}",
    });
    expect(
      await leases.claimExecutionId({ executionId: "x", tenantId: "default", ownerId: "h" }),
    ).toBe(true);
  });

  it("one unfinished request per selector: the second finds the first", async () => {
    const { leases } = make();
    const first = await leases.openErasure({ jobId: "j1", selector: owner("u1"), options: "{}" });
    const second = await leases.openErasure({ jobId: "j2", selector: owner("u1"), options: "{}" });
    expect(second.jobId).toBe(first.jobId);
    expect((await leases.unfinishedErasures(10)).map((job) => job.jobId)).toStrictEqual(["j1"]);
    expect(
      (await leases.openErasure({ jobId: "j3", selector: owner("u2"), options: "{}" })).jobId,
    ).toBe("j3");
  });

  it("a runner holds the job by its epoch: a taken-over runner's writes are refused", async () => {
    const { leases, clock } = make();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const first = await leases.claimErasure("j", seconds(30));
    expect(first?.epoch).toBe(1);
    expect(await leases.claimErasure("j", seconds(30))).toBeUndefined();
    expect(
      await leases.saveErasureState(
        must(first),
        { status: ErasureStatus.Erasing, state: '{"a":1}' },
        seconds(30),
      ),
    ).toBe(true);
    await clock.advance(seconds(31));
    const second = await leases.claimErasure("j", seconds(30));
    expect(second?.epoch).toBe(2);
    expect(
      await leases.saveErasureState(
        must(first),
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(false);
    expect(await leases.finishErasure(must(first), "{}")).toBe(false);
    expect((await leases.erasureJobOf("j"))?.state).toBe('{"a":1}');
    expect(await leases.finishErasure(must(second), '{"done":true}')).toBe(true);
    expect((await leases.erasureJobOf("j"))?.status).toBe(ErasureStatus.Completed);
    expect(await leases.finishErasure(must(second), "{}")).toBe(false);
  });

  it("an expired runner's lease still refuses its own save", async () => {
    const { leases, clock } = make();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const job = await leases.claimErasure("j", seconds(30));
    await clock.advance(seconds(30));
    expect(
      await leases.saveErasureState(
        must(job),
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(false);
  });

  it("completion releases the block in the same step, and the selector may be requested again", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const job = await leases.claimErasure("j", seconds(30));
    await leases.finishErasure(must(job), "{}");
    expect(
      await leases.claimExecutionId({ executionId: "a", tenantId: "default", ownerId: "u1" }),
    ).toBe(true);
    expect(
      (await leases.openErasure({ jobId: "j2", selector: owner("u1"), options: "{}" })).jobId,
    ).toBe("j2");
    expect(await leases.claimErasure("j", seconds(30))).toBeUndefined();
  });

  it("erased_at is set once, irreversible, and clears the free-text pause reason", async () => {
    const { leases, reasonOf } = make();
    const tree = { tenantId: "default", rootExecutionId: "r" };
    await leases.requestPause(tree, {
      mode: InterruptMode.AfterStep,
      reason: "call the patient 555",
    });
    expect(reasonOf("r")).toBe("call the patient 555");
    expect(await leases.markErased(tree)).toBe(true);
    expect(reasonOf("r")).toBeUndefined();
    expect(await leases.markErased(tree)).toBe(false);
    expect((await leases.treesOfScope(tenant, { limit: 5 })).items[0]?.isErased).toBe(true);
  });

  it("property: a claim is refused exactly when an unfinished scope covers its keys", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("u1", "u2", undefined),
        fc.constantFrom("t1", "t2", undefined),
        fc.constantFrom("tenant", "owner:u1", "thread:t2", "none"),
        async (ownerId, threadId, blockedBy) => {
          const { leases } = make();
          const scope =
            blockedBy === "tenant"
              ? tenant
              : blockedBy === "owner:u1"
                ? owner("u1")
                : blockedBy === "thread:t2"
                  ? thread("t2")
                  : undefined;
          if (scope !== undefined)
            await leases.openErasure({ jobId: "j", selector: scope, options: "{}" });
          const isRefused =
            blockedBy === "tenant" ||
            (blockedBy === "owner:u1" && ownerId === "u1") ||
            (blockedBy === "thread:t2" && threadId === "t2");
          const claimed = leases.claimExecutionId({
            executionId: "x",
            tenantId: "default",
            ownerId,
            threadId,
          });
          if (isRefused) await expect(claimed).rejects.toBeInstanceOf(ErasureInProgressError);
          else expect(await claimed).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });
});
