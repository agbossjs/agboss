/**
 * #1471 — what the erasure and the anonymisation do to a Turn store: the runs a scope reaches through its thread and
 * turn tables (paged by run id), the threads an owner holds, the data map executed on the store's database, the status
 * history of the in-memory log, and the key the store's write guard is told.
 */
import { describe, expect, it } from "vitest";
import { actorsOf } from "../../src/core/actors/sqlite-actors.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { anonymisedTurns, boundTurnKeyring } from "../../src/infrastructure/turn-store-actors.js";
import {
  erasedTurns,
  heldInTurns,
  ownedThreadsOf,
  reachedRuns,
  recordsHoldDataOf,
  withErasedHistory,
} from "../../src/infrastructure/turn-store-erase.js";
import { createSqliteTurnStore, type TurnStore } from "../../src/turns/index.js";

const owner = (ownerId: string, tenantId = "t"): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId,
  ownerId,
});
const thread = (threadId: string, tenantId = "t"): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId,
  threadId,
});
const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "t" };
const none = {} as Pick<TurnStore, "onDatabase">;

function seeded() {
  const store = createSqliteTurnStore(":memory:", () => new Date(0));
  store.onDatabase?.((db) => {
    db.exec(`
      INSERT INTO threads (id, bundle, created_at, tenant_id, last_active_at) VALUES
        ('th1', 'b', 'x', 't', 'x'), ('th1b', 'b', 'x', 't', 'x'), ('th2', 'b', 'x', 't', 'x'),
        ('th3', 'b', 'x', 't', 'x'), ('th1', 'b', 'x', 'o', 'x');
      INSERT INTO thread_owners (tenant_id, thread_id, owner) VALUES
        ('t', 'th1', 'u1'), ('t', 'th1b', 'u1'), ('t', 'th2', 'u2'), ('o', 'th1', 'u1');
      INSERT INTO terns (id, thread_id, bundle, created_at, task, replyWith, status, stop_reason, route, steps,
        cost_usd, prompt_version, model_version, run_id, tenant_id) VALUES
        ('a', 'th1', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', 'c', 't'),
        ('b', 'th1', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', '1', 't'),
        ('c', 'th1b', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', 'B', 't'),
        ('d', 'th1', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', NULL, 't'),
        ('e', 'th2', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', 'z', 't'),
        ('f', 'th3', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', 'y', 't'),
        ('g', 'th1', 'b', 'x', 'k', 'r', 'ok', 's', 'r', '[]', 0, 'p', 'm', 'q', 'o');
    `);
  });
  return store;
}

describe("#1471: the runs a scope reaches through a Turn store", () => {
  it("an owner's runs, by run id, digits and capitals first, with the owner named", async () => {
    const page = await reachedRuns(seeded(), owner("u1") as never, { limit: 10 });
    expect(page).toEqual({
      items: [
        { runId: "1", threadId: "th1", ownerId: "u1" },
        { runId: "B", threadId: "th1b", ownerId: "u1" },
        { runId: "c", threadId: "th1", ownerId: "u1" },
      ],
    });
  });

  it("a thread's runs name the owner only when the thread has one", async () => {
    const store = seeded();
    expect((await reachedRuns(store, thread("th3") as never, { limit: 10 })).items).toEqual([
      { runId: "y", threadId: "th3" },
    ]);
    expect((await reachedRuns(store, thread("th2") as never, { limit: 10 })).items).toEqual([
      { runId: "z", threadId: "th2", ownerId: "u2" },
    ]);
    expect((await reachedRuns(store, thread("th1", "o") as never, { limit: 10 })).items).toEqual([
      { runId: "q", threadId: "th1", ownerId: "u1" },
    ]);
  });

  it("pages: the next is the last run shown and only when more follow; no room gives none", async () => {
    const store = seeded();
    const first = await reachedRuns(store, owner("u1") as never, { limit: 2 });
    expect(first.items.map((one) => one.runId)).toEqual(["1", "B"]);
    expect(first.next).toBe("B");
    const second = await reachedRuns(store, owner("u1") as never, { limit: 2, after: "B" });
    expect(second).toEqual({ items: [{ runId: "c", threadId: "th1", ownerId: "u1" }] });
    expect((await reachedRuns(store, owner("u1") as never, { limit: 3 })).next).toBeUndefined();
    expect(await reachedRuns(store, owner("u1") as never, { limit: 0 })).toEqual({ items: [] });
  });

  it("a store that tells no database reaches none", async () => {
    expect(await reachedRuns(none, owner("u1") as never, { limit: 5 })).toEqual({ items: [] });
  });
});

