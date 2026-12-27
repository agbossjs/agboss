/**
 * #1471 — the anonymisation of one actor in the tables of a SQLite file, on the baseline file's own tables: the rows the
 * index names rewritten and re-indexed, by key columns of text and of integers, a mailbox row by its recipient, in
 * batches, the organisation in a pass of its own; and the rewrite table and index the guard and the batches read.
 */
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  NOTICES_ACTORS,
  PAUSES_ACTORS,
  TRANSITIONS_ACTORS,
  actorsOf,
  type ActorTable,
} from "../../src/core/actors/sqlite-actors.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import {
  anonymisedBatch,
  anonymisedOnSqlite,
} from "../../src/infrastructure/sqlite/sqlite-actor-anonymise.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const ring = new ActorKeyring({ key: "k2", previousKey: "k1" });
const pseudonym = ring.pseudonymOf("t", "emp-7");
const given = { tenantId: "t", actorId: "emp-7", pseudonym, anonymiseOrgId: false, keyring: ring };

const file = () => {
  const connection = connectionTo(temporarySqlitePath());
  return { connection, db: connection.database };
};

const transition = (db: DatabaseSync, thread: string, seq: number, actor: string): void => {
  db.prepare(
    `INSERT INTO thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at)
     VALUES ('t', ?, ?, 's', 'tr', ?, 'x')`,
  ).run(thread, seq, JSON.stringify(actor));
  actorsOf(db).index(TRANSITIONS_ACTORS, "t", [thread, seq], [actor]);
};

const actorsOfRows = (db: DatabaseSync, sql: string): string[] =>
  db
    .prepare(sql)
    .all()
    .map((row) => String(row.v));

const allIndexRows = (db: DatabaseSync): [string, string, string][] =>
  db
    .prepare("SELECT actor_id, store, ref FROM agboss_actor_index ORDER BY actor_id, ref")
    .all()
    .map((row) => [String(row.actor_id), String(row.store), String(row.ref)]);

