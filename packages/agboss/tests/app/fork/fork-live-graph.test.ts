/**
 * #1621 — a live fork of an application's own export, and after a deploy: the next version of an application on the store of the one that ran the source. What
 * changed behind the fork's step is what a fork is for; what changed before it, or in the step itself, is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAppWith } from "../../../src/application/create-app.js";
import { openExecutionHistory } from "../../../src/application/execution-history-store.js";
import type { Class } from "../../../src/components/injection.js";
import { sealOfRecord } from "../../../src/infrastructure/record-seal.js";
import {
  Action,
  AllowAmbientEffects,
  Application,
  ExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { expireHistory } from "./fork-loop-run.js";
import { outside, PaidDto, PayDto } from "./fork-pay.fixture.js";

const PAY = { orderId: "o7", payer: "jane" };

@WorkflowStart({ name: "deploy-workflow-start", description: "Pay", input: PayDto })
class DeployStart {}
@WorkflowFinish({ name: "deploy-workflow-finish", description: "Paid", output: PaidDto })
class DeployFinish {}

/** The first step as a version has it: `description` is what changes. */
function markOf(description: string): Class {
  @AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
  @Action({
    ...{ name: "mark-action", description, effect: "at-least-once", reason: "a test double" },
    ...{ timeout: hours(1), input: { pay: PayDto }, output: PaidDto },
  })
  class MarkAction {
    execute({ pay }: { readonly pay: Tracked<PayDto> }): PaidDto {
      outside.push(`mark ${pay.orderId}`);
      return { chargeId: pay.orderId };
    }
  }
  return MarkAction;
}

/** The second. */
function sendOf(description: string): Class {
  @AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
  @Action({
    ...{ name: "send-action", description, effect: "at-least-once", reason: "a test double" },
    ...{ timeout: hours(1), input: { paid: PaidDto }, output: PaidDto },
  })
  class SendAction {
    execute({ paid }: { readonly paid: Tracked<PaidDto> }): PaidDto {
      outside.push(`send ${paid.chargeId}`);
      return { chargeId: paid.chargeId };
    }
  }
  return SendAction;
}

function applicationOf(version: string, mark: Class, send: Class): Class {
  @Workflow({
    ...{ name: "deploy-workflow", version, runTtl: days(7), historyTtl: Ttl.Forever },
    flow: [onStart(DeployStart).toAction(mark).toAction(send).toFinish(DeployFinish)],
  })
  class DeployWorkflow {}
  @Application({
    ...{ name: "fork-deploy-application", version, workflows: [DeployWorkflow] },
    storage: sqliteTestStorage({ keyed: false, pii: { secret: "AGBOSS_FORK_TEST_PII" } }),
    retention: { executionRecords: hours(24) },
    budgets: TEST_BUDGETS,
  })
  class DeployApplication {}
  return DeployApplication;
}

const FIRST = applicationOf("1.0.0", markOf("Marks"), sendOf("Sends"));
const NEXT = applicationOf("1.1.0", markOf("Marks"), sendOf("Sends by air"));
const OTHER = applicationOf("2.0.0", markOf("Marks in red"), sendOf("Sends"));

sqliteFilePerTest();
const ENV = {
  AGBOSS_FORK_TEST_PII: "a-secret-of-the-application-0123456789",
  get AGBOSS_SQLITE_TEST_PATH(): string | undefined {
    return process.env.AGBOSS_SQLITE_TEST_PATH;
  },
};
type App = Awaited<ReturnType<typeof createAppWith>>;
const opened: App[] = [];
const open = async (application: Class): Promise<App> => {
  const app = await createAppWith(application, { processEnv: ENV, registersBuild: true });
  opened.push(app);
  return app;
};
beforeEach(() => {
  outside.length = 0;
});
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** An execution of the first version, and the application it was deployed over with. */
async function deployed(application: Class): Promise<{ app: App; executionId: string }> {
  const first = await open(FIRST);
  const { executionId } = await execute(first, DeployStart, PAY);
  outside.length = 0;
  return { app: await open(application), executionId };
}

