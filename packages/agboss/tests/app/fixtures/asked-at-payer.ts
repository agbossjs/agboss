import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { ExecutionStatus } from "../../../src/index.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { answerOf, execute } from "../../helpers/flow.js";
import { AskE2eStart } from "./missing-input-ask.fixture.js";

/** The slots a deployment that never produced the payer's inputs leaves empty. */
export const ORDER_AND_NOTE = ["AskOrderDto", "AskNoteDto"] as const;

/** The checkpoint of the gate's rest as a deployment that never produced `slots` left it. */
function withoutSlots(path: string, rootExecutionId: string, slots: readonly string[]): void {
  const database = new DatabaseSync(path);
  try {
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(rootExecutionId) as { id: number; checkpoint: Uint8Array }[];
    for (const row of rows) {
      const parsed = JSON.parse(Buffer.from(row.checkpoint).toString("utf8")) as {
        channel_values?: { scope?: Record<string, unknown> };
      };
      const scope = parsed.channel_values?.scope;
      if (scope !== undefined) for (const slot of slots) Reflect.deleteProperty(scope, slot);
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), row.id);
    }
  } finally {
    database.close();
  }
}

/** Runs to the gate, damages its checkpoint, answers the gate on a restarted instance: the payer asks. */
export async function askedAtPayer(
  path: string,
  app: TestApp,
  recoverApp: () => Promise<TestApp>,
  slots: readonly string[] = ORDER_AND_NOTE,
): Promise<{
  readonly restarted: TestApp;
  readonly atAsk: Awaited<ReturnType<TestApp["resume"]>>;
  readonly executionId: string;
}> {
  const atGate = await execute(app, AskE2eStart, { orderId: "o-1" }, { threadId: "ask-1" });
  expect(atGate.status).toBe(ExecutionStatus.Paused);
  withoutSlots(path, atGate.executionId, slots);
  const restarted = await recoverApp();
  const atAsk = await restarted.resume(answerOf(atGate, { approved: true }));
  return { restarted, atAsk, executionId: atGate.executionId };
}
