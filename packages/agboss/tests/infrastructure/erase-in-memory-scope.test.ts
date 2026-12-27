/**
 * #1471 (ADR-0037) — what an in-memory erasure reaches: the roots, threads and executions of a scope's trees, the
 * row filter below a tenant, and the deleters and tombstones of the stores that keep rows in the instance's
 * database. Each case names the rows in and the rows out, with their exact counts.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { erasedChildQueue } from "../../src/infrastructure/in-memory-erase-child-queue.js";
import { markedInMemoryErased } from "../../src/infrastructure/in-memory-erasure-reach.js";
import {
  compareText,
  erasedA2aDirectMessages,
  erasedA2aTasks,
  erasedExecutionTrees,
  erasedHistory,
  erasedMeshRequests,
  inScopeOf,
  scopeKeysOf,
  tombstonedFencedEffects,
  tombstonedOutboundCalls,
} from "../../src/infrastructure/in-memory-erase.js";
import {
  claimedInMemoryWithKeys,
  scopedInMemoryTrees,
} from "../../src/infrastructure/in-memory-erasure.js";
import { forksInMemory, isForkedByLiving } from "../../src/infrastructure/in-memory-fork-claims.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";

const owner = (tenantId: string, ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId,
  ownerId,
});
const thread = (tenantId: string, threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId,
  threadId,
});
const tenant = (tenantId: string): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });

/** Three trees of tenant `a` (two of owner `o1`, one of `o2`) and one of tenant `b` for owner `o1`. */
function seeded(): InMemoryDatabase {
  const database = new InMemoryDatabase();
  database.treeFences.set(treeKeyOf("a", "r1"), { ownerId: "o1", threadId: "t1" });
  database.treeFences.set(treeKeyOf("a", "r3"), { ownerId: "o1" });
  database.treeFences.set(treeKeyOf("a", "r2"), { ownerId: "o2", threadId: "t2" });
  database.treeFences.set(treeKeyOf("b", "r9"), { ownerId: "o1", threadId: "t1" });
  database.executionIds.set("e1", "r1");
  database.executionIds.set("r1", "r1");
  database.executionIds.set("e2", "r2");
  database.executionIds.set("e3", "r1");
  return database;
}

describe("the keys an in-memory erasure reaches", () => {
  it("an owner reaches its trees, their threads and executions, in its tenant only", () => {
    expect(scopeKeysOf(seeded(), owner("a", "o1"))).toEqual({
      roots: ["r1", "r3"],
      threads: ["t1"],
      executions: ["r1", "r3", "e1", "e3"],
    });
  });

  it("a thread reaches the trees started for it and names itself even where it has none", () => {
    expect(scopeKeysOf(seeded(), thread("a", "t2"))).toEqual({
      roots: ["r2"],
      threads: ["t2"],
      executions: ["r2", "e2"],
    });
    expect(scopeKeysOf(seeded(), thread("a", "t9"))).toEqual({
      roots: [],
      threads: ["t9"],
      executions: [],
    });
  });

  it("a tenant reaches no tree by key: its rows are all in", () => {
    expect(scopeKeysOf(seeded(), tenant("a"))).toEqual({ roots: [], threads: [], executions: [] });
  });
});

