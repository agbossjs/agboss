import {
  Action,
  Agent,
  Arbiter,
  ExecutionContext,
  inline,
  listOf,
  Observer,
  optional,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type InterruptCleanupErrorEvent,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Text } from "../../../src/dto/index.js";
import { TestDecisionsModelProvider, TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toAgent, toFinish } from "../../helpers/flow.js";

/** Shared probe state for #1341 dropped-branch cleanup contract tests. */
export const sibSeen = {
  log: [] as string[],
  errors: [] as string[],
  /** How the waiting branch's cleanups behave. */
  mode: "ok" as "ok" | "throw-first" | "hang" | "await-join",
  /** Resolves when the waiting branch's step has started and registered its cleanups. */
  branchBegun: Promise.resolve(),
  markBranchBegun: (): void => undefined,
  /** Lets the sibling / winner proceed. */
  releaseOther: (): void => undefined,
  otherGate: Promise.resolve(),
  /** Resolved by the join's next step / .onError handler (deadlock test). */
  joinGate: Promise.resolve(),
  openJoinGate: (): void => undefined,
  /** Whether the arbiter accepts branch B in the normal-completion quorum test. */
  rejectNormal: false,
  /** Whether the failing branch throws instead of returning. */
  otherThrows: false,
  /** Whether the branch registers any `onInterrupted` cleanup at all. */
  registerCleanups: true,
  /** Whether the tool call is running. */
  toolBegun: Promise.resolve(),
  markToolBegun: (): void => undefined,
};

export function resetSibSeen(): void {
  sibSeen.log.length = 0;
  sibSeen.errors.length = 0;
  sibSeen.mode = "ok";
  sibSeen.rejectNormal = false;
  sibSeen.otherThrows = false;
  sibSeen.registerCleanups = true;
  sibSeen.branchBegun = new Promise((resolve) => {
    sibSeen.markBranchBegun = resolve;
  });
  sibSeen.otherGate = new Promise((resolve) => {
    sibSeen.releaseOther = resolve;
  });
  sibSeen.joinGate = new Promise((resolve) => {
    sibSeen.openJoinGate = resolve;
  });
  sibSeen.toolBegun = new Promise((resolve) => {
    sibSeen.markToolBegun = resolve;
  });
}

export class JobDto {
  @Text({ prompt: "job id" })
  id!: string;
}

export class WinnerDto {
  @Text({ prompt: "winner label" })
  winner!: string;
}

export class SlowBranchDto {
  @Text({ prompt: "slow label" })
  slow!: string;
}

export class NormalBranchDto {
  @Text({ prompt: "normal label" })
  normal!: string;
}

export class JoinedDto {
  @Text({ prompt: "joined summary" })
  summary!: string;
}

/** Registers two cleanups (first, second) and waits for abort. */
async function waitWithCleanups(
  executionContext: ExecutionContext,
  prefix: string,
): Promise<string> {
  if (sibSeen.registerCleanups) {
    executionContext.onInterrupted((reason) => {
      sibSeen.log.push(`${prefix}:cleanup1:${reason}`);
    });
    executionContext.onInterrupted(async (reason) => {
      sibSeen.log.push(`${prefix}:cleanup2:start:${reason}`);
      if (sibSeen.mode === "throw-first") {
        throw new Error(`${prefix} cleanup2 boom`);
      }
      if (sibSeen.mode === "hang") {
        await new Promise(() => undefined);
      }
      if (sibSeen.mode === "await-join") {
        await sibSeen.joinGate;
      }
      sibSeen.log.push(`${prefix}:cleanup2:done:${reason}`);
    });
  }
  sibSeen.log.push(`${prefix}:begun`);
  sibSeen.markBranchBegun();
  await new Promise<void>((resolve) => {
    if (executionContext.signal.aborted) {
      resolve();
      return;
    }
    executionContext.signal.addEventListener("abort", () => {
      resolve();
    });
  });
  sibSeen.log.push(`${prefix}:returned`);
  return prefix;
}

@Action({
  timeout: hours(1),
  name: "sib-release-resource-action",
  description: "Undoes a held resource",
  effect: "idempotent",
  input: { winner: WinnerDto },
})
export class SibReleaseResourceAction {
  execute(_input: { readonly winner: Tracked<WinnerDto> }): Promise<void> {
    sibSeen.log.push("undo:JoinFailed");
    return Promise.resolve();
  }
}

@Action({
  timeout: hours(1),
  name: "sib-hold-resource-action",
  description: "Holds a resource that fails with JoinFailed undo",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: WinnerDto,
  compensateWith: SibReleaseResourceAction,
})
export class SibHoldResourceAction {
  async execute(_input: { readonly job: Tracked<JobDto> }): Promise<WinnerDto> {
    sibSeen.log.push("holder:finished");
    return { winner: "held" };
  }
}

