/**
 * #1471 (pauses-sqlite shard) — the actor index of the SQLite pause rows and mailboxes: a pause written names its
 * assignees and its answer's actor in the index, in the statement group that writes it; a write that did not take
 * (the row was no longer what the caller read) indexes nothing; a mailbox written indexes the actors of all the
 * pause's mailboxes, a row that does not read naming none.
 */
import { describe, expect, it } from "vitest";
import { NOTICES_ACTORS, PAUSES_ACTORS, actorsOf } from "../../../src/core/actors/sqlite-actors.js";
import { PauseStatus } from "../../../src/infrastructure/pause-record.js";
import { SqlitePauseNoticeRows } from "../../../src/infrastructure/sqlite/sqlite-pause-notice-rows.js";
import { SqlitePauseRows } from "../../../src/infrastructure/sqlite/sqlite-pause-row-statements.js";
import { pauseOf } from "../../../src/testing/contracts/paused-execution-data.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const file = () => connectionTo(temporarySqlitePath()).database;
const indexRows = (db: ReturnType<typeof file>) =>
  db
    .prepare("SELECT actor_id, store, ref FROM agboss_actor_index ORDER BY store, actor_id, ref")
    .all()
    .map((row) => [String(row.actor_id), String(row.store), String(row.ref)]);

describe("#1471: the index of a pause row", () => {
  const named = (assignees: string[], answer?: object) =>
    ({
      ...pauseOf("p-1", "run-1:p-1:1:call-1"),
      assignees,
      ...(answer === undefined ? {} : { answer }),
    }) as ReturnType<typeof pauseOf>;

  it("an insert names the pause's assignees under its id, and no other pause's", () => {
    const db = file();
    const rows = new SqlitePauseRows(db);
    rows.insert(named(["emp-7", "emp-8"]));
    expect(indexRows(db)).toEqual([
      ["emp-7", "pauses", '["p-1"]'],
      ["emp-8", "pauses", '["p-1"]'],
    ]);
    expect(actorsOf(db).refsOf(PAUSES_ACTORS, "default", "emp-7", { limit: 5 })).toEqual([["p-1"]]);
  });

  it("a write that took indexes what the pause names now; one that did not take indexes nothing", () => {
    const db = file();
    const rows = new SqlitePauseRows(db);
    const first = named(["emp-7"]);
    rows.insert(first);
    const answered = {
      ...first,
      status: PauseStatus.Resolved,
      answer: { decision: { approved: true }, actor: { id: "emp-9" } },
    };
    expect(rows.write(answered as never, PauseStatus.Resolved)).toBe(false);
    expect(indexRows(db)).toEqual([["emp-7", "pauses", '["p-1"]']]);
    expect(rows.write(answered as never, first.status)).toBe(true);
    expect(indexRows(db)).toEqual([
      ["emp-7", "pauses", '["p-1"]'],
      ["emp-9", "pauses", '["p-1"]'],
    ]);
  });
});

describe("#1471: the index of a pause's mailboxes", () => {
  const box = (recipient: string, notices: object[]) =>
    ({
      tenantId: "default",
      pauseId: "p-1",
      recipient,
      notices,
      delivered: 0,
      attempts: 0,
      nextAttemptAt: new Date(0),
      isDead: false,
    }) as never;

  it("a mailbox written indexes the actors of all the pause's mailboxes, an unreadable row none", () => {
    const db = file();
    const rows = new SqlitePauseNoticeRows(db);
    rows.put(box("channel:a", [{ kind: "closed", actor: { id: "emp-7" }, assignees: ["emp-8"] }]));
    db.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES ('default', 'p-1', 'channel:b', '{not json', 0, 0, 'x', 0)`,
    ).run();
    rows.put(box("channel:c", [{ kind: "closed", previousAssignees: ["emp-9"] }]));
    expect(indexRows(db)).toEqual([
      ["emp-7", "pause_notices", '["p-1"]'],
      ["emp-8", "pause_notices", '["p-1"]'],
      ["emp-9", "pause_notices", '["p-1"]'],
    ]);
    expect(actorsOf(db).refsOf(NOTICES_ACTORS, "default", "emp-9", { limit: 5 })).toEqual([
      ["p-1"],
    ]);
  });
});