describe("#1471: the threads an owner holds, and the data map executed on a Turn store", () => {
  it("lists the owner's threads of its tenant; another selector or a store with no database, none", () => {
    const store = seeded();
    expect(ownedThreadsOf(store, owner("u1"))).toEqual(["th1", "th1b"]);
    expect(ownedThreadsOf(store, owner("u1", "o"))).toEqual(["th1"]);
    expect(ownedThreadsOf(store, thread("th1"))).toEqual([]);
    expect(ownedThreadsOf(store, tenant)).toEqual([]);
    expect(ownedThreadsOf(none, owner("u1"))).toEqual([]);
  });

  it("erases the scope's turns and refuses a store with no database", async () => {
    const store = seeded();
    const done = await erasedTurns(
      store,
      { scope: owner("u1"), keys: () => Promise.resolve({ roots: [], threads: [] }) },
      { roots: [], threads: [], executions: [] },
    );
    expect(done.erased.terns).toBe(4);
    expect(done.erased.thread_owners).toBe(2);
    await expect(
      erasedTurns(
        none,
        { scope: owner("u1"), keys: () => Promise.resolve({ roots: [], threads: [] }) },
        { roots: [], threads: [], executions: [] },
      ),
    ).rejects.toThrow("this Turn store cannot erase");
  });
});

describe("#1471: the in-memory status history", () => {
  const rows = (...actors: string[]) => actors.map((actor) => ({ actor })) as never;
  const logged = () => {
    const database = new InMemoryDatabase();
    database.treeFences.set(treeKeyOf("t", "r1"), { ownerId: "u1", threadId: "th1" });
    for (const [key, actors] of [
      ["t\u0000th1", ["a"]],
      ["t\u0000th9", ["a", "b"]],
      ["t\u0000th2", ["a"]],
      ["t\u0000th3", ["a"]],
      ["o\u0000th1", ["a"]],
      ["tt\u0000th1", ["a"]],
    ] as const)
      database.statusTransitions.set(key, rows(...actors));
    return database;
  };
  const target = (scope: ErasureScope) => ({
    scope,
    keys: () => Promise.resolve({ roots: [], threads: [] }),
  });
  const done = {
    erased: { other: 1, thread_status_transitions: 5 },
    tombstoned: {},
    cleared: {},
    notSelected: [],
  };

  it("an owner's scope erases the logs of its trees' threads and of the threads it owns, adding to the store's count", () => {
    const database = logged();
    const result = withErasedHistory(database, target(owner("u1")), done, ["th9"]);
    expect(result.erased).toEqual({ other: 1, thread_status_transitions: 7 });
    expect([...database.statusTransitions.keys()]).toEqual([
      "t\u0000th2",
      "t\u0000th3",
      "o\u0000th1",
      "tt\u0000th1",
    ]);
  });

  it("a thread's scope erases its own log, a tenant's every log of the tenant and no other tenant's", () => {
    const one = logged();
    expect(withErasedHistory(one, target(thread("th3")), { ...done, erased: {} }).erased).toEqual({
      thread_status_transitions: 1,
    });
    expect(one.statusTransitions.has("t\u0000th3")).toBe(false);
    expect(one.statusTransitions.size).toBe(5);
    const all = logged();
    expect(withErasedHistory(all, target(tenant), done).erased.thread_status_transitions).toBe(9);
    expect([...all.statusTransitions.keys()]).toEqual(["o\u0000th1", "tt\u0000th1"]);
  });
});