describe("which rows are in a scope", () => {
  const database = seeded();

  it("an owner's scope takes its own rows, its trees' rows and its threads' rows of its tenant", () => {
    const isIn = inScopeOf(database, owner("a", "o1"));
    expect(isIn({ tenantId: "a", ownerId: "o1" })).toBe(true);
    expect(isIn({ tenantId: "a", rootExecutionId: "r1" })).toBe(true);
    expect(isIn({ tenantId: "a", threadId: "t1" })).toBe(true);
    expect(isIn({ tenantId: "a", ownerId: "", threadId: "t1" })).toBe(true);
    expect(isIn({ tenantId: "a", ownerId: "o2", threadId: "t1" })).toBe(false);
    expect(isIn({ tenantId: "a", ownerId: "o2", threadId: "t1", rootExecutionId: "r1" })).toBe(
      true,
    );
    expect(isIn({ tenantId: "a", ownerId: "o2" })).toBe(false);
    expect(isIn({ tenantId: "a", rootExecutionId: "r2" })).toBe(false);
    expect(isIn({ tenantId: "a", threadId: "t2" })).toBe(false);
    expect(isIn({ tenantId: "a" })).toBe(false);
    expect(isIn({ tenantId: "b", ownerId: "o1" })).toBe(false);
    expect(isIn({ tenantId: "b", rootExecutionId: "r1" })).toBe(false);
  });

  it("a thread's scope takes its own rows and its trees' rows, never its owner's other rows", () => {
    const isIn = inScopeOf(database, thread("a", "t1"));
    expect(isIn({ tenantId: "a", threadId: "t1" })).toBe(true);
    expect(isIn({ tenantId: "a", rootExecutionId: "r1" })).toBe(true);
    expect(isIn({ tenantId: "a", ownerId: "o1" })).toBe(false);
    expect(isIn({ tenantId: "a", threadId: "t2" })).toBe(false);
    expect(isIn({ tenantId: "a", rootExecutionId: "r2" })).toBe(false);
    expect(isIn({ tenantId: "a" })).toBe(false);
    expect(isIn({ tenantId: "b", threadId: "t1" })).toBe(false);
  });

  it("a tenant's scope takes every row of the tenant and no other", () => {
    const isIn = inScopeOf(database, tenant("a"));
    expect(isIn({ tenantId: "a" })).toBe(true);
    expect(isIn({ tenantId: "a", ownerId: "zz" })).toBe(true);
    expect(isIn({ tenantId: "a", threadId: "t-any" })).toBe(true);
    expect(isIn({ tenantId: "b" })).toBe(false);
    expect(isIn({ tenantId: "b", ownerId: "o1", rootExecutionId: "r1" })).toBe(false);
  });
});

