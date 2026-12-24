import { Text } from "../../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { onStart } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1857: a step that calls the application about its own tree. The seat is booked (its undo releases it), then the
 * calling step runs what the test gave it with its own thread, then the ticket is sent.
 */

export class SeatDto {
  @Text({ prompt: "the seat" })
  seat!: string;
}

export const ownTreeSeen: {
  /** What ran, in order. */
  steps: string[];
  /** What the calling step does with its own thread. */
  call: (threadId: string) => Promise<unknown>;
} = { steps: [], call: () => Promise.resolve() };

@Action({
  timeout: minutes(1),
  name: "release-seat-action",
  description: "Releases the seat",
  effect: "idempotent",
  input: { seat: SeatDto },
})
export class ReleaseSeatAction {
  execute(input: { readonly seat: Tracked<SeatDto> }): Promise<void> {
    ownTreeSeen.steps.push(`released ${input.seat.seat}`);
    return Promise.resolve();
  }
}

@Action({
  timeout: minutes(1),
  name: "book-seat-action",
  description: "Books the seat",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { request: SeatDto },
  output: SeatDto,
  compensateWith: ReleaseSeatAction,
})
export class BookSeatAction {
  execute(input: { readonly request: Tracked<SeatDto> }): Promise<SeatDto> {
    ownTreeSeen.steps.push(`booked ${input.request.seat}`);
    return Promise.resolve({ seat: input.request.seat });
  }
}

/** Calls the application about the tree it runs in. */
@Action({
  timeout: minutes(1),
  name: "own-tree-call-action",
  description: "Calls the application about its own execution",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  deps: [ExecutionContext],
})
export class OwnTreeCallAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(): Promise<void> {
    ownTreeSeen.steps.push("called");
    await ownTreeSeen.call(this.executionContext.threadId);
    ownTreeSeen.steps.push("answered");
  }
}

@Action({
  timeout: minutes(1),
  name: "send-ticket-action",
  description: "Sends the ticket",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { seat: SeatDto },
})
export class SendTicketAction {
  execute(input: { readonly seat: Tracked<SeatDto> }): Promise<void> {
    ownTreeSeen.steps.push(`sent ${input.seat.seat}`);
    return Promise.resolve();
  }
}

@WorkflowStart({ name: "own-tree-workflow-start", description: "The seat wanted", input: SeatDto })
export class OwnTreeStart {}

@WorkflowFinish({ name: "own-tree-workflow-finish", description: "The seat", output: SeatDto })
export class OwnTreeFinish {}

@Workflow({
  name: "own-tree-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(OwnTreeStart)
      .toAction(BookSeatAction)
      .toAction(OwnTreeCallAction)
      .toAction(SendTicketAction)
      .toFinish(OwnTreeFinish),
  ],
})
export class OwnTreeWorkflow {}

@WorkflowStart({ name: "near-child-workflow-start", description: "The seat", input: SeatDto })
export class NearChildStart {}

@WorkflowFinish({ name: "near-child-workflow-finish", description: "The seat", output: SeatDto })
export class NearChildFinish {}

/** The calling step in a child, in its parent's process. */
@Workflow({
  name: "near-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.CurrentProcess,
  flow: [
    onStart(NearChildStart)
      .toAction(OwnTreeCallAction)
      .toFinish(NearChildFinish),
  ],
})
export class NearChildWorkflow {}

@WorkflowStart({ name: "far-child-workflow-start", description: "The seat", input: SeatDto })
export class FarChildStart {}

@WorkflowFinish({ name: "far-child-workflow-finish", description: "The seat", output: SeatDto })
export class FarChildFinish {}

/** The calling step in a child any instance may take from the queue. */
@Workflow({
  name: "far-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.AnyWorker,
  flow: [
    onStart(FarChildStart)
      .toAction(OwnTreeCallAction)
      .toFinish(FarChildFinish),
  ],
})
export class FarChildWorkflow {}

@WorkflowStart({ name: "near-root-workflow-start", description: "The seat wanted", input: SeatDto })
export class NearRootStart {}

@WorkflowFinish({ name: "near-root-workflow-finish", description: "The seat", output: SeatDto })
export class NearRootFinish {}

@Workflow({
  name: "near-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(NearRootStart)
      .toAction(BookSeatAction)
      .toWorkflow(NearChildWorkflow)
      .toAction(SendTicketAction)
      .toFinish(NearRootFinish),
  ],
})
export class NearRootWorkflow {}

@WorkflowStart({ name: "far-root-workflow-start", description: "The seat wanted", input: SeatDto })
export class FarRootStart {}

@WorkflowFinish({ name: "far-root-workflow-finish", description: "The seat", output: SeatDto })
export class FarRootFinish {}

@Workflow({
  name: "far-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FarRootStart)
      .toAction(BookSeatAction)
      .toWorkflow(FarChildWorkflow)
      .toAction(SendTicketAction)
      .toFinish(FarRootFinish),
  ],
})
export class FarRootWorkflow {}

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OwnTreeWorkflow, NearRootWorkflow, FarRootWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
};

@Application({ name: "own-tree-application", ...COMMON })
export class OwnTreeApplication {}

@Application({ name: "own-tree-sqlite-application", ...COMMON, storage: sqliteTestStorage() })
export class SqliteOwnTreeApplication {}