const FROM_SEND = {
  fromStep: "send-action",
  dryRun: false,
  acknowledgeNonIdempotentEffects: ["send-action"],
} as const;
const FROM_MARK = {
  fromStep: "mark-action",
  dryRun: false,
  acknowledgeNonIdempotentEffects: ["mark-action", "send-action"],
} as const;

describe("#1621: a live fork of what the application exported", () => {
  it("runs for the owner of its thread once the history has dropped it; not for a file sealed under another profile", async () => {
    const app = await open(FIRST);
    const { executionId } = await execute(app, DeployStart, PAY, { ownerId: "ann" });
    outside.length = 0;
    const exported = await openExecutionHistory(FIRST, { processEnv: ENV });
    const record = await exported.history.findByTenantIdAndExecutionId("default", executionId);
    if (record === undefined) throw new Error("nothing kept");
    const seal = await exported.sealOf?.(record);
    await exported.close();
    await expireHistory(app);
    const request = { ...FROM_SEND, executionId, ownerId: "ann" };
    const elsewhere = sealOfRecord(record, ENV.AGBOSS_FORK_TEST_PII, {
      environment: "staging",
      ownerId: "ann",
    });

    await expect(
      app.fork({ ...request, records: [{ ...record, seal: elsewhere }] }),
    ).rejects.toMatchObject({ code: "fork.untrusted-source" });
    expect(outside).toEqual([]);
    const { fork } = await app.fork({ ...request, records: [{ ...record, seal }] });

    expect(outside).toEqual(["send o7"]);
    expect(fork).toMatchObject({ sourceKind: "exported-record", isVouched: true });
  });
});

describe("#1621: a live fork after a deploy", () => {
  it("runs when only a step behind its own changed, and says which", async () => {
    const { app, executionId } = await deployed(NEXT);

    const { fork } = await app.fork({ ...FROM_MARK, executionId });

    expect(outside).toEqual(["mark o7", "send o7"]);
    expect(fork.workflow).toMatchObject({
      source: { version: "1.0.0" },
      current: { version: "1.1.0" },
      isChanged: true,
      changedNodes: ["send-action"],
    });
  });

  it.each([
    ["the step it starts from", NEXT, ["send-action"]],
    ["a step before it", OTHER, ["mark-action"]],
  ])("is refused when %s changed; from the start it runs", async (_what, application, nodes) => {
    const { app, executionId } = await deployed(application);

    await expect(app.fork({ ...FROM_SEND, executionId })).rejects.toMatchObject({
      code: "fork.graph-changed",
      nodes,
    });
    expect(outside).toEqual([]);
    await app.fork({ ...FROM_MARK, fromStep: "deploy-workflow-start", executionId });
    expect(outside).toEqual(["mark o7", "send o7"]);
  });

  it("is refused where the record cannot tell: made before records said what their nodes were, or moved by a deploy", async () => {
    const { app, executionId } = await deployed(NEXT);
    const history = app.resolve(ExecutionHistoryRepository);
    const kept = await history.findByTenantIdAndExecutionId("default", executionId);
    if (kept === undefined) throw new Error("nothing kept");
    const all = ["deploy-workflow-start", "mark-action"];

    for (const record of [
      { ...kept, graph: undefined },
      { ...kept, workflow: { ...kept.workflow, startedVersion: "0.9.0" } },
    ]) {
      await history.save(record);
      await expect(app.fork({ ...FROM_MARK, executionId })).rejects.toMatchObject({ nodes: all });
    }
    expect(outside).toEqual([]);
  });

  it("runs from any step when nothing changed", async () => {
    const { app, executionId } = await deployed(FIRST);

    const { fork } = await app.fork({ ...FROM_SEND, executionId });

    expect(outside).toEqual(["send o7"]);
    expect(fork.workflow).toMatchObject({ isChanged: false, changedNodes: [] });
  });
});
