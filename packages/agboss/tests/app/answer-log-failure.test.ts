/**
 * #1614: once the store recorded an answer the answer counts, so nothing after it may fail the call: its entry in the answer
 * log is written then, and one that fails is told in the log. A caller that got the error instead would tell the person that
 * their answer was not taken. The retention writes a missing entry before it removes the pause (#939).
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { ExecutionStatus, Logger } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import {
  resetWorld,
  ReviewSqliteApplication,
  ReviewStart,
  world,
} from "../channel-transport/fixtures/channel-answers.fixture.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const ANN = { actor: { id: "U-ANN" } };
type App = Awaited<ReturnType<typeof createTestAppWith>>;

/** A paused review whose answer's log entry cannot be written, once. */
async function unlogged(run: (app: App, pauseId: string) => Promise<void>): Promise<void> {
  const app = await createTestAppWith(ReviewSqliteApplication);
  try {
    await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
    vi.spyOn(app.resolve(ExecutionRecordRepository), "savePauseAnswer").mockRejectedValueOnce(
      new TypeError("disk I/O error of U-ANN"),
    );
    await run(app, world.sent.at(-1)?.pauseId ?? "");
  } finally {
    await app.close();
  }
}

describe("an answer whose log entry cannot be written", () => {
  test("is recorded: app.enqueueResume resolves, and the log says it without the error's text or the pause's id", async () => {
    await unlogged(async (app, pauseId) => {
      const written = vi.spyOn(app.resolve(Logger), "write");

      const recorded = await app.enqueueResume({ pauseId, decision: { approved: true } }, ANN);

      expect(recorded).toMatchObject({ pauseId, status: "recorded" });
      const entries = written.mock.calls
        .map(([entry]) => entry)
        .filter(({ code }) => code === "pause.answer-log-failed");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        executionId: recorded.rootExecutionId,
        tenantId: "default",
      });
      expect(entries[0]?.message).toContain("TypeError");
      expect(JSON.stringify(entries)).not.toContain("U-ANN");
      expect(JSON.stringify(entries)).not.toContain(pauseId);
      const kept = await app
        .resolve(PausedExecutionRepository)
        .findByTenantIdAndPauseId("default", pauseId);
      expect(kept?.status).not.toBe(PauseStatus.Pending);
    });
  });

  test("goes on in app.resume: the execution is continued with it", async () => {
    await unlogged(async (app, pauseId) => {
      const done = await app.resume({ pauseId, decision: { approved: true } }, ANN);
      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(world.shipped).toEqual(["o-1"]);
    });
  });
});
