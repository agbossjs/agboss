/**
 * Trees whose child any instance runs (`ChildPlacement.AnyWorker`): a deposit that can be undone in each member, then in the
 * child a first step, a charge made once, a last step. Every step says that it ran and does what the test asks meanwhile.
 * The same trees on the in-memory stores and on one SQLite file.
 */
import type { Class } from "../../../src/components/injection.js";
import { Text } from "../../../src/dto/index.js";
import {
  Action,
  Application,
  ChildPlacement,
  Idempotency,
  listOf,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction, toWorkflow } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { MortalSqliteExecutionLeaseRepository } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";

export class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}

/** What ran, in order, and what a step does, once, while it runs. */
export const queued = {
  ran: [] as string[],
  during: new Map<string, () => Promise<unknown>>(),
};

export function resetQueued(): void {
  queued.ran.length = 0;
  queued.during.clear();
}

export async function work(name: string): Promise<void> {
  queued.ran.push(name);
  const during = queued.during.get(name);
  queued.during.delete(name);
  await during?.();
}

const common = { timeout: seconds(600), input: { note: NoteDto } } as const;
const told = {
  effect: "at-least-once",
  reason: "a test double: it only says that it ran",
} as const;

export function stepOf(name: string): Class {
  @Action({ ...common, ...told, name: `${name}-action`, description: name })
  class Step {
    execute(): Promise<void> {
      return work(name);
    }
  }
  return Step;
}

/** A deposit of `where`, and the action that gives it back. */
function depositOf(where: string): Class {
  @Action({
    ...common,
    effect: "idempotent",
    name: `${where}-refund-action`,
    description: "Gives the deposit back",
  })
  class RefundAction {
    execute(): Promise<void> {
      return work(`${where}-refund`);
    }
  }
  @Action({
    ...common,
    ...told,
    name: `${where}-deposit-action`,
    description: "Takes a deposit",
    compensateWith: RefundAction,
  })
  class DepositAction {
    execute(): Promise<void> {
      return work(`${where}-deposit`);
    }
  }
  return DepositAction;
}

@Action({
  ...common,
  effect: "idempotent",
  name: "charge-action",
  description: "Charges",
  deps: [Idempotency],
})
class ChargeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(input: { readonly note: Tracked<NoteDto> }): Promise<void> {
    const { note } = input.note;
    await work("charge");
    await this.idempotency.runOnce({
      name: "charge",
      ttl: hours(24),
      execute: () => {
        queued.ran.push("charged");
        return { note };
      },
    });
  }
}

const RootDepositAction = depositOf("root");
const ReceivedAction = stepOf("received");

export const startOf = (name: string): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input: NoteDto })
  class Start {}
  return Start;
};
export const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: NoteDto })
  class Finish {}
  return Finish;
};
const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const far = { ...settings, placement: ChildPlacement.AnyWorker } as const;

@Workflow({
  ...far,
  name: "leaf-workflow",
  flow: [
    onStart(startOf("leaf"))
      .toAction(depositOf("leaf"))
      .toAction(stepOf("first"))
      .toAction(ChargeAction)
      .toAction(stepOf("last"))
      .toFinish(finishOf("leaf")),
  ],
})
class LeafWorkflow {}

export const ChildStart = startOf("child");
@Workflow({
  ...settings,
  name: "child-workflow",
  flow: [
    onStart(ChildStart)
      .toAction(RootDepositAction)
      .toWorkflow(LeafWorkflow)
      .toAction(ReceivedAction)
      .toFinish(finishOf("child")),
  ],
})
class ChildWorkflow {}

/** The child of a child: both on any instance. */
@Workflow({
  ...far,
  name: "middle-workflow",
  flow: [
    onStart(startOf("middle"))
      .toAction(depositOf("middle"))
      .toWorkflow(LeafWorkflow)
      .toAction(stepOf("passed"))
      .toFinish(finishOf("middle")),
  ],
})
class MiddleWorkflow {}

export const GrandchildStart = startOf("grandchild");
@Workflow({
  ...settings,
  name: "grandchild-workflow",
  flow: [
    onStart(GrandchildStart)
      .toAction(RootDepositAction)
      .toWorkflow(MiddleWorkflow)
      .toAction(ReceivedAction)
      .toFinish(finishOf("grandchild")),
  ],
})
class GrandchildWorkflow {}

@Workflow({
  ...far,
  name: "brother-workflow",
  flow: [
    onStart(startOf("brother"))
      .toAction(stepOf("brother-first"))
      .toAction(stepOf("brother-last"))
      .toFinish(finishOf("brother")),
  ],
})
class BrotherWorkflow {}

@Action({
  ...told,
  timeout: seconds(600),
  name: "joined-action",
  description: "joined",
  input: { notes: listOf(NoteDto) },
})
class JoinedAction {
  execute(): Promise<void> {
    return work("joined");
  }
}
@WorkflowFinish({ name: "siblings-workflow-finish", description: "done", output: listOf(NoteDto) })
class SiblingsFinish {}

/** Two children on any instance and one step here, side by side. */
export const SiblingsStart = startOf("siblings");
@Workflow({
  ...settings,
  name: "siblings-workflow",
  flow: [
    onStart(SiblingsStart)
      .inParallel([
        toWorkflow(LeafWorkflow),
        toWorkflow(BrotherWorkflow),
        toAction(stepOf("beside")),
      ])
      .join()
      .toAction(JoinedAction)
      .toFinish(SiblingsFinish),
  ],
})
class SiblingsWorkflow {}

const application = {
  version: "1.0.0",
  workflows: [
    LeafWorkflow,
    ChildWorkflow,
    MiddleWorkflow,
    GrandchildWorkflow,
    BrotherWorkflow,
    SiblingsWorkflow,
  ],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({ ...application, name: "queued-child-application" })
export class QueuedChildApplication {}

/** On the test's SQLite file, whose lease store lets an instance die. */
@Application({
  ...application,
  name: "queued-child-sqlite-application",
  storage: sqliteTestStorage({ replace: [MortalSqliteExecutionLeaseRepository] }),
})
export class QueuedChildSqliteApplication {}
