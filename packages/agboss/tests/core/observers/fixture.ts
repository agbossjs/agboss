import { Window1Memory } from "../../helpers/window-memory.js";
import {
  Agent,
  Injectable,
  Tool,
  Workflow,
  type ExecutionObserver,
  type Provider,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../src/index.js";
import { WorkflowStartTextDto, WorkflowFinishTextDto, Text } from "../../../src/dto/index.js";
import { onStart } from "../../helpers/flow.js";
import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";

export class EchoInput {
  @Text() text!: string;
}

/** Every call of `AuditService`, across its instances. */
export const auditCalls: string[] = [];

/** A service with hook-named methods, injected into the tool but never listed as an observer. */
@Injectable()
export class AuditService {
  record(text: string): void {
    auditCalls.push(`record:${text}`);
  }
  onError(error: Error): void {
    auditCalls.push(`onError:${error.message}`);
  }
  onToolEnd(): void {
    auditCalls.push("onToolEnd");
  }
  onExecutionStart(): void {
    auditCalls.push("onExecutionStart");
  }
}

@Tool({
  name: "echo-tool",
  description: "Echoes the text",
  effect: "at-least-once", reason: "a test double: a repeat of its step is harmless",
  input: EchoInput,
  output: EchoInput,
  deps: [AuditService],
})
export class EchoTool {
  constructor(private readonly audit: AuditService) {}
  execute(input: EchoInput): Promise<EchoInput> {
    this.audit.record(input.text);
    return Promise.resolve({ text: `echo ${input.text}` });
  }
}

@Agent({ name: "worker-agent", model: "stub", description: "worker", tools: [EchoTool] })
export class Worker {}

@WorkflowStart({ name: "start-workflow-start", description: "Start", input: WorkflowStartTextDto })
export class Start {}

@WorkflowFinish({
  name: "finish-workflow-finish",
  description: "Finish",
  output: WorkflowFinishTextDto,
})
export class Finish {}

/** A workflow `start → worker (echo tool) → finish` with the given providers. */
export function workflowWith(name: string, providers: readonly Provider[] = []): Class {
  @Workflow({
    name,
    version: "1",
    runTtl: days(7), historyTtl: Ttl.Forever,
    defaults: {
      models: { maxTokens: 1000, temperature: 0, cache: true },
      router: { model: "typesafe/jev-1.13" },
      tools: { maxToolCalls: 2 },
    },
    memory: Window1Memory,
    flow: [onStart(Start)
      .toAgent(Worker)
      .toFinish(Finish)],
    providers: [AuditService, ...providers],
  })
  class ObservedWorkflow {}
  return ObservedWorkflow;
}

/**
 * The application of `workflowWith(…)` with the given observers (`@Application({ observers })`,
 * #261): what the tests build; `infrastructure` goes in its own providers (a `Logger`).
 */
export function applicationWith(
  name: string,
  observers: readonly Class<ExecutionObserver>[],
  providers: readonly Provider[] = [],
  infrastructure: readonly Provider[] = [],
): Class {
  const workflow = workflowWith(name, providers);
  @Application({
    name: name.replace(/-workflow$/, "-application"),
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [workflow],
    budgets: TEST_BUDGETS,
    observers,
    providers: infrastructure,
  })
  class ObservedApplication {}
  return ObservedApplication;
}
