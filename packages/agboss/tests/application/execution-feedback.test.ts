/**
 * #1030 — `app.recordFeedback`: feedback appended to a kept execution in one atomic step while it
 * runs, rests paused or has ended, and never lost to the save that finishes it; its free text masked
 * by the workflow's PII policies; refused where no history is kept.
 */
import { beforeEach, describe, expect, expectTypeOf, vi } from "vitest";
import {
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  HistoryError,
  ValidationError,
  type App,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
} from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { hours } from "../../src/units/index.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  RefundTool,
} from "../flow/fixtures/eval-desk.fixture.js";
import {
  HistoryDeskApplication,
  HistoryTreasuryApplication,
} from "../flow/fixtures/execution-history.fixture.js";
import {
  PayOutTool,
  resetReplyDesk,
  TreasurerAgent,
  TreasuryWorkflowStart,
} from "../flow/fixtures/replies.fixture.js";
import { execute } from "../helpers/flow.js";
import { executionHistoryRecordOfJson } from "../../src/infrastructure/stored-history.js";
import { historyRecordOf } from "../eval/fixtures/history-records.js";
import { SqliteHistoryApplication } from "../infrastructure/sqlite/fixtures/history.application.js";

beforeEach(() => {
  resetReplyDesk();
});

const contexts = {
  tenant: { tenantId: "acme", plan: "pro" },
  execution: { userId: "u-1" },
} as const;

const refundScript = [
  callTool(GetOrderTool, { orderId: "7" }),
  callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
  replyWith(DeskAnswerDto, { text: "Refunded order 7." }),
] as const;

const historyOf = (app: Pick<App, "resolve">): ExecutionHistoryRepository =>
  app.resolve(ExecutionHistoryRepository);

describe("#1030: the header row of a starting execution", () => {
  testWith(HistoryDeskApplication, { storage: "listed" })(
    "a Running row with its identity and nothing it has not done is saved before the first step; the end record keeps its start",
    async ({ app, mockModel }) => {
      mockModel(DeskAgent).thenReturn(...refundScript);
      await app.ready();
      const saves: { status: string; startedAt: string; steps: number; input: unknown }[] = [];
      const history = historyOf(app);
      const save = history.save.bind(history);
      vi.spyOn(history, "save").mockImplementation(async (record) => {
        saves.push({
          status: record.status,
          startedAt: record.startedAt,
          steps: record.steps.length,
          input: record.input,
        });
        await save(record);
      });

      const done = await execute(app, DeskWorkflowStart, { text: "hi" }, contexts);

      expect(saves.map((one) => one.status)).toEqual(["running", "finished"]);
      expect(saves[0]).toMatchObject({ steps: 0, input: null });
      const kept = await history.findByTenantIdAndExecutionId("acme", done.executionId);
      expect(kept?.status).toBe(ExecutionHistoryStatus.Finished);
      expect(kept?.startedAt).toBe(saves[0]?.startedAt);
    },
  );
});

describe("#1030: the header row on SQLite", () => {
  testWith(SqliteHistoryApplication, { storage: "listed" })(
    "the header row and the end record read back from the file, and feedback given between them is kept",
    async ({ app, mockModel }) => {
      mockModel(DeskAgent).thenReturn(...refundScript);
      await app.ready();
      const history = historyOf(app);
      const save = history.save.bind(history);
      vi.spyOn(history, "save").mockImplementationOnce(async (record) => {
        await save(record);
        // the header reads back: it is what feedback finds
        expect(
          await history.findByTenantIdAndExecutionId("acme", record.executionId),
        ).toMatchObject({
          status: ExecutionHistoryStatus.Running,
          input: null,
        });
        await app.recordFeedback({
          tenantId: "acme",
          executionId: record.executionId,
          score: 1,
          kind: "thumbs",
        });
      });

      const done = await execute(app, DeskWorkflowStart, { text: "hi" }, contexts);

      const kept = await history.findByTenantIdAndExecutionId("acme", done.executionId);
      expect(kept).toMatchObject({
        status: ExecutionHistoryStatus.Finished,
        feedback: [{ score: 1 }],
      });
      const page = await history.query({
        from: new Date(0),
        to: new Date("2100-01-01T00:00:00.000Z"),
        hasFeedback: true,
        limit: 10,
      });
      expect(page.items.map((one) => one.executionId)).toEqual([done.executionId]);
    },
  );
});

