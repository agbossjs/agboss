/**
 * #1458 AC1, AC2, AC4: an execution paused under one program and continued under a changed one is held, not run on
 * wrong data. A required field the resting step reads has no value (the version that wrote the checkpoint never
 * produced it) → held at that step with a report naming the node and the field: the model is not called, the tool is
 * not called, nothing is undone and the checkpoint is as it was; a restored value that lacks a field its DTO now
 * requires, written under another configuration, is held the same way; inside one configuration, and under another
 * one whose values fit, nothing fires and the tool runs once (AC4).
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect } from "vitest";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { callTool, replyWith, testWith, type ModelScript } from "../../src/testing/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { HeldInputApplication } from "./held-input.fixture.js";
import { approvedRecipients, MailerAgent, MailStart, SendApprovedEmail } from "./tokens.fixture.js";

const file = sqliteFilePerTest();
const approve = { approved: true };
const test = testWith(HeldInputApplication, { storage: "listed" });

beforeEach(() => {
  approvedRecipients.length = 0;
});

/** Rewrites every checkpoint of the root as `change` says of its parsed JSON: what a deployment did to the program, as data. */
function rewritten(
  rootExecutionId: string,
  change: (checkpoint: Record<string, unknown>) => void,
): void {
  const database = new DatabaseSync(file.path);
  try {
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(rootExecutionId) as { id: number; checkpoint: Uint8Array }[];
    for (const row of rows) {
      const parsed = JSON.parse(Buffer.from(row.checkpoint).toString("utf8")) as Record<
        string,
        unknown
      >;
      change(parsed);
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), row.id);
    }
  } finally {
    database.close();
  }
}

/** The root's record said it started under another configuration (its `configHash`). */
function startedUnderAnotherBuild(rootExecutionId: string): void {
  const database = new DatabaseSync(file.path);
  try {
    database
      .prepare("UPDATE terns SET config_hash = 'a-build-that-is-gone' WHERE run_id = ?")
      .run(rootExecutionId);
  } finally {
    database.close();
  }
}

const scopeOf = (
  checkpoint: Record<string, unknown>,
): Record<string, { value: unknown }> | undefined => {
  const values = checkpoint.channel_values as
    { scope?: Record<string, { value: unknown }> } | undefined;
  return values?.scope;
};

/** The mailer: its first turn asks the tool, so the run pauses at the approval; a second turn would be a model call after the resume. */
function scripted(script: ModelScript): ModelScript {
  script.respondWith((request) => {
    const [token] = tokensIn(requestText(request), "email");
    return script.requests.length === 1
      ? callTool(SendApprovedEmail, { to: token ?? "", body: "hi" })
      : replyWith("done");
  });
  return script;
}

describe("#1458 AC1: a required input without a value holds the tree at its resting step", () => {
  test("the step does not run: no model call, no tool call, the checkpoint kept, the report names the reason", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    const script = scripted(mockModel(MailerAgent));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const calls = script.requests.length;
    // the version that wrote this checkpoint never produced the field the resting agent now requires
    rewritten(paused.executionId, (checkpoint) => {
      const scope = scopeOf(checkpoint);
      if (scope !== undefined)
        for (const slot of Object.keys(scope)) Reflect.deleteProperty(scope, slot);
    });
    const restarted = await recoverApp();

    const held = await restarted.resume(answerOf(paused, approve));

    expect(held).toMatchObject({
      status: "paused",
      isHeld: true,
      holdReason: HoldReason.RequiredInputMissing,
      executionId: paused.executionId,
    });
    expect(approvedRecipients).toEqual([]);
    expect(script.requests.length).toBe(calls);
    const history = await restarted.getStatusHistory(paused.threadId);
    expect(history.at(-1)).toMatchObject({ toStatus: "held" });
  });
});

describe("#1458 AC2: a restored value that no longer fits its DTO holds the tree", () => {
  test("another configHash and a value that lacks a required field: held, restored-value-invalid, the step does not run", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    const script = scripted(mockModel(MailerAgent));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const calls = script.requests.length;
    rewritten(paused.executionId, (checkpoint) => {
      const slot = scopeOf(checkpoint)?.WorkflowStartTextDto;
      if (slot !== undefined) slot.value = {};
    });
    startedUnderAnotherBuild(paused.executionId);
    const restarted = await recoverApp();

    const held = await restarted.resume(answerOf(paused, approve));

    expect(held).toMatchObject({
      status: "paused",
      isHeld: true,
      holdReason: HoldReason.RestoredValueInvalid,
    });
    expect(approvedRecipients).toEqual([]);
    expect(script.requests.length).toBe(calls);
  });

  test("the same damaged value under the build that wrote it is the program's own: nothing is validated again (a write validated it)", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    scripted(mockModel(MailerAgent));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    rewritten(paused.executionId, (checkpoint) => {
      const slot = scopeOf(checkpoint)?.WorkflowStartTextDto;
      if (slot !== undefined) slot.value = { text: "still fits" };
    });
    const restarted = await recoverApp();

    const done = await restarted.resume(answerOf(paused, approve));

    expect(done.status).toBe("finished");
  });
});

describe("#1458 AC4: nothing fires where nothing is wrong", () => {
  test("another configHash with values that fit: the tree continues and the tool runs once", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    scripted(mockModel(MailerAgent));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    startedUnderAnotherBuild(paused.executionId);
    const restarted = await recoverApp();

    const done = await restarted.resume(answerOf(paused, approve));

    expect(done.status).toBe("finished");
    expect(approvedRecipients).toEqual(["dana@acme.com"]);
  });
});

describe("#1458: lifting the hold continues the tree", () => {
  test("the cause fixed and app.liftHold called, the sweeps run the resting step once — with no pause open and no one answering again", async ({
    app,
    clock,
    mockModel,
    recoverApp,
  }) => {
    scripted(mockModel(MailerAgent));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const original = new Map<number, Uint8Array>();
    const database = new DatabaseSync(file.path);
    try {
      for (const row of database
        .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
        .all(paused.executionId) as { id: number; checkpoint: Uint8Array }[])
        original.set(row.id, row.checkpoint);
    } finally {
      database.close();
    }
    rewritten(paused.executionId, (checkpoint) => {
      const scope = scopeOf(checkpoint);
      if (scope !== undefined)
        for (const slot of Object.keys(scope)) Reflect.deleteProperty(scope, slot);
    });
    const restarted = await recoverApp();
    await restarted.ready();
    const held = await restarted.resume(answerOf(paused, approve));
    expect(held).toMatchObject({ isHeld: true, holdReason: HoldReason.RequiredInputMissing });
    expect(approvedRecipients).toEqual([]);

    // the operator restores what the deployment lost, then lifts
    const repair = new DatabaseSync(file.path);
    try {
      for (const [id, bytes] of original)
        repair.prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?").run(bytes, id);
    } finally {
      repair.close();
    }
    const lifted = await restarted.liftHold({ executionId: paused.executionId });
    expect(lifted).toMatchObject({ matched: 1, changed: 1 });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect(approvedRecipients).toEqual(["dana@acme.com"]);
    const history = await restarted.getStatusHistory(paused.threadId);
    expect(history.map((row) => row.trigger)).toContain("lift-hold");
    expect(history.at(-1)?.toStatus).not.toBe("held");
  });
});
