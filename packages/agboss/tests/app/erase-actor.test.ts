/**
 * #1471 (ADR-0037, #1453 decisions 46, 118 and 122) — `app.eraseData({ actorId })` over the six actor-bearing stores, on
 * the in-memory defaults and on SQLite: every record that named the actor names one tenant-scoped pseudonym instead;
 * the decisions, their times, every other actor and every other tenant are as they were; a write that comes later never
 * brings the id back; a search of the file's raw bytes finds nothing; a sole assignee of an open pause refuses the request.
 */
import { describe, expect, it } from "vitest";
import { ErasureBlockedByPausesError, ErasureNoKeyError } from "../../src/app/erase-scope.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { usd } from "../../src/units/index.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { waitingPauseOf } from "../../src/run/waiting-pauses.js";
import {
  MID,
  RECIPIENTS,
  pausedRunOf,
  pauseOf,
} from "../../src/testing/contracts/paused-execution-data.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { ExecutionHistoryRecord } from "../../src/infrastructure/execution-history.repository.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { BACKENDS, KEY, eraseActor, type ActorBackend } from "./erase-actor.fixture.js";

const ACTOR = "emp-7";
const ORG = "acme-corp";
const trailOf = (at: PauseRecord["trail"][number]["at"]): PauseRecord["trail"] => [
  { action: "opened", at, target: "refund-tool-approval", channel: "refund-approval-channel" },
  {
    action: "reassigned",
    at,
    target: "refund-tool-approval",
    actor: { id: ACTOR, orgId: ORG },
    assignees: [ACTOR, "emp-8"],
  },
];

/** The thread each tenant's seed made: where its status log is read. */
const seededThread = new Map<string, string>();

/** What a tenant's six stores hold of `ACTOR` (and of another actor, to say it stays). */
async function seed(backend: ActorBackend, tenantId: string): Promise<void> {
  const { pauses, history, records } = backend;
  const at = new Date("2026-01-05T09:00:00.000Z");
  const open = { ...pauseOf("p1", `run-1:s:1:${tenantId}-a`), tenantId };
  await pauses.findOrCreateByStepKey({
    ...open,
    pauseId: `${tenantId}-p1`,
    assignees: [ACTOR, "emp-8"],
    trail: trailOf(at),
  });
  await pauses.findOrCreateByStepKey({
    ...pauseOf("p2", `run-1:s:1:${tenantId}-b`),
    tenantId,
    pauseId: `${tenantId}-p2`,
    assignees: ["emp-9"],
  });
  await pauses.resolveByTenantIdAndPauseId(
    tenantId,
    `${tenantId}-p2`,
    { decision: { approved: true }, actor: { id: ACTOR, orgId: ORG } },
    MID,
    RECIPIENTS,
  );
  const waiting = await pauses.findByTenantIdAndPauseId(tenantId, `${tenantId}-p1`);
  const run = pausedRunOf(`${tenantId}-thread`);
  await pauses.save({
    ...run,
    run: { ...run.run, tenantId, pending: waiting === undefined ? [] : [waitingPauseOf(waiting)] },
  });
  await history.save(
    recordOf(`${tenantId}-e1`, {
      tenantId,
      pauses: [answerOf(ACTOR, true, "k1"), answerOf("emp-8", false, "k2")],
    }),
  );
  await records.savePauseAnswer(tenantId, "run-1", answerOf(ACTOR, true, "k3"));
  const thread = await records.createThread({ workflow: "wf", tenantId });
  seededThread.set(tenantId, thread);
  await records.append(
    {
      runId: null,
      threadId: thread,
      tenantId,
      workflow: "wf",
      task: "do",
      replyWith: "r",
      status: "running",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
      promptVersion: "v1",
      modelVersion: "m",
      replayOf: null,
      configVersion: null,
      configHash: null,
    },
    { actor: ACTOR, reason: "operator asked" },
  );
}

/** Every place a store shows an actor, as text: the pauses, the run, the history, the answers, the status log. */
async function shown(backend: ActorBackend, tenantId: string): Promise<string> {
  const { pauses, history, records } = backend;
  const found = await Promise.all([
    pauses.findByTenantIdAndPauseId(tenantId, `${tenantId}-p1`),
    pauses.findByTenantIdAndPauseId(tenantId, `${tenantId}-p2`),
    pauses.findByTenantIdAndThreadId(tenantId, `${tenantId}-thread`),
    history.findByTenantIdAndExecutionId(tenantId, `${tenantId}-e1`),
    records.findPauseAnswersByTenantIdAndRootExecutionId(tenantId, "run-1"),
  ]);
  const threads = await records.statusHistory(tenantId, seededThread.get(tenantId) ?? "");
  return JSON.stringify([found, threads]);
}