describe("#1030: app.recordFeedback", () => {
  testWith(HistoryDeskApplication, { storage: "listed" })(
    "feedback given while the execution runs is kept when it finishes",
    async ({ app, mockModel }) => {
      mockModel(DeskAgent).thenReturn(...refundScript);
      await app.ready();
      const history = historyOf(app);
      const save = history.save.bind(history);
      const given: boolean[] = [];
      vi.spyOn(history, "save").mockImplementationOnce(async (record) => {
        await save(record);
        // the header is there: the execution is found, and its workflow, in one lookup
        given.push(
          await app.recordFeedback({
            tenantId: "acme",
            executionId: record.executionId,
            score: -1,
            kind: "thumbs",
          }),
        );
      });

      const done = await execute(app, DeskWorkflowStart, { text: "hi" }, contexts);

      expect(given).toEqual([true]);
      const kept = await history.findByTenantIdAndExecutionId("acme", done.executionId);
      expect(kept?.status).toBe(ExecutionHistoryStatus.Finished);
      expect(kept?.feedback).toMatchObject([{ score: -1, kind: "thumbs", tags: [] }]);
    },
  );

  testWith(HistoryTreasuryApplication, { storage: "listed" })(
    "feedback on a resting execution survives its resume and finish",
    async ({ app, mockModel }) => {
      mockModel(TreasurerAgent).thenReturn(
        callTool(PayOutTool, { payee: "ann", amountCents: 1000 }),
      );
      const paused = await execute(app, TreasuryWorkflowStart, { text: "pay ann $10" });
      expect(
        (await historyOf(app).findByTenantIdAndExecutionId("default", paused.executionId))?.status,
      ).toBe(ExecutionHistoryStatus.Paused);

      expect(
        await app.recordFeedback({ executionId: paused.executionId, score: 0.5, kind: "operator" }),
      ).toBe(true);
      await app.cancel(paused.threadId, {});

      const kept = await historyOf(app).findByTenantIdAndExecutionId("default", paused.executionId);
      expect(kept?.status).toBe(ExecutionHistoryStatus.Cancelled);
      expect(kept?.feedback.map((entry) => entry.score)).toEqual([0.5]);
    },
  );

  testWith(HistoryDeskApplication, { storage: "listed" })(
    "its comment and tags are masked by the workflow's PII policies; kind and outcome are labels",
    async ({ app, mockModel }) => {
      mockModel(DeskAgent).thenReturn(...refundScript);
      const done = await execute(app, DeskWorkflowStart, { text: "hi" }, contexts);

      await app.recordFeedback({
        tenantId: "acme",
        executionId: done.executionId,
        score: 1,
        kind: "operator-review",
        tags: ["wrote to dana@example.com", "fast"],
        comment: "mail dana@example.com",
        outcome: "resolved",
      });

      const [entry] =
        (await historyOf(app).findByTenantIdAndExecutionId("acme", done.executionId))?.feedback ??
        [];
      expect(entry).toMatchObject({
        score: 1,
        kind: "operator-review",
        tags: ["wrote to <email>", "fast"],
        comment: "mail <email>",
        outcome: "resolved",
      });
      expectTypeOf(entry).toEqualTypeOf<ExecutionFeedbackEntry | undefined>();
      expect(JSON.stringify(entry)).not.toContain("dana@example.com");
    },
  );

  testWith(HistoryDeskApplication, { storage: "listed" })(
    "an execution the history does not hold is false, and no row is made; a tenant is required",
    async ({ app }) => {
      expect(
        await app.recordFeedback({ tenantId: "acme", executionId: "nope", score: 1, kind: "x" }),
      ).toBe(false);
      expect(await historyOf(app).findAllByExecutionId("nope")).toEqual([]);
      await expect(
        app.recordFeedback({ executionId: "nope", score: 1, kind: "x" }),
      ).rejects.toThrow(ValidationError.TenantRequired);
    },
  );

  testWith(HistoryDeskApplication, { storage: "listed" })(
    "a request that is not valid is refused naming its field, before any store is read",
    async ({ app }) => {
      const refused = async (request: object): Promise<string> => {
        const error = await app.recordFeedback({ tenantId: "acme", ...request } as never).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(ValidationError.DtoInvalid);
        return (error as Error).message;
      };

      expect(await refused({ executionId: "e", score: 2, kind: "x" })).toMatch(/score/);
      expect(await refused({ executionId: "e", score: Number.NaN, kind: "x" })).toMatch(/score/);
      expect(await refused({ executionId: "e", score: 0, kind: "has space" })).toMatch(/kind/);
      expect(await refused({ executionId: "e", score: 0, kind: "x", outcome: "a b" })).toMatch(
        /outcome/,
      );
      expect(await refused({ executionId: "", score: 0, kind: "x" })).toMatch(/executionId/);
      expect(await refused({ executionId: "e", score: 0, kind: "x", tags: [""] })).toMatch(/tags/);
      expect(
        await refused({ executionId: "e", score: 0, kind: "x", comment: "a".repeat(4001) }),
      ).toMatch(/comment/);
      expect(await refused({ executionId: "e", score: 0, kind: "x", note: "?" })).toMatch(/note/);
    },
  );

  testWith(EvalDeskApplication, { storage: "listed" })(
    "where no history is kept it fails with history.not-configured",
    async ({ app }) => {
      const error = await app
        .recordFeedback({ tenantId: "acme", executionId: "e", score: 1, kind: "x" })
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        );

      expect(error).toBeInstanceOf(HistoryError.NotConfigured);
      expect((error as HistoryError).code).toBe("history.not-configured");
    },
  );

  testWith(HistoryDeskApplication, { storage: "listed" })(
    "concurrent feedback on one execution all lands",
    async ({ app, mockModel }) => {
      mockModel(DeskAgent).thenReturn(...refundScript);
      const done = await execute(app, DeskWorkflowStart, { text: "hi" }, contexts);
      const scores = Array.from({ length: 25 }, (_, index) => index / 25);

      await Promise.all(
        scores.map((score) =>
          app.recordFeedback({
            tenantId: "acme",
            executionId: done.executionId,
            score,
            kind: "thumbs",
          }),
        ),
      );

      const kept = await historyOf(app).findByTenantIdAndExecutionId("acme", done.executionId);
      expect(kept?.feedback.map((entry) => entry.score).sort((a, b) => a - b)).toEqual(scores);
    },
  );
});

/** A header row of an execution nobody moves: Running, started at `startedAt`, its root without a record. */
const orphanHeader = (id: string, startedAt: string): ExecutionHistoryRecord => {
  const record = historyRecordOf(id, { status: ExecutionHistoryStatus.Running, startedAt });
  // as a store keeps it: JSON drops the end a running record does not have
  return executionHistoryRecordOfJson(
    JSON.parse(JSON.stringify({ ...record, endedAt: undefined })),
  );
};

describe("#1030: the sweep reconciles a header row a crash left behind", () => {
  testWith(HistoryDeskApplication, { storage: "listed" })(
    "a Running row whose root has no record is pruned once it is older than the grace; a recent one stays",
    async ({ app, clock }) => {
      await app.ready();
      const history = historyOf(app);
      await history.save(orphanHeader("old", clock.now().toISOString()));
      await clock.advance(hours(2));
      await history.save(orphanHeader("recent", clock.now().toISOString()));

      await clock.advance("1800s");

      expect(await history.findAllByExecutionId("old")).toEqual([]);
      expect(await history.findAllByExecutionId("recent")).toHaveLength(1);
    },
  );
});
