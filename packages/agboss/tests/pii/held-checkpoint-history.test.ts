/**
 * #1666 (#1458): `app.stop` on a root whose checkpoint no key opens keeps a header-only record
 * (`checkpointUnreadable`, no start, so no input). The SQLite history store keeps JSON, which drops an
 * `undefined`: the record is kept with `input: null` and every read of it works — by id, by thread
 * and by query — and so does a row written without the key by 0.1.3.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { callTool, testWith } from "../../src/testing/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { HeldMailApplication, HOLD_KEY } from "./held-checkpoint.fixture.js";
import { approvedRecipients, MailerAgent, MailStart, SendApprovedEmail } from "./tokens.fixture.js";

const file = sqliteFilePerTest();
const test = testWith(HeldMailApplication, { storage: "listed" });

beforeEach(() => {
  vi.stubEnv(HOLD_KEY, "key-one");
});
afterEach(() => {
  vi.unstubAllEnvs();
  approvedRecipients.length = 0;
});

/** Runs `sql` on the file (read-write). */
function onFile(sql: string, ...values: string[]): void {
  const database = new DatabaseSync(file.path);
  try {
    database.prepare(sql).run(...values);
  } finally {
    database.close();
  }
}

/** The key is lost: every sealed value of the root's checkpoints no longer opens. */
function loseTheKeyOf(rootExecutionId: string): void {
  onFile(
    `UPDATE checkpoints SET checkpoint = CAST(replace(CAST(checkpoint AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)
     WHERE root_id = ?`,
    rootExecutionId,
  );
  onFile(
    `UPDATE checkpoint_writes SET value = CAST(replace(CAST(value AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)
     WHERE root_id = ?`,
    rootExecutionId,
  );
}

/** The raw JSON of the root's kept record. */
function rawRecordOf(executionId: string): Record<string, unknown> {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    const row = database
      .prepare("SELECT record FROM execution_history WHERE execution_id = ?")
      .get(executionId) as { record: string };
    return JSON.parse(row.record) as Record<string, unknown>;
  } finally {
    database.close();
  }
}

describe("#1666: a stopped root whose checkpoint is unreadable, on the SQLite history store", () => {
  test("is kept with input null and reads back by id, by thread and by query", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, { approved: true }));

    await restarted.stop(paused.threadId);

    expect(rawRecordOf(paused.executionId)).toMatchObject({
      checkpointUnreadable: true,
      input: null,
    });
    const history = restarted.resolve(ExecutionHistoryRepository);
    const found = await history.findByTenantIdAndExecutionId("default", paused.executionId);
    expect(found).toMatchObject({ status: "stopped", checkpointUnreadable: true, input: null });
    expect(await history.findAllByExecutionId(paused.executionId)).toEqual([found]);
    expect(await history.findAllByTenantIdAndThreadId("default", paused.threadId)).toEqual([found]);
  });

  test("a row 0.1.3 wrote with no input key reads as input null", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    await restarted.resume(answerOf(paused, { approved: true }));
    await restarted.stop(paused.threadId);
    const { input: _kept, ...without } = rawRecordOf(paused.executionId);
    onFile(
      "UPDATE execution_history SET record = ? WHERE execution_id = ?",
      JSON.stringify(without),
      paused.executionId,
    );

    const found = await restarted
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId("default", paused.executionId);

    expect(found).toMatchObject({ status: "stopped", input: null });
  });
});
