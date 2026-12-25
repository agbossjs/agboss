/**
 * #1621 — a live fork goes on from what its source did, so nothing of that may still be open: work the source can yet undo, or a
 * call of which nobody knows the outcome. Asked of the stores as they stand, and once more when the fork claims its id.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import {
  ExecutionHistoryRepository,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  OutboundCallRepository,
  OutboundCallStatus,
} from "../../../src/index.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history-types.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import { LiveApplication, notices, NoticeStart, ShopStart } from "./fork-live.fixture.js";
import { flags, outside, PayWorkflowStart, PlainApplication } from "./fork-pay.fixture.js";

const plain = testWith(PlainApplication);
const live = testWith(LiveApplication);
type App = WorkflowFixtures["app"];

const PAY = { orderId: "o7", payer: "jane.doe@example.com" };
const FROM_SHIP = {
  fromStep: "ship-action",
  acknowledgeNonIdempotentEffects: ["ship-action"],
} as const;
const FROM_HOLD = {
  fromStep: "hold-action",
  acknowledgeNonIdempotentEffects: ["hold-action", "charge-action", "ship-action"],
} as const;

beforeEach(() => {
  outside.length = 0;
  flags.shipFails = false;
  notices.answer = undefined;
});
afterEach(() => vi.restoreAllMocks());

const historyOf = (app: App): ExecutionHistoryRepository => app.resolve(ExecutionHistoryRepository);

async function keptOf(app: App, executionId: string): Promise<ExecutionHistoryRecord> {
  const kept = await historyOf(app).findByTenantIdAndExecutionId("default", executionId);
  if (kept === undefined) throw new Error("nothing kept");
  return kept;
}

const ran = async (app: App, start: Parameters<typeof execute>[1]): Promise<string> => {
  const { executionId } = await execute(app, start, PAY);
  outside.length = 0;
  return executionId;
};

const forked = (app: App, request: ForkExecutionRequest): Promise<unknown> =>
  app.fork({ ...request, dryRun: false }).then(
    () => "forked",
    (error: unknown) => error,
  );

const keptAsPaused = async (app: App, executionId: string): Promise<void> =>
  historyOf(app).save({
    ...(await keptOf(app, executionId)),
    status: ExecutionHistoryStatus.Paused,
  });

const turnAs =
  (status: ExecutionRecordStatus) =>
  (app: App, executionId: string): Promise<void> => {
    const turns = app.resolve(ExecutionRecordRepository);
    const find = turns.findByTenantIdAndRunId.bind(turns);
    vi.spyOn(turns, "findByTenantIdAndRunId").mockImplementation(async (tenantId, runId) => {
      const turn = await find(tenantId, runId);
      return turn === undefined || runId !== executionId ? turn : { ...turn, status };
    });
    return Promise.resolve();
  };

/** What keeps an execution from having ended, each as the stores then say it. */
const open: readonly (readonly [string, (app: App, executionId: string) => Promise<void>])[] = [
  ["its record says it rests paused", keptAsPaused],
  ["its turn runs and the record is older", turnAs(ExecutionRecordStatus.Running)],
  ["its turn rests and the record is older", turnAs(ExecutionRecordStatus.Paused)],
];

describe("#1621: a live fork past a step the source can still undo", () => {
  plain.for(open)("is refused while %s; from that step it runs", async ([, opened], { app }) => {
    const executionId = await ran(app, PayWorkflowStart);
    await opened(app, executionId);

    const error = await forked(app, { ...FROM_SHIP, executionId });

    expect(error).toBeInstanceOf(ForkError.UnendedSource);
    expect(error).toMatchObject({
      code: "fork.unended-source",
      executionId,
      steps: ["hold-action:1"],
    });
    expect(outside).toEqual([]);
    expect(await forked(app, { ...FROM_HOLD, executionId })).toBe("forked");
  });

  live("names the step that launched the child that has it", async ({ app }) => {
    const executionId = await ran(app, ShopStart);
    await keptAsPaused(app, executionId);

    expect(await forked(app, { executionId, fromStep: "shop-workflow-finish" })).toMatchObject({
      code: "fork.unended-source",
      steps: ["till-workflow:1"],
    });
  });

  plain(
    "is refused while the execution its source was forked from has not ended",
    async ({ app }) => {
      const first = await ran(app, PayWorkflowStart);
      const { executionId } = await app.fork({ ...FROM_SHIP, executionId: first, dryRun: false });
      outside.length = 0;
      await keptAsPaused(app, first);

      expect(await forked(app, { ...FROM_SHIP, executionId })).toMatchObject({
        code: "fork.unended-source",
        executionId: first,
        steps: ["hold-action:1"],
      });
      expect(outside).toEqual([]);
    },
  );

  plain("undone between the read and the claim is refused at the claim", async ({ app }) => {
    const executionId = await ran(app, PayWorkflowStart);
    const kept = await keptOf(app, executionId);
    const [, hold] = kept.steps;
    if (hold === undefined) throw new Error("no hold");
    const leases = app.resolve(ExecutionLeaseRepository);
    const treesOf = leases.treesOfScope.bind(leases);
    let asked = 0;
    vi.spyOn(leases, "treesOfScope").mockImplementation(async (...args) => {
      asked += 1;
      if (asked === 2)
        await historyOf(app).save({
          ...kept,
          compensations: [
            asFixture<ExecutionHistoryRecord["compensations"][number]>({
              compensated: hold.step,
              compensator: { name: "release-action" },
              outcome: "completed",
            }),
          ],
        });
      return treesOf(...args);
    });

    const error = await forked(app, { ...FROM_SHIP, executionId });

    expect(asked).toBeGreaterThan(1);
    expect(error).toMatchObject({ code: "fork.compensated-source", steps: ["hold-action:1"] });
    expect(outside).toEqual([]);
  });
});

describe("#1621: a live fork of a source with a call of unknown outcome", () => {
  const FROM_NOTE = {
    fromStep: "note-action",
    acknowledgeNonIdempotentEffects: ["note-action"],
  } as const;
  const FROM_NOTICE = {
    fromStep: "notice-action",
    acknowledgeNonIdempotentEffects: ["notice-action", "note-action"],
  } as const;

  live("is refused from any step, before the call too, until it is settled", async ({ app }) => {
    const executionId = await ran(app, NoticeStart);
    const tree = { tenantId: "default", rootExecutionId: executionId };
    expect(await app.outboundCallsOf(tree)).toMatchObject([{ status: "pending" }]);

    for (const from of [FROM_NOTE, FROM_NOTICE]) {
      const error = await forked(app, { ...from, executionId });
      expect(error).toBeInstanceOf(ForkError.UnsettledCall);
      expect(error).toMatchObject({
        code: "fork.unsettled-call",
        executionId,
        calls: ["notice-action:1"],
      });
    }
    expect(outside).toEqual([]);
  });

  live("runs once the store says how it ended, whatever the record still says", async ({ app }) => {
    const executionId = await ran(app, NoticeStart);
    const calls = app.resolve(OutboundCallRepository);
    const found = await calls.findAllByTenantIdAndRootExecutionId("default", executionId);
    vi.spyOn(calls, "findAllByTenantIdAndRootExecutionId").mockResolvedValue(
      found.map((one) => ({ ...one, status: OutboundCallStatus.Completed })),
    );

    expect((await keptOf(app, executionId)).outboundCalls).toMatchObject([{ status: "pending" }]);
    expect(await forked(app, { ...FROM_NOTE, executionId })).toBe("forked");
    expect(outside).toEqual(["note o7"]);
  });
});
