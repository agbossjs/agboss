import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { ApplicationContext, Clock, StoreOutcomeSource } from "../../../src/index.js";
import { IN_MEMORY_DATABASE } from "../../../src/infrastructure/in-memory-database.js";
import type { ExecutionLease } from "../../../src/infrastructure/execution-lease.repository.js";
import type { Milliseconds } from "../../../src/units/index.js";
import {
  Action,
  Agent,
  ChildPlacement,
  ExecutionContext,
  inline,
  Injectable,
  Observer,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { Text } from "../../../src/dto/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { onStart } from "../../helpers/flow.js";
import { Window1Memory } from "../../helpers/window-memory.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  MortalExecutionLeaseRepository,
  RecoveryLog,
  StampedExecutionRecordRepository,
} from "../../infrastructure/fixtures/recovery.workflow.js";

/**
 * #1878: steps that never end while the test says so — what a step that kills its process, or blocks it past its lease, looks like to the
 * stores once the test kills the instance that runs it. One workflow has two such steps, one runs them as a child in the same process, one
 * as a child on any worker, and one is an agent's loop.
 */

export class JobDto {
  @Text({ prompt: "what to do" })
  text!: string;
}

/** The steps that hang, every start of a step in order, and what ends the ones that hang. */
export const deadly = {
  steps: new Set<string>(),
  starts: [] as string[],
  letGo: [] as (() => void)[],
};

export function resetDeadly(): void {
  deadly.steps.clear();
  deadly.starts.length = 0;
  deadly.letGo.length = 0;
  outage.isDown = false;
  holdStore.failures = 0;
}

/** Nothing hangs any more: every step in progress ends. */
export function cureAll(): void {
  deadly.steps.clear();
  for (const letGo of deadly.letGo) letGo();
}

function work(name: string, signal: AbortSignal, input: JobDto): Promise<JobDto> {
  deadly.starts.push(name);
  if (!deadly.steps.has(name)) return Promise.resolve({ text: input.text });
  return new Promise((resolve, reject) => {
    deadly.letGo.push(() => {
      resolve({ text: input.text });
    });
    signal.addEventListener("abort", () => {
      reject(new Error("stopped"));
    });
  });
}

const step = {
  timeout: days(1),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  output: JobDto,
  deps: [ExecutionContext],
} as const;

@WorkflowStart({ name: "steps-workflow-start", description: "What to do", input: JobDto })
export class StepsWorkflowStart {}

@WorkflowFinish({ name: "steps-workflow-finish", description: "Done", output: JobDto })
export class StepsWorkflowFinish {}

@Action({ ...step, name: "first-action", description: "The first step", input: { job: JobDto } })
export class FirstAction {
  constructor(private readonly executionContext: ExecutionContext) {}
  execute({ job }: { readonly job: Tracked<JobDto> }): Promise<JobDto> {
    return work("first", this.executionContext.signal, job);
  }
}

@Action({ ...step, name: "second-action", description: "The second step", input: { job: JobDto } })
export class SecondAction {
  constructor(private readonly executionContext: ExecutionContext) {}
  execute({ job }: { readonly job: Tracked<JobDto> }): Promise<JobDto> {
    return work("second", this.executionContext.signal, job);
  }
}

const kept = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@Workflow({
  ...kept,
  name: "steps-workflow",
  flow: [
    onStart(StepsWorkflowStart)
      .toAction(FirstAction)
      .toAction(SecondAction)
      .toFinish(StepsWorkflowFinish),
  ],
})
export class StepsWorkflow {}

@WorkflowStart({ name: "nested-workflow-start", description: "What to do", input: JobDto })
export class NestedWorkflowStart {}

@WorkflowFinish({ name: "nested-workflow-finish", description: "Done", output: JobDto })
export class NestedWorkflowFinish {}

/** The two steps in a child of the same process: the root's own head stands still while they run. */
@Workflow({
  ...kept,
  name: "nested-workflow",
  flow: [
    onStart(NestedWorkflowStart)
      .toWorkflow(StepsWorkflow)
      .toFinish(NestedWorkflowFinish),
  ],
})
export class NestedWorkflow {}

@WorkflowStart({ name: "remote-steps-workflow-start", description: "What to do", input: JobDto })
export class RemoteStepsWorkflowStart {}

@WorkflowFinish({ name: "remote-steps-workflow-finish", description: "Done", output: JobDto })
export class RemoteStepsWorkflowFinish {}

@Workflow({
  ...kept,
  name: "remote-steps-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(RemoteStepsWorkflowStart)
      .toAction(FirstAction)
      .toFinish(RemoteStepsWorkflowFinish),
  ],
})
export class RemoteStepsWorkflow {}

@WorkflowStart({ name: "waiting-workflow-start", description: "What to do", input: JobDto })
export class WaitingWorkflowStart {}

@WorkflowFinish({ name: "waiting-workflow-finish", description: "Done", output: JobDto })
export class WaitingWorkflowFinish {}

/** Waits for a child another worker runs. */
@Workflow({
  ...kept,
  name: "waiting-workflow",
  flow: [
    onStart(WaitingWorkflowStart)
      .toWorkflow(RemoteStepsWorkflow)
      .toFinish(WaitingWorkflowFinish),
  ],
})
export class WaitingWorkflow {}

/** One of the steps, by its name, as a turn of an agent's loop. */
@Tool({
  name: "job-tool",
  description: "Does one job",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: JobDto,
  output: JobDto,
  deps: [ExecutionContext],
})
export class JobTool {
  constructor(private readonly executionContext: ExecutionContext) {}
  execute(input: JobDto): Promise<JobDto> {
    return work(input.text, this.executionContext.signal, input);
  }
}

