/**
 * #1471 (#1453 decision 122) — `agboss_actor_index` on a SQLite file: each of the six actor-bearing tables writes it in the
 * statements that write its row, `AFTER DELETE` triggers drop what a deleted row indexed, a re-written row is indexed by the
 * ids it names now, an anonymisation leaves no row for the raw id, and a tenant's erasure takes the index and the
 * rewrites while an owner's or a thread's leaves the rewrites (and says nothing of the index).
 */
import { describe, expect, it } from "vitest";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { usd } from "../../src/units/index.js";
import { ErasureKind, type ErasureTarget } from "../../src/infrastructure/execution-erasure.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { actorsOf } from "../../src/core/actors/sqlite-actors.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import {
  MID,
  RECIPIENTS,
  pausedRunOf,
  pauseOf,
} from "../../src/testing/contracts/paused-execution-data.js";
import { KEY, eraseActor, inMemoryBackend, sqliteBackend } from "../app/erase-actor.fixture.js";
import { waitingPauseOf } from "../../src/run/waiting-pauses.js";

const rowsOf = (database: ReturnType<typeof sqliteBackend>["connection"], actor: string) =>
  (
    database?.database
      .prepare(
        "SELECT store, ref FROM agboss_actor_index WHERE tenant_id = 'acme' AND actor_id = ? ORDER BY store, ref",
      )
      .all(actor) ?? []
  ).map((row) => `${String(row.store)} ${String(row.ref)}`);

