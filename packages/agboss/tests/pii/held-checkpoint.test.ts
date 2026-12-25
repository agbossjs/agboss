/**
 * #1458 (the #1401 hold): a checkpoint no key opens holds the execution — the pass that reads it ends with
 * a typed paused outcome (`isHeld`, `holdReason`), no step runs, nothing is undone, the checkpoint is as it
 * was and the tree's fence is raised. `app.cancel` fails closed (`ExecutionError.HoldUndoBlocked`) and never
 * forgets the tree; `app.stop` overrides the hold and keeps a header-only record flagged `checkpointUnreadable`.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { HeldMailApplication, HOLD_KEY } from "./held-checkpoint.fixture.js";
import { approvedRecipients, MailerAgent, MailStart, SendApprovedEmail } from "./tokens.fixture.js";

const file = sqliteFilePerTest();
const approve = { approved: true };
const test = testWith(HeldMailApplication, { storage: "listed" });

afterEach(() => {
  vi.unstubAllEnvs();
  approvedRecipients.length = 0;
});
beforeEach(() => {
  vi.stubEnv(HOLD_KEY, "key-one");
});

/** One row of the tree's fence, read from the file. */
function fenceRowOf(rootExecutionId: string): Record<string, unknown> | undefined {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    return database
      .prepare("SELECT * FROM agboss_tree_fences WHERE root_execution_id = ?")
      .get(rootExecutionId);
  } finally {
    database.close();
  }
}

/** How many checkpoint rows the file holds for the root: what an end would have deleted. */
function checkpointRowsOf(rootExecutionId: string): number {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    return ["checkpoints", "checkpoint_writes"]
      .map((table) => {
        const row = database
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE root_id = ?`)
          .get(rootExecutionId) as { n: number } | undefined;
        return row?.n ?? 0;
      })
      .reduce((sum, n) => sum + n, 0);
  } finally {
    database.close();
  }
}

/** The key is lost: every sealed value of the root's checkpoints no longer opens (its ciphertext is damaged in place). */
function loseTheKeyOf(rootExecutionId: string): void {
  const database = new DatabaseSync(file.path);
  try {
    database
      .prepare(
        `UPDATE checkpoints SET checkpoint = CAST(replace(CAST(checkpoint AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)
         WHERE root_id = ?`,
      )
      .run(rootExecutionId);
    database
      .prepare(
        `UPDATE checkpoint_writes SET value = CAST(replace(CAST(value AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)
         WHERE root_id = ?`,
      )
      .run(rootExecutionId);
  } finally {
    database.close();
  }
}

/** The kept record of the root, as the file holds it. */
function keptRecordOf(executionId: string): Record<string, unknown> | undefined {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    const row = database
      .prepare("SELECT record FROM execution_history WHERE execution_id = ?")
      .get(executionId) as { record: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.record) as Record<string, unknown>);
  } finally {
    database.close();
  }
}

describe("#1458: a checkpoint no key opens holds the execution", () => {
  test("the resume ends paused and held: no step ran, the checkpoint stays, the fence rose, the thread is Held", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    const script = mockModel(MailerAgent);
    script.respondWith((request) => {
      const [token] = tokensIn(requestText(request), "email");
      return script.requests.length === 1
        ? callTool(SendApprovedEmail, { to: token ?? "", body: "hi" })
        : replyWith("done");
    });
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const before = checkpointRowsOf(paused.executionId);
    expect(before).toBeGreaterThan(0);
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();

    const held = await restarted.resume(answerOf(paused, approve));

    expect(held).toMatchObject({
      status: "paused",
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
      isExternallyPaused: false,
      executionId: paused.executionId,
    });
    expect(approvedRecipients).toEqual([]);
    expect(checkpointRowsOf(paused.executionId)).toBe(before);
    expect(fenceRowOf(paused.executionId)).toMatchObject({
      hold_reason: HoldReason.CheckpointUnreadable,
      hold_epoch: 1,
    });
    expect(fenceRowOf(paused.executionId)?.fenced_through_token).toEqual(expect.any(Number));
    const history = await restarted.getStatusHistory(paused.threadId);
    expect(history.at(-1)).toMatchObject({
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
    });
  });

  test("app.cancel fails closed: HoldUndoBlocked, the checkpoint and the hold intact, nothing forgotten", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const before = checkpointRowsOf(paused.executionId);
    expect(before).toBeGreaterThan(0);
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, approve));

    const cancelled = restarted.cancel(paused.threadId);

    await expect(cancelled).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    expect(checkpointRowsOf(paused.executionId)).toBe(before);
    expect(fenceRowOf(paused.executionId)).toMatchObject({
      hold_reason: HoldReason.CheckpointUnreadable,
      cancel_requested_at: null,
    });
  });

  test("#1889: app.cancelHeld fails closed the same way when the store keeps no paused run of it: a newer execution rests on the thread", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const before = checkpointRowsOf(paused.executionId);
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, approve));
    const thread = { threadId: paused.threadId };
    const newer = await execute(restarted, MailStart, { text: "mail dana@acme.com" }, thread);
    const row = await restarted
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndThreadId("default", paused.threadId);
    expect(row?.run.runId).toBe(newer.executionId);

    const told = await restarted.cancelHeld({ executionId: paused.executionId });

    expect(told.items).toMatchObject([
      { outcome: "failed", code: "execution.hold-undo-blocked", executionId: paused.executionId },
    ]);
    expect(checkpointRowsOf(paused.executionId)).toBe(before);
    expect(fenceRowOf(paused.executionId)).toMatchObject({
      hold_reason: HoldReason.CheckpointUnreadable,
    });
  });

  test("app.stop overrides the hold: Stopped, a header-only record flagged checkpointUnreadable, the hold cleared", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, approve));

    const stopped = await restarted.stop(paused.threadId);

    expect(stopped).toEqual({ state: "stopped" });
    const record = keptRecordOf(paused.executionId);
    expect(record).toMatchObject({ status: "stopped", checkpointUnreadable: true });
    expect(record?.path).toEqual([]);
    expect(fenceRowOf(paused.executionId)).toMatchObject({ hold_reason: null });
  });

  test("the readiness report names the held executions as Degraded", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, approve));

    const report = await restarted.checkReadiness();

    const held = report.components.find((one) => one.name === "held-executions");
    expect(held).toMatchObject({
      status: "degraded",
      // #1552: the oldest hold's age, reason and instant — never an execution id or a value
      reason: expect.stringMatching(
        /^1 held by the framework \(checkpoint-unreadable: 1\), oldest \d+s on checkpoint-unreadable since \d{4}-\d\d-\d\dT[\d:.]+Z: list them/u,
      ) as string,
    });
    expect(held?.reason).not.toContain(paused.executionId);
  });

  test("#1604: an erased held execution is held by nobody — app.listHeld and the readiness report no longer count it, the fence row keeps its epoch and fence", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, approve));
    expect((await restarted.listHeld()).items).toHaveLength(1);
    const before = fenceRowOf(paused.executionId);

    await restarted
      .resolve(ExecutionLeaseRepository)
      .markErased({ tenantId: "default", rootExecutionId: paused.executionId });

    expect((await restarted.listHeld()).items).toEqual([]);
    const report = await restarted.checkReadiness();
    expect(report.components.find((one) => one.name === "held-executions")).toMatchObject({
      status: "healthy",
    });
    expect(fenceRowOf(paused.executionId)).toMatchObject({
      hold_reason: null,
      hold_build: null,
      held_at: null,
      lift_at: null,
      hold_epoch: before?.hold_epoch,
      fenced_through_token: before?.fenced_through_token,
    });
  });
});