describe("what each deleter takes", () => {
  const empty = { tombstoned: {}, cleared: {}, notSelected: [] };

  it("the tree keys of the scope's roots", () => {
    const database = seeded();
    for (const key of [treeKeyOf("a", "r1"), treeKeyOf("a", "r2"), treeKeyOf("b", "r1")])
      database.executionTrees.set(key, new Map());
    expect(erasedExecutionTrees(database, owner("a", "o1"))).toEqual({
      ...empty,
      erased: { execution_tree_keys: 1 },
    });
    expect([...database.executionTrees.keys()]).toEqual([
      treeKeyOf("a", "r2"),
      treeKeyOf("b", "r1"),
    ]);
  });

  it("the history of the scope, and a tenant's rewrites with a tenant's history only", () => {
    const database = seeded();
    const rows = {
      x1: { tenantId: "a", rootExecutionId: "r1", threadId: "t1" },
      // another owner's tree in the owner's thread: a record names no owner, its tree does
      x2: { tenantId: "a", rootExecutionId: "r2", threadId: "t1" },
      x3: { tenantId: "b", rootExecutionId: "r9", threadId: "t1" },
    };
    for (const [key, row] of Object.entries(rows)) database.executionHistory.set(key, row as never);
    database.actors.record("a", [
      { lookupHash: "h", pseudonym: "p", anonymiseOrgId: false, keyChecks: ["k"] },
    ]);
    expect(erasedHistory(database, owner("a", "o1"))).toEqual({
      ...empty,
      erased: { execution_history: 1 },
    });
    expect(database.actors.hasAny("a")).toBe(true);
    expect(erasedHistory(database, tenant("a"))).toEqual({
      ...empty,
      erased: { execution_history: 1 },
    });
    expect(database.actors.hasAny("a")).toBe(false);
    expect([...database.executionHistory.keys()]).toEqual(["x3"]);

    // a thread's erasure takes the records of the thread, whoever's tree they are
    for (const [key, row] of Object.entries(rows)) database.executionHistory.set(key, row as never);
    expect(erasedHistory(database, thread("a", "t1")).erased).toEqual({ execution_history: 2 });
  });

  it("the queued children of the scope", () => {
    const database = seeded();
    database.childQueue.set("q1", { tenantId: "a", ownerId: "o1" } as never);
    database.childQueue.set("q2", { tenantId: "a", ownerId: "o2" } as never);
    // the tenant's virtual time (#1616) is keyed by the tenant alone: an owner's erasure does not select it
    expect(erasedChildQueue(database, owner("a", "o1"))).toEqual({
      ...empty,
      erased: { child_execution_queue: 1 },
      notSelected: ["tenant_queue_state"],
    });
    expect([...database.childQueue.keys()]).toEqual(["q2"]);
  });

  it("the mesh requests of a tenant, and none for an owner or a thread", () => {
    const database = seeded();
    database.meshRequests.set("m1", { tenantId: "a", ownerId: "o1" } as never);
    database.meshRequests.set("m2", { tenantId: "b", ownerId: "o1" } as never);
    for (const scope of [owner("a", "o1"), thread("a", "t1")])
      expect(erasedMeshRequests(database, scope)).toEqual({
        erased: {},
        tombstoned: {},
        cleared: {},
        notSelected: ["mesh_requests"],
      });
    expect(database.meshRequests.size).toBe(2);
    expect(erasedMeshRequests(database, tenant("a"))).toEqual({
      ...empty,
      erased: { mesh_requests: 1 },
    });
    expect([...database.meshRequests.keys()]).toEqual(["m2"]);
  });

  it("the A2A tasks by owner, by context and by id, their messages by owner and with their task", () => {
    const database = seeded();
    const task = (taskId: string, ownerId: string, contextId: string, tenantId = "a") =>
      ({ tenantId, taskId, ownerId, contextId }) as never;
    database.a2aTasks.set("k1", task("t1", "o1", "c"));
    database.a2aTasks.set("k2", task("t2", "o2", "th1"));
    database.a2aTasks.set("k3", task("t3", "o2", "c"));
    database.a2aTasks.set("k4", task("r1", "o9", "x"));
    database.a2aTasks.set("k5", task("t1", "o1", "c", "b"));
    const message = (taskId: string, ownerId: string, tenantId = "a") =>
      ({ tenantId, taskId, ownerId }) as never;
    database.a2aMessages.set("n1", message("t1", "o1"));
    database.a2aMessages.set("n2", message("t3", "o2"));
    database.a2aMessages.set("n3", message("r1", "o9"));
    database.a2aMessages.set("n4", message("t2", "o2"));
    database.a2aMessages.set("n5", message("t1", "o1", "b"));
    // an owner's erasure: its own tasks and the tasks of its trees, never another owner's task of the same thread
    expect(erasedA2aTasks(database, owner("a", "o1"))).toEqual({
      ...empty,
      erased: { a2a_tasks: 2, a2a_messages: 2 },
    });
    expect([...database.a2aTasks.keys()]).toEqual(["k2", "k3", "k5"]);
    expect([...database.a2aMessages.keys()]).toEqual(["n2", "n4", "n5"]);
    // a thread's erasure: its context, and the messages of those tasks whoever owns them
    expect(erasedA2aTasks(database, thread("a", "th1"))).toEqual({
      ...empty,
      erased: { a2a_tasks: 1, a2a_messages: 1 },
    });
    expect([...database.a2aTasks.keys()]).toEqual(["k3", "k5"]);
    expect([...database.a2aMessages.keys()]).toEqual(["n2", "n5"]);
  });

  it("the direct A2A messages by owner and by context", () => {
    const database = seeded();
    database.a2aDirectMessages.set("d1", { tenantId: "a", ownerId: "o1", contextId: "c" } as never);
    database.a2aDirectMessages.set("d2", {
      tenantId: "a",
      ownerId: "o2",
      contextId: "t1",
    } as never);
    database.a2aDirectMessages.set("d3", { tenantId: "a", ownerId: "o2", contextId: "c" } as never);
    database.a2aDirectMessages.set("d4", { tenantId: "a", contextId: "t1" } as never);
    expect(erasedA2aDirectMessages(database, owner("a", "o1"))).toEqual({
      ...empty,
      erased: { a2a_direct_messages: 2 },
    });
    // another owner's message in a thread of the erased one stays
    expect([...database.a2aDirectMessages.keys()]).toEqual(["d2", "d3"]);
  });
});

