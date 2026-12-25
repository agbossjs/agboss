/**
 * #1621 — what a fork refuses and what it says of itself: mocks that are
 * never dropped or misnamed, masked values that are named and stood for, and records that are not whole.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type { ForkExecutionOutput, ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ExecutionHistoryRepository } from "../../../src/index.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import {
  flags,
  MaskedApplication,
  outside,
  PayWorkflowStart,
  PlainApplication,
  seenHandled,
  SideWorkflowStart,
  SignupWorkflowStart,
} from "./fork-pay.fixture.js";

const plain = testWith(PlainApplication);
const masked = testWith(MaskedApplication);
const PAY = { orderId: "o7", payer: "jane.doe@example.com" };

type App = WorkflowFixtures["app"];

beforeEach(() => {
  outside.length = 0;
  seenHandled.length = 0;
  flags.shipFails = false;
});

const historyOf = (app: App): ExecutionHistoryRepository => app.resolve(ExecutionHistoryRepository);

async function keptOf(app: App, executionId: string): Promise<ExecutionHistoryRecord> {
  const kept = await historyOf(app).findByTenantIdAndExecutionId("default", executionId);
  if (kept === undefined) throw new Error("nothing kept");
  return kept;
}

/** A finished payment whose outside effects are forgotten: what is `outside` afterwards is the fork's. */
async function paid(app: App): Promise<string> {
  const { executionId } = await execute(app, PayWorkflowStart, PAY);
  outside.length = 0;
  return executionId;
}

const refusalOf = async (fork: Promise<ForkExecutionOutput>): Promise<unknown> =>
  fork.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1621: a live fork takes no mocks", () => {
  plain(
    "refused before the history is read, with nothing done outside: the action would run for real beside a mock said to be applied",
    async ({ app }) => {
      const executionId = await paid(app);
      const read = vi.spyOn(historyOf(app), "findByTenantIdAndExecutionId");

      const error = await refusalOf(
        app.fork({
          executionId,
          fromStep: "ship-action",
          overrides: { mocks: { actions: { "ship-action": { chargeId: "mocked" } } } },
          dryRun: false,
        }),
      );

      expect(error).toBeInstanceOf(ForkError.NeedsDryRun);
      expect(error).toMatchObject({ code: "fork.needs-dry-run", option: "overrides.mocks" });
      expect(read).not.toHaveBeenCalled();
      expect(outside).toEqual([]);
    },
  );
});

describe("#1621: a dry run", () => {
  plain(
    "a dry run of a real payment writes nothing, and the source's record is as it was",
    async ({ app }) => {
      const executionId = await paid(app);
      const before = await keptOf(app, executionId);

      const forked = await app.fork({ executionId, fromStep: "hold-action" });

      expect(outside).toEqual([]);
      expect(forked.simulation?.effects.map((one) => one.component)).toEqual([
        "hold-action",
        "charge-action",
        "ship-action",
      ]);
      expect(await keptOf(app, executionId)).toEqual(before);
      // a dry run is kept by nobody
      expect(
        await historyOf(app).findByTenantIdAndExecutionId("default", forked.executionId),
      ).toBeUndefined();
    },
  );
});

describe("#1621: no side effect of the steps before the fork runs again", () => {
  plain(
    "past the last write none is listed; right before it that one alone, once",
    async ({ app }) => {
      const executionId = await paid(app);

      const past = await app.fork({ executionId, fromStep: "pay-workflow-finish" });
      const before = await app.fork({ executionId, fromStep: "ship-action" });

      expect(past.simulation?.effects).toEqual([]);
      expect(before.simulation?.effects.map((one) => one.component)).toEqual(["ship-action"]);
      expect(outside).toEqual([]);
    },
  );
});

describe("#1621: the mocks of a fork", () => {
  plain(
    "the dry run's own stay beside the override's, the override's win, and all are named",
    async ({ app }) => {
      const executionId = await paid(app);

      const forked = await app.fork({
        executionId,
        fromStep: "hold-action",
        dryRun: {
          mocks: {
            actions: { "charge-action": { chargeId: "own" }, "ship-action": { chargeId: "own" } },
          },
        },
        overrides: { mocks: { actions: { "ship-action": { chargeId: "over" } } } },
      });

      expect(forked.simulation?.effects).toMatchObject([
        { component: "hold-action" },
        { component: "charge-action", resolution: "mock" },
        { component: "ship-action", resolution: "mock" },
      ]);
      expect(forked.output).toEqual({ chargeId: "over" });
      expect(forked.fork.appliedOverrides).toEqual({
        prompts: [],
        models: [],
        mocks: ["actions.charge-action", "actions.ship-action"],
      });
    },
  );

  plain.for([
    ["actions", "shp-action", "overrides"],
    ["actions", "shp-action", "dryRun"],
    ["tools", "no-tool", "overrides"],
  ] as const)(
    "a mock of %s.%s in %s, which the workflow does not have, is refused",
    async ([group, name, place], { app }) => {
      const executionId = await paid(app);
      const mocks = { [group]: { [name]: {} } };

      const error = await refusalOf(
        app.fork({
          executionId,
          fromStep: "ship-action",
          ...(place === "dryRun" ? { dryRun: { mocks } } : { overrides: { mocks } }),
        }),
      );

      expect(error).toBeInstanceOf(ForkError.UnknownOverrideTarget);
      expect(error).toMatchObject({ overrideKind: `mocks.${group}`, target: name });
    },
  );
});

