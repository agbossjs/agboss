/**
 * #1763 — what a step did stays done when its record, its event or its answer cannot be written down: a payment inside a
 * child is never taken for a failure that the parent's `.onError` pays again.
 */
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionStatus,
  Idempotency,
  OutboundRecovery,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../src/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { PiiAction } from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { AGENT_URL, SdkAgent, scripts } from "../a2a/client/support/sdk-agent.js";

sqliteFilePerTest();
/** What the peer answers: text of the peer's own choice. */
const answer = { text: "ok" };
const agent = new SdkAgent({
  script: (context, bus, call) =>
    scripts.completeWith({ data: { text: answer.text } })(context, bus, call),
});
const paid: string[] = [];
/** What the gateway answers a payment with. */
const gateway: { answers: () => { id: string } } = { answers: () => ({ id: "paid-1" }) };

/** One sensitive field in the peer's contract: the names walk is on. */
class DeskAskDto {
  @Text({ prompt: "the question" })
  text!: string;

  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

@A2AAgent({
  name: "deep-desk-agent",
  url: AGENT_URL,
  input: DeskAskDto,
  output: WorkflowStartTextDto,
  costPerCall: usd(0),
})
class DeepDesk extends A2AClient<DeskAskDto, WorkflowStartTextDto> {
  constructor() {
    super({ fetcher: (input, init) => agent.fetcher(input, init) });
  }
}
const base = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
} as const;
const pay = (idempotency: Idempotency, target: string) =>
  idempotency.sendOnce({
    name: target,
    target,
    request: { order: 42 },
    timeout: seconds(5),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Promise.reject(new Error("not asked")),
    ),
    send: () => {
      paid.push(target);
      return Promise.resolve(gateway.answers());
    },
  });

@Action({
  ...base,
  name: "ask-and-pay-action",
  description: "Asks the peer, pays",
  deps: [DeepDesk, Idempotency],
})
class AskAndPay {
  constructor(
    private readonly peer: DeepDesk,
    private readonly idempotency: Idempotency,
  ) {}
  async execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<void> {
    await this.peer.execute({ text: message.text, cardNumber: "4111" }, { key: "ask" });
    await pay(this.idempotency, "primary");
  }
}
@Action({ ...base, name: "backup-action", description: "Pays elsewhere", deps: [Idempotency] })
class Backup {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await pay(this.idempotency, "backup");
  }
}
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
@WorkflowStart({ name: "deep-child-workflow-start", description: "s", input: WorkflowStartTextDto })
class ChildStart {}
@WorkflowFinish({
  name: "deep-child-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class ChildFinish {}
@Workflow({
  ...settings,
  name: "deep-child-workflow",
  providers: [DeepDesk],
  flow: [onStart(ChildStart).toAction(AskAndPay).toFinish(ChildFinish)],
})
class ChildWorkflow {}
@WorkflowStart({
  name: "deep-parent-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class ParentStart {}
@WorkflowFinish({
  name: "deep-parent-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class ParentFinish {}
@Workflow({
  ...settings,
  name: "deep-parent-workflow",
  flow: [
    onStart(ParentStart)
      .toWorkflow(ChildWorkflow)
      .onError(Error, toAction(Backup).toFinish(ParentFinish))
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}
@Application({
  name: "paid-once-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "PAID_ONCE_PII_SECRET" } }),
  workflows: [ChildWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  retention: { executionRecords: hours(24) },
})
class PaidOnceApplication {}
const test = testWith(PaidOnceApplication, { storage: "listed" });
afterEach(() => {
  paid.length = 0;
  answer.text = "ok";
  gateway.answers = () => ({ id: "paid-1" });
  resetLogged();
});
const deep = (levels: number): string => "[".repeat(levels) + "]".repeat(levels);

/** The parent finished, its child paid once and no side path was taken. */
async function expectPaidOnce(app: TestApp): Promise<void> {
  const output = await execute(app, ParentStart, { text: "hi" }, { includeRecord: true });
  expect(output).toMatchObject({ status: ExecutionStatus.Finished, handledErrors: [] });
  expect(output.children).toMatchObject([{ status: "finished" }]);
  expect(paid).toEqual(["primary"]);
}

describe("#1763: a child that paid is no child that failed", () => {
  for (const levels of [100, 500, 2000, 10_000])
    test(`a peer's answer ${String(levels)} levels deep: paid once, every read answers`, async ({
      app,
    }) => {
      answer.text = deep(levels);
      await expectPaidOnce(app);

      const root = await execute(app, ChildStart, { text: "hi" }, { includeRecord: true });
      expect(root.status).toBe(ExecutionStatus.Finished);
      const tree = { tenantId: "default", rootExecutionId: root.executionId };
      expect(await app.outboundCallsOf(tree)).toHaveLength(2);
      expect(logged.map((one) => one.code)).not.toContain("execution-history.failed");
    });

  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  for (const [what, value] of [
    ["nothing at all", undefined],
    ["a value with a cycle", cycle],
    ["a bigint", 7n],
  ] as const)
    test(`a gateway that answers ${what}: paid once`, async ({ app }) => {
      // a client library that answers something else than its types say
      Reflect.set(gateway, "answers", () => value);
      await expectPaidOnce(app);
    });

  test("the answers of the pauses cannot be read once it finished: finished, in the history too", async ({
    app,
  }) => {
    await app.ready();
    const answers = app.resolve(ExecutionRecordRepository);
    vi.spyOn(answers, "findPauseAnswersByTenantIdAndRootExecutionId").mockRejectedValue(
      new Error("the store is down"),
    );
    const output = await execute(app, ParentStart, { text: "hi" }, { threadId: "t-answers" });

    expect(output.status).toBe(ExecutionStatus.Finished);
    expect(paid).toEqual(["primary"]);
    expect(logged.map((one) => one.code)).toContain("execution.record-incomplete");
    expect((await app.getStatusHistory("t-answers")).at(-1)?.toStatus).toBe("finished");
  });
});
