import { hours, minutes, Ttl, days } from "../../../src/units/index.js";
import { Window2Memory } from "../../helpers/window-memory.js";
import { type BuildApplicationOptions } from "../../../src/application/create-app.js";
import { A2AEndpoint } from "../../../src/a2a/index.js";
import { Injectable } from "../../../src/components/decorators.js";
import {
  Agent,
  ExecutionContext,
  Workflow,
  WorkflowFinish,
  WorkflowSettings,
  WorkflowStart,
  type WorkflowDefinition,
  Tool,
} from "../../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import type { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { onStart } from "../../helpers/flow.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { HttpAuthResult, HttpAuthenticator } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds } from "../../../src/units/index.js";

export class LookupQuery {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class LookupResult {
  @Text()
  status!: string;
}

/** Tells the test a slow lookup started (the cancel test waits for it). */
export const slowLookups = { started: (): void => undefined };

/** A lookup that runs until its run is aborted. */
@Tool({
  name: "slow-lookup-tool",
  description: "Looks up an order slowly",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: LookupQuery,
  output: LookupResult,
  deps: [ExecutionContext],
})
export class SlowLookup {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(_input: LookupQuery): Promise<LookupResult> {
    slowLookups.started();
    const { signal } = this.executionContext;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(new Error("lookup aborted"));
      });
    });
  }
}

/** A lookup that answers at once. */
@Tool({
  name: "quick-lookup-tool",
  description: "Looks up an order",
  effect: "read-only",
  input: LookupQuery,
  output: LookupResult,
})
export class QuickLookup {
  execute({ orderId }: LookupQuery): Promise<LookupResult> {
    return Promise.resolve({ status: `order ${orderId} shipped` });
  }
}

@Agent({
  name: "desk-agent",
  description: "Answers order questions",
  model: "test/desk",
  tools: [SlowLookup, QuickLookup],
})
export class Desk {}

@WorkflowStart({
  name: "ask-workflow-start",
  description: "An order question",
  input: WorkflowStartTextDto,
})
export class AskStart {}

@WorkflowFinish({
  name: "answer-workflow-finish",
  description: "The desk's answer",
  output: WorkflowFinishTextDto,
})
export class DeskAnswer {}

/** One tenant: every caller runs in the default tenant (#387: said by the host, never implied). */
@HttpAuthenticator()
export class SingleTenantAuthenticator {
  authenticate(): HttpAuthResult {
    return HttpAuthResult.authenticated({ ownerId: "single-tenant-caller" });
  }
}

const defaults = {
  actions: { timeout: seconds(30) },
  models: { maxTokens: 1000, temperature: 0, cache: true },
  router: { model: "typesafe/jev-1.13" },
  tools: { maxToolCalls: 2 },
} as const;

/** The workflow another workflow calls over A2A: start → desk → answer (at most 2 tool calls). */
@Workflow({
  name: "remote-desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(AskStart)
    .toAgent(Desk)
    .toFinish(DeskAnswer)],
  defaults,
  memory: Window2Memory,
  providers: [SingleTenantAuthenticator],
})
export class RemoteDesk implements WorkflowDefinition {
  settings(): WorkflowSettings {
    return WorkflowSettings.builder()
      .build();
  }
}

/** What the application serves over A2A (#398 PR 3): its one start. */
@A2AEndpoint({
  name: "remote-desk-a2a-expose",
  description: "Served over A2A",
  version: "1.0.0",
  ttl: { tasks: hours(24), messages: minutes(15) },
  skills: [AskStart],
})
export class RemoteDeskA2AExpose {}

@Application({
  name: "remote-desk-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [RemoteDesk],
  budgets: TEST_BUDGETS,
  endpoints: [RemoteDeskA2AExpose],
})
export class RemoteDeskApplication {}

/** Everything external given: scripted models, memory stores. */
export const offline = (book: ScriptBook): BuildApplicationOptions => ({
  processEnv: {},
  gateway: createScriptedGateway(book),
});
