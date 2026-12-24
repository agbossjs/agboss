/**
 * #1529 on SQLite with a PII key: the directive on the fence row is the workflow policy's masked text and
 * an AES-GCM seal of the raw one — never the raw text, never who gave it; the checkpoints hold neither the
 * actor nor the instruction in clear; the directive reaches the agent once and is gone from the row after.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { testWith } from "../../src/testing/index.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { parkedAtGate, scripted } from "./fixtures/steer-steps.js";
import { SqliteSteerApplication, steerSeen, SummaryAgent } from "./fixtures/steer.workflow.js";

const file = sqliteFilePerTest();
const test = testWith(SqliteSteerApplication, { storage: "listed" });
const ACTOR = { id: "ops-lead-7" } as const;
const EMAIL = "jane.roe@example.com";
const RAW = `write to ${EMAIL} and answer in bullet points`;

beforeEach(() => {
  steerSeen.events.length = 0;
});

/** One query on the test's file, read as it is on disk. */
function rowsOf(sql: string): readonly Record<string, unknown>[] {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}

describe("#1529: a directive at rest on SQLite", () => {
  test("is masked and sealed on the fence row, delivered once, gone after; the checkpoints carry neither the actor nor the instruction", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const { thread, parked } = await parkedAtGate(app);

    const steered = await app.steer(thread, { actor: ACTOR, instruction: RAW });

    const [fence] = rowsOf(
      `SELECT pending_steer FROM agboss_tree_fences WHERE root_execution_id = '${parked.executionId}'`,
    );
    const kept = JSON.parse(String(fence?.pending_steer)) as Record<string, unknown>;
    expect(kept).toMatchObject({ steerId: steered.steerId });
    expect(kept.maskedInstruction).not.toContain(EMAIL);
    expect(kept.maskedInstruction).toContain("bullet points");
    expect(typeof kept.sealedInstruction).toBe("string");
    expect(String(kept.sealedInstruction)).not.toContain("jane");
    expect(JSON.stringify(kept)).not.toContain(ACTOR.id);

    const done = await app.unpause(thread);

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(JSON.stringify(mockModel(SummaryAgent).requests)).toContain("Operator directive:");
    const [after] = rowsOf(
      `SELECT pending_steer FROM agboss_tree_fences WHERE root_execution_id = '${parked.executionId}'`,
    );
    expect(after?.pending_steer).toBeNull();
    const checkpoints = JSON.stringify([
      ...rowsOf("SELECT * FROM checkpoints"),
      ...rowsOf("SELECT * FROM checkpoint_writes"),
    ]);
    expect(checkpoints).not.toContain(ACTOR.id);
    expect(checkpoints).not.toContain(EMAIL);
    expect(checkpoints).not.toContain("Operator directive");
    const steerRows = rowsOf(
      "SELECT actor, trigger FROM thread_status_transitions WHERE trigger = 'steer'",
    );
    expect(steerRows).toEqual([{ actor: JSON.stringify(ACTOR.id), trigger: "steer" }]);
  });
});
