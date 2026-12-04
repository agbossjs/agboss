/**
 * #1471 (ADR-0037) — pieces of the erasure that the stores and the engine are built from: the Turn store's erasure
 * and reach over a store that tells no database or only a plain one, the thread status history of the in-memory log,
 * the actors a pause names and the key the guard keeps them out under, and the data map of the actor tables.
 */
import { describe, expect, it } from "vitest";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { ACTOR_COLLECTIONS } from "../../src/infrastructure/actor-data-map.js";
import { guardedPause, pauseActorIds } from "../../src/infrastructure/actor-pause.js";
import { DataKey, ErasureAction } from "../../src/infrastructure/data-map.js";
import { ErasureKind, type StoreErasure } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import {
  erasedTurns,
  ownedThreadsOf,
  reachedRuns,
  withErasedHistory,
} from "../../src/infrastructure/turn-store-erase.js";
import {
  StatusTrigger,
  ThreadStatus,
  type ThreadStatusTransition,
} from "../../src/turns/status-transition.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const none: StoreErasure = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };

describe("#1471: a Turn store that tells no database", () => {
  it("cannot erase, owns no threads and reaches no runs", async () => {
    const scope = { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" } as const;
    await expect(
      erasedTurns(
        {},
        { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) },
        undefined,
      ),
    ).rejects.toThrow("this Turn store cannot erase");
    expect(ownedThreadsOf({}, scope)).toStrictEqual([]);
    expect(await reachedRuns({}, scope, { limit: 5 })).toStrictEqual({ items: [] });
  });
});

describe("#1471: the thread status history of the in-memory log under an erasure", () => {
  const seeded = () => {
    const database = new InMemoryDatabase();
    const row: ThreadStatusTransition = {
      tenantId: "acme",
      threadId: "t",
      seq: 1,
      fromStatus: null,
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Start,
      actor: "emp-1",
      at: new Date(0),
    };
    database.statusTransitions.set("acme\u0000t-1", [row]);
    database.statusTransitions.set("acme\u0000t-2", [row, row]);
    database.statusTransitions.set("acme\u0000t-9", [row]);
    database.statusTransitions.set("other\u0000t-1", [row]);
    return database;
  };

  it("is dropped for the threads of an owner it is told, and the count is added to the store's own", () => {
    const database = seeded();
    const scope = { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" } as const;
    const done = withErasedHistory(
      database,
      { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) },
      none,
      ["t-1", "t-2"],
    );
    expect(done.erased).toStrictEqual({ thread_status_transitions: 2 });
    expect([...database.statusTransitions.keys()].sort()).toStrictEqual([
      "acme\u0000t-9",
      "other\u0000t-1",
    ]);
    const again = withErasedHistory(
      database,
      { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) },
      { ...none, erased: { thread_status_transitions: 5 } },
      ["t-1"],
    );
    expect(again.erased).toStrictEqual({ thread_status_transitions: 5 });
  });

  it("is dropped for every thread of a tenant and no other tenant's", () => {
    const database = seeded();
    const scope = { kind: ErasureKind.Tenant, tenantId: "acme" } as const;
    const done = withErasedHistory(
      database,
      { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) },
      none,
    );
    expect(done.erased).toStrictEqual({ thread_status_transitions: 3 });
    expect([...database.statusTransitions.keys()]).toStrictEqual(["other\u0000t-1"]);
  });
});

describe("#1471: the actors a pause names", () => {
  const ring = new ActorKeyring({ key: "pause-key" });
  const pseudonym = ring.pseudonymOf("acme", "emp-1");
  const withAnswer = {
    ...pauseOf("p-1"),
    tenantId: "acme",
    assignees: ["emp-1", "emp-2"],
    status: PauseStatus.Resolved,
    answer: { decision: { approved: true }, actor: { id: "emp-1", orgId: "hq" } },
  };

  it("lists the assignees and the one who answered", () => {
    expect(pauseActorIds(withAnswer)).toStrictEqual(["emp-1", "emp-2", "emp-1"]);
    expect(pauseActorIds({ ...pauseOf("p-2"), assignees: ["emp-3"] })).toStrictEqual(["emp-3"]);
  });

  it("is kept under its pseudonym once the actor was anonymised, the same record when nothing applies", () => {
    const database = new InMemoryDatabase();
    database.actors.keyring = ring;
    const plain = { ...pauseOf("p-3"), tenantId: "acme", assignees: ["emp-9"] };
    expect(guardedPause(database.actors.guard, plain)).toBe(plain);
    expect(guardedPause(database.actors.guard, withAnswer)).toBe(withAnswer);
    database.actors.record(
      "acme",
      ring.rewritesOf("acme", "emp-1", { pseudonym, anonymiseOrgId: false }),
    );
    const kept = guardedPause(database.actors.guard, withAnswer);
    expect(kept.assignees).toStrictEqual([pseudonym, "emp-2"]);
    expect(kept.answer?.actor).toStrictEqual({ id: pseudonym, orgId: "hq" });
    const noAnswer = { ...pauseOf("p-4"), tenantId: "acme", assignees: ["emp-1"] };
    expect(guardedPause(database.actors.guard, noAnswer).assignees).toStrictEqual([pseudonym]);
    expect(guardedPause(database.actors.guard, plain)).toStrictEqual(plain);
  });
});

describe("#1471: the data map of the actor tables", () => {
  it("deletes both tables by tenant: the index with its actor ids, the rewrites with their hashes", () => {
    expect(Object.keys(ACTOR_COLLECTIONS)).toStrictEqual([
      "agboss_actor_index",
      "agboss_actor_rewrites",
    ]);
    for (const collection of Object.values(ACTOR_COLLECTIONS)) {
      expect(collection.erasure).toBe(ErasureAction.Delete);
      expect(collection.keys).toStrictEqual({ [DataKey.Tenant]: "tenant_id" });
    }
  });
});