describe("#1621: masked values of the source", () => {
  plain("none is masked: the fork says so", async ({ app }) => {
    const executionId = await paid(app);

    const { fork } = await app.fork({ executionId, fromStep: "ship-action" });

    expect(fork).toMatchObject({ isSurrogated: false, maskedFields: [], hasRedactedFields: false });
  });

  masked("each is named, stood for by a value of its type, and never shown", async ({ app }) => {
    const { executionId } = await execute(app, SignupWorkflowStart, { email: PAY.payer });

    const forked = await app.fork({ executionId, fromStep: "greet-action" });

    expect(forked.output).toEqual({ chargeId: "greeted" });
    expect(forked.fork).toMatchObject({
      isSurrogated: true,
      maskedFields: ["input.email", "scope.SignupDto.email"],
      hasRedactedFields: false,
    });
    expect(JSON.stringify(forked)).not.toContain(PAY.payer);
  });

  masked("one only after the step is not among them", async ({ app }) => {
    const { executionId } = await execute(app, PayWorkflowStart, PAY);

    const { fork } = await app.fork({ executionId, fromStep: "pay-workflow-start" });

    expect(fork.maskedFields).toEqual(["input.payer"]);
  });
});

describe("#1621: what the fork says of its source's workflow and thread", () => {
  plain("the versions of both, and that earlier turns are not remembered", async ({ app }) => {
    const executionId = await paid(app);
    const record = await keptOf(app, executionId);
    const { version, configHash } = record.workflow;

    const same = await app.fork({ executionId, fromStep: "ship-action" });
    const older = await app.fork({
      executionId: "older",
      fromStep: "ship-action",
      records: [
        {
          ...record,
          executionId: "older",
          workflow: { ...record.workflow, version: "0.9.0", configHash: "old" },
        },
      ],
    });

    expect(same.fork).toMatchObject({
      workflow: {
        source: { version, configHash },
        current: { version, configHash },
        isChanged: false,
      },
      hasThreadMemory: false,
    });
    expect(older.fork.workflow).toEqual({
      source: { version: "0.9.0", configHash: "old" },
      current: { version, configHash },
      isChanged: true,
      // the record's nodes are as they are: what changed is none of them
      changedNodes: [],
    });
  });
});

describe("#1621: the records a caller hands in", () => {
  const forkOf = async (
    app: App,
    make: (kept: ExecutionHistoryRecord) => readonly object[],
  ): Promise<unknown> => {
    const kept = await keptOf(app, await paid(app));
    const records = make({ ...kept, executionId: "given" }).map((one) =>
      asFixture<ExecutionHistoryRecord>(one),
    );
    return refusalOf(app.fork({ executionId: "given", fromStep: "ship-action", records }));
  };

  plain(
    "two different ones of one id are refused, never picked by their order; two equal ones are one",
    async ({ app }) => {
      const error = await forkOf(app, (kept) => [kept, { ...kept, threadId: "another" }]);

      expect(error).toBeInstanceOf(ForkError.InvalidRecord);
      expect(error).toMatchObject({
        code: "fork.invalid-record",
        executionId: "given",
        problem: "ambiguous",
      });
      expect(await forkOf(app, (kept) => [kept, structuredClone(kept)])).toBeUndefined();
    },
  );

  plain.for([
    "contexts",
    "steps",
    "scope",
    "outdatedValues",
    "compensations",
    "children",
    "pauses",
    "application",
    "start",
    "workflow",
  ])("one without its %s is refused as not whole", async (field, { app }) => {
    const error = await forkOf(app, (kept) => [{ ...kept, [field]: undefined }]);

    expect(error).toBeInstanceOf(ForkError.InvalidRecord);
    expect(error).toMatchObject({ problem: field });
  });

  plain("a broken one of another tenant is only not found", async ({ app }) => {
    const error = await forkOf(app, (kept) => [{ ...kept, tenantId: "another", steps: undefined }]);

    expect(error).toBeInstanceOf(ForkError.SourceNotFound);
  });

  plain("a tenant that only prints like the caller's is no source", async ({ app }) => {
    expect(await forkOf(app, (kept) => [{ ...kept, tenantId: ["default"] }])).toBeInstanceOf(
      ForkError.SourceNotFound,
    );
  });
});

describe("#1621: inside a side path", () => {
  plain("its second step reads the failure it reacts to", async ({ app }) => {
    const source = await execute(app, SideWorkflowStart, PAY);

    await app.fork({ executionId: source.executionId, fromStep: "side-second-action" });

    expect(seenHandled).toHaveLength(2);
    expect(seenHandled[0]).toBeDefined();
    expect(seenHandled[1]).toBe(seenHandled[0]);
  });
});
