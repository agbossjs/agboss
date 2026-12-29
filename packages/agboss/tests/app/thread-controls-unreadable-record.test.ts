/**
 * #1609: an ended record that cannot be read any more never stands between an operator and the thread's live root: the
 * controls look for the roots that are not over, and read no text of the thread's records.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { PauseRequestState } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionLeaseRepository, HoldReason } from "../../src/index.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { callTool, testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  Searcher,
  SearchStart,
} from "./fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication);
const THREAD = "t";

beforeEach(resetSeen);
afterEach(resetSeen);

type Context = Pick<WorkflowFixtures, "app" | "mockModel">;

/** A thread that has an ended, unreadable record, and a root that rests at an approval. */
async function restingAfterUnreadable({ app, mockModel }: Context): Promise<string> {
  mockModel(Searcher).thenReturn(callTool(Apply, { text: "x" }));
  const paused = await execute(app, SearchStart, { text: "find", limit: 3 }, { threadId: THREAD });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  const turns = app.resolve(ExecutionRecordRepository);
  const record = await turns.findByTenantIdAndRunId("default", paused.executionId);
  if (record === undefined) throw new Error("the root has no record");
  await turns.append({
    ...record,
    runId: "old",
    status: ExecutionRecordStatus.Answered,
    steps: [{ bad: 1 }] as never,
  });
  await expect(async () => turns.lastTurns("default", THREAD, 100)).rejects.toBeInstanceOf(
    StoreError.UnreadableRecord,
  );
  return paused.executionId;
}

describe("#1609: a thread with an ended record that is not readable", () => {
  test.for([
    ["cancel", ExecutionRecordStatus.Cancelled],
    ["stop", ExecutionRecordStatus.Stopped],
  ] as const)("app.%s ends its live root", async ([command, ended], { app, mockModel }) => {
    const root = await restingAfterUnreadable({ app, mockModel });

    await app[command](THREAD);

    const turns = app.resolve(ExecutionRecordRepository);
    expect((await turns.findByTenantIdAndRunId("default", root))?.status).toBe(ended);
  });

  test("app.pause freezes its live root, app.steer reaches it and app.unpause lifts the freeze", async ({
    app,
    mockModel,
  }) => {
    const executionId = await restingAfterUnreadable({ app, mockModel });

    expect(await app.pause(THREAD)).toStrictEqual({ state: PauseRequestState.Paused });
    expect(
      await app.steer(THREAD, { actor: { id: "ops" }, instruction: "be brief" }),
    ).toMatchObject({ executionId });
    expect(await app.unpause(THREAD)).toMatchObject({ executionId, isExternallyPaused: false });
  });

  test("app.listHeld by the thread names its hold", async ({ app, mockModel }) => {
    const rootExecutionId = await restingAfterUnreadable({ app, mockModel });
    await app
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(
        { tenantId: "default", rootExecutionId },
        { reason: HoldReason.CheckpointUnreadable },
      );

    const held = await app.listHeld({ threadId: THREAD });

    expect(held.items.map((one) => one.executionId)).toEqual([rootExecutionId]);
  });
});
