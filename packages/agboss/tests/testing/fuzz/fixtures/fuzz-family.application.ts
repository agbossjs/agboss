import {
  Enum,
  KeyText,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../../src/dto/index.js";
import {
  Action,
  Agent,
  ExecutionContext,
  ExternalTask,
  Injectable,
  type OnStop,
  TenantContext,
  PauseRespondent,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../../src/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { Application } from "../../../../src/application/application.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";
import { days, hours, seconds } from "../../../../src/units/index.js";

/**
 * #1623 — the path fuzzer across a child workflow (its edges taken by the child's own run, which the
 * fuzzer does not drive) and at a pause (a run that rests there: no finish, its later edge uncovered).
 */

export class ParcelRequestDto {
  @KeyText() parcelId!: string;
}

export class ParcelCheckDto {
  @KeyText() checkId!: string;
}

export class AskDto {
  @KeyText() question!: string;
}

export class AnswerDto {
  @KeyText() answer!: string;
}

const action = { timeout: seconds(5), effect: "read-only" as const };

@Action({
  ...action,
  name: "family-check-action",
  description: "Checks",
  input: { parcel: ParcelRequestDto },
  output: ParcelCheckDto,
})
export class FamilyCheckAction {
  execute(): Promise<ParcelCheckDto> {
    return Promise.resolve({ checkId: "c-1" });
  }
}

@Action({
  ...action,
  name: "family-label-action",
  description: "Labels",
  input: { check: ParcelCheckDto },
  output: ParcelCheckDto,
})
export class FamilyLabelAction {
  execute(input: { readonly check: ParcelCheckDto }): Promise<ParcelCheckDto> {
    return Promise.resolve(input.check);
  }
}

@WorkflowStart({
  name: "family-child-workflow-start",
  description: "A parcel",
  input: ParcelRequestDto,
})
export class FamilyChildWorkflowStart {}

@WorkflowFinish({
  name: "family-child-workflow-finish",
  description: "Checked",
  output: ParcelCheckDto,
})
export class FamilyChildWorkflowFinish {}

@Workflow({
  name: "family-child-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FamilyChildWorkflowStart)
      .toAction(FamilyCheckAction)
      .toFinish(FamilyChildWorkflowFinish),
  ],
})
export class FamilyChildWorkflow {}

@WorkflowStart({ name: "family-workflow-start", description: "A parcel", input: ParcelRequestDto })
export class FamilyWorkflowStart {}

@WorkflowFinish({ name: "family-workflow-finish", description: "Labelled", output: ParcelCheckDto })
export class FamilyWorkflowFinish {}

@Workflow({
  name: "family-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FamilyWorkflowStart)
      .toWorkflow(FamilyChildWorkflow)
      .toAction(FamilyLabelAction)
      .toFinish(FamilyWorkflowFinish),
  ],
})
export class FamilyWorkflow {}

@ExternalTask({
  name: "family-question-external-task",
  description: "Asks the owner",
  input: AskDto,
  output: AnswerDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(1),
})
export class FamilyQuestionExternalTask {}

@WorkflowStart({
  name: "family-ask-workflow-start",
  description: "A question",
  input: { ask: AskDto },
})
export class FamilyAskWorkflowStart {}

@WorkflowFinish({
  name: "family-answered-workflow-finish",
  description: "Answered",
  output: AnswerDto,
})
export class FamilyAnsweredWorkflowFinish {}

@Workflow({
  name: "family-ask-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FamilyAskWorkflowStart)
      .toExternalTask(FamilyQuestionExternalTask)
      .toFinish(FamilyAnsweredWorkflowFinish),
  ],
})
export class FamilyAskWorkflow {}

@Application({
  name: "fuzz-family-application",
  version: "1.0.0",
  workflows: [FamilyWorkflow, FamilyAskWorkflow],
  budgets: TEST_BUDGETS,
})
export class FuzzFamilyApplication {}

/** The tenant's own field the stamp workflow's application declares. */
export class FamilyTenantContext extends TenantContext {
  @Enum(["toys", "tools"])
  shop!: "toys" | "tools";
}

/** The execution's own field. */
export class FamilyExecutionContext extends ExecutionContext {
  @Enum(["en", "he"])
  locale!: "en" | "he";
}

/** The real labeler: offline in a test, so a test replaces it. */
@Injectable({ effect: "pure" })
export class FamilyLabeler {
  label(): string {
    throw new Error("the real labeler is offline");
  }
}

/** How often the test's labeler was stopped: once per environment the fuzzer closed. */
export const labelerStops = { count: 0 };

/** The labeler a test runs on. */
@Injectable({ effect: "pure" })
export class OfflineLabeler extends FamilyLabeler implements OnStop {
  override label(): string {
    return "stamped";
  }

  onStop(): void {
    labelerStops.count += 1;
  }
}

@Action({
  ...action,
  name: "family-stamp-action",
  description: "Stamps",
  input: { parcel: ParcelRequestDto },
  output: ParcelCheckDto,
  deps: [FamilyLabeler],
})
export class FamilyStampAction {
  constructor(private readonly labeler: FamilyLabeler) {}

  execute(): Promise<ParcelCheckDto> {
    return Promise.resolve({ checkId: this.labeler.label() });
  }
}

@WorkflowStart({
  name: "family-stamp-workflow-start",
  description: "A parcel",
  input: ParcelRequestDto,
})
export class FamilyStampWorkflowStart {}

@Workflow({
  name: "family-stamp-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [FamilyLabeler],
  flow: [
    onStart(FamilyStampWorkflowStart).toAction(FamilyStampAction).toFinish(FamilyWorkflowFinish),
  ],
})
export class FamilyStampWorkflow {}

/** Its tenant and execution declare fields of their own: a run without them is refused. */
@Application({
  name: "fuzz-context-application",
  version: "1.0.0",
  workflows: [FamilyStampWorkflow],
  tenantContext: FamilyTenantContext,
  executionContext: FamilyExecutionContext,
  budgets: TEST_BUDGETS,
})
export class FuzzContextApplication {}

/** A text agent: it answers with a reply, no DTO. */
@Agent({
  name: "family-note-agent",
  description: "Writes a note",
  prompt: inline("Write a note."),
  model: "test/note",
})
export class FamilyNoteAgent {}

@WorkflowStart({
  name: "family-note-workflow-start",
  description: "A request for a note",
  input: WorkflowStartTextDto,
})
export class FamilyNoteWorkflowStart {}

@WorkflowFinish({
  name: "family-note-workflow-finish",
  description: "The note",
  output: WorkflowFinishTextDto,
})
export class FamilyNoteWorkflowFinish {}

@Workflow({
  name: "family-note-workflow",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  defaults: { models: { maxTokens: 1000 } },
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FamilyNoteWorkflowStart).toAgent(FamilyNoteAgent).toFinish(FamilyNoteWorkflowFinish),
  ],
})
export class FamilyNoteWorkflow {}

@Application({
  name: "fuzz-note-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [FamilyNoteWorkflow],
  budgets: TEST_BUDGETS,
})
export class FuzzNoteApplication {}
