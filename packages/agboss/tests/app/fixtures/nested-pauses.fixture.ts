/**
 * Three levels of workflows whose innermost one pauses in two steps, each pause answered by a reply that costs: a
 * `middle` step of its parents then waits twice for one child. A test that removes the note from the checkpoint of the
 * first pause makes the second question's step pause twice itself: the ask for the note (#1571), then the question.
 */
import { Application } from "../../../src/application/application.js";
import { ChannelInterpreter } from "../../../src/channels/channel-interpreter.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Bool, Text } from "../../../src/dto/index.js";
import type { Class } from "../../../src/components/injection.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import {
  ChildPlacement,
  ExecutionContext,
  HoldMissingInputTask,
  HoldReason,
  inline,
} from "../../../src/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, minutes, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** One execution of a line from a frame's up to the root: its item, and the step of its parent that launched it. */
export interface NestedPlace {
  readonly executionId: string;
  readonly itemIndex: number | undefined;
  readonly launchedBy: Record<string, unknown> | undefined;
}

/** Where `from` stands: its execution and every parent, up to the root. */
export function placesOf(from: ExecutionContext): readonly NestedPlace[] {
  const places: NestedPlace[] = [];
  for (let at: ExecutionContext | undefined = from; at !== undefined; at = at.parent) {
    const { executionId, itemIndex, parent } = at;
    places.push({
      executionId,
      itemIndex,
      launchedBy: parent === undefined ? undefined : { ...parent.step },
    });
  }
  return places;
}

/** A step that follows an answer. */
export type NestedStep = "between" | "done";

/** What the steps with an effect did, in order, and the step a test holds. */
export const nested = {
  effects: [] as string[],
  /** Where the step before the first question stood, one entry per run of it. */
  places: [] as (readonly NestedPlace[])[],
  /** The step whose next run holds — until its execution is stopped, or `until` — and what is told when it starts. */
  hold: undefined as
    | { readonly step: NestedStep; readonly started: () => void; readonly until: Promise<void> }
    | undefined,
};

export function resetNested(): void {
  nested.effects.length = 0;
  nested.places.length = 0;
  nested.hold = undefined;
}

/** Holds the next run of `step` until its instance goes away, or — it ran on another — the test lets it go. */
export function heldAt(step: NestedStep): {
  readonly started: Promise<void>;
  readonly letGo: () => void;
} {
  let letGo = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const started = new Promise<void>((resolve) => {
    nested.hold = { step, started: resolve, until };
  });
  return { started, letGo };
}

/** Acts as `step`, or holds in its place. */
async function acted(step: NestedStep, { signal }: ExecutionContext): Promise<void> {
  const { hold } = nested;
  if (hold?.step === step) {
    nested.hold = undefined;
    hold.started();
    await new Promise<void>((resolve, reject) => {
      void hold.until.then(resolve);
      signal.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    });
  }
  nested.effects.push(step);
}

export class NestedStartDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class NestedNoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}

export class NestedFirstDto {
  @Bool({ prompt: "whether the first question is approved" })
  first!: boolean;
}

export class NestedSecondDto {
  @Bool({ prompt: "whether the second question is approved" })
  second!: boolean;
}

export class NestedDoneDto {
  @Text({ prompt: "what was done" })
  done!: string;
}

@Action({
  timeout: seconds(30),
  name: "nested-note-action",
  description: "Writes the note",
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
  input: { start: NestedStartDto },
  output: NestedNoteDto,
  deps: [ExecutionContext],
})
export class NestedNoteAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute({ start }: { start: NestedStartDto }): NestedNoteDto {
    nested.effects.push("note");
    nested.places.push(placesOf(this.executionContext));
    return { note: `pay ${start.orderId}` };
  }
}

@ChannelInterpreter({
  name: "nested-first-interpreter",
  description: "Reads the first reply",
  model: "test/first-reader",
  prompt: inline("Read the first reply."),
})
export class NestedFirstInterpreter {}

@ChannelInterpreter({
  name: "nested-second-interpreter",
  description: "Reads the second reply",
  model: "test/second-reader",
  prompt: inline("Read the second reply."),
})
export class NestedSecondInterpreter {}

@ExternalTask({
  name: "nested-first-external-task",
  description: "The first question",
  input: NestedStartDto,
  output: NestedFirstDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
  channelInterpreter: NestedFirstInterpreter,
})
export class NestedFirstTask {}

@Action({
  timeout: seconds(30),
  name: "nested-between-action",
  description: "Acts between the two questions",
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
  input: { first: NestedFirstDto },
  deps: [ExecutionContext],
})
export class NestedBetweenAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(): Promise<void> {
    return acted("between", this.executionContext);
  }
}

@ExternalTask({
  name: "nested-second-external-task",
  description: "The second question",
  input: NestedNoteDto,
  output: NestedSecondDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
  channelInterpreter: NestedSecondInterpreter,
})
export class NestedSecondTask {}

