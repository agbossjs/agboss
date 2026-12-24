/**
 * #1471 — the smaller parts of an actor's anonymisation in the stores: the in-memory history's scan, the pause record
 * as the guard keeps it, the declared collections of the actor tables, the mailboxes on a SQLite file, the key a store
 * is told, and the triggers that keep the index.
 */
import { describe, expect, it } from "vitest";
import { ActorGuard } from "../../src/core/actors/actor-guard.js";
import {
  ACTOR_INDEX_TABLE,
  BASELINE_ACTOR_TRIGGERS,
  NOTICES_ACTORS,
  TURN_ACTOR_TRIGGERS,
  actorsOf,
} from "../../src/core/actors/sqlite-actors.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { ACTOR_COLLECTIONS } from "../../src/infrastructure/actor-data-map.js";
import { guardedPause, pauseActorIds } from "../../src/infrastructure/actor-pause.js";
import { InMemoryActors } from "../../src/infrastructure/in-memory-actors.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { anonymised, bound, guarded } from "../../src/infrastructure/in-memory-history-actors.js";
import {
  guardedMailbox,
  indexedNotices,
} from "../../src/infrastructure/sqlite/sqlite-pause-notice-actors.js";
import {
  anonymisingHistory,
  anonymisingPauses,
  bindingKeyring,
} from "../../src/infrastructure/sqlite/sqlite-actor-stores.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const ring = new ActorKeyring({ key: "k2" });
const pseudonym = ring.pseudonymOf("t", "emp-7");
const rewrite = (anonymiseOrgId = false) => ({
  lookupHash: ring.lookupHashesOf("t", "emp-7")[0] ?? "",
  pseudonym,
  anonymiseOrgId,
  keyChecks: ring.keyChecks(),
});
const request = (anonymiseOrgId = false) => ({
  tenantId: "t",
  actorId: "emp-7",
  keyring: ring,
  rewrite: rewrite(anonymiseOrgId),
});

const history = (tenantId: string, id: string) =>
  ({
    tenantId,
    pauses: [{ actor: { id, orgId: "acme" }, assignees: [id] }],
    children: [],
  }) as never;

describe("#1471: the in-memory history's anonymisation", () => {
  it("rewrites the tenant's records that name the actor, counts them, records the rewrite", () => {
    const database = new InMemoryDatabase();
    database.executionHistory.set("a", history("t", "emp-7"));
    database.executionHistory.set("b", history("t", "emp-8"));
    database.executionHistory.set("c", history("other", "emp-7"));
    database.executionHistory.set("d", { tenantId: "t", pauses: [], children: [] } as never);
    const untouched = [database.executionHistory.get("b"), database.executionHistory.get("d")];
    expect(anonymised(database, request())).toEqual({ execution_history: 1 });
    expect([database.executionHistory.get("b"), database.executionHistory.get("d")]).toEqual(
      untouched,
    );
    expect(database.executionHistory.get("b")).toBe(untouched[0]);
    expect(database.executionHistory.get("d")).toBe(untouched[1]);
    expect(database.executionHistory.get("a")).toEqual(history("t", pseudonym));
    expect(database.executionHistory.get("b")).toEqual(history("t", "emp-8"));
    expect(database.executionHistory.get("c")).toEqual(history("other", "emp-7"));
    expect(database.actors.recordOf("t", ring.lookupHashesOf("t", "emp-7"))?.pseudonym).toBe(
      pseudonym,
    );
  });

  it("a record that names the pseudonym only is rewritten when the organisation is asked for, and counts none", () => {
    const database = new InMemoryDatabase();
    database.executionHistory.set("a", history("t", pseudonym));
    const named = database.executionHistory.get("a");
    expect(anonymised(database, request(false))).toEqual({ execution_history: 0 });
    expect(database.executionHistory.get("a")).toBe(named);
    database.executionHistory.set("e", history("t", "emp-8"));
    const other = database.executionHistory.get("e");
    anonymised(database, request(true));
    expect(database.executionHistory.get("e")).toBe(other);
    expect(anonymised(database, request(true))).toEqual({ execution_history: 0 });
    expect(database.executionHistory.get("a")).toEqual({
      tenantId: "t",
      pauses: [
        {
          actor: { id: pseudonym, orgId: ring.orgPseudonymOf("t", "acme") },
          assignees: [pseudonym],
        },
      ],
      children: [],
    });
  });

  it("is told its key, and keeps an anonymised actor out of a record written afterwards", () => {
    const database = new InMemoryDatabase();
    bound(() => database)(ring);
    expect(database.actors.keyring).toBe(ring);
    anonymised(database, request());
    expect(guarded(database, history("t", "emp-7"))).toEqual(history("t", pseudonym));
    expect(guarded(database, history("other", "emp-7"))).toEqual(history("other", "emp-7"));
  });
});