describe("#1471: the actor index of a SQLite file", () => {
  it("each store writes the rows that name an actor, in its own store and by the row's key", async () => {
    const backend = sqliteBackend();
    const { pauses, history, records } = backend;
    await pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7"],
    });
    await pauses.findOrCreateByStepKey({
      ...pauseOf("p2", "run-1:s:1:b"),
      tenantId: "acme",
      assignees: ["emp-9"],
    });
    await pauses.resolveByTenantIdAndPauseId(
      "acme",
      "p2",
      { decision: { ok: true }, actor: { id: "emp-7" } },
      MID,
      RECIPIENTS,
    );
    const waiting = await pauses.findByTenantIdAndPauseId("acme", "p1");
    const run = pausedRunOf("thread-1");
    await pauses.save({
      ...run,
      run: {
        ...run.run,
        tenantId: "acme",
        pending: waiting === undefined ? [] : [waitingPauseOf(waiting)],
      },
    });
    await history.save(
      recordOf("e1", { tenantId: "acme", pauses: [answerOf("emp-7", true, "k1")] }),
    );
    await records.savePauseAnswer("acme", "run-1", answerOf("emp-7", true, "k2"));
    const thread = await records.createThread({ workflow: "wf", tenantId: "acme" });
    await records.append(
      {
        runId: null,
        threadId: thread,
        tenantId: "acme",
        workflow: "wf",
        task: "t",
        replyWith: "r",
        status: "running",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
        promptVersion: "v",
        modelVersion: "m",
        replayOf: null,
        configVersion: null,
        configHash: null,
      },
      { actor: "emp-7" },
    );
    const rows = rowsOf(backend.connection, "emp-7");
    expect(rows.map((row) => row.split(" ")[0])).toStrictEqual([
      "execution_history",
      "pause_answers",
      "paused_executions",
      "pauses",
      "pauses",
      "thread_status_transitions",
    ]);
    expect(rows).toContain('pauses ["p1"]');
    expect(rows).toContain('pauses ["p2"]');
    expect(rows).toContain('execution_history ["e1"]');
    expect(rows).toContain('paused_executions ["thread-1"]');
    expect(rows).toContain('pause_answers ["run-1","k2"]');
    expect(rowsOf(backend.connection, "emp-9")).toStrictEqual(['pauses ["p2"]']);
  });

  it("a row written again is indexed by the ids it names now", async () => {
    const backend = sqliteBackend();
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7"],
    });
    expect(rowsOf(backend.connection, "emp-7")).toStrictEqual(['pauses ["p1"]']);
    await backend.history.save(
      recordOf("e1", { tenantId: "acme", pauses: [answerOf("emp-7", true, "k1")] }),
    );
    await backend.history.save(recordOf("e1", { tenantId: "acme", pauses: [] }));
    expect(rowsOf(backend.connection, "emp-7")).toStrictEqual(['pauses ["p1"]']);
  });

  it("a deleted row takes its index rows with it, by the trigger of its table", async () => {
    const backend = sqliteBackend();
    const { database } = backend.connection ?? { database: undefined };
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7"],
    });
    await backend.history.save(
      recordOf("e1", { tenantId: "acme", pauses: [answerOf("emp-7", true, "k1")] }),
    );
    await backend.records.savePauseAnswer("acme", "run-1", answerOf("emp-7", true, "k2"));
    expect(rowsOf(backend.connection, "emp-7")).toHaveLength(3);
    database?.exec("DELETE FROM pauses; DELETE FROM execution_history; DELETE FROM pause_answers");
    expect(rowsOf(backend.connection, "emp-7")).toStrictEqual([]);
  });

  it("a pause's mailboxes keep their index rows until the last mailbox is gone", () => {
    const database = sqliteBackend().connection?.database;
    if (database === undefined) throw new Error("a SQLite file");
    const mailbox = database.prepare(
      "INSERT INTO pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts, next_attempt_at, is_dead) VALUES ('acme', 'p1', ?, '[]', 0, 0, '2026-01-05T09:00:00.000Z', 0)",
    );
    mailbox.run("channel:a");
    mailbox.run("listener:b");
    database
      .prepare(
        "INSERT INTO agboss_actor_index (tenant_id, actor_id, store, ref) VALUES ('acme', 'emp-7', 'pause_notices', json_array('p1'))",
      )
      .run();
    const left = (): number =>
      Number(database.prepare("SELECT COUNT(*) AS n FROM agboss_actor_index").get()?.n);
    database.prepare("DELETE FROM pause_notices WHERE recipient = 'channel:a'").run();
    expect(left()).toBe(1);
    database.prepare("DELETE FROM pause_notices WHERE recipient = 'listener:b'").run();
    expect(left()).toBe(0);
  });

  it("after an anonymisation no index row names the raw id, and the pseudonym has the rows", async () => {
    const backend = sqliteBackend();
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7", "emp-8"],
    });
    await backend.history.save(
      recordOf("e1", { tenantId: "acme", pauses: [answerOf("emp-7", true, "k1")] }),
    );
    await eraseActor(backend, { tenantId: "acme", actorId: "emp-7" });
    expect(rowsOf(backend.connection, "emp-7")).toStrictEqual([]);
    expect(rowsOf(backend.connection, KEY.pseudonymOf("acme", "emp-7"))).toStrictEqual([
      'execution_history ["e1"]',
      'pauses ["p1"]',
    ]);
    expect(rowsOf(backend.connection, "emp-8")).toStrictEqual(['pauses ["p1"]']);
    const database = backend.connection?.database;
    if (database === undefined) throw new Error("a SQLite file");
    expect(actorsOf(database).indexedCount("acme", "emp-7")).toBe(0);
  });

  it("an anonymised actor's rewrite carries its tenant: the hash, the pseudonym and the flag, never the id", async () => {
    const backend = sqliteBackend();
    await eraseActor(backend, { tenantId: "acme", actorId: "emp-7" }, { anonymiseOrgId: true });
    const rows = (
      backend.connection?.database.prepare("SELECT * FROM agboss_actor_rewrites").all() ?? []
    ).map((row) => ({ ...row }));
    expect(rows).toStrictEqual([
      {
        tenant_id: "acme",
        lookup_hash: KEY.lookupHashesOf("acme", "emp-7")[0],
        pseudonym: KEY.pseudonymOf("acme", "emp-7"),
        anonymise_org_id: 1,
        key_checks: JSON.stringify(KEY.keyChecks()),
      },
    ]);
  });

  it("a rewrite is on record under every key of the instance, each with the checks of them all, never the id or a key", async () => {
    const backend = sqliteBackend();
    const rotated = new ActorKeyring({ key: "the-next-key", previousKey: "anonymisation-key" });
    await eraseActor(backend, { tenantId: "acme", actorId: "emp-7" }, undefined, {
      keyring: rotated,
    });
    const rows = (
      backend.connection?.database
        .prepare("SELECT lookup_hash, key_checks FROM agboss_actor_rewrites ORDER BY lookup_hash")
        .all() ?? []
    ).map((row) => ({ ...row }));
    expect(rows).toStrictEqual(
      [...rotated.lookupHashesOf("acme", "emp-7")].sort().map((lookup_hash) => ({
        lookup_hash,
        key_checks: JSON.stringify(rotated.keyChecks()),
      })),
    );
    expect(JSON.stringify(rows)).not.toContain("the-next-key");
  });

  it("a tenant's erasure takes the index and the rewrites; an owner's leaves the rewrites and names no collection it cannot select", async () => {
    const backend = sqliteBackend();
    const target = (kind: ErasureKind.Tenant | ErasureKind.Owner): ErasureTarget => ({
      scope:
        kind === ErasureKind.Tenant
          ? { kind, tenantId: "acme" }
          : { kind, tenantId: "acme", ownerId: "u-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7"],
      status: PauseStatus.Pending,
    });
    await eraseActor(
      backend,
      { tenantId: "acme", actorId: "emp-7" },
      { reassignOpenPausesTo: "emp-9" },
      { reassign: () => Promise.resolve() },
    );
    const owner = await backend.eraseData(target(ErasureKind.Owner));
    expect(owner.notSelected).not.toContain("agboss_actor_index");
    expect(owner.notSelected).not.toContain("agboss_actor_rewrites");
    expect(
      backend.connection?.database.prepare("SELECT COUNT(*) AS n FROM agboss_actor_rewrites").get()
        ?.n,
    ).toBe(1);
    const tenant = await backend.eraseData(target(ErasureKind.Tenant));
    expect(tenant.erased.agboss_actor_rewrites).toBe(1);
    expect(
      backend.connection?.database.prepare("SELECT COUNT(*) AS n FROM agboss_actor_rewrites").get()
        ?.n,
    ).toBe(0);
    expect(
      backend.connection?.database.prepare("SELECT COUNT(*) AS n FROM agboss_actor_index").get()?.n,
    ).toBe(0);
  });

  it("in memory a tenant's erasure drops the rewrites, so the id is written as it is again", async () => {
    const backend = inMemoryBackend();
    await eraseActor(backend, { tenantId: "acme", actorId: "emp-7" });
    await backend.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "acme" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("p1", "run-1:s:1:a"),
      tenantId: "acme",
      assignees: ["emp-7"],
    });
    expect((await backend.pauses.findByTenantIdAndPauseId("acme", "p1"))?.assignees).toStrictEqual([
      "emp-7",
    ]);
  });
});