/** The reference of an answered pause, as the answer log and the history show it. */
const REFERENCE = ',"externalRef":"JIRA-17"';

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: erasing an actor (%s)",
  (_name, make) => {
    it("replaces the id by one pseudonym in every store, and changes nothing else", async () => {
      const backend = make();
      await seed(backend, "acme");
      await seed(backend, "other");
      const before = await shown(backend, "acme");
      expect(before).toContain(ACTOR);

      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });

      const pseudonym = KEY.pseudonymOf("acme", ACTOR);
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.selector).toStrictEqual({ tenantId: "acme", actorPseudonym: pseudonym });
      const after = await shown(backend, "acme");
      expect(after).not.toContain(ACTOR);
      expect(after).toContain(pseudonym);
      // the decisions, the times and the other actors are as they were; of the three references — its answer's and emp-8's in
      // the history, its own in the log — only emp-8's stays (#1867)
      const parts = before.split(REFERENCE);
      expect(parts).toHaveLength(4);
      const [head, betweenAnswers, untilLog, rest] = parts;
      expect(after.replaceAll(pseudonym, ACTOR)).toBe(
        [head, betweenAnswers, REFERENCE, untilLog, rest].join(""),
      );
      // another tenant is untouched
      expect(await shown(backend, "other")).toContain(ACTOR);
    });

    it("the file's raw bytes hold the id only for the tenant that was not erased", async () => {
      const backend = make();
      await seed(backend, "acme");
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(backend.fileHolds(ACTOR)).not.toBe(true);
      expect(backend.fileHolds(KEY.pseudonymOf("acme", ACTOR))).not.toBe(false);
    });
  },
);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: what an actor request keeps and what comes after it (%s)",
  (_name, make) => {
    it("a write that names the actor afterwards keeps the pseudonym: the pause, the answer, the history and the log", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      await seed(backend, "acme");
      const after = await shown(backend, "acme");
      expect(after).not.toContain(ACTOR);
      expect(after).toContain(KEY.pseudonymOf("acme", ACTOR));
      // another tenant's write names the id as it is
      await seed(backend, "other");
      expect(await shown(backend, "other")).toContain(ACTOR);
    });

    it("the thread status history names the pseudonym where it named the actor", async () => {
      const backend = make();
      await seed(backend, "acme");
      const thread = seededThread.get("acme") ?? "";
      expect(
        (await backend.records.statusHistory("acme", thread)).map((row) => row.actor),
      ).toContain(ACTOR);
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      const rows = await backend.records.statusHistory("acme", thread);
      expect(rows.map((row) => row.actor)).toStrictEqual([KEY.pseudonymOf("acme", ACTOR)]);
      expect(rows.map((row) => row.reason)).toStrictEqual(["operator asked"]);
    });

    it("the organisation stays unless the request asks, and once asked the actor's later writes follow", async () => {
      const kept = make();
      await seed(kept, "acme");
      await eraseActor(kept, { tenantId: "acme", actorId: ACTOR });
      expect(await shown(kept, "acme")).toContain(ORG);

      const backend = make();
      await seed(backend, "acme");
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true });
      const org = KEY.orgPseudonymOf("acme", ORG);
      const shownNow = await shown(backend, "acme");
      expect(shownNow).not.toContain(ORG);
      expect(shownNow).toContain(org);
      await seed(backend, "acme");
      expect(await shown(backend, "acme")).not.toContain(ORG);
    });

    it("a record's pauses at every depth of its children are anonymised, and the file holds no id", async () => {
      const backend = make();
      const leaf = { pauses: [answerOf(ACTOR, true, "deep-1")], children: [] };
      const mid = { pauses: [], children: [leaf, { pauses: [], children: [leaf] }] };
      await backend.history.save(
        asFixture<ExecutionHistoryRecord>({
          ...recordOf("root", { tenantId: "acme" }),
          children: [mid],
        }),
      );
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      // the SQLite read validates a child's whole shape, which this fixture does not build: its bytes are read instead
      if (backend.name === "in-memory")
        expect(
          JSON.stringify(await backend.history.findByTenantIdAndExecutionId("acme", "root")),
        ).not.toContain(ACTOR);
      expect(backend.fileHolds(ACTOR)).not.toBe(true);
    });

    it("a later request that raises anonymiseOrgId replaces the organisation of an actor already replaced", async () => {
      const backend = make();
      await seed(backend, "acme");
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(await shown(backend, "acme")).toContain(ORG);
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true });
      const now = await shown(backend, "acme");
      expect(now).not.toContain(ORG);
      expect(now).toContain(KEY.orgPseudonymOf("acme", ORG));
      expect(backend.fileHolds(ORG)).not.toBe(true);
    });

    it("a second request for the same actor changes nothing and is not an error", async () => {
      const backend = make();
      await seed(backend, "acme");
      const first = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      const settled = await shown(backend, "acme");
      const second = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(second.status).toBe(EraseStatus.Completed);
      expect(second.jobId).not.toBe(first.jobId);
      expect(await shown(backend, "acme")).toBe(settled);
      for (const done of Object.values(second.stores))
        expect(Object.values(done.anonymised ?? {}).reduce((sum, count) => sum + count, 0)).toBe(0);
    });

    it("an actor nobody names is a report of zeros, not an error", async () => {
      const backend = make();
      await seed(backend, "acme");
      const report = await eraseActor(backend, { tenantId: "acme", actorId: "ghost-1" });
      expect(report.status).toBe(EraseStatus.Completed);
      expect(await shown(backend, "acme")).toContain(ACTOR);
    });

    it("the request's job keeps the lookup hash and the pseudonym, never the id, and no sealed id once it ends", async () => {
      const backend = make();
      await seed(backend, "acme");
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      const job = await backend.leases.erasureJobOf(report.jobId);
      expect(job?.sealedActorId).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain(ACTOR);
      expect(JSON.stringify(report)).not.toContain(ACTOR);
      expect(report.stores.pausedExecutions?.anonymised?.pauses).toBe(2);
      expect(report.stores.executionHistory?.anonymised?.execution_history).toBe(1);
      expect(report.stores.records?.anonymised?.pause_answers).toBe(1);
    });

    it("a dry run changes nothing and opens no job", async () => {
      const backend = make();
      await seed(backend, "acme");
      const before = await shown(backend, "acme");
      const report = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { dryRun: true },
      );
      expect(report.status).toBe(EraseStatus.DryRun);
      expect(report.jobId).toBe("");
      expect(await shown(backend, "acme")).toBe(before);
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("moves the open pauses the actor is the one assignee of, and anonymises the rest", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey({
        ...pauseOf("solo", "run-1:s:1:solo"),
        tenantId: "acme",
        assignees: [ACTOR],
      });
      const moved: string[][] = [];
      const report = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        {
          reassign: (tenantId, pauseId, assignee) => {
            moved.push([tenantId, pauseId, assignee]);
            return Promise.resolve();
          },
        },
      );
      expect(moved).toStrictEqual([["acme", "solo", "emp-9"]]);
      expect(report.status).toBe(EraseStatus.Completed);
      expect(
        (await backend.pauses.findByTenantIdAndPauseId("acme", "solo"))?.assignees,
      ).toStrictEqual([KEY.pseudonymOf("acme", ACTOR)]);
    });
  },
);

describe("#1471: an actor request that cannot run", () => {
  it("refuses an instance with no key before anything changes", async () => {
    const backend = BACKENDS[0]?.();
    if (backend === undefined) throw new Error("a backend");
    await expect(
      eraseActor(backend, { actorId: ACTOR }, undefined, { keyring: undefined }),
    ).rejects.toThrow(ErasureNoKeyError);
  });

  it("names the open pauses it is the one assignee of, never in the message", async () => {
    const backend = BACKENDS[0]?.();
    if (backend === undefined) throw new Error("a backend");
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf("only", "run-1:s:1:only"),
      assignees: [ACTOR],
      status: PauseStatus.Pending,
    });
    const refused = await eraseActor(backend, { actorId: ACTOR }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ErasureBlockedByPausesError);
    expect((refused as ErasureBlockedByPausesError).pauseIds).toStrictEqual(["only"]);
    expect((refused as Error).message).not.toContain("only");
  });
});