describe("the tombstones", () => {
  it("a fenced effect's payload goes once, the key stays, another owner's row is untouched", () => {
    const database = seeded();
    database.fencedEffectResults.set("f1", { tenantId: "a", ownerId: "o1", result: "x" } as never);
    database.fencedEffectResults.set("f2", { tenantId: "a", ownerId: "o2", result: "y" } as never);
    const first = tombstonedFencedEffects(database, owner("a", "o1"));
    expect(first).toEqual({
      erased: {},
      tombstoned: { fenced_effect_results: 1 },
      cleared: {},
      notSelected: [],
    });
    expect(database.fencedEffectResults.get("f1")).toEqual({
      tenantId: "a",
      ownerId: "o1",
      result: null,
      isErased: true,
    });
    expect(database.fencedEffectResults.get("f2")).toEqual({
      tenantId: "a",
      ownerId: "o2",
      result: "y",
    });
    expect(tombstonedFencedEffects(database, owner("a", "o1")).tombstoned).toEqual({
      fenced_effect_results: 0,
    });
  });

  it("an outbound call keeps its key and mark, loses request, result and failure text, once", () => {
    const database = seeded();
    const call = (extra: object) => ({
      tenantId: "a",
      rootExecutionId: "rx",
      request: "secret",
      result: "answer",
      mark: "m",
      ...extra,
    });
    database.outboundCalls.set(
      "c1",
      call({ failure: { message: "boom", kind: "k" }, cost: { amount: 5 } }) as never,
    );
    database.outboundCalls.set("c2", call({}) as never);
    database.outboundCalls.set("c3", call({ rootExecutionId: "r2" }) as never);
    database.outboundCalls.set("c4", call({ tenantId: "b" }) as never);
    database.outboundCallScopes.set("c1", { ownerId: "o1" });
    database.outboundCallScopes.set("c2", { threadId: "t1" });
    database.outboundCallScopes.set("c3", { ownerId: "o2" });
    database.outboundCallScopes.set("c4", { ownerId: "o1" });

    expect(tombstonedOutboundCalls(database, owner("a", "o1"))).toEqual({
      erased: {},
      tombstoned: { outbound_calls: 2 },
      cleared: {},
      notSelected: [],
    });
    expect(database.outboundCalls.get("c1")).toEqual({
      tenantId: "a",
      rootExecutionId: "rx",
      request: "",
      mark: "m",
      failure: { message: "", kind: "k" },
    });
    expect("cost" in (database.outboundCalls.get("c1") ?? {})).toBe(false);
    expect(database.outboundCalls.get("c2")).toEqual({
      tenantId: "a",
      rootExecutionId: "rx",
      request: "",
      mark: "m",
    });
    expect(database.outboundCalls.get("c3")).toMatchObject({ request: "secret", result: "answer" });
    expect(database.outboundCalls.get("c4")).toMatchObject({ request: "secret" });
    expect(database.outboundCallScopes.get("c1")).toEqual({ ownerId: "o1", isErased: true });
    expect(database.outboundCallScopes.get("c3")).toEqual({ ownerId: "o2" });
    expect(tombstonedOutboundCalls(database, owner("a", "o1")).tombstoned).toEqual({
      outbound_calls: 0,
    });
  });

  it("an outbound call with no scope row is found by its tree", () => {
    const database = seeded();
    database.outboundCalls.set("c1", {
      tenantId: "a",
      rootExecutionId: "r1",
      request: "s",
    } as never);
    expect(tombstonedOutboundCalls(database, owner("a", "o1")).tombstoned).toEqual({
      outbound_calls: 1,
    });
    expect(database.outboundCallScopes.get("c1")).toEqual({ isErased: true });
  });
});

