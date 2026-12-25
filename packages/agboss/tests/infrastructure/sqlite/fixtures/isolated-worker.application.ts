import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Application } from "../../../../src/application/application.js";
import { type ChannelAsk } from "../../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../../src/channels/channel-outcome.js";
import { Channel } from "../../../../src/components/decorators.js";
import { Bool, Text } from "../../../../src/dto/index.js";
import {
  Action,
  ApplicationContext,
  ChildPlacement,
  DatabaseStorage,
  ExecutionContext,
  SpendRecorder,
  SqliteDriver,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  ExternalTask,
  Ttl,
} from "../../../../src/index.js";
import { QueueBalancingStrategy } from "../../../../src/models/index.js";
import { env } from "../../../../src/environments/index.js";
import { hours, usd, days, seconds } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart } from "../../../helpers/flow.js";
import { PauseRespondent } from "../../../../src/pause/respondent.js";

/**
 * #1286b — children with `ChildPlacement.IsolatedWorker` in real processes over one SQLite file
 * (`AGBOSS_SQLITE_TEST_PATH`). The probe step logs where it ran (pid, instance, execution) into
 * `<AGBOSS_ISOLATED_TEST_DIR>/probe.log`, pays 0.25 USD to a service, and — for an item named
 * `hold` — waits until the file `release` exists or its signal aborts (logging `aborted`). The ask
 * child pauses at a question after the probe; its decision goes on to the record step. The module
 * is its own entry: a fork loads it and builds the application from its default export.
 */

const dir = (): string => process.env.AGBOSS_ISOLATED_TEST_DIR ?? "";
const log = (entry: Record<string, unknown>): void => {
  appendFileSync(join(dir(), "probe.log"), `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

@Action({
  timeout: hours(1),
  name: "isolated-probe-action",
  description: "Logs where it ran, pays a service, and holds on request",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
  deps: [ExecutionContext, ApplicationContext, SpendRecorder],
})
export class IsolatedProbeAction {
  constructor(
    private readonly context: ExecutionContext,
    private readonly application: ApplicationContext,
    private readonly spend: SpendRecorder,
  ) {}

  async execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    const { name } = input.item;
    const where = {
      instanceId: this.application.instanceId,
      executionId: this.context.executionId,
      rootExecutionId: this.context.root.executionId,
    };
    log({ phase: "start", name, ...where });
    this.spend.record({ service: "probe-api", cost: usd(0.25) });
    if (name === "helper") {
      // what an MCP server is to its application: a process that nothing but a signal ends
      const helper = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], {
        stdio: "ignore",
      });
      log({ phase: "helper", name, helper: helper.pid });
    }
    if (name === "hold" || (name === "helper" && !existsSync(join(dir(), "release")))) {
      for (;;) {
        if (this.context.signal.aborted) {
          log({ phase: "aborted", name, ...where });
          throw new Error("aborted");
        }
        if (existsSync(join(dir(), "release"))) break;
        await sleep(50);
      }
    }
    log({ phase: "done", name, ...where });
    return { name };
  }
}

export class IsolatedDecisionDto {
  @Bool({ prompt: "whether it goes on" })
  approved!: boolean;
}
/** The decision of a newer build: with a note. */
class NotedDecisionDto {
  @Bool({ prompt: "whether it goes on" })
  approved!: boolean;
  @Text({ prompt: "a note on the decision", optional: true })
  note?: string;
}
// a DTO is known by its class name: both builds give it the same one
Object.defineProperty(NotedDecisionDto, "name", { value: "IsolatedDecisionDto" });
/** The build is read as the module loads: a fork started after a deployment (#1614) loads another one than the process that runs. */
const DecisionDto =
  process.env.AGBOSS_ISOLATED_TEST_NOTED === "1" ? NotedDecisionDto : IsolatedDecisionDto;

@ExternalTask({
  name: "isolated-external-task",
  description: "Asks whether the item goes on",
  input: ItemResultDto,
  output: DecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
})
export class IsolatedExternalTask {}

@Channel({
  name: "isolated-channel",
  description: "Waits for the answer",
  target: IsolatedExternalTask,
  ttl: days(1),
})
export class IsolatedChannel {
  send(ask: ChannelAsk<IsolatedExternalTask>): Promise<ChannelOutcome<IsolatedExternalTask>> {
    log({ phase: "asked", pauseId: ask.pauseId });
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: hours(1),
  name: "isolated-record-action",
  description: "Records the decision",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { result: ItemResultDto, decision: DecisionDto },
  output: ItemResultDto,
  deps: [ApplicationContext],
})
export class IsolatedRecordAction {
  constructor(private readonly application: ApplicationContext) {}

  execute(input: {
    readonly result: Tracked<ItemResultDto>;
    readonly decision: Tracked<IsolatedDecisionDto>;
  }): Promise<ItemResultDto> {
    log({ phase: "recorded", instanceId: this.application.instanceId });
    return Promise.resolve({ name: input.result.name });
  }
}

@WorkflowStart({ name: "isolated-run-workflow-start", description: "One item", input: ItemDto })
export class IsolatedRunWorkflowStart {}

@WorkflowFinish({
  name: "isolated-item-workflow-finish",
  description: "The item",
  output: ItemResultDto,
})
export class IsolatedItemWorkflowFinish {}

/** The child that runs the probe in a process of its own. */
@Workflow({
  defaults: { actions: { timeout: hours(1) } },
  name: "isolated-run-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.IsolatedWorker,
  flow: [
    onStart(IsolatedRunWorkflowStart)
      .toAction(IsolatedProbeAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedRunChildWorkflow {}

@WorkflowStart({
  name: "isolated-run-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedRunRootWorkflowStart {}

@Workflow({
  defaults: { actions: { timeout: hours(1) } },
  name: "isolated-run-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(IsolatedRunRootWorkflowStart)
      .toWorkflow(IsolatedRunChildWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedRunRootWorkflow {}

@WorkflowStart({ name: "isolated-ask-workflow-start", description: "One item", input: ItemDto })
export class IsolatedAskWorkflowStart {}

/** The child that probes, then pauses at a question in its own process. */
@Workflow({
  defaults: { actions: { timeout: hours(1) } },
  name: "isolated-ask-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.IsolatedWorker,
  flow: [
    onStart(IsolatedAskWorkflowStart)
      .toAction(IsolatedProbeAction)
      .toExternalTask(IsolatedExternalTask)
      .toAction(IsolatedRecordAction)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedAskChildWorkflow {}

@WorkflowStart({
  name: "isolated-ask-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
export class IsolatedAskRootWorkflowStart {}

@Workflow({
  defaults: { actions: { timeout: hours(1) } },
  name: "isolated-ask-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(IsolatedAskRootWorkflowStart)
      .toWorkflow(IsolatedAskChildWorkflow)
      .toFinish(IsolatedItemWorkflowFinish),
  ],
})
export class IsolatedAskRootWorkflow {}

/** The one SQLite file the processes share. */
@DatabaseStorage({
  driver: SqliteDriver({ path: env("AGBOSS_SQLITE_TEST_PATH") }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
export class IsolatedProcessStorage {}

@Application({
  name: "isolated-process-application",
  version: "1.0.0",
  workflows: [IsolatedRunRootWorkflow, IsolatedAskRootWorkflow],
  isolatedWorker: { entry: import.meta.url },
  // #1616: one isolated child of a tenant at work at a time
  queueFairness: { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 1 },
  budgets: TEST_BUDGETS,
  storage: IsolatedProcessStorage,
  providers: [IsolatedChannel],
})
export class IsolatedProcessApplication {}

export default IsolatedProcessApplication;