describe("#1471: a batch of the anonymisation", () => {
  it("rewrites the rows the index names by an integer key, re-indexes them, and the delete trigger still finds them", () => {
    const { db } = file();
    for (const seq of [1, 2, 3]) transition(db, "th1", seq, "emp-7");
    transition(db, "th2", 1, "emp-8");
    expect(anonymisedBatch(db, TRANSITIONS_ACTORS, given)).toBe(3);
    expect(
      actorsOfRows(db, "SELECT actor AS v FROM thread_status_transitions ORDER BY thread_id, seq"),
    ).toEqual([
      JSON.stringify(pseudonym),
      JSON.stringify(pseudonym),
      JSON.stringify(pseudonym),
      '"emp-8"',
    ]);
    const actors = actorsOf(db);
    expect(actors.refsOf(TRANSITIONS_ACTORS, "t", "emp-7", { limit: 10 })).toEqual([]);
    expect(actors.refsOf(TRANSITIONS_ACTORS, "t", pseudonym, { limit: 10 })).toEqual([
      ["th1", 1],
      ["th1", 2],
      ["th1", 3],
    ]);
    expect(allIndexRows(db)).toEqual([
      [pseudonym, "thread_status_transitions", '["th1",1]'],
      [pseudonym, "thread_status_transitions", '["th1",2]'],
      [pseudonym, "thread_status_transitions", '["th1",3]'],
      ["emp-8", "thread_status_transitions", '["th2",1]'],
    ]);
    expect(anonymisedBatch(db, TRANSITIONS_ACTORS, given)).toBe(0);
    db.exec("DELETE FROM thread_status_transitions WHERE thread_id = 'th1'");
    expect(actors.indexedCount("t", pseudonym)).toBe(0);
    expect(actors.indexedCount("t", "emp-8")).toBe(1);
  });

  it("a page of refs starts after the offset, and takes at most a batch", () => {
    const { db } = file();
    for (const seq of [1, 2, 3]) transition(db, "th1", seq, "emp-7");
    const actors = actorsOf(db);
    expect(actors.refsOf(TRANSITIONS_ACTORS, "t", "emp-7", { limit: 2, offset: 1 })).toEqual([
      ["th1", 2],
      ["th1", 3],
    ]);
    expect(actors.refsOf(TRANSITIONS_ACTORS, "t", "emp-7", { limit: 1 })).toEqual([["th1", 1]]);
    expect(actors.refsOf(TRANSITIONS_ACTORS, "other", "emp-7", { limit: 9 })).toEqual([]);
    expect(actors.indexedCount("t", "emp-7")).toBe(3);
    expect(actors.indexedCount("other", "emp-7")).toBe(0);
  });

  it("leaves a row alone that the index names but that no longer does, and re-indexes it by what it names", () => {
    const { db } = file();
    transition(db, "th1", 1, "emp-8");
    actorsOf(db).index(TRANSITIONS_ACTORS, "t", ["th1", 1], ["emp-7"]);
    db.exec(`CREATE TABLE writes (n INTEGER);
      CREATE TRIGGER writes_logged AFTER UPDATE ON thread_status_transitions BEGIN INSERT INTO writes VALUES (1); END;`);
    expect(anonymisedBatch(db, TRANSITIONS_ACTORS, given)).toBe(1);
    expect(actorsOfRows(db, "SELECT COUNT(*) AS v FROM writes")).toEqual(["0"]);
    expect(actorsOf(db).refsOf(TRANSITIONS_ACTORS, "t", "emp-8", { limit: 5 })).toEqual([
      ["th1", 1],
    ]);
  });

  it("refuses to go on when a row it rewrote could not be written", () => {
    const { db } = file();
    transition(db, "th1", 1, "emp-7");
    db.exec(
      `CREATE TRIGGER write_refused BEFORE UPDATE ON thread_status_transitions BEGIN SELECT RAISE(IGNORE); END;`,
    );
    expect(() => anonymisedBatch(db, TRANSITIONS_ACTORS, given)).toThrow(
      "the thread_status_transitions row of an anonymised actor could not be written",
    );
  });

  it("a row whose two columns change is written in one statement, and indexed by every id it names", () => {
    const { db } = file();
    db.prepare(
      `INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, answer)
       VALUES ('t', 'p1', 's', 'r', 'resolved', 1, ?, ?)`,
    ).run(
      JSON.stringify({ assignees: ["emp-7", "emp-9"] }),
      JSON.stringify({ actor: { id: "emp-7" } }),
    );
    actorsOf(db).index(PAUSES_ACTORS, "t", ["p1"], ["emp-7", "emp-9"]);
    expect(anonymisedBatch(db, PAUSES_ACTORS, given)).toBe(1);
    expect(db.prepare("SELECT pause, answer FROM pauses").all()).toEqual([
      {
        pause: JSON.stringify({ assignees: [pseudonym, "emp-9"] }),
        answer: JSON.stringify({ actor: { id: pseudonym } }),
      },
    ]);
    expect(allIndexRows(db)).toEqual([
      [pseudonym, "pauses", '["p1"]'],
      ["emp-9", "pauses", '["p1"]'],
    ]);
  });

  const notice = (db: DatabaseSync, pause: string, recipient: string, actor: string): void => {
    db.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES ('t', ?, ?, ?, 0, 0, 'x', 0)`,
    ).run(pause, recipient, JSON.stringify([{ actor: { id: actor } }]));
  };

  it("a mailbox is one row by its recipient: the other recipients' rows of the pause are not touched", () => {
    const { db } = file();
    notice(db, "p1", "r1", "emp-7");
    notice(db, "p1", "r2", "emp-8");
    notice(db, "p1", "r3", "emp-7");
    actorsOf(db).index(NOTICES_ACTORS, "t", ["p1"], ["emp-7", "emp-8"]);
    expect(anonymisedBatch(db, NOTICES_ACTORS, given)).toBe(1);
    expect(
      actorsOfRows(db, "SELECT recipient || notices AS v FROM pause_notices ORDER BY recipient"),
    ).toEqual([
      `r1${JSON.stringify([{ actor: { id: pseudonym } }])}`,
      `r2${JSON.stringify([{ actor: { id: "emp-8" } }])}`,
      `r3${JSON.stringify([{ actor: { id: pseudonym } }])}`,
    ]);
  });
});

describe("#1471: an anonymisation in batches", () => {
  const pause = (db: DatabaseSync, index: number, orgId: string): void => {
    const id = `p${String(index).padStart(4, "0")}`;
    db.prepare(
      `INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, answer)
       VALUES ('t', ?, ?, 'r', 'resolved', 1, '{"assignees":[]}', ?)`,
    ).run(id, id, JSON.stringify({ actor: { id: "emp-7", orgId } }));
    actorsOf(db).index(PAUSES_ACTORS, "t", [id], ["emp-7"]);
  };

  const request = (anonymiseOrgId: boolean) => ({
    tenantId: "t",
    actorId: "emp-7",
    keyring: ring,
    rewrite: {
      lookupHash: ring.lookupHashesOf("t", "emp-7")[0] ?? "",
      pseudonym,
      anonymiseOrgId,
      keyChecks: ring.keyChecks(),
    },
  });

  const run = (
    connection: ReturnType<typeof file>["connection"],
    tables: ActorTable[],
    org: boolean,
  ) => anonymisedOnSqlite(connection, tables, request(org));

  it("drains a table of more rows than a batch, counts each row once, records the rewrite under every key", async () => {
    const { connection, db } = file();
    for (let seq = 1; seq <= 450; seq += 1) transition(db, "th1", seq, "emp-7");
    expect(await run(connection, [TRANSITIONS_ACTORS, PAUSES_ACTORS], false)).toEqual({
      thread_status_transitions: 450,
      pauses: 0,
    });
    expect(actorsOfRows(db, "SELECT DISTINCT actor AS v FROM thread_status_transitions")).toEqual([
      JSON.stringify(pseudonym),
    ]);
    expect(actorsOf(db).indexedCount("t", "emp-7")).toBe(0);
    expect(
      actorsOfRows(db, "SELECT lookup_hash AS v FROM agboss_actor_rewrites ORDER BY lookup_hash"),
    ).toEqual([...ring.lookupHashesOf("t", "emp-7")].sort());
  });

  it("when the organisation is asked for, one more pass rewrites it in every row, and counts none", async () => {
    const { connection, db } = file();
    for (let index = 0; index < 450; index += 1) pause(db, index, "acme");
    expect(await run(connection, [PAUSES_ACTORS], true)).toEqual({ pauses: 450 });
    const answers = actorsOfRows(db, "SELECT answer AS v FROM pauses");
    expect(answers).toHaveLength(450);
    const org = ring.orgPseudonymOf("t", "acme");
    for (const answer of answers)
      expect(JSON.parse(answer)).toEqual({ actor: { id: pseudonym, orgId: org } });
  });

  it("a table of exactly whole batches ends on the empty one", async () => {
    const { connection, db } = file();
    for (let index = 0; index < 400; index += 1) pause(db, index, "acme");
    expect(await run(connection, [PAUSES_ACTORS], true)).toEqual({ pauses: 400 });
    expect(
      actorsOfRows(db, "SELECT COUNT(*) AS v FROM pauses WHERE answer LIKE '%anon-org:%'"),
    ).toEqual(["400"]);
  });

  it("owes a file rewrite when only the second (organisation) pass changes rows, or when a stale index row is drained", async () => {
    const owedOf = (db: DatabaseSync): number =>
      Number(
        db.prepare("SELECT COALESCE(MAX(owed), 0) AS owed FROM agboss_file_rewrites").get()?.owed ??
          0,
      );

    const orgFile = file();
    pause(orgFile.db, 1, "acme");
    await run(orgFile.connection, [PAUSES_ACTORS], false);
    const owedBeforeOrg = owedOf(orgFile.db);
    await run(orgFile.connection, [PAUSES_ACTORS], true);
    expect(owedOf(orgFile.db)).toBeGreaterThan(owedBeforeOrg);

    const staleFile = file();
    staleFile.db
      .prepare(
        `INSERT INTO thread_status_transitions (tenant_id, thread_id, seq, to_status, trigger, actor, at)
         VALUES ('t', 'th-stale', 1, 's', 'tr', '"emp-8"', 'x')`,
      )
      .run();
    actorsOf(staleFile.db).index(TRANSITIONS_ACTORS, "t", ["th-stale", 1], ["emp-7"]);
    const owedBeforeStale = owedOf(staleFile.db);
    await run(staleFile.connection, [TRANSITIONS_ACTORS], false);
    expect(owedOf(staleFile.db)).toBeGreaterThan(owedBeforeStale);
  });

  it("without the organisation, the rows that name the pseudonym only are left", async () => {
    const { connection, db } = file();
    pause(db, 1, "acme");
    await run(connection, [PAUSES_ACTORS], false);
    expect(JSON.parse(actorsOfRows(db, "SELECT answer AS v FROM pauses")[0] ?? "")).toEqual({
      actor: { id: pseudonym, orgId: "acme" },
    });
  });
});

describe("#1471: the rewrite book of a SQLite file", () => {
  const record = (db: DatabaseSync, hash: string, org: number, checks: string[] = ["k"]) =>
    db
      .prepare("INSERT INTO agboss_actor_rewrites VALUES ('t', ?, ?, ?, ?)")
      .run(hash, `anon:${hash}`, org, JSON.stringify(checks));

  it("has rewrites only for a tenant that holds one", () => {
    const { db } = file();
    const { rewrites } = actorsOf(db);
    expect(rewrites.hasAny("t")).toBe(false);
    record(db, "h1", 0);
    expect(rewrites.hasAny("t")).toBe(true);
    expect(rewrites.hasAny("other")).toBe(false);
  });

  it("answers with the first hash's rewrite, and tells whether its organisation goes too", () => {
    const { db } = file();
    record(db, "old", 1);
    record(db, "new", 0);
    const { rewrites } = actorsOf(db);
    expect(rewrites.rewriteOf("t", ["new", "old"])).toEqual({
      pseudonym: "anon:new",
      anonymiseOrgId: false,
    });
    expect(rewrites.rewriteOf("t", ["old", "new"])).toEqual({
      pseudonym: "anon:old",
      anonymiseOrgId: true,
    });
    expect(rewrites.rewriteOf("t", ["zzz", "old"])).toEqual({
      pseudonym: "anon:old",
      anonymiseOrgId: true,
    });
    expect(rewrites.rewriteOf("t", ["zzz"])).toBeUndefined();
    expect(rewrites.rewriteOf("other", ["old"])).toBeUndefined();
  });

  it("a rewrite none of whose key checks is held is unreadable", () => {
    const { db } = file();
    record(db, "h1", 0, ["ka", "kb"]);
    const { rewrites } = actorsOf(db);
    expect(rewrites.hasUnreadable("t", ["kb"])).toBe(false);
    expect(rewrites.hasUnreadable("t", ["kx"])).toBe(true);
    expect(rewrites.hasUnreadable("other", ["kx"])).toBe(false);
  });
});
