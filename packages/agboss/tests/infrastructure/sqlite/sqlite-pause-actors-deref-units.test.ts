/** #1471, #1492, #946, #786: unit tests for `sqlite-pause-notice-actors`, `dereferenced` on polls and reassignments, and `countDueActions`. */
import { describe, expect, it, vi } from "vitest";
import { anonymisingMap, type ActorGuardKeys } from "../../../src/core/actors/actor-guard.js";
import { ACTOR_REWRITES_TABLE, actorsOf } from "../../../src/core/actors/sqlite-actors.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import {
  dereferenced,
  rewrittenPause,
} from "../../../src/infrastructure/sqlite/sqlite-pause-notice-actors.js";
import { NO_RECIPIENTS, PauseStatus } from "../../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { seenOf } from "../../../src/infrastructure/pause-seen.js";
import {
  APPROVED_BY_MANAGER,
  pauseOf,
  RECIPIENTS,
} from "../../../src/testing/contracts/paused-execution-data.js";
import { seconds } from "../../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";
import { migrateTurnDatabase } from "../../../src/turns/index.js";
import { VirtualClock } from "../../../src/testing/clock.js";

const AT = new Date("2026-01-05T10:00:00.000Z");
const CLOCK = new VirtualClock(AT);
const PSEUDONYM = `anon:${"0a".repeat(16)}`;
const RING: ActorGuardKeys = {
  lookupHashesOf: (_tenantId, id) => [`h:${id}`],
  orgPseudonymOf: (_tenantId, org) => org,
  keyChecks: () => ["k"],
};