describe("the in-memory claim", () => {
  it("keeps the tenant a root was first claimed for", () => {
    const database = new InMemoryDatabase();
    claimedInMemoryWithKeys(database, { tenantId: "a", executionId: "r" });
    claimedInMemoryWithKeys(database, { tenantId: "b", executionId: "c", rootExecutionId: "r" });
    expect([...database.rootTenants]).toEqual([["r", "a"]]);
    expect([...database.executionIds]).toEqual([
      ["r", "r"],
      ["c", "r"],
    ]);
  });
});

describe("the in-memory claim writes a fence row only for a claim that carries a key", () => {
  const rows = (...claims: { ownerId?: string; threadId?: string }[]) => {
    const database = new InMemoryDatabase();
    for (const [index, keys] of claims.entries())
      claimedInMemoryWithKeys(database, {
        tenantId: "a",
        executionId: `r${String(index)}`,
        ...keys,
      });
    return [...database.treeFences.values()];
  };

  it("none for a claim with no key, exactly the keys it names for another", () => {
    expect(rows({})).toStrictEqual([]);
    expect(rows({ ownerId: "o" })).toStrictEqual([{ ownerId: "o" }]);
    expect(rows({ threadId: "t" })).toStrictEqual([{ threadId: "t" }]);
    expect(rows({ ownerId: "o", threadId: "t" })).toStrictEqual([{ ownerId: "o", threadId: "t" }]);
  });

  it("a second claim of a root adds the key it lacked and never replaces one", () => {
    const database = new InMemoryDatabase();
    const claim = (keys: { ownerId?: string; threadId?: string }) =>
      claimedInMemoryWithKeys(database, { tenantId: "a", executionId: "r", ...keys });
    claim({ ownerId: "o1" });
    claim({ ownerId: "o2" });
    expect(database.treeFences.get(treeKeyOf("a", "r"))).toStrictEqual({ ownerId: "o1" });
    claim({ threadId: "t1" });
    claim({ threadId: "t2", ownerId: "o3" });
    expect(database.treeFences.get(treeKeyOf("a", "r"))).toStrictEqual({
      ownerId: "o1",
      threadId: "t1",
    });
  });

  it("an id keeps the root it was first claimed under", () => {
    const database = new InMemoryDatabase();
    claimedInMemoryWithKeys(database, { tenantId: "a", executionId: "c", rootExecutionId: "r" });
    expect(
      claimedInMemoryWithKeys(database, { tenantId: "a", executionId: "c", rootExecutionId: "s" }),
    ).toBe(false);
    expect(database.executionIds.get("c")).toBe("r");
  });
});

describe("the in-memory pages of trees", () => {
  const withTrees = (...roots: string[]) => {
    const database = new InMemoryDatabase();
    for (const root of roots) database.treeFences.set(treeKeyOf("a", root), { ownerId: "o" });
    return database;
  };
  const scope = owner("a", "o");

  it("a page of no room has no items and no next", () => {
    expect(scopedInMemoryTrees(withTrees("a", "b"), scope, { limit: 0 })).toStrictEqual({
      items: [],
    });
  });

  it("names the last root shown, and orders digits and capitals before small letters", () => {
    const page = scopedInMemoryTrees(withTrees("d", "c", "1", "A"), scope, { limit: 3 });
    expect(page.items.map((one) => one.rootExecutionId)).toStrictEqual(["1", "A", "c"]);
    expect(page.next).toBe("c");
    expect(
      scopedInMemoryTrees(withTrees("d", "c", "1", "A"), scope, { limit: 3, after: "c" }).items,
    ).toHaveLength(1);
  });

  it("a tenant's pages list its unkeyed roots from the start, digits and capitals too", () => {
    const database = new InMemoryDatabase();
    for (const root of ["1", "A", "b"])
      claimedInMemoryWithKeys(database, { tenantId: "a", executionId: root });
    const page = scopedInMemoryTrees(database, tenant("a"), { limit: 9 });
    expect(page.items.map((one) => one.rootExecutionId)).toStrictEqual(["1", "A", "b"]);
  });
});

