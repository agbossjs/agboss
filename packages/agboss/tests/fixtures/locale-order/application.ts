import { Bool, Text } from "../../../src/dto/index.js";
import {
  Action,
  ExternalTask,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  oneOf,
  type Tracked,
} from "../../../src/index.js";
import { Application, type ApplicationOptions } from "../../../src/application/application.js";
import { ChildPlacement } from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toFinish } from "../../helpers/flow.js";

/**
 * The frozen application of #1757: what `en.json` and `da.json` beside it were written from, by the commit before names
 * were sorted in one order. It is never changed: a changed name here would hide a hash that moved.
 *
 * Its names sort differently in Danish (`aa` after `z`): the actions, the classes of a list the checkpoint holds, the two
 * finishes of a child. Every call makes new classes, as another build of the same source would.
 */
export interface LocaleOrderApplication {
  readonly app: Class;
  /** Collects two lists, waits for a person, then reads both. */
  readonly NotesStart: Class;
  /** Launches a child that waits for a person and ends in one of two finishes. */
  readonly PickStart: Class;
  /** Launches a child any instance may take from the queue. */
  readonly QueueStart: Class;
  /** What each step was given, in order. */
  readonly seen: string[];
}

export function localeOrderApplication(
  options: Partial<Pick<ApplicationOptions, "providers" | "storage">> = {},
): LocaleOrderApplication {
  const seen: string[] = [];

  class TopicDto {
    @Text({ prompt: "the topic" })
    topic!: string;
  }
  class AaNoteDto {
    @Text({ prompt: "a first note" })
    first!: string;
  }
  class ZNoteDto {
    @Text({ prompt: "a last note" })
    last!: string;
  }
  class APINoteDto {
    @Text({ prompt: "a note on an interface" })
    api!: string;
  }
  class AddressNoteDto {
    @Text({ prompt: "a note on an address" })
    address!: string;
  }
  class ApprovalDto {
    @Bool({ prompt: "approved" })
    approved!: boolean;
  }
  class ReportDto {
    @Text({ prompt: "the report" })
    report!: string;
  }
  const made = <T extends object>(cls: new () => T, fields: T): T =>
    Object.assign(new cls(), fields);

  @Action({
    name: "zz-undo-action",
    description: "Forgets the collected notes",
    effect: "idempotent",
    timeout: seconds(30),
    input: { notes: listOf(AaNoteDto, ZNoteDto) },
  })
  class ZzUndoAction {
    execute({ notes }: { readonly notes: readonly object[] }): Promise<void> {
      seen.push(`undo ${JSON.stringify(notes)}`);
      return Promise.resolve();
    }
  }

  @Action({
    name: "aa-collect-action",
    description: "Collects the notes",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    timeout: seconds(30),
    input: { request: TopicDto },
    output: listOf(AaNoteDto, ZNoteDto),
    compensateWith: ZzUndoAction,
  })
  class AaCollectAction {
    execute(): Promise<(AaNoteDto | ZNoteDto)[]> {
      return Promise.resolve([made(AaNoteDto, { first: "one" }), made(ZNoteDto, { last: "two" })]);
    }
  }

  @Action({
    name: "address-action",
    description: "Collects the addresses",
    effect: "read-only",
    timeout: seconds(30),
    input: { request: TopicDto },
    output: listOf(APINoteDto, AddressNoteDto),
  })
  class AddressAction {
    execute(): Promise<(APINoteDto | AddressNoteDto)[]> {
      return Promise.resolve([
        made(APINoteDto, { api: "three" }),
        made(AddressNoteDto, { address: "four" }),
      ]);
    }
  }

  @ExternalTask({
    name: "approve-notes-external-task",
    description: "A person approves the notes",
    input: TopicDto,
    output: ApprovalDto,
    respondent: PauseRespondent.Owner,
    timeout: days(1),
  })
  class ApproveNotesTask {}

  @Action({
    name: "z-report-action",
    description: "Reports what was collected",
    effect: "read-only",
    timeout: seconds(30),
    input: {
      notes: listOf(AaNoteDto, ZNoteDto),
      addresses: listOf(APINoteDto, AddressNoteDto),
      approval: ApprovalDto,
    },
    output: ReportDto,
  })
  class ZReportAction {
    execute(input: {
      readonly notes: readonly object[];
      readonly addresses: readonly object[];
    }): Promise<ReportDto> {
      return Promise.resolve({ report: JSON.stringify([input.notes, input.addresses]) });
    }
  }

  @WorkflowStart({ name: "notes-workflow-start", description: "A topic", input: TopicDto })
  class NotesStart {}
  @WorkflowFinish({ name: "notes-workflow-finish", description: "Reported", output: ReportDto })
  class NotesFinish {}
  @Workflow({
    name: "notes-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(NotesStart)
        .toAction(AaCollectAction)
        .toAction(AddressAction)
        .toExternalTask(ApproveNotesTask)
        .toAction(ZReportAction)
        .toFinish(NotesFinish),
    ],
  })
  class NotesWorkflow {}

  @ExternalTask({
    name: "choose-note-external-task",
    description: "A person says whether the first note is taken",
    input: TopicDto,
    output: ApprovalDto,
    respondent: PauseRespondent.Owner,
    timeout: days(1),
  })
  class ChooseNoteTask {}
  @Action({
    name: "choose-note-action",
    description: "Gives the note chosen",
    effect: "read-only",
    timeout: seconds(30),
    input: { approval: ApprovalDto },
    output: oneOf(AaNoteDto, ZNoteDto),
  })
  class ChooseNoteAction {
    execute({ approval }: { readonly approval: Tracked<ApprovalDto> }) {
      return Promise.resolve(
        approval.approved ? made(AaNoteDto, { first: "one" }) : made(ZNoteDto, { last: "two" }),
      );
    }
  }
  @WorkflowStart({ name: "choose-workflow-start", description: "A topic", input: TopicDto })
  class ChooseStart {}
  @WorkflowFinish({ name: "aa-note-workflow-finish", description: "First", output: AaNoteDto })
  class AaNoteFinish {}
  @WorkflowFinish({ name: "z-note-workflow-finish", description: "Last", output: ZNoteDto })
  class ZNoteFinish {}
  @Workflow({
    name: "choose-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(ChooseStart)
        .toExternalTask(ChooseNoteTask)
        .toAction(ChooseNoteAction)
        .toOneOf([toFinish(AaNoteFinish), toFinish(ZNoteFinish)]),
    ],
  })
  class ChooseWorkflow {}

  @WorkflowStart({ name: "pick-workflow-start", description: "A topic", input: TopicDto })
  class PickStart {}
  @WorkflowFinish({ name: "picked-aa-workflow-finish", description: "First", output: AaNoteDto })
  class PickedAaFinish {}
  @WorkflowFinish({ name: "picked-z-workflow-finish", description: "Last", output: ZNoteDto })
  class PickedZFinish {}
  @Workflow({
    name: "pick-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(PickStart)
        .toWorkflow(ChooseWorkflow)
        .toOneOf([toFinish(PickedAaFinish), toFinish(PickedZFinish)]),
    ],
  })
  class PickWorkflow {}

  @Action({
    name: "queued-note-action",
    description: "Runs where the child was taken",
    effect: "read-only",
    timeout: seconds(30),
    input: { request: TopicDto },
    output: ReportDto,
  })
  class QueuedNoteAction {
    execute({ request }: { readonly request: Tracked<TopicDto> }): Promise<ReportDto> {
      return Promise.resolve({ report: request.topic });
    }
  }
  @WorkflowStart({ name: "queued-note-workflow-start", description: "A topic", input: TopicDto })
  class QueuedStart {}
  @WorkflowFinish({ name: "queued-note-workflow-finish", description: "Done", output: ReportDto })
  class QueuedFinish {}
  @Workflow({
    name: "queued-note-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    placement: ChildPlacement.OtherWorker,
    flow: [onStart(QueuedStart).toAction(QueuedNoteAction).toFinish(QueuedFinish)],
  })
  class QueuedNoteWorkflow {}
  @WorkflowStart({ name: "queue-workflow-start", description: "A topic", input: TopicDto })
  class QueueStart {}
  @Workflow({
    name: "queue-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(QueueStart).toWorkflow(QueuedNoteWorkflow).toFinish(QueuedFinish)],
  })
  class QueueWorkflow {}

  @Application({
    name: "locale-order-application",
    version: "1.0.0",
    workflows: [NotesWorkflow, PickWorkflow, QueueWorkflow],
    budgets: TEST_BUDGETS,
    ...options,
  })
  class FrozenNotesApplication {}
  return { app: FrozenNotesApplication, NotesStart, PickStart, QueueStart, seen };
}
