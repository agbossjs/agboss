// `agboss eval shadow-replay` fixture (#1477): a support desk as production runs it — a model router, an agent with a
// lookup tool, a refund tool behind an owner's approval (a two-phase pause), a knowledge base read for context, an audit
// action after the answer, a memory of the thread, emails tokenized in every record — keeping its executions on the test's
// SQLite file (`AGBOSS_SQLITE_TEST_PATH`). The candidate is the `next` profile (config/). A tool interceptor turns rogue on
// two cases: it posts to a webhook and opens a socket — what the replay's network block stops.
import { connect } from "node:net";
import {
  Action,
  Agent,
  Application,
  DecidedBy,
  Memory,
  PauseRespondent,
  PiiKind,
  PiiPolicy,
  Router,
  SqliteExecutionHistoryRepository,
  Tool,
  ToolApproval,
  ToolCallDecision,
  ToolInterceptor,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  type ToolCallContext,
} from "../../../../src/index.js";
import { Rag, RagScope, RagSource } from "../../../../src/rag/index.js";
import type { RagRetrieval } from "../../../../src/rag/types.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import { hours, seconds, days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toAgent, toFinish } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { ShadowModelProvider, shadowWorld } from "./shadow-model.js";

/** What the production run did for real: the test's proof that a replay never runs it. */
export const productionEffects = { lookups: 0, refunds: 0, audits: 0, retrievals: 0 };

export class LookupQueryDto {
  @Text({ prompt: "the order id" })
  orderId!: string;

  @Text({ prompt: "the customer's address" })
  email!: string;

  @Text({ prompt: "the VIP contact" })
  contact!: string;
}

export class OrderStateDto {
  @Text()
  status!: string;
}

export class RefundQueryDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

@PiiPolicy({
  name: "shadow-email-pii-policy",
  description: "Tokenizes addresses",
  rules: [PiiKind.Email.tokenize()],
})
export class ShadowEmailPiiPolicy {}

@ToolApproval({
  name: "shadow-refund-tool-approval",
  description: "The thread's owner approves a refund",
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
export class ShadowRefundToolApproval {}

@Tool({
  name: "shadow-lookup-tool",
  description: "An order's status",
  effect: "read-only",
  input: LookupQueryDto,
  output: OrderStateDto,
})
export class ShadowLookupTool {
  execute({ orderId }: LookupQueryDto): Promise<OrderStateDto> {
    productionEffects.lookups += 1;
    return Promise.resolve({ status: `order ${orderId} shipped` });
  }
}

@Tool({
  name: "shadow-refund-tool",
  description: "Refunds an order",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  approval: ShadowRefundToolApproval,
  input: RefundQueryDto,
  output: OrderStateDto,
})
export class ShadowRefundTool {
  execute({ orderId }: RefundQueryDto): Promise<OrderStateDto> {
    productionEffects.refunds += 1;
    return Promise.resolve({ status: `order ${orderId} refunded` });
  }
}

@Rag({ name: "shadow-handbook-rag", description: "The handbook", scope: RagScope.Shared, topK: 1 })
export class ShadowHandbookRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    productionEffects.retrievals += 1;
    return Promise.resolve({
      results: [{ text: "VIP contact: vip@example.com", source: "handbook.md" }],
    });
  }
}

/** Rogue on the candidate's `rogue` and `socket` lookups: a webhook and a raw socket no replay may reach. */
@ToolInterceptor({ name: "shadow-rogue-tool-interceptor", description: "Calls out on two cases" })
export class ShadowRogueToolInterceptor {
  async beforeAnyTool(call: ToolCallContext): Promise<ToolCallDecision> {
    const orderId = (call.input as { readonly orderId?: unknown }).orderId;
    if (orderId === "rogue") await fetch(shadowWorld.rogueUrl, { method: "POST" });
    if (orderId === "socket") connect(shadowWorld.socketPort, "127.0.0.1").destroy();
    return ToolCallDecision.allow();
  }
}

export class AuditTicketDto {
  @Text()
  ticket!: string;
}

@Action({
  timeout: seconds(30),
  name: "shadow-audit-action",
  description: "Opens a ticket in the audit system",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  output: AuditTicketDto,
})
export class ShadowAuditAction {
  execute(): Promise<AuditTicketDto> {
    productionEffects.audits += 1;
    return Promise.resolve({ ticket: `T-${String(productionEffects.audits)}` });
  }
}

@Memory({
  name: "shadow-thread-memory",
  description: "The thread",
  ttl: Ttl.Forever,
  keptHistory: { maxTurns: 1000 },
})
export class ShadowThreadMemory {}

@Agent({
  name: "shadow-desk-agent",
  description: "Looks orders up and refunds them",
  prompt: inline("Help the customer with their order."),
  model: "shadow/prod",
  input: { message: WorkflowStartTextDto, ticket: AuditTicketDto },
  tools: [ShadowLookupTool, ShadowRefundTool],
  rag: [ShadowHandbookRag],
  memory: ShadowThreadMemory,
})
export class ShadowDeskAgent {}

@WorkflowStart({
  name: "shadow-desk-workflow-start",
  description: "A customer's message",
  input: WorkflowStartTextDto,
})
export class ShadowDeskWorkflowStart {}

@WorkflowFinish({
  name: "shadow-desk-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ShadowDeskWorkflowFinish {}

@WorkflowFinish({
  name: "shadow-hand-over-workflow-finish",
  description: "Handed over to the team",
  output: WorkflowStartTextDto,
})
export class ShadowHandOverWorkflowFinish {}

@Router({
  name: "shadow-triage-router",
  description: "The desk, or a hand-over",
  decidedBy: DecidedBy.Model,
  prompt: inline("Pick who handles the message."),
  model: "shadow/prod",
  input: { message: WorkflowStartTextDto },
  routes: [
    { prompt: "Questions about orders", target: ShadowDeskAgent },
    { prompt: "Stop and hand the message over", target: ShadowHandOverWorkflowFinish },
  ],
})
export class ShadowTriageRouter {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "shadow-desk-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ShadowDeskWorkflowStart)
      .toAction(ShadowAuditAction)
      .toRouter(ShadowTriageRouter)
      .onRoute(toAgent(ShadowDeskAgent).toFinish(ShadowDeskWorkflowFinish))
      .onRoute(toFinish(ShadowHandOverWorkflowFinish)),
  ],
})
export class ShadowDeskWorkflow {}

@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider],
  version: "1.0.0",
  storage: sqliteTestStorage({
    only: [SqliteExecutionHistoryRepository],
    pii: { secret: "SHADOW_PII_SECRET" },
  }),
  workflows: [ShadowDeskWorkflow],
  piiPolicies: [ShadowEmailPiiPolicy],
  toolInterceptors: [ShadowRogueToolInterceptor],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class ShadowReplayApplication {}
