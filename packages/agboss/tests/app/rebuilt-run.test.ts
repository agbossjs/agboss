/**
 * #1889: the paused run read from the record and the last checkpoint is the one the execution's rest stored — an approval
 * inside an agent's loop, with what the loop spent so far — and there is none for an execution that is over, moves, or is
 * of another thread.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PausedRunBook } from "../../src/app/paused-runs.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import type { TurnStatus } from "../../src/turns/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { MailV1Application, SendEmail, sent, Start } from "./fixtures/mail.workflow.js";

const built = vi.hoisted(() => ({ finds: [] as PausedRunBook["find"][] }));
vi.mock("../../src/app/rebuilt-run.js", async (importOriginal) => {
  const { rebuiltRunOf } = await importOriginal<typeof import("../../src/app/rebuilt-run.js")>();
  return {
    rebuiltRunOf: (...args: Parameters<typeof rebuiltRunOf>) => {
      const find = rebuiltRunOf(...args);
      built.finds.push(find);
      return find;
    },
  };
});

const THREAD = { tenantId: "default", threadId: "thread-1" };
let app: AnyTenantApp;

async function paused() {
  const run = await execute(app, Start, { text: "Email the boss" }, { threadId: "thread-1" });
  const [find] = built.finds;
  if (find === undefined) throw new Error("the application built no paused-run book");
  return { run, runId: run.executionId, find };
}
/** The execution's record as the store reads it, its status `status`. */
async function recordSays(runId: string, status: TurnStatus): Promise<void> {
  const records = app.resolve(ExecutionRecordRepository);
  const record = await records.findByTenantIdAndRunId("default", runId);
  if (record === undefined) throw new Error("no record");
  vi.spyOn(records, "findByTenantIdAndRunId").mockResolvedValue({ ...record, status });
}

beforeEach(async () => {
  resetSharedDatabase();
  sent.length = 0;
  built.finds.length = 0;
  const book = new ScriptBook();
  book
    .scriptOf("agent:mailer-agent")
    .thenReturn(callTool(SendEmail, { to: "boss@example.com" }), replyWith("Sent."));
  app = await createTestAppWith(MailV1Application, {
    processEnv: {},
    gateway: createScriptedGateway(book),
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

describe("#1889: a paused run read from the record and the checkpoint", () => {
  it("is the one the rest stored: its question, its spend, its path and the build it runs under", async () => {
    const { runId, find } = await paused();
    const stored = await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndThreadId("default", "thread-1");

    const rebuilt = await find(THREAD, { runId, isAtRest: true });

    expect(stored?.run.cost.calls).toBe(1);
    expect(JSON.parse(JSON.stringify(rebuilt))).toEqual(JSON.parse(JSON.stringify(stored)));
  });

  it("of an execution whose record says it moves: only for the holder of its lease", async () => {
    const { runId, find } = await paused();
    await recordSays(runId, "running");

    expect(await find(THREAD, { runId, isAtRest: true })).toBeUndefined();
    expect((await find(THREAD, { runId }))?.run.runId).toBe(runId);
  });

  it("none for an execution that ended, though its checkpoint still waits", async () => {
    const { runId, find } = await paused();
    const over = ["answered", "failed", "stopped", "cancelled", "guarded", "queued"] as const;
    for (const status of over) {
      await recordSays(runId, status);
      expect(await find(THREAD, { runId })).toBeUndefined();
    }
  });

  it("none for one that waits at no pause any more, one of another thread, and no execution at all", async () => {
    const { run, runId, find } = await paused();
    expect(await find({ ...THREAD, threadId: "thread-2" }, { runId })).toBeUndefined();
    expect(await find(THREAD, { runId: "unknown" })).toBeUndefined();
    expect(await find(THREAD)).toBeUndefined();

    await app.resume(answerOf(run, { approved: true }));
    await recordSays(runId, "running");
    expect(await find(THREAD, { runId })).toBeUndefined();
  });

  it("uses empty strings when the record has no configVersion or configHash", async () => {
    const { runId, find } = await paused();
    const records = app.resolve(ExecutionRecordRepository);
    const record = await records.findByTenantIdAndRunId("default", runId);
    if (record === undefined) throw new Error("no record");
    vi.spyOn(records, "findByTenantIdAndRunId").mockResolvedValue({
      ...record,
      configVersion: null,
      configHash: null,
    });

    const rebuilt = await find(THREAD, { runId, isAtRest: true });

    expect(rebuilt?.workflowVersion).toBe("");
    expect(rebuilt?.configHash).toBe("");
  });
});