describe("#1471: a pause record as the guard keeps it", () => {
  const pause = (answer?: object) =>
    ({
      tenantId: "t",
      assignees: ["emp-7"],
      trail: [],
      ...(answer === undefined ? {} : { answer }),
    }) as never;
  const guardOf = (anonymisedActors: boolean) => {
    const book = new InMemoryActors();
    if (anonymisedActors) book.record("t", ring.rewritesOf("t", "emp-7", rewrite()));
    return new ActorGuard(book, () => ring);
  };

  it("leaves a pause with no rewrite as it is, with no answer key made up", () => {
    expect(guardedPause(guardOf(false), pause())).toStrictEqual(pause());
    expect(guardedPause(guardOf(false), pause({ actor: { id: "emp-7" } }))).toStrictEqual(
      pause({ actor: { id: "emp-7" } }),
    );
  });

  it("replaces the actor in the assignees and the answer", () => {
    expect(guardedPause(guardOf(true), pause())).toStrictEqual({
      tenantId: "t",
      assignees: [pseudonym],
      trail: [],
    });
    expect(
      guardedPause(guardOf(true), pause({ actor: { id: "emp-7" }, decision: "emp-7" })),
    ).toStrictEqual({
      tenantId: "t",
      assignees: [pseudonym],
      trail: [],
      answer: { actor: { id: pseudonym }, decision: "emp-7" },
    });
  });

  it("names the actors of a pause: its assignees and trail, then who answered", () => {
    expect(pauseActorIds(pause())).toEqual(["emp-7"]);
    expect(pauseActorIds(pause({ actor: { id: "emp-9" } }))).toEqual(["emp-7", "emp-9"]);
  });
});

describe("#1471: the declared actor collections", () => {
  it("are the index (by tenant, with the actor id an identity) and the rewrites (by tenant, no identity)", () => {
    expect(ACTOR_COLLECTIONS).toEqual({
      agboss_actor_index: {
        erasure: "delete",
        keys: { tenant: "tenant_id" },
        columns: { actor_id: "identity", tenant_id: "none", store: "none", ref: "none" },
        actorColumns: ["actor_id"],
      },
      agboss_actor_rewrites: {
        erasure: "delete",
        keys: { tenant: "tenant_id" },
        columns: {
          tenant_id: "none",
          lookup_hash: "none",
          pseudonym: "none",
          anonymise_org_id: "none",
          key_checks: "none",
        },
      },
    });
  });

  it("the mailboxes are read from their notices column, and the triggers are statements apart", () => {
    expect(NOTICES_ACTORS).toEqual({
      store: "pause_notices",
      keys: ["pause_id"],
      columns: [{ name: "notices", shape: "notices" }],
    });
    for (const triggers of [BASELINE_ACTOR_TRIGGERS, TURN_ACTOR_TRIGGERS]) {
      expect(triggers).not.toContain("END;CREATE");
      expect(triggers.split("END;\nCREATE TRIGGER").length).toBe(
        triggers.split("CREATE TRIGGER").length - 1,
      );
    }
    // #1843: a settled call's operator, gone with its row or with its settlement
    expect(BASELINE_ACTOR_TRIGGERS).toContain("agboss_actor_index_outbound_calls_delete");
    expect(BASELINE_ACTOR_TRIGGERS).toContain("agboss_actor_index_outbound_calls_unsettled");
    expect(BASELINE_ACTOR_TRIGGERS.split("CREATE TRIGGER").length - 1).toBe(7);
    expect(TURN_ACTOR_TRIGGERS.split("CREATE TRIGGER").length - 1).toBe(2);
  });
});

describe("#1471: the mailboxes and the stores of a SQLite file", () => {
  const file = () => connectionTo(temporarySqlitePath());
  const box = (notices: object[]) =>
    ({ tenantId: "t", pauseId: "p1", recipient: "r1", notices }) as never;

  it("keeps an anonymised actor out of a mailbox, and indexes the actors the pause's mailboxes name", () => {
    const { database } = file();
    const actors = actorsOf(database);
    actors.keyring = ring;
    expect(guardedMailbox(database, box([{ actor: { id: "emp-7" } }]))).toEqual(
      box([{ actor: { id: "emp-7" } }]),
    );
    database
      .prepare("INSERT INTO agboss_actor_rewrites VALUES ('t', ?, ?, 0, ?)")
      .run(ring.lookupHashesOf("t", "emp-7")[0] ?? "", pseudonym, JSON.stringify(ring.keyChecks()));
    expect(guardedMailbox(database, box([{ actor: { id: "emp-7" } }]))).toEqual(
      box([{ actor: { id: pseudonym } }]),
    );
    const insert = database.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES ('t', 'p1', ?, ?, 0, 0, 'x', 0)`,
    );
    insert.run("r1", JSON.stringify([{ actor: { id: "emp-8" } }]));
    insert.run("r2", "{not json");
    insert.run("r3", JSON.stringify([{ assignees: ["emp-9"] }]));
    actors.index(NOTICES_ACTORS, "t", ["p1"], ["stale"]);
    indexedNotices(database, "t", "p1");
    expect(
      database
        .prepare(
          `SELECT actor_id FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = 't' AND store = 'pause_notices' ORDER BY actor_id`,
        )
        .all(),
    ).toEqual([{ actor_id: "emp-8" }, { actor_id: "emp-9" }]);
  });

  it("is told its key, and anonymises the tables of the pause and of the history store", async () => {
    const connection = file();
    bindingKeyring(() => connection)(ring);
    expect(actorsOf(connection.database).keyring).toBe(ring);
    expect(await anonymisingPauses(() => connection)(request())).toEqual({
      pauses: 0,
      pause_notices: 0,
      paused_executions: 0,
    });
    expect(await anonymisingHistory(() => connection)(request())).toEqual({ execution_history: 0 });
  });
});