describe("#1471: the anonymisation of a Turn store", () => {
  const ring = new ActorKeyring({ key: "k" });
  const request = (actorId = "emp-7") => ({
    tenantId: "t",
    actorId,
    keyring: ring,
    rewrite: {
      lookupHash: ring.lookupHashesOf("t", actorId)[0] ?? "",
      pseudonym: ring.pseudonymOf("t", actorId),
      anonymiseOrgId: false,
      keyChecks: ring.keyChecks(),
    },
  });

  it("is told its key by the store's database and by the in-memory one", () => {
    const store = createSqliteTurnStore(":memory:", () => new Date(0));
    const memory = new InMemoryDatabase();
    boundTurnKeyring(store, ring, memory);
    expect(store.onDatabase?.((db) => actorsOf(db).keyring)).toBe(ring);
    expect(memory.actors.keyring).toBe(ring);
    const alone = new InMemoryDatabase();
    boundTurnKeyring(none, ring, alone);
    expect(alone.actors.keyring).toBe(ring);
    expect(() => {
      boundTurnKeyring(none, ring);
    }).not.toThrow();
  });

  it("rewrites the in-memory log of the tenant only, counts the rows that named the actor, records the rewrite", async () => {
    const memory = new InMemoryDatabase();
    const log = (actors: string[]) => actors.map((actor) => ({ actor, seq: 1 })) as never;
    memory.statusTransitions.set("t\u0000th1", log(["emp-7", "emp-8", "emp-7"]));
    memory.statusTransitions.set("u\u0000th1", log(["emp-7"]));
    memory.statusTransitions.set("tt\u0000th1", log(["emp-7"]));
    expect(await anonymisedTurns(none, request(), memory)).toEqual({
      thread_status_transitions: 2,
    });
    const pseudonym = ring.pseudonymOf("t", "emp-7");
    expect(memory.statusTransitions.get("t\u0000th1")).toEqual(
      log([pseudonym, "emp-8", pseudonym]),
    );
    expect(memory.statusTransitions.get("u\u0000th1")).toEqual(log(["emp-7"]));
    expect(memory.statusTransitions.get("tt\u0000th1")).toEqual(log(["emp-7"]));
    expect(memory.actors.recordOf("t", ring.lookupHashesOf("t", "emp-7"))?.pseudonym).toBe(
      pseudonym,
    );
  });

  it("counts the rows of the store's own tables, and with a memory log too", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date(0));
    expect(await anonymisedTurns(store, request())).toEqual({
      pause_answers: 0,
      thread_status_transitions: 0,
    });
    expect(await anonymisedTurns(store, request(), new InMemoryDatabase())).toEqual({
      pause_answers: 0,
      thread_status_transitions: 0,
    });
  });

  it("refuses a store that tells neither its database nor an in-memory one", async () => {
    await expect(anonymisedTurns(none, request())).rejects.toThrow(
      "this Turn store cannot anonymise an actor",
    );
  });

  it("does not count agboss_execution_builds as personal data held by a turn store", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date(0));
    store.onDatabase?.((db) => {
      db.exec(`
        INSERT INTO agboss_execution_builds (
          tenant_id, root_execution_id, application_name, started_build_id,
          started_snapshot_hash, started_build_sequence, latest_build_id,
          latest_snapshot_hash, latest_build_sequence
        ) VALUES ('t', 'r1', 'app', 'b1', 'h1', 1, 'b1', 'h1', 1);
      `);
      expect(
        recordsHoldDataOf(db, { tenantId: "t", rootExecutionId: "r1", executionIds: [] }),
      ).toBe(false);
    });
    expect(
      await heldInTurns(store, { tenantId: "t", rootExecutionId: "r1", executionIds: [] }),
    ).toBe(false);
  });
});
