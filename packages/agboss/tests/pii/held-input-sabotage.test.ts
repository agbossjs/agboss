/**
 * #1458 sabotage (#1457): with the presence check taken away the step runs on a missing input — the very thing
 * `held-input.test.ts` shows is held. The test fails the day the check is no more: here the model IS called with
 * nothing to read, and the run is not held.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { HeldInputApplication } from "./held-input.fixture.js";
import { MailerAgent, MailStart, SendApprovedEmail } from "./tokens.fixture.js";

vi.mock("../../src/flow/runtime/scope.js", async (original) => ({
  ...(await original<typeof import("../../src/flow/runtime/scope.js")>()),
  // the sabotage: a required field without a value is let through
  assertInputPresent: () => undefined,
}));

const file = sqliteFilePerTest();
const test = testWith(HeldInputApplication, { storage: "listed" });

describe("#1458 sabotage: the presence check is what holds the tree", () => {
  test("without it the resting step runs on a missing input: not held", async ({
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
    const database = new DatabaseSync(file.path);
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(paused.executionId) as { id: number; checkpoint: Uint8Array }[];
    for (const row of rows) {
      const parsed = JSON.parse(Buffer.from(row.checkpoint).toString("utf8")) as {
        channel_values?: { scope?: Record<string, unknown> };
      };
      if (parsed.channel_values?.scope !== undefined) parsed.channel_values.scope = {};
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), row.id);
    }
    database.close();
    const restarted = await recoverApp();

    const result = await restarted.resume(answerOf(paused, { approved: true }));

    expect(result.status === ExecutionStatus.Paused && result.isHeld === true).toBe(false);
  });
});
