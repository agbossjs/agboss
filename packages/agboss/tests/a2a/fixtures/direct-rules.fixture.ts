import { hours, minutes, Ttl, seconds, days } from "../../../src/units/index.js";
// #860 AC3 — workflows a direct-reply skill may not run (each breaks one rule of
// `[a2a.message-skill-*]`), and an application that exposes one start of them as `A2AReply.Message`
// on given stores.
import { A2AEndpoint, A2AReply } from "../../../src/a2a/a2a-endpoint.decorator.js";
import { Idempotency } from "../../../src/app/idempotency.js";
import { Application } from "../../../src/application/application.js";
import { Injectable, Tool } from "../../../src/components/decorators.js";
import type { Class, Provider } from "../../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import type { Tracked } from "../../../src/index.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import {
  BoardLookupTool,
  JobBoardServer,
  PingTool,
} from "../../tool-interceptors/components.fixture.js";
import {
  TckCallerChannel,
  TckExecutionContext,
  TckWorkflow,
  TckWorkflowStart,
} from "../../a2a-tck/tck.application.js";
import { PriceLookupTool, QuoteWorkflow } from "./direct.application.js";
import { inline } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

interface Message {
  readonly message: Tracked<WorkflowStartTextDto>;
}

/** A service two hops from the effect store: what a tool injects. */
@Injectable({ deps: [FencedEffectRepository] })
export class LedgerWriter {
  constructor(readonly effects: FencedEffectRepository) {}
}

@Injectable({ deps: [LedgerWriter] })
export class LedgerService {
  constructor(readonly writer: LedgerWriter) {}
}

/** A tool that reads only by its flag, yet writes through its service. */
@Tool({
  name: "ledger-read-tool",
  description: "Reads the ledger",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  deps: [LedgerService],
})
export class LedgerReadTool {
  constructor(readonly ledger: LedgerService) {}

  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "done" });
  }
}

@Agent({
  name: "busy-agent",
  description: "Calls every kind of tool",
  prompt: inline("Answer."),
  model: "moonshotai/kimi-k2.6",
  tools: [PriceLookupTool, PingTool, BoardLookupTool, LedgerReadTool],
})
export class BusyAgent {}

@Action({
  timeout: seconds(30),
  name: "charge-action",
  description: "Charges through Idempotency.sendOnce",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
export class ChargeAction {
  constructor(readonly calls: Idempotency) {}

  execute(_input: Message): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "pay-action",
  description: "Pays once, through Idempotency.runOnce",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
export class PayAction {
  constructor(readonly effects: Idempotency) {}

  execute(_input: Message): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "refund-action",
  description: "Refunds",
  effect: "idempotent",
  deps: [FencedEffectRepository],
  input: { message: WorkflowStartTextDto },
})
export class RefundAction {
  execute(_input: Message): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "reserve-action",
  description: "Reserves, undone by a refund",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  compensateWith: RefundAction,
})
export class ReserveAction {
  execute(_input: Message): Promise<void> {
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "busy-workflow-start", description: "Busy", input: WorkflowStartTextDto })
export class BusyWorkflowStart {}

/** A second start of the busy workflow: its agent — the whole workflow is checked. */
@WorkflowStart({
  name: "busy-agent-workflow-start",
  description: "Busy",
  input: WorkflowStartTextDto,
})
export class BusyAgentWorkflowStart {}

@WorkflowFinish({
  name: "busy-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class BusyWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "busy-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(BusyWorkflowStart)
      .toAction(ChargeAction)
      .toAction(PayAction)
      .toAction(ReserveAction)
      .toWorkflow(QuoteWorkflow)
      .toFinish(BusyWorkflowFinish),
    onStart(BusyAgentWorkflowStart).toAgent(BusyAgent).toFinish(BusyWorkflowFinish),
  ],
  providers: [LedgerService, LedgerWriter],
})
export class BusyWorkflow {}

/** The starts of the fixture and their workflows. */
export const STARTS: ReadonlyMap<Class, Class> = new Map<Class, Class>([
  [BusyWorkflowStart, BusyWorkflow],
  [TckWorkflowStart, TckWorkflow],
]);

/** An application exposing `start` with `reply`, its workflow and `providers` listed. */
export function directRulesApplication(
  exported: Class,
  providers: readonly Provider[] = [],
  skills: Readonly<Record<string, { readonly reply: A2AReply }>> = {},
  defaultSkill?: Class,
): Class {
  const name = exported === BusyWorkflowStart ? "busy-workflow-start" : "tck-workflow-start";
  @A2AEndpoint({
    name: "rules-a2a-expose",
    version: "1.0.0",
    description: "Direct replies",
    ttl: { tasks: hours(24), messages: minutes(15) },
    skills: [{ start: exported, reply: skills[name]?.reply ?? A2AReply.Message }],
    ...(defaultSkill === undefined ? {} : { defaultSkill }),
  })
  class RulesA2AExpose {}
  const workflow = STARTS.get(exported);
  @Application({
    name: "rules-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: workflow === undefined ? [] : [workflow, QuoteWorkflow],
    budgets: TEST_BUDGETS,
    providers: [...providers, ...(exported === TckWorkflowStart ? [TckCallerChannel] : [])],
    ...(exported === TckWorkflowStart ? { executionContext: TckExecutionContext } : {}),
    endpoints: [RulesA2AExpose],
  })
  class RulesApplication {}
  return RulesApplication;
}