describe("what markedInMemoryErased writes to a fence row", () => {
  it("clears holdActionAt and forgets only the erased tree's wake refusals", () => {
    const database = new InMemoryDatabase();
    const key = treeKeyOf("a", "r");
    const otherKey = treeKeyOf("a", "other");
    database.treeFences.set(key, { ownerId: "o1", holdActionAt: 123 });
    const mkRefusal = (rootExecutionId: string) => ({
      kind: WakeRefusalKind.Root,
      tenantId: "a",
      rowId: rootExecutionId,
      rootExecutionId,
      application: "app",
      version: "1",
      reason: WakeRefusalReason.Failed,
      attempts: 1,
      nextAttemptAt: 1000,
    });
    database.wakeRefusals.set("ref-r", mkRefusal("r"));
    database.wakeRefusals.set("ref-other", mkRefusal("other"));

    markedInMemoryErased(database, { tenantId: "a", rootExecutionId: "r" }, 10);

    const updated = database.treeFences.get(key);
    expect(updated).toStrictEqual({ ownerId: "o1", erasedAt: 10 });
    expect("holdActionAt" in (updated ?? {})).toBe(false);
    expect(database.wakeRefusals.has("ref-r")).toBe(false);
    expect(database.wakeRefusals.has("ref-other")).toBe(true);
    expect(otherKey).toBe(treeKeyOf("a", "other"));
  });

  it("scopes forksInMemory and isForkedByLiving to the source tree's tenant", () => {
    const database = new InMemoryDatabase();
    database.treeFences.set(treeKeyOf("a", "f1"), { forkedFrom: "r1" });
    database.treeFences.set(treeKeyOf("b", "f2"), { forkedFrom: "r1" });

    expect(
      forksInMemory(database, { tenantId: "a", rootExecutionId: "r1" }, { limit: 10 }).items.map(
        (fork) => fork.rootExecutionId,
      ),
    ).toStrictEqual(["f1"]);
    expect(isForkedByLiving(database, treeKeyOf("a", "r1"))).toBe(true);

    const onlyOtherTenant = new InMemoryDatabase();
    onlyOtherTenant.treeFences.set(treeKeyOf("b", "f2"), { forkedFrom: "r1" });
    expect(isForkedByLiving(onlyOtherTenant, treeKeyOf("a", "r1"))).toBe(false);
  });

  it("only the keys the row lacked, no empty ones, and the pause's mode without its reason", () => {
    const database = new InMemoryDatabase();
    const key = treeKeyOf("a", "r");
    database.treeFences.set(key, {
      ownerId: "o1",
      externalPause: { mode: 1 as never, reason: "text" },
    });
    expect(
      markedInMemoryErased(
        database,
        { tenantId: "a", rootExecutionId: "r", ownerId: "o2", threadId: "t1" },
        7,
      ),
    ).toBe(true);
    expect(database.treeFences.get(key)).toStrictEqual({
      ownerId: "o1",
      threadId: "t1",
      externalPause: { mode: 1 },
      erasedAt: 7,
    });
    markedInMemoryErased(database, { tenantId: "a", rootExecutionId: "bare" }, 9);
    expect(database.treeFences.get(treeKeyOf("a", "bare"))).toStrictEqual({ erasedAt: 9 });
  });
});

describe("the order the in-memory pages go by", () => {
  it("compares texts by their code units, equal ones as 0", () => {
    expect(compareText("a", "b")).toBe(-1);
    expect(compareText("b", "a")).toBe(1);
    expect(compareText("a", "a")).toBe(0);
    expect(compareText("B", "a")).toBe(-1);
  });

  it("an owner's scope takes the rows of every thread of its trees", () => {
    const database = seeded();
    database.treeFences.set(treeKeyOf("a", "r4"), { ownerId: "o1", threadId: "t4" });
    const isIn = inScopeOf(database, owner("a", "o1"));
    expect(isIn({ tenantId: "a", threadId: "t1" })).toBe(true);
    expect(isIn({ tenantId: "a", threadId: "t4" })).toBe(true);
    expect(isIn({ tenantId: "a", threadId: "t2" })).toBe(false);
  });
});
