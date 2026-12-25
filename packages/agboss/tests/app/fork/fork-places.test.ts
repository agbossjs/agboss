/**
 * #1621 — a fork from the places a flow has besides a plain step: the launch of a child workflow, whose agents an override
 * reaches too, and the handler of a failure; and the sources there is nothing left of: a checkpoint no key opens, an
 * execution whose personal data was erased.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { Application, ExecutionStatus } from "../../../src/index.js";
import { replyWith, testWith } from "../../../src/testing/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { handbookApplicationOf } from "../../eval/shadow/fixtures/handbook.application.js";
import { execute } from "../../helpers/flow.js";
import { erasedOn } from "../../helpers/erased.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { ForkLoopApplication, SecondKitWorkflowStart } from "./fork-fixture.js";
import {
  ApproveOrderChannel,
  ForkEmailPiiPolicy,
  ForkOrderApplication,
  ForkOrderWorkflow,
  ForkOrderStart,
  ORDER,
  resetDid,
  rowsOf,
  storeOf,
} from "./fork-order.fixture.js";

const PII_KEY = "FORK_PLACES_PII_SECRET";

/** The order's application with a key of its own: its checkpoints are sealed under it. */
@Application({
  name: "fork-sealed-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: PII_KEY } }),
  workflows: [ForkOrderWorkflow],
  providers: [ApproveOrderChannel],
  budgets: TEST_BUDGETS,
  piiPolicies: [ForkEmailPiiPolicy],
  retention: { executionRecords: hours(24) },
})
class ForkSealedApplication {}

const file = sqliteFilePerTest();
const { HandbookApplication, HandbookStart, HandbookAgent } = handbookApplicationOf({
  inChild: true,
});
const desk = testWith(HandbookApplication, { storage: "listed" });
const loop = testWith(ForkLoopApplication);
const orders = testWith(ForkOrderApplication, { storage: "listed" });
const sealed = testWith(ForkSealedApplication, { storage: "listed" });

beforeEach(() => {
  resetDid();
  for (const name of ["HANDBOOK_PII_SECRET", PII_KEY])
    vi.stubEnv(name, "fork-places-test-pii-secret-0123456789-abcdef");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("#1621: a fork from the launch of a child workflow", () => {
  desk(
    "runs the child again, its agents under the overrides; the source's child keeps its record",
    async ({ app, mockModel }) => {
      const agent = mockModel(HandbookAgent).thenReturn(replyWith("kept"), replyWith("forked"));
      const source = await execute(app, HandbookStart, { text: "the question" });
      const before = storeOf(file.path);

      const forked = await app.fork({
        executionId: source.executionId,
        fromStep: "handbook-workflow",
        includeRecord: true,
        overrides: { models: { "handbook-agent": "handbook/other" } },
      });

      expect(forked.output).toEqual({ text: "forked" });
      expect(agent.requests).toHaveLength(2);
      expect(forked.record?.children.map((one) => one.workflow.name)).toEqual([
        "handbook-workflow",
      ]);
      expect(forked.spend.trace.map((one) => one.model)).toEqual(["handbook/other"]);
      expect(rowsOf(storeOf(file.path))).toEqual(rowsOf(before));
    },
  );
});

describe("#1621: a fork from the handler of a failure", () => {
  loop("takes the failure the source's step left", async ({ app }) => {
    const source = await execute(app, SecondKitWorkflowStart, { text: "a draft" });

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "notify-kit-action",
      includeRecord: true,
    });

    expect(forked.status).toBe(ExecutionStatus.Finished);
    expect(forked.fork.forkedFromStep).toEqual({ nodeId: "notify-kit-action", visitNumber: 1 });
    expect(forked.record?.steps.map(({ step }) => step.nodeId)).toEqual(
      source.path.filter((node) => node !== "source"),
    );
  });
});

describe("#1621 AC3: a source with nothing left to start from", () => {
  sealed("a paused execution whose checkpoint no key opens", async ({ app }) => {
    const { executionId } = await execute(app, ForkOrderStart, ORDER);
    const database = new DatabaseSync(file.path);
    for (const [table, column] of [
      ["checkpoints", "checkpoint"],
      ["checkpoint_writes", "value"],
    ] as const)
      database.exec(
        `UPDATE ${table} SET ${column} = CAST(replace(CAST(${column} AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)`,
      );
    database.close();
    const before = storeOf(file.path);

    for (const surrogatePii of [true, false])
      await expect(
        app.fork({ executionId, fromStep: "approve-order-external-task", surrogatePii }),
      ).rejects.toBeInstanceOf(ForkError.CheckpointUnreadable);

    expect(storeOf(file.path)).toEqual(before);
  });

  orders("an execution erased with its thread is not found", async ({ app }) => {
    const { executionId, threadId } = await execute(app, ForkOrderStart, ORDER);
    await app.cancel(threadId, { actor: { id: "manager" }, anyOwner: true });
    await erasedOn(app, { tenantId: "default", threadId });

    await expect(
      app.fork({ executionId, fromStep: "approve-order-external-task" }),
    ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
  });
});