@Action({
  timeout: hours(1),
  name: "sib-throw-action",
  description: "Throws when released",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: NormalBranchDto,
})
export class SibThrowAction {
  async execute(_input: { readonly job: Tracked<JobDto> }): Promise<NormalBranchDto> {
    await sibSeen.otherGate;
    sibSeen.log.push("other:throws");
    throw new Error("sibling exploded");
  }
}

@Action({
  timeout: hours(1),
  name: "sib-slow-action",
  description: "Slow branch with LIFO cleanups",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: SlowBranchDto,
  deps: [ExecutionContext],
})
export class SibSlowAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(_input: { readonly job: Tracked<JobDto> }): Promise<SlowBranchDto> {
    const slow = await waitWithCleanups(this.executionContext, "slow");
    return { slow };
  }
}

@Action({
  timeout: hours(1),
  name: "sib-fast-action",
  description: "Fast branch that wins a quorum/race",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: WinnerDto,
})
export class SibFastAction {
  async execute(_input: { readonly job: Tracked<JobDto> }): Promise<WinnerDto> {
    await sibSeen.otherGate;
    sibSeen.log.push("winner:finished");
    return { winner: "fast" };
  }
}

@Action({
  timeout: hours(1),
  name: "sib-normal-action",
  description: "Completes normally and registers a cleanup",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: NormalBranchDto,
  deps: [ExecutionContext],
})
export class SibNormalAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(_input: { readonly job: Tracked<JobDto> }): Promise<NormalBranchDto> {
    this.executionContext.onInterrupted((reason) => {
      sibSeen.log.push(`normal:cleanup:${reason}`);
    });
    sibSeen.log.push("normal:finished");
    return Promise.resolve({ normal: "done" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-on-error-action",
  description: "Runs on .onError after join fails",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: JoinedDto,
})
export class SibOnErrorAction {
  execute(_input: { readonly job: Tracked<JobDto> }): Promise<JoinedDto> {
    sibSeen.log.push("onError:started");
    sibSeen.openJoinGate();
    return Promise.resolve({ summary: "recovered" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-quorum-action",
  description: "Runs after a succeeded quorum",
  effect: "at-least-once",
  reason: "test double",
  input: { winner: optional(WinnerDto), slow: optional(SlowBranchDto) },
  output: JoinedDto,
})
export class SibAfterQuorumAction {
  execute(input: {
    readonly winner?: Tracked<WinnerDto>;
    readonly slow?: Tracked<SlowBranchDto>;
  }): Promise<JoinedDto> {
    sibSeen.log.push("afterQuorum:started");
    sibSeen.openJoinGate();
    return Promise.resolve({ summary: input.winner?.winner ?? input.slow?.slow ?? "none" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-normal-quorum-action",
  description: "Runs after a normal-completion quorum",
  effect: "at-least-once",
  reason: "test double",
  input: { winner: optional(WinnerDto), normal: optional(NormalBranchDto) },
  output: JoinedDto,
})
export class SibAfterNormalQuorumAction {
  execute(input: {
    readonly winner?: Tracked<WinnerDto>;
    readonly normal?: Tracked<NormalBranchDto>;
  }): Promise<JoinedDto> {
    sibSeen.log.push("afterNormalQuorum:started");
    return Promise.resolve({ summary: input.winner?.winner ?? input.normal?.normal ?? "none" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-deadline-action",
  description: "Runs on QuorumNotReached",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: JoinedDto,
})
export class SibAfterDeadlineAction {
  execute(_input: { readonly job: Tracked<JobDto> }): Promise<JoinedDto> {
    sibSeen.log.push("quorumNotReached:started");
    return Promise.resolve({ summary: "deadline" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-fail-action",
  description: "Runs after a plain join",
  effect: "at-least-once",
  reason: "test double",
  input: { slow: SlowBranchDto, normal: NormalBranchDto },
  output: JoinedDto,
})
export class SibAfterFailAction {
  execute(_input: {
    readonly slow: Tracked<SlowBranchDto>;
    readonly normal: Tracked<NormalBranchDto>;
  }): Promise<JoinedDto> {
    return Promise.resolve({ summary: "ok" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-agent-join-action",
  description: "Runs after agent quorum join",
  effect: "at-least-once",
  reason: "test double",
  input: { winner: optional(WinnerDto), slow: optional(SlowBranchDto) },
  output: JoinedDto,
})
export class SibAfterAgentJoinAction {
  execute(input: {
    readonly winner?: Tracked<WinnerDto>;
    readonly slow?: Tracked<SlowBranchDto>;
  }): Promise<JoinedDto> {
    sibSeen.log.push("afterAgentJoin:started");
    return Promise.resolve({ summary: input.winner?.winner ?? "agent" });
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-fail-fast-undo-action",
  description: "Never reached on fail-fast",
  effect: "at-least-once",
  reason: "test double",
  input: {
    winner: WinnerDto,
    slow: SlowBranchDto,
    normal: NormalBranchDto,
  },
  output: JoinedDto,
})
export class SibAfterFailFastUndoAction {
  execute(_input: {
    readonly winner: Tracked<WinnerDto>;
    readonly slow: Tracked<SlowBranchDto>;
    readonly normal: Tracked<NormalBranchDto>;
  }): Promise<JoinedDto> {
    return Promise.resolve({ summary: "unreachable" });
  }
}

@Arbiter({
  name: "sib-normal-arbiter",
  description: "May reject the normal branch",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Judge the answer."),
  criteria: [
    { target: SibNormalAction, prompt: "Accept normal?" },
    { target: SibFastAction, prompt: "Accept fast?" },
  ],
})
export class SibNormalArbiter {}

@Tool({
  name: "sib-held-tool",
  description: "A tool that registers an onInterrupted cleanup and waits for abort",
  effect: "at-least-once",
  reason: "test double",
  input: JobDto,
  output: SlowBranchDto,
  timeout: hours(1),
  deps: [ExecutionContext],
})
export class SibHeldTool {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(_input: JobDto): Promise<SlowBranchDto> {
    this.executionContext.onInterrupted((reason) => {
      sibSeen.log.push(`tool:cleanup:${reason}`);
    });
    sibSeen.log.push("tool:begun");
    sibSeen.markToolBegun();
    await new Promise<void>((resolve) => {
      if (this.executionContext.signal.aborted) {
        resolve();
        return;
      }
      this.executionContext.signal.addEventListener("abort", () => {
        resolve();
      });
    });
    sibSeen.log.push("tool:returned");
    return { slow: "tool-done" };
  }
}

@Agent({
  name: "sib-held-agent",
  description: "Calls SibHeldTool and waits",
  prompt: inline("Call the held tool."),
  tools: [SibHeldTool],
  model: "test/sib",
  input: { job: JobDto },
  output: SlowBranchDto,
})
export class SibHeldAgent {}

@Action({
  timeout: seconds(1),
  name: "sib-timed-branch-action",
  description: "A branch that times out on its own",
  effect: "at-least-once",
  reason: "test double",
  input: { job: JobDto },
  output: SlowBranchDto,
  deps: [ExecutionContext],
})
export class SibTimedBranchAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(_input: { readonly job: Tracked<JobDto> }): Promise<SlowBranchDto> {
    this.executionContext.onInterrupted((reason) => {
      sibSeen.log.push(`timed:cleanup:${reason}`);
    });
    sibSeen.log.push("timed:begun");
    sibSeen.markBranchBegun();
    await new Promise<void>((resolve) => {
      if (this.executionContext.signal.aborted) {
        resolve();
        return;
      }
      this.executionContext.signal.addEventListener("abort", () => {
        resolve();
      });
    });
    return { slow: "timed" };
  }
}

@Action({
  timeout: hours(1),
  name: "sib-after-timed-action",
  description: "Runs after timed branch join",
  effect: "at-least-once",
  reason: "test double",
  input: { winner: optional(WinnerDto), slow: optional(SlowBranchDto) },
  output: JoinedDto,
})
export class SibAfterTimedAction {
  execute(): Promise<JoinedDto> {
    return Promise.resolve({ summary: "timed" });
  }
}

/* -------------------------------------------------------------------------- */
/* Workflows                                                                  */
/* -------------------------------------------------------------------------- */

@WorkflowStart({ name: "fail-fast-sib-workflow-start", description: "Case 1", input: JobDto })
export class FailFastSibStart {}
@WorkflowFinish({ name: "fail-fast-sib-workflow-finish", description: "Done", output: JoinedDto })
export class FailFastSibFinish {}

@Workflow({
  name: "fail-fast-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FailFastSibStart)
      .inParallel([
        toAction(SibHoldResourceAction),
        toAction(SibSlowAction),
        toAction(SibThrowAction),
      ])
      .join()
      .onError(
        StepError,
        toAction(SibOnErrorAction)
          .toFinish(FailFastSibFinish),
      )
      .toAction(SibAfterFailFastUndoAction)
      .toFinish(FailFastSibFinish),
  ],
})
export class FailFastSibWorkflow {}

@WorkflowStart({ name: "quorum-race-sib-workflow-start", description: "Case 2", input: JobDto })
export class QuorumRaceSibStart {}
@WorkflowFinish({ name: "quorum-race-sib-workflow-finish", description: "Done", output: JoinedDto })
export class QuorumRaceSibFinish {}

@Workflow({
  name: "quorum-race-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(QuorumRaceSibStart)
      .inParallel([toAction(SibSlowAction), toAction(SibFastAction)])
      .joinQuorum({ min: 1, max: 1 })
      .toAction(SibAfterQuorumAction)
      .toFinish(QuorumRaceSibFinish),
  ],
})
export class QuorumRaceSibWorkflow {}

@WorkflowStart({ name: "quorum-deadline-sib-workflow-start", description: "Case 3", input: JobDto })
export class QuorumDeadlineSibStart {}
@WorkflowFinish({
  name: "quorum-deadline-sib-workflow-finish",
  description: "Done",
  output: JoinedDto,
})
export class QuorumDeadlineSibFinish {}

@Workflow({
  name: "quorum-deadline-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(QuorumDeadlineSibStart)
      .inParallel([toAction(SibHoldResourceAction), toAction(SibSlowAction)])
      .joinQuorum({ min: 2, deadline: seconds(3) })
      .onError(
        StepError.QuorumNotReached,
        toAction(SibAfterDeadlineAction)
          .toFinish(QuorumDeadlineSibFinish),
      )
      .toAction(SibAfterQuorumAction)
      .toFinish(QuorumDeadlineSibFinish),
  ],
})
export class QuorumDeadlineSibWorkflow {}

@WorkflowStart({ name: "normal-quorum-sib-workflow-start", description: "Case 7", input: JobDto })
export class NormalQuorumSibStart {}
@WorkflowFinish({ name: "normal-quorum-sib-workflow-finish", description: "Done", output: JoinedDto })
export class NormalQuorumSibFinish {}

@Workflow({
  name: "normal-quorum-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 } },
  flow: [
    onStart(NormalQuorumSibStart)
      .inParallel([toAction(SibNormalAction), toAction(SibFastAction)])
      .arbitratedBy(SibNormalArbiter)
      .joinQuorum({ min: 1, max: 1 })
      .toAction(SibAfterNormalQuorumAction)
      .toFinish(NormalQuorumSibFinish),
  ],
})
export class NormalQuorumSibWorkflow {}

@WorkflowStart({ name: "agent-quorum-sib-workflow-start", description: "Case 8", input: JobDto })
export class AgentQuorumSibStart {}
@WorkflowFinish({ name: "agent-quorum-sib-workflow-finish", description: "Done", output: JoinedDto })
export class AgentQuorumSibFinish {}

@Workflow({
  name: "agent-quorum-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
  flow: [
    onStart(AgentQuorumSibStart)
      .inParallel([toAgent(SibHeldAgent), toAction(SibFastAction)])
      .joinQuorum({ min: 1, max: 1 })
      .toAction(SibAfterAgentJoinAction)
      .toFinish(AgentQuorumSibFinish),
  ],
})
export class AgentQuorumSibWorkflow {}

@WorkflowStart({
  name: "timed-quorum-sib-workflow-start",
  description: "Case 4 timeout",
  input: JobDto,
})
export class TimedQuorumSibStart {}
@WorkflowFinish({ name: "timed-quorum-sib-workflow-finish", description: "Done", output: JoinedDto })
export class TimedQuorumSibFinish {}

@Workflow({
  name: "timed-quorum-sib-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TimedQuorumSibStart)
      .inParallel([toAction(SibTimedBranchAction), toAction(SibFastAction)])
      .joinQuorum({ min: 1, max: 1 })
      .toAction(SibAfterTimedAction)
      .toFinish(TimedQuorumSibFinish),
  ],
})
export class TimedQuorumSibWorkflow {}

@Observer({ name: "sib-cleanup-observer" })
export class SibCleanupObserver {
  onInterruptCleanupError(event: InterruptCleanupErrorEvent): void {
    sibSeen.errors.push(
      `${event.reason}:${event.error instanceof Error ? event.error.message : ""}`,
    );
  }
}

@Application({
  name: "dropped-branch-cleanup-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [
    FailFastSibWorkflow,
    QuorumRaceSibWorkflow,
    QuorumDeadlineSibWorkflow,
    NormalQuorumSibWorkflow,
    AgentQuorumSibWorkflow,
    TimedQuorumSibWorkflow,
  ],
  observers: [SibCleanupObserver],
  budgets: TEST_BUDGETS,
  executionLimits: { shutdownTimeout: seconds(7) },
  retention: { executionRecords: hours(24) },
})
export class DroppedBranchCleanupApplication {}
