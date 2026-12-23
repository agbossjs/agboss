// #1586 fixture: what a shadow replay serves of a kept execution besides tools — a root action that calls an A2A agent
// (`execute`, `agentCard`, `send`, `getTask`), a child workflow whose actions give a value and nothing (a void one) and
// whose own child's action gives a value, a root action that gives one of two classes, and a child that fails. The
// application keeps its executions on the test's SQLite file. `callsApplicationOf` builds the candidate that asks the
// agent another question.
import {
  Action,
  Application,
  SqliteExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../../src/index.js";
import { oneOf } from "../../../../src/flow/dto-wrappers.js";
import { DecidedBy, Router } from "../../../../src/flow/decorators/router.js";
import { StepError } from "../../../../src/core/error-families/step-errors.js";
import { A2AAgent, A2AClient } from "../../../../src/a2a/index.js";
import { Text, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import type { Class } from "../../../../src/components/injection.js";
import { hours, seconds, usd, days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toFinish, toWorkflow } from "../../../helpers/flow.js";
import { sqliteTestStorage } from "../../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AGENT_URL, SdkAgent, scripts } from "../../../a2a/client/support/sdk-agent.js";

/** The fetcher the application's A2A client talks to the depot agent through in production; set by the test before the run. */
export const depot: { fetcher: typeof fetch } = {
  fetcher: () => Promise.reject(new Error("no depot agent")),
};

/** What the production run did for real: the proof that a replay never runs it. */
export const callsEffects = { audits: 0, doubles: 0 };

export class DepotReplyDto {
  @Text()
  text!: string;
}

export class DoubledDto {
  @Text({ prompt: "the doubled text" })
  text!: string;
}

export class StampDto {
  @Text({ prompt: "the stamp" })
  stamp!: string;
}

export class ApprovedDto {
  @Text({ prompt: "why it was approved" })
  reason!: string;
}

export class DeniedDto {
  @Text({ prompt: "why it was denied" })
  refusal!: string;
}

export const agentOf = (): SdkAgent =>
  new SdkAgent({ script: scripts.completeWith({ data: { text: "in the depot" } }) });

/** The application with its flow; `question` is what the root action asks the depot agent. */
export function callsApplicationOf(question: (text: string) => string = (text) => text): {
  readonly CallsApplication: Class;
  readonly CallsStart: Class;
} {
  @A2AAgent({
    name: "depot-agent",
    url: AGENT_URL,
    input: WorkflowStartTextDto,
    output: DepotReplyDto,
    costPerCall: usd(0),
  })
  class DepotAgent extends A2AClient<WorkflowStartTextDto, DepotReplyDto> {
    constructor() {
      super({ fetcher: (input, init) => depot.fetcher(input, init) });
    }
  }

  @Router({
    name: "depot-router",
    description: "Asks the depot agent, then routes on its answer",
    decidedBy: DecidedBy.Code,
    input: { message: WorkflowStartTextDto },
    routes: [() => DoubleWorkflow, () => RoutedFinish],
    deps: [DepotAgent],
  })
  class DepotRouter {
    constructor(private readonly peer: DepotAgent) {}

    async route(input: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<unknown> {
      const asked = question(input.message.text);
      const reply = await this.peer.execute({ text: asked }, { key: "run" });
      await this.peer.agentCard();
      const sent = await this.peer.send({ text: asked }, { key: "ask" });
      if (sent.task !== undefined) await this.peer.getTask(sent.task.id);
      return reply.text.includes("depot") ? DoubleWorkflow : RoutedFinish;
    }
  }

  @Action({
    timeout: seconds(30),
    name: "double-action",
    description: "Doubles the text, fails on boom",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { message: WorkflowStartTextDto },
    output: DoubledDto,
  })
  class DoubleAction {
    execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<DoubledDto> {
      callsEffects.doubles += 1;
      if (message.text.includes("boom")) return Promise.reject(new Error("boom"));
      return Promise.resolve({ text: `${message.text}${message.text}` });
    }
  }

  @Action({
    timeout: seconds(30),
    name: "audit-action",
    description: "Writes the audit line: gives nothing",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { doubled: DoubledDto },
  })
  class AuditAction {
    execute(): Promise<void> {
      callsEffects.audits += 1;
      return Promise.resolve();
    }
  }

  @Action({
    timeout: seconds(30),
    name: "stamp-action",
    description: "Stamps the doubled text, one level deeper",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { doubled: DoubledDto },
    output: StampDto,
  })
  class StampAction {
    execute({ doubled }: { readonly doubled: Tracked<DoubledDto> }): Promise<StampDto> {
      return Promise.resolve({ stamp: `stamped:${doubled.text}` });
    }
  }

  @WorkflowStart({ name: "stamp-workflow-start", description: "A text", input: DoubledDto })
  class StampStart {}

  @WorkflowFinish({ name: "stamp-workflow-finish", description: "Stamped", output: StampDto })
  class StampFinish {}

  @Workflow({
    name: "stamp-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(StampStart).toAction(StampAction).toFinish(StampFinish)],
  })
  class StampWorkflow {}

  @WorkflowStart({
    name: "double-workflow-start",
    description: "A text",
    input: WorkflowStartTextDto,
  })
  class DoubleStart {}

  @WorkflowFinish({ name: "double-workflow-finish", description: "Stamped", output: StampDto })
  class DoubleFinish {}

  @Workflow({
    name: "double-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(DoubleStart)
        .toAction(DoubleAction)
        .toAction(AuditAction)
        .toWorkflow(StampWorkflow)
        .toFinish(DoubleFinish),
    ],
  })
  class DoubleWorkflow {}

  @Action({
    timeout: seconds(30),
    name: "classify-action",
    description: "Approves or denies by the stamp",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { stamp: StampDto },
    output: oneOf(ApprovedDto, DeniedDto),
  })
  class ClassifyAction {
    execute({ stamp }: { readonly stamp: Tracked<StampDto> }): Promise<ApprovedDto | DeniedDto> {
      return Promise.resolve({ reason: `by ${stamp.stamp}` });
    }
  }

  @WorkflowStart({
    name: "calls-workflow-start",
    description: "A question",
    input: WorkflowStartTextDto,
  })
  class CallsStart {}

  @WorkflowFinish({
    name: "calls-approved-workflow-finish",
    description: "Approved",
    output: ApprovedDto,
  })
  class ApprovedFinish {}

  @WorkflowFinish({
    name: "calls-denied-workflow-finish",
    description: "Denied",
    output: DeniedDto,
  })
  class DeniedFinish {}

  @WorkflowFinish({
    name: "calls-routed-workflow-finish",
    description: "The depot agent knew nothing",
    output: WorkflowStartTextDto,
  })
  class RoutedFinish {}

  @WorkflowFinish({
    name: "calls-failed-workflow-finish",
    description: "The child failed",
    output: WorkflowStartTextDto,
  })
  class FailedFinish {}

  @Workflow({
    name: "calls-workflow",
    version: "1.0.0",
    defaults: { actions: { timeout: seconds(30) } },
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(CallsStart)
        .toRouter(DepotRouter)
        .onRoute(
          toWorkflow(DoubleWorkflow)
            .onError(StepError.Child, toFinish(FailedFinish))
            .toAction(ClassifyAction)
            .toOneOf([toFinish(ApprovedFinish), toFinish(DeniedFinish)]),
        )
        .onRoute(toFinish(RoutedFinish)),
    ],
  })
  class CallsWorkflow {}

  @Application({
    name: "calls-replay-application",
    version: "1.0.0",
    storage: sqliteTestStorage({ only: [SqliteExecutionHistoryRepository] }),
    workflows: [CallsWorkflow],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class CallsApplication {}

  return { CallsApplication, CallsStart };
}
