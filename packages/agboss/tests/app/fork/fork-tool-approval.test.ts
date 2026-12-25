/** #1621: a live fork must not go past the approval of a tool, which only the pauses of its source show: in the workflow or in a child. */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Agent,
  AllowAmbientEffects,
  Application,
  ExecutionStatus,
  ExternalTask,
  inline,
  PauseRespondent,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Bool, Text } from "../../../src/dto/index.js";
import { callTool, replyWith, testWith } from "../../../src/testing/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { execute, onStart } from "../../helpers/flow.js";

const outside: string[] = [];

class PurchaseDto {
  @Text({ prompt: "the order's id" })
  orderId!: string;
}
class PaidDto {
  @Text({ prompt: "the receipt" })
  receipt!: string;
}
class GoDto {
  @Bool({ prompt: "whether it goes on" })
  approved!: boolean;
}

@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Tool({
  name: "pay-tool",
  description: "Pays the order",
  effect: "at-least-once",
  reason: "a test double",
  approval: OwnerToolApproval,
  input: PurchaseDto,
  output: PaidDto,
})
class PayTool {
  execute({ orderId }: PurchaseDto): PaidDto {
    outside.push(`pay ${orderId}`);
    return { receipt: `r-${orderId}` };
  }
}
@Agent({
  name: "payer-agent",
  description: "Pays",
  prompt: inline("Pay the order."),
  model: "test/payer",
  tools: [PayTool],
  input: { order: PurchaseDto },
  output: PaidDto,
})
class PayerAgent {}
@ExternalTask({
  name: "dispatch-external-task",
  description: "Waits for the warehouse",
  input: PaidDto,
  output: GoDto,
  respondent: PauseRespondent.Owner,
  timeout: days(2),
})
class DispatchExternalTask {}
@AllowAmbientEffects({ reason: "a test double: what it does outside is a list" })
@Action({
  name: "dispatch-action",
  description: "Sends the goods",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { paid: PaidDto, go: GoDto },
  output: PaidDto,
})
class DispatchAction {
  execute({ paid }: { readonly paid: Tracked<PaidDto> }): PaidDto {
    outside.push(`dispatch ${paid.receipt}`);
    return { receipt: paid.receipt };
  }
}
const common = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 3 } },
} as const;

@WorkflowStart({ name: "own-workflow-start", description: "An order", input: PurchaseDto })
class OwnStart {}
@WorkflowFinish({ name: "own-workflow-finish", description: "Sent", output: PaidDto })
class OwnFinish {}
@Workflow({
  ...common,
  name: "own-workflow",
  flow: [
    onStart(OwnStart)
      .toAgent(PayerAgent)
      .toExternalTask(DispatchExternalTask)
      .toAction(DispatchAction)
      .toFinish(OwnFinish),
  ],
})
class OwnWorkflow {}

@WorkflowStart({ name: "payer-workflow-start", description: "An order", input: PurchaseDto })
class PayerStart {}
@WorkflowFinish({ name: "payer-workflow-finish", description: "Paid", output: PaidDto })
class PayerFinish {}
@Workflow({
  ...common,
  name: "payer-workflow",
  flow: [onStart(PayerStart).toAgent(PayerAgent).toFinish(PayerFinish)],
})
class PayerWorkflow {}
@WorkflowStart({ name: "parent-workflow-start", description: "An order", input: PurchaseDto })
class ParentStart {}
@WorkflowFinish({ name: "parent-workflow-finish", description: "Sent", output: PaidDto })
class ParentFinish {}
@Workflow({
  ...common,
  name: "parent-workflow",
  flow: [
    onStart(ParentStart)
      .toWorkflow(PayerWorkflow)
      .toExternalTask(DispatchExternalTask)
      .toAction(DispatchAction)
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}

@Application({
  name: "tool-approval-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  workflows: [OwnWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
})
class ToolApprovalApplication {}
@Application({
  name: "tool-approval-unkept-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [OwnWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
})
class ToolApprovalUnkeptApplication {}

beforeEach(() => {
  outside.length = 0;
});

for (const [kept, on] of [
  ["with a kept history", testWith(ToolApprovalApplication)],
  ["without one", testWith(ToolApprovalUnkeptApplication)],
] as const)
  describe(`#1621: a live fork past the approval of a tool, ${kept}`, () => {
    for (const [where, start, approvedAt] of [
      ["in the workflow", OwnStart, "payer-agent:1"],
      ["in a child", ParentStart, "payer-workflow:1"],
    ] as const)
      on(`${where} is refused, and nothing is done`, async ({ app, mockModel }) => {
        mockModel(PayerAgent).thenReturn(
          callTool(PayTool, { orderId: "7" }),
          replyWith(PaidDto, { receipt: "r-7" }),
        );
        const asked = await execute(app, start, { orderId: "7" });
        expect(asked.status).toBe(ExecutionStatus.Paused);
        expect(outside).toEqual([]);
        const [pause] = asked.status === ExecutionStatus.Paused ? asked.pending : [];
        const rests = await app.resume({
          pauseId: pause?.pauseId ?? "",
          decision: { approved: true },
        });
        // the approval was given, the tool paid once, and the source rests at the later step
        expect(rests.status).toBe(ExecutionStatus.Paused);
        expect(outside).toEqual(["pay 7"]);

        for (const surrogatePii of [true, false]) {
          const said: unknown = await app
            .fork({
              executionId: asked.executionId,
              fromStep: "dispatch-external-task",
              dryRun: false,
              surrogatePii,
              acknowledgeNonIdempotentEffects: ["dispatch-action"],
            })
            .then(
              (one) => `forked: ${one.status}`,
              (error: unknown) => error,
            );
          expect(said, `surrogatePii: ${String(surrogatePii)}`).toMatchObject({
            code: "fork.live-after-approval",
            approvals: [approvedAt],
          });
        }
        expect(outside).toEqual(["pay 7"]);
      });
  });