/** The same, once a person approved it. */
@Tool({
  name: "approved-job-tool",
  description: "Does one job a person approved",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  approval: OwnerToolApproval,
  input: JobDto,
  output: JobDto,
  deps: [ExecutionContext],
})
export class ApprovedJobTool {
  constructor(private readonly executionContext: ExecutionContext) {}
  execute(input: JobDto): Promise<JobDto> {
    return work(input.text, this.executionContext.signal, input);
  }
}

@Agent({
  name: "worker-agent",
  description: "Does the jobs",
  prompt: inline("Do the jobs."),
  tools: [JobTool, ApprovedJobTool],
  model: "test/worker",
  input: { job: JobDto },
  output: JobDto,
})
export class WorkerAgent {}

@WorkflowStart({ name: "agent-workflow-start", description: "What to do", input: JobDto })
export class AgentWorkflowStart {}

@WorkflowFinish({ name: "agent-workflow-finish", description: "Done", output: JobDto })
export class AgentWorkflowFinish {}

@Workflow({
  ...kept,
  name: "agent-workflow",
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 8 } },
  memory: Window1Memory,
  flow: [
    onStart(AgentWorkflowStart)
      .toAgent(WorkerAgent)
      .toFinish(AgentWorkflowFinish),
  ],
})
export class AgentWorkflow {}

/** Takes the worker down before the root's first checkpoint, while `deadly.steps` has "start". */
@Observer()
export class DeadlyStart {
  async onExecutionStart(): Promise<void> {
    if (!deadly.steps.has("start")) return;
    deadly.starts.push("start");
    await new Promise<void>((resolve) => {
      deadly.letGo.push(resolve);
    });
  }
}

/** What every application here is made of. */
export const parts = {
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [StepsWorkflow, NestedWorkflow, WaitingWorkflow, AgentWorkflow],
  observers: [RecoveryLog],
  providers: [MortalExecutionLeaseRepository, StampedExecutionRecordRepository, RecordingLogger],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(5) },
};

/** The default: held at the third takeover without progress. */
@Application({ ...parts, name: "default-limit-application" })
export class DefaultLimitApplication {}

/** Whether the stores answer nobody: neither the leases nor the sweep's read of the records. */
export const outage = { isDown: false };

const unreached = (operation: string): Promise<never> =>
  Promise.reject(
    new StoreError.Unavailable({
      store: "database",
      operation,
      source: StoreOutcomeSource.Transport,
    }),
  );

@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE] })
export class OutageLeaseRepository extends MortalExecutionLeaseRepository {
  override acquire(
    ...args: Parameters<MortalExecutionLeaseRepository["acquire"]>
  ): Promise<ExecutionLease | undefined> {
    return outage.isDown ? unreached("acquire") : super.acquire(...args);
  }
  override renew(
    ...args: Parameters<MortalExecutionLeaseRepository["renew"]>
  ): Promise<Milliseconds | undefined> {
    return outage.isDown ? unreached("renew") : super.renew(...args);
  }
}

@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class OutageRecordRepository extends StampedExecutionRecordRepository {
  override findByStatus(
    ...args: Parameters<StampedExecutionRecordRepository["findByStatus"]>
  ): ReturnType<StampedExecutionRecordRepository["findByStatus"]> {
    return outage.isDown ? unreached("findByStatus") : super.findByStatus(...args);
  }
}

const outageParts = {
  ...parts,
  providers: [OutageLeaseRepository, OutageRecordRepository, RecordingLogger],
};

@Application({ ...outageParts, name: "outage-application" })
export class OutageApplication {}

/** Held at the first takeover that counts, and at the tenth of any kind. */
@Application({ ...outageParts, name: "outage-ceiling-application", recovery: { maxTakeovers: 1 } })
export class OutageCeilingApplication {}

/** Held at the first takeover that counts: shows what does not count. */
@Application({ ...parts, name: "strict-limit-application", recovery: { maxTakeovers: 1 } })
export class StrictLimitApplication {}

@Application({ ...parts, name: "two-takeovers-application", recovery: { maxTakeovers: 2 } })
export class TwoTakeoversApplication {}

/** The default, with a worker that dies as it starts a root. */
@Application({ ...parts, name: "deadly-start-application", observers: [RecoveryLog, DeadlyStart] })
export class DeadlyStartApplication {}

@Application({ ...parts, name: "no-limit-application", recovery: { maxTakeovers: false } })
export class NoLimitApplication {}

/** How many of the next holds the store refuses. */
export const holdStore = { failures: 0 };

@Injectable({ deps: [Clock, ApplicationContext, IN_MEMORY_DATABASE] })
export class FailingHoldLeaseRepository extends MortalExecutionLeaseRepository {
  override raiseFrameworkHold(
    ...args: Parameters<MortalExecutionLeaseRepository["raiseFrameworkHold"]>
  ): ReturnType<MortalExecutionLeaseRepository["raiseFrameworkHold"]> {
    if (holdStore.failures === 0) return super.raiseFrameworkHold(...args);
    holdStore.failures -= 1;
    return unreached("raiseFrameworkHold");
  }
}

@Application({
  ...parts,
  name: "hold-fails-application",
  providers: [FailingHoldLeaseRepository, StampedExecutionRecordRepository, RecordingLogger],
  recovery: { maxTakeovers: 2 },
})
export class HoldFailsApplication {}