@Action({
  timeout: seconds(30),
  name: "nested-done-action",
  description: "Acts once both are answered",
  effect: "at-least-once",
  reason: "a test double: the test counts its runs",
  input: { first: NestedFirstDto, second: NestedSecondDto },
  output: NestedDoneDto,
  deps: [ExecutionContext],
})
export class NestedDoneAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(input: { first: NestedFirstDto; second: NestedSecondDto }): Promise<NestedDoneDto> {
    await acted("done", this.executionContext);
    return { done: `${String(input.first.first)}, ${String(input.second.second)}` };
  }
}

@Channel({
  name: "nested-ask-channel",
  description: "Asks the desk for a missing input",
  target: HoldMissingInputTask,
  ttl: days(1),
})
export class NestedAskChannel {
  send(): Promise<ChannelOutcome<typeof HoldMissingInputTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({
  name: "nested-leaf-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedLeafStart {}
@WorkflowFinish({ name: "nested-leaf-workflow-finish", description: "Done", output: NestedDoneDto })
export class NestedLeafFinish {}

@Workflow({
  name: "nested-leaf-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(NestedLeafStart)
      .toAction(NestedNoteAction)
      .toExternalTask(NestedFirstTask)
      .toAction(NestedBetweenAction)
      .toExternalTask(NestedSecondTask)
      .toAction(NestedDoneAction)
      .toFinish(NestedLeafFinish),
  ],
})
export class NestedLeafWorkflow {}

@WorkflowStart({
  name: "nested-middle-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedMiddleStart {}
@WorkflowFinish({
  name: "nested-middle-workflow-finish",
  description: "Done",
  output: NestedDoneDto,
})
export class NestedMiddleFinish {}

@Workflow({
  name: "nested-middle-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(NestedMiddleStart).toWorkflow(NestedLeafWorkflow).toFinish(NestedMiddleFinish)],
})
export class NestedMiddleWorkflow {}

@WorkflowStart({
  name: "nested-near-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedNearStart {}
@WorkflowFinish({ name: "nested-near-workflow-finish", description: "Done", output: NestedDoneDto })
export class NestedNearFinish {}

/** The same middle, run in its parent's process whatever the application's default is. */
@Workflow({
  name: "nested-near-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  placement: ChildPlacement.CurrentProcess,
  flow: [onStart(NestedNearStart).toWorkflow(NestedLeafWorkflow).toFinish(NestedNearFinish)],
})
export class NestedNearWorkflow {}

@WorkflowStart({
  name: "nested-direct-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedDirectStart {}
@WorkflowFinish({
  name: "nested-direct-workflow-finish",
  description: "Done",
  output: NestedDoneDto,
})
export class NestedDirectFinish {}

/** A root whose child is the innermost workflow. */
@Workflow({
  name: "nested-direct-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(NestedDirectStart).toWorkflow(NestedLeafWorkflow).toFinish(NestedDirectFinish)],
})
export class NestedDirectWorkflow {}

@WorkflowStart({
  name: "nested-far-root-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedFarRootStart {}
@WorkflowFinish({
  name: "nested-far-root-workflow-finish",
  description: "Done",
  output: NestedDoneDto,
})
export class NestedFarRootFinish {}

/** A root whose child runs on any instance. */
@Workflow({
  name: "nested-far-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(NestedFarRootStart).toWorkflow(NestedMiddleWorkflow).toFinish(NestedFarRootFinish),
  ],
})
export class NestedFarRootWorkflow {}

@WorkflowStart({
  name: "nested-near-root-workflow-start",
  description: "An order",
  input: NestedStartDto,
})
export class NestedNearRootStart {}
@WorkflowFinish({
  name: "nested-near-root-workflow-finish",
  description: "Done",
  output: NestedDoneDto,
})
export class NestedNearRootFinish {}

/** A root whose child runs in its own process. */
@Workflow({
  name: "nested-near-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(NestedNearRootStart).toWorkflow(NestedNearWorkflow).toFinish(NestedNearRootFinish),
  ],
})
export class NestedNearRootWorkflow {}

const parts = (placement: ChildPlacement) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [NestedDirectWorkflow, NestedFarRootWorkflow, NestedNearRootWorkflow] as Class[],
  providers: [NestedAskChannel],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement } },
  holdPolicy: {
    [HoldReason.RequiredInputMissing]: {
      ask: { channel: NestedAskChannel, assignees: ["desk"], timeout: minutes(30) },
    },
  },
});

/** The innermost workflow runs on any instance. */
@Application({ name: "nested-far-application", ...parts(ChildPlacement.AnyWorker) })
export class NestedFarApplication {}

/** The innermost workflow runs in its parent's process. */
@Application({ name: "nested-near-application", ...parts(ChildPlacement.CurrentProcess) })
export class NestedNearApplication {}
