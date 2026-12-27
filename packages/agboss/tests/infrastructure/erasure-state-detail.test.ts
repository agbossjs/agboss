import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
/**
 * #1471 (ADR-0037) — more of the erasure state of the lease store, asked of the in-memory and the SQLite
 * stores through their public methods: the block of an unfinished request refuses a claim for its
 * keys (and no one else's), the claim records the tree's owner and thread, one unfinished request
 * per selector, a runner fenced by its epoch, the block released with the completion, the trees of
 * a scope, and `erased_at` set once with the pause reason cleared.
 */
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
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
import { CLUSTER_LEASE_EXPIRY } from "../../src/infrastructure/cluster-lease-types.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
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
  readonly database?: InMemoryDatabase;
  readonly reasonOf: (root: string) => unknown;
}

function inMemory(): Backend {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    clock,
    database,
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
])("#1471: the erasure state of the %s lease store, in detail", (_name, make) => {
  const claim = (
    leases: ExecutionLeaseRepository,
    executionId: string,
    keys: { ownerId?: string; threadId?: string; rootExecutionId?: string; tenantId?: string } = {},
  ) => leases.claimExecutionId({ tenantId: "default", executionId, ...keys });

  it("a claim keeps the keys a tree was first given and adds the one it lacked", async () => {
    const { leases } = make();
    await claim(leases, "r", { ownerId: "u1" });
    await claim(leases, "r", { ownerId: "u2", threadId: "t1" });
    await claim(leases, "r", { ownerId: "u3", threadId: "t9" });
    const [tree] = (await leases.treesOfScope(tenant, { limit: 5 })).items;
    expect(tree).toStrictEqual({
      tenantId: "default",
      rootExecutionId: "r",
      ownerId: "u1",
      threadId: "t1",
      isCancelRequested: false,
      isErased: false,
    });
  });

  it("a tree claimed with a thread alone is a thread's, with an owner alone an owner's", async () => {
    const { leases } = make();
    await claim(leases, "a", { threadId: "t1" });
    await claim(leases, "b", { ownerId: "u1" });
    const byThread = (await leases.treesOfScope(thread("t1"), { limit: 5 })).items;
    expect(byThread).toStrictEqual([
      {
        tenantId: "default",
        rootExecutionId: "a",
        threadId: "t1",
        isCancelRequested: false,
        isErased: false,
      },
    ]);
    const byOwner = (await leases.treesOfScope(owner("u1"), { limit: 5 })).items;
    expect(byOwner.map((one) => one.rootExecutionId)).toStrictEqual(["b"]);
  });

  it("a claim answers true once per id, and a child's claim names its root", async () => {
    const { leases } = make();
    expect(await claim(leases, "r", { ownerId: "u1" })).toBe(true);
    expect(await claim(leases, "r", { ownerId: "u1" })).toBe(false);
    expect(await claim(leases, "c", { rootExecutionId: "r" })).toBe(true);
    expect(await claim(leases, "c", { rootExecutionId: "r" })).toBe(false);
    expect((await leases.treesOfScope(tenant, { limit: 5 })).items).toHaveLength(1);
  });

  it("a claim with no key leaves a tree only a tenant's erasure reaches, once, and in order", async () => {
    const { leases } = make();
    for (const id of ["c", "a", "b"]) await claim(leases, id);
    await claim(leases, "x", { tenantId: "other" });
    const unkeyed = (id: string) => ({
      tenantId: "default",
      rootExecutionId: id,
      isCancelRequested: false,
      isErased: false,
    });
    expect((await leases.treesOfScope(tenant, { limit: 10 })).items).toStrictEqual([
      unkeyed("a"),
      unkeyed("b"),
      unkeyed("c"),
    ]);
    expect(
      (await leases.treesOfScope(tenant, { limit: 10, after: "a" })).items.map(
        (one) => one.rootExecutionId,
      ),
    ).toStrictEqual(["b", "c"]);
    expect((await leases.treesOfScope(owner("u1"), { limit: 10 })).items).toStrictEqual([]);
  });

  it("a keyed tree is listed once, not again as an unkeyed one", async () => {
    const { leases } = make();
    await claim(leases, "a", { ownerId: "u1" });
    await claim(leases, "b");
    expect(
      (await leases.treesOfScope(tenant, { limit: 10 })).items.map((one) => one.rootExecutionId),
    ).toStrictEqual(["a", "b"]);
  });

  it("a page is full at its limit and names the next only when more follow", async () => {
    const { leases } = make();
    for (const id of ["a", "b", "c"]) await claim(leases, id, { ownerId: "u1" });
    const exact = await leases.treesOfScope(owner("u1"), { limit: 3 });
    expect(exact.items).toHaveLength(3);
    expect(exact.next).toBeUndefined();
    const part = await leases.treesOfScope(owner("u1"), { limit: 2 });
    expect(part.next).toBe("b");
    const rest = await leases.treesOfScope(owner("u1"), { limit: 2, after: "b" });
    expect(rest.items.map((one) => one.rootExecutionId)).toStrictEqual(["c"]);
  });

  it("a scope reaches the trees of its tenant only, and shows a cancel request", async () => {
    const { leases } = make();
    await claim(leases, "a", { ownerId: "u1", threadId: "t1" });
    await claim(leases, "z", { ownerId: "u1", threadId: "t1", tenantId: "other" });
    await leases.requestCancel({ tenantId: "default", rootExecutionId: "a" });
    const items = (await leases.treesOfScope(owner("u1"), { limit: 5 })).items;
    expect(items.map((one) => [one.rootExecutionId, one.isCancelRequested])).toStrictEqual([
      ["a", true],
    ]);
    expect(
      (await leases.treesOfScope(thread("t1"), { limit: 5 })).items.map(
        (one) => one.rootExecutionId,
      ),
    ).toStrictEqual(["a"]);
  });

  it("an erased tree refuses a claim of an id under it, naming nothing of the business", async () => {
    const { leases } = make();
    await claim(leases, "r", { ownerId: "u1" });
    await leases.markErased({ tenantId: "default", rootExecutionId: "r" });
    const refused = await claim(leases, "c", { rootExecutionId: "r" }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ExecutionError.Erased);
    expect(refused).toMatchObject({
      details: {
        scopeKey: "claim",
        tenantId: "default",
        leaseExecutionId: "c",
        rootExecutionId: "r",
        token: 0,
        effect: "claimExecutionId",
      },
    });
  });

  it("a block on the keys a tree already has refuses a child's claim too", async () => {
    const { leases } = make();
    await claim(leases, "r", { ownerId: "u1", threadId: "t1" });
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await expect(claim(leases, "c", { rootExecutionId: "r" })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
    expect(await claim(leases, "d", { ownerId: "u2" })).toBe(true);
    await leases.openErasure({ jobId: "k", selector: thread("t7"), options: "{}" });
    await claim(leases, "e", { ownerId: "u2", threadId: "t8" });
    await expect(claim(leases, "f", { ownerId: "u2", threadId: "t7" })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
  });

  it("an erasure of one scope blocks a start by its owner when the thread is another's", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await expect(claim(leases, "a", { ownerId: "u1", threadId: "t1" })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
    expect(await claim(leases, "b", { ownerId: "u2", threadId: "t1" })).toBe(true);
  });

  it("a request opens Blocked at epoch 0, keeps its options and time, and an actor's opens Erasing", async () => {
    const { leases, clock } = make();
    await clock.advance(seconds(5));
    const job = await leases.openErasure({ jobId: "j", selector: owner("u1"), options: '{"o":1}' });
    expect(job).toStrictEqual({
      jobId: "j",
      selector: owner("u1"),
      status: ErasureStatus.Blocked,
      options: '{"o":1}',
      state: "{}",
      createdAt: clock.now().getTime(),
      epoch: 0,
    });
    const actor = await leases.openErasure({
      jobId: "a",
      selector: { kind: ErasureKind.Actor, tenantId: "default", lookupHash: "h1" },
      options: "{}",
      actor: {
        sealedActorId: "seal",
        rewrites: [{ lookupHash: "h1", pseudonym: "p", anonymiseOrgId: false, keyChecks: ["k"] }],
      },
    });
    expect(actor.status).toBe(ErasureStatus.Erasing);
    expect(actor.sealedActorId).toBe("seal");
    expect(actor.state).toBe("{}");
  });

  it("a tenant's request ends the unfinished actor requests of that tenant only, and wipes their seal", async () => {
    const { leases } = make();
    const open = (jobId: string, tenantId: string, hash: string) =>
      leases.openErasure({
        jobId,
        selector: { kind: ErasureKind.Actor, tenantId, lookupHash: hash },
        options: "{}",
        actor: {
          sealedActorId: "seal",
          rewrites: [{ lookupHash: hash, pseudonym: "p", anonymiseOrgId: false, keyChecks: ["k"] }],
        },
      });
    await open("a1", "default", "h1");
    await open("a2", "other", "h2");
    await leases.openErasure({ jobId: "o", selector: owner("u1"), options: "{}" });
    expect((await leases.erasureJobOf("a1"))?.status).toBe(ErasureStatus.Erasing);
    await leases.openErasure({ jobId: "t", selector: tenant, options: "{}" });
    const ended = await leases.erasureJobOf("a1");
    expect(ended?.status).toBe(ErasureStatus.Cancelled);
    expect(ended?.epoch).toBe(1);
    expect(ended?.sealedActorId).toBeUndefined();
    expect((await leases.erasureJobOf("a2"))?.status).toBe(ErasureStatus.Erasing);
    expect((await leases.erasureJobOf("o"))?.status).toBe(ErasureStatus.Blocked);
  });

  it("a request still open for an actor under another of its hashes is the same request", async () => {
    const { leases } = make();
    const rewrite = (lookupHash: string) => ({
      lookupHash,
      pseudonym: "p",
      anonymiseOrgId: false,
      keyChecks: ["k"],
    });
    const selector = { kind: ErasureKind.Actor as const, tenantId: "default", lookupHash: "h1" };
    await leases.openErasure({
      jobId: "a1",
      selector,
      options: "{}",
      actor: { sealedActorId: "s", rewrites: [rewrite("h1")] },
    });
    const again = await leases.openErasure({
      jobId: "a2",
      selector: { ...selector, lookupHash: "h2" },
      options: "{}",
      actor: { sealedActorId: "s", rewrites: [rewrite("h2"), rewrite("h1")] },
    });
    expect(again.jobId).toBe("a1");
    const other = await leases.openErasure({
      jobId: "a3",
      selector: { ...selector, tenantId: "other" },
      options: "{}",
      actor: { sealedActorId: "s", rewrites: [rewrite("h1")] },
    });
    expect(other.jobId).toBe("a3");
  });

  it("a lease taken is free again at the very instant it ends, and a finished job is never claimed", async () => {
    const { leases, clock } = make();
    expect(await leases.claimErasure("nope", seconds(30))).toBeUndefined();
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await leases.claimErasure("j", seconds(30));
    await clock.advance(seconds(29));
    expect(await leases.claimErasure("j", seconds(30))).toBeUndefined();
    await clock.advance(seconds(1));
    const again = await leases.claimErasure("j", seconds(30));
    expect(again?.epoch).toBe(2);
    expect(await leases.finishErasure(must(again), "{}")).toBe(true);
    expect(await leases.claimErasure("j", seconds(30))).toBeUndefined();
  });

  it("a save and a finish of an unknown or a finished job are refused, a save moves the lease on", async () => {
    const { leases, clock } = make();
    const ghost = {
      jobId: "ghost",
      selector: owner("u1"),
      status: ErasureStatus.Erasing,
      options: "{}",
      state: "{}",
      createdAt: 0,
      epoch: 1,
    };
    expect(
      await leases.saveErasureState(
        ghost,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(false);
    expect(await leases.finishErasure(ghost, "{}")).toBe(false);
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const job = must(await leases.claimErasure("j", seconds(30)));
    await clock.advance(seconds(20));
    expect(
      await leases.saveErasureState(
        job,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(true);
    await clock.advance(seconds(20));
    expect(await leases.claimErasure("j", seconds(30))).toBeUndefined();
    expect(
      await leases.saveErasureState(
        job,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(true);
    await leases.finishErasure(job, "{}");
    expect(
      await leases.saveErasureState(
        job,
        { status: ErasureStatus.Erasing, state: "{}" },
        seconds(30),
      ),
    ).toBe(false);
    expect((await leases.erasureJobOf("j"))?.state).toBe("{}");
  });

  it("unfinished requests come oldest first, ties by id, up to the limit; finished ones never", async () => {
    const { leases, clock } = make();
    await leases.openErasure({ jobId: "b", selector: owner("u1"), options: "{}" });
    await leases.openErasure({ jobId: "a", selector: owner("u2"), options: "{}" });
    await clock.advance(seconds(1));
    await leases.openErasure({ jobId: "c", selector: owner("u3"), options: "{}" });
    await clock.advance(seconds(1));
    await leases.openErasure({ jobId: "0", selector: owner("u4"), options: "{}" });
    const done = must(await leases.claimErasure("0", seconds(30)));
    await leases.finishErasure(done, "{}");
    expect((await leases.unfinishedErasures(10)).map((job) => job.jobId)).toStrictEqual([
      "a",
      "b",
      "c",
    ]);
    await leases.openErasure({ jobId: "d", selector: owner("u5"), options: "{}" });
    await leases.openErasure({ jobId: "e", selector: owner("u6"), options: "{}" });
    expect((await leases.unfinishedErasures(10)).map((job) => job.jobId)).toStrictEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    expect((await leases.unfinishedErasures(2)).map((job) => job.jobId)).toStrictEqual(["a", "b"]);
  });

  it("a call-off of a Blocked request releases its block and raises its epoch; others are refused", async () => {
    const { leases } = make();
    expect(await leases.cancelErasure("nope")).toStrictEqual({ kind: "unknown" });
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    const outcome = await leases.cancelErasure("j");
    expect(outcome).toMatchObject({
      kind: "cancelled",
      job: { status: ErasureStatus.Cancelled, epoch: 1 },
    });
    expect(await leases.cancelErasure("j")).toMatchObject({ kind: "cancelled" });
    expect((await leases.erasureJobOf("j"))?.epoch).toBe(1);
    expect(await claim(leases, "a", { ownerId: "u1" })).toBe(true);
    await leases.openErasure({ jobId: "k", selector: owner("u2"), options: "{}" });
    await leases.saveErasureState(
      must(await leases.claimErasure("k", seconds(30))),
      { status: ErasureStatus.Erasing, state: "{}" },
      seconds(30),
    );
    expect(await leases.cancelErasure("k")).toStrictEqual({
      kind: "refused",
      status: ErasureStatus.Erasing,
    });
  });

  it("a page of trees counts from the very first id, names the last shown and none at no room", async () => {
    const { leases } = make();
    for (const id of ["d", "c", "1", "A"]) await claim(leases, id, { ownerId: "u1" });
    const page = await leases.treesOfScope(owner("u1"), { limit: 3 });
    expect(page.items.map((one) => one.rootExecutionId)).toStrictEqual(["1", "A", "c"]);
    expect(page.next).toBe("c");
    expect(await leases.treesOfScope(owner("u1"), { limit: 0 })).toStrictEqual({ items: [] });
  });

  it("a tenant's request leaves its actors' requests alone while its own is unfinished", async () => {
    const { leases } = make();
    await leases.openErasure({ jobId: "t1", selector: tenant, options: "{}" });
    await leases.openErasure({
      jobId: "a",
      selector: { kind: ErasureKind.Actor, tenantId: "default", lookupHash: "h" },
      options: "{}",
      actor: {
        sealedActorId: "seal",
        rewrites: [{ lookupHash: "h", pseudonym: "p", anonymiseOrgId: false, keyChecks: ["k"] }],
      },
    });
    expect((await leases.openErasure({ jobId: "t2", selector: tenant, options: "{}" })).jobId).toBe(
      "t1",
    );
    expect((await leases.erasureJobOf("a"))?.status).toBe(ErasureStatus.Erasing);
  });

  it("the rewrite of an actor is the first of its hashes that has one", async () => {
    const { leases } = make();
    const rewrite = (lookupHash: string) => ({
      lookupHash,
      pseudonym: `anon:${lookupHash}`,
      anonymiseOrgId: lookupHash === "h2",
      keyChecks: ["k"],
    });
    const selector = { kind: ErasureKind.Actor as const, tenantId: "default", lookupHash: "h1" };
    await leases.openErasure({
      jobId: "a",
      selector,
      options: "{}",
      actor: { sealedActorId: "s", rewrites: [rewrite("h1"), rewrite("h2")] },
    });
    const pseudonymOf = async (...hashes: string[]) =>
      (await leases.actorRewriteOf("default", hashes))?.pseudonym;
    expect(await pseudonymOf("h1", "h2")).toBe("anon:h1");
    expect(await pseudonymOf("h2", "h1")).toBe("anon:h2");
    expect(await pseudonymOf("zz", "h2")).toBe("anon:h2");
    expect(await pseudonymOf("h1", "zz")).toBe("anon:h1");
    expect(await pseudonymOf("zz")).toBeUndefined();
    expect(await leases.actorRewriteOf("other", ["h1"])).toBeUndefined();
    expect(await leases.actorRewriteOf("default", ["h2"])).toStrictEqual(rewrite("h2"));
  });

  it("markErased keeps the mode of an external pause", async () => {
    const { leases } = make();
    const tree = { tenantId: "default", rootExecutionId: "r" };
    await leases.requestPause(tree, { mode: InterruptMode.Immediate, reason: "why" });
    await leases.markErased(tree);
    expect((await leases.pauseOf(tree)).pause?.mode).toBe(InterruptMode.Immediate);
  });

  it("markErased adds the keys a tree lacked and keeps its first time", async () => {
    const { leases, clock } = make();
    await claim(leases, "r", { ownerId: "u1" });
    await clock.advance(seconds(1));
    await leases.markErased({
      tenantId: "default",
      rootExecutionId: "r",
      ownerId: "u9",
      threadId: "t1",
    });
    await clock.advance(seconds(1));
    await leases.markErased({ tenantId: "default", rootExecutionId: "r", threadId: "t2" });
    const [tree] = (await leases.treesOfScope(tenant, { limit: 5 })).items;
    expect(tree).toMatchObject({ ownerId: "u1", threadId: "t1", isErased: true });
    await leases.markErased({ tenantId: "default", rootExecutionId: "bare" });
    const bare = (await leases.treesOfScope(tenant, { limit: 5 })).items.find(
      (one) => one.rootExecutionId === "bare",
    );
    expect(bare).toStrictEqual({
      tenantId: "default",
      rootExecutionId: "bare",
      isCancelRequested: false,
      isErased: true,
    });
  });
});

describe("in-memory lease filters and erasure refusal cleanup", () => {
  it("filterLiveLeases returns only live non-mirrored leases and filterRetiredLeases returns only retired leases", async () => {
    const { leases, clock, database } = inMemory();
    const db = must(database);
    const now = clock.now();
    const leaseRow = (
      rootExecutionId: string,
      expiresAt: Date,
      opts: { released?: boolean; isRetired?: boolean; mirrored?: boolean } = {},
    ) => ({
      lease: {
        tenantId: "default",
        rootExecutionId,
        holderInstanceId: opts.mirrored === true ? "cluster" : "instance-1",
        token: 1,
        expiresAt,
        remaining: seconds(10),
      },
      released: opts.released ?? false,
      isRetired: opts.isRetired ?? false,
      ...(opts.mirrored === true ? { mirroredAt: now } : {}),
    });
    const trees = ["missing", "released", "mirrored", "expired", "live", "retired"].map(
      (rootExecutionId) => ({ tenantId: "default", rootExecutionId }),
    );
    db.executionLeases.set(
      treeKeyOf("default", "released"),
      leaseRow("released", new Date(now.getTime() + 10_000), { released: true }),
    );
    db.executionLeases.set(
      treeKeyOf("default", "mirrored"),
      leaseRow("mirrored", CLUSTER_LEASE_EXPIRY, { mirrored: true }),
    );
    db.executionLeases.set(treeKeyOf("default", "expired"), leaseRow("expired", now));
    db.executionLeases.set(
      treeKeyOf("default", "live"),
      leaseRow("live", new Date(now.getTime() + 1)),
    );
    db.executionLeases.set(
      treeKeyOf("default", "retired"),
      leaseRow("retired", new Date(now.getTime() + 10_000), { released: true, isRetired: true }),
    );

    expect(await leases.filterLiveLeases?.(trees)).toStrictEqual(
      new Set([treeKeyOf("default", "live")]),
    );
    expect(await leases.filterRetiredLeases?.(trees)).toStrictEqual(
      new Set([treeKeyOf("default", "retired")]),
    );
  });

  it("forgets erasure wake refusals only when finishErasure succeeds or cancelErasure runs", async () => {
    const { leases, database } = inMemory();
    const db = must(database);
    const opened = await leases.openErasure({
      jobId: "job-fin",
      selector: owner("u-1"),
      options: "{}",
    });
    const claimed = must(await leases.claimErasure(opened.jobId, seconds(60)));
    await leases.openErasure({ jobId: "job-can", selector: owner("u-2"), options: "{}" });
    const mkErasureRefusal = (rowId: string) => ({
      kind: WakeRefusalKind.Erasure,
      tenantId: "default",
      rowId,
      rootExecutionId: "",
      application: "app",
      version: "1",
      reason: WakeRefusalReason.Failed,
      attempts: 1,
      nextAttemptAt: 1000,
    });
    db.wakeRefusals.set("r-fin", mkErasureRefusal("job-fin"));
    db.wakeRefusals.set("r-can", mkErasureRefusal("job-can"));
    db.wakeRefusals.set("r-keep", mkErasureRefusal("job-other"));

    expect(await leases.finishErasure({ ...claimed, epoch: claimed.epoch - 1 }, "{}")).toBe(false);
    expect(db.wakeRefusals.has("r-fin")).toBe(true);

    expect(await leases.finishErasure(claimed, "{}")).toBe(true);
    expect(db.wakeRefusals.has("r-fin")).toBe(false);
    expect(db.wakeRefusals.has("r-keep")).toBe(true);

    expect((await leases.cancelErasure("job-can")).kind).toBe("cancelled");
    expect(db.wakeRefusals.has("r-can")).toBe(false);
    expect(db.wakeRefusals.has("r-keep")).toBe(true);
  });
});