describe("#1471: sqlite-pause-notice-actors", () => {
  it("dereferenced skips querying when nothing was erased and skips updating mailboxes with no matching reference or unreadable JSON", () => {
    const conn = connectionTo(temporarySqlitePath());
    const repo = new SqlitePausedExecutionRepository(conn, CLOCK);
    expect(repo).toBeDefined();
    const db = conn.database;

    const prepareSpy = vi.spyOn(db, "prepare");
    dereferenced(
      db,
      { tenantId: "default", pauseId: "p-1" },
      { externalRef: "keep" },
      { externalRef: "keep" },
    );
    expect(prepareSpy).not.toHaveBeenCalled();
    prepareSpy.mockRestore();

    const insert = db.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES (?, ?, ?, ?, 0, 0, '2026-01-05T10:00:00.000Z', 0)`,
    );
    insert.run("default", "p-1", "r-other", JSON.stringify([{ previousExternalRef: "other" }]));
    insert.run("default", "p-1", "r-obj", JSON.stringify({ notAnArray: true }));
    insert.run("default", "p-1", "r-bad", "{not-json");
    insert.run("default", "p-1", "r-hit", JSON.stringify([{ previousExternalRef: "secret-ref" }]));

    const updateRuns: unknown[][] = [];
    const origPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.startsWith("UPDATE pause_notices")) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: Parameters<typeof origRun>) => {
          updateRuns.push(args);
          return origRun(...args);
        }) as typeof stmt.run;
      }
      return stmt;
    });

    dereferenced(db, { tenantId: "default", pauseId: "p-1" }, { externalRef: "secret-ref" }, {});
    expect(updateRuns).toHaveLength(1);
    expect(updateRuns[0]?.[3]).toBe("r-hit");

    const rows = origPrepare(
      "SELECT recipient, notices FROM pause_notices WHERE tenant_id = 'default' AND pause_id = 'p-1' ORDER BY recipient",
    ).all() as { recipient: string; notices: string }[];
    expect(rows.find((r) => r.recipient === "r-obj")?.notices).toBe('{"notAnArray":true}');
    expect(rows.find((r) => r.recipient === "r-bad")?.notices).toBe("{not-json");
    expect(rows.find((r) => r.recipient === "r-other")?.notices).toBe(
      JSON.stringify([{ previousExternalRef: "other" }]),
    );
    expect(rows.find((r) => r.recipient === "r-hit")?.notices).toBe("[{}]");
    conn.onDestroy();
  });

  it("rewrittenPause drops status and answer from the kept pause and handles missing answer text", () => {
    const conn = connectionTo(temporarySqlitePath());
    const repo = new SqlitePausedExecutionRepository(conn, CLOCK);
    expect(repo).toBeDefined();
    const map = anonymisingMap(RING, "default", {
      id: "alice",
      pseudonym: PSEUDONYM,
      anonymiseOrgId: false,
    });

    const kept = rewrittenPause(
      conn.database,
      {
        tenant_id: "default",
        pause_id: "p-1",
        status: PauseStatus.Pending,
        answer: null,
        pause: JSON.stringify({ ...pauseOf("p-1"), externalRef: "ref-1", assignees: ["alice"] }),
      },
      map,
    );
    expect("status" in kept).toBe(false);
    expect("answer" in kept).toBe(false);

    const withoutAnswer = rewrittenPause(
      conn.database,
      {
        tenant_id: "default",
        pause_id: "p-2",
        status: PauseStatus.Pending,
        answer: undefined,
        pause: JSON.stringify({ ...pauseOf("p-2"), externalRef: "ref-2", assignees: ["alice"] }),
      },
      map,
    );
    expect("status" in withoutAnswer).toBe(false);
    expect("answer" in withoutAnswer).toBe(false);
    conn.onDestroy();
  });

  it("dereferences queued mailbox notices when a poll resolves or a reassignment closes a pause with an anonymised actor", async () => {
    const conn = connectionTo(temporarySqlitePath());
    const repo = new SqlitePausedExecutionRepository(conn, CLOCK);
    const db = conn.database;
    actorsOf(db).keyring = RING;
    db.prepare(
      `INSERT INTO ${ACTOR_REWRITES_TABLE} (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("default", "h:alice", PSEUDONYM, 0, JSON.stringify(["k"]));

    // 1. Poll resolve: answer by anonymised actor clears externalRef from pause and mailbox notices
    const p1 = await repo.findOrCreateByStepKey({
      ...pauseOf("p-poll", "k-poll"),
      nextPollAt: AT,
    });
    await repo.markSentByTenantIdAndPauseId("default", p1.pauseId, RECIPIENTS, "secret-poll-ref");
    db.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES ('default', 'p-poll', 'r-1', ?, 0, 0, '2026-01-05T10:00:00.000Z', 0)`,
    ).run(JSON.stringify([{ previousExternalRef: "secret-poll-ref" }]));
    const claimed = await repo.claimPoll(
      "default",
      p1.pauseId,
      AT,
      new Date(AT.getTime() + seconds(30)),
      "tok-1",
    );
    if (claimed === undefined) throw new Error("poll should be claimed");
    await repo.resolveOnPollByTenantIdAndPauseId(
      "default",
      p1.pauseId,
      { ...APPROVED_BY_MANAGER, actor: { id: "alice" } },
      AT,
      NO_RECIPIENTS,
      "tok-1",
      { id: "alice" },
      seenOf(claimed),
    );
    const pollNotice = db
      .prepare("SELECT notices FROM pause_notices WHERE pause_id = 'p-poll' AND recipient = 'r-1'")
      .get() as { notices: string };
    expect(JSON.parse(pollNotice.notices)).toEqual([{}]);

    // 2. Reassignment: pause assigned to anonymised actor clears externalRef from closed pause and notices
    const p2 = await repo.findOrCreateByStepKey({
      ...pauseOf("p-re", "k-re"),
      assignees: ["alice"],
    });
    await repo.markSentByTenantIdAndPauseId("default", p2.pauseId, RECIPIENTS, "secret-re-ref");
    const sentP2 = await repo.findByTenantIdAndPauseId("default", p2.pauseId);
    if (sentP2 === undefined) throw new Error("p2 should exist");
    db.prepare(
      `INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead)
       VALUES ('default', 'p-re', 'r-2', ?, 0, 0, '2026-01-05T10:00:00.000Z', 0)`,
    ).run(JSON.stringify([{ previousExternalRef: "secret-re-ref" }]));
    const replaced = await repo.reassignByTenantIdAndPauseId(
      "default",
      p2.pauseId,
      {
        pauseId: "p-re-2",
        target: "other-target",
        channel: "other-channel",
        respondent: PauseRespondent.Delegate,
        assignees: ["bob"],
        reason: "handoff",
        seen: seenOf(sentP2),
      } as never,
      AT,
      NO_RECIPIENTS,
    );
    expect(replaced).toBeDefined();
    const reNotice = db
      .prepare("SELECT notices FROM pause_notices WHERE pause_id = 'p-re' AND recipient = 'r-2'")
      .get() as { notices: string };
    expect(JSON.parse(reNotice.notices)).toEqual([{}]);

    // 3. countDueActions on SQLite pause store (counts the due rows already written: polls/notices/reassigned)
    migrateTurnDatabase(db);
    expect(await repo.countDueActions(new Date(AT.getTime() + seconds(60)))).toBe(4);
    await repo.findOrCreateByStepKey({
      ...pauseOf("p-due", "k-due"),
      expiresAt: new Date(AT.getTime() + seconds(10)),
    });
    expect(await repo.countDueActions(new Date(AT.getTime() + seconds(60)))).toBe(4);
    conn.onDestroy();
  });
});
