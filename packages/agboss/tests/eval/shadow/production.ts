/**
 * #1477 — "production" for `agboss eval shadow-replay`: the fixture desk run as `createApp` runs it, on the test's SQLite
 * file, each thread's turns in order, a refund's approval answered by its owner — then its kept executions exported as
 * `agboss executions export` writes them (one JSON line per record).
 */
import { writeFileSync } from "node:fs";
import { ExecutionStatus } from "../../../src/index.js";
import { historyRecordsOf, openExecutionHistory } from "../../../src/internal.js";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { execute } from "../../helpers/flow.js";
import { ShadowDeskWorkflowStart, ShadowReplayApplication } from "./fixtures/shadow.application.js";

/** One production thread: its id and its turns' texts, oldest first. */
export interface ProductionThread {
  readonly threadId: string;
  readonly turns: readonly string[];
}

/** Runs every thread on the production desk; a turn that fails is kept as failed, as production keeps it. */
export async function runProduction(
  env: NodeJS.ProcessEnv,
  threads: readonly ProductionThread[],
): Promise<void> {
  const app = await createTestAppWith(ShadowReplayApplication, {
    processEnv: env,
    handleSignals: false,
  });
  try {
    for (const thread of threads)
      for (const text of thread.turns) {
        const options = { threadId: thread.threadId, tenant: { tenantId: "acme" } };
        let output = await execute(app, ShadowDeskWorkflowStart, { text }, options).catch(
          () => undefined,
        );
        while (output?.status === ExecutionStatus.Paused) {
          const pauseId = output.pending[0]?.pauseId ?? "";
          output = await app.resume(
            { pauseId, decision: { approved: true } },
            { tenantId: "acme" },
          );
        }
      }
  } finally {
    await app.close();
  }
}

/** The kept executions as an export file. */
export async function exportRecords(env: NodeJS.ProcessEnv, file: string): Promise<number> {
  const opened = await openExecutionHistory(ShadowReplayApplication, { processEnv: env });
  try {
    const records: ExecutionHistoryRecord[] = [];
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "acme" };
    for await (const record of historyRecordsOf(opened.history, {
      ...reading,
      includeRunning: true,
    }))
      records.push(record);
    writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
    return records.length;
  } finally {
    await opened.close();
  }
}
