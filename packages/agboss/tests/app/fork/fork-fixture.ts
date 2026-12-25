import { Action, Application, Workflow, Ttl } from "../../../src/index.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { replyWith, TestModelProvider, type AnswerTurn } from "../../../src/testing/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  ChangesRequestedDto,
  DraftApprovedDto,
  OfferDraftDto,
  OfferSentDto,
  ShortlistDto,
} from "../../flow/fixtures/dtos.js";
import {
  DraftKitAgent,
  DraftKitWorkflowFinish,
  EditKitAgent,
  KitWorkflowStart,
  NotifyKitAction,
  SecondKitWorkflowStart,
  ReviewKitAgent,
  SendKitAction,
  SentKitWorkflowFinish,
  TakeApprovalKitAction,
  TakeChangesKitAction,
} from "../../flow/fixtures/kit.fixture.js";
import { onAgent, onStart, toAction } from "../../flow/fixtures/paths.js";

export {
  SendKitAction,
  KitWorkflowStart,
  SecondKitWorkflowStart,
  DraftKitAgent,
  EditKitAgent,
  ReviewKitAgent,
};

/** A writer / reviewer loop: draft, review (changes), edit, review (changes), edit, review (approved), send. */
@Workflow({
  name: "fork-loop-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(ReviewKitAgent),
    onAgent(ReviewKitAgent).toOneOf([
      toAction(TakeChangesKitAction).toAgent(EditKitAgent).toAgent(ReviewKitAgent),
      toAction(TakeApprovalKitAction).toAction(SendKitAction).toFinish(SentKitWorkflowFinish),
    ]),
  ],
})
export class ForkLoopWorkflow {}

/** An action that fails: the step an `.onError` takes in. */
@Action({
  timeout: seconds(30),
  name: "boom-kit-action",
  description: "Fails",
  effect: "read-only",
  input: { draft: OfferDraftDto },
  output: OfferSentDto,
})
export class BoomKitAction {
  execute(): never {
    throw new Error("boom");
  }
}

/** A step that fails and a side path that takes the failure in. */
@Workflow({
  name: "fork-handled-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SecondKitWorkflowStart)
      .toAction(BoomKitAction)
      .onError(StepError, toAction(NotifyKitAction).toFinish(DraftKitWorkflowFinish))
      .toFinish(SentKitWorkflowFinish),
  ],
})
export class ForkHandledWorkflow {}

@Application({
  name: "fork-loop-application",
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  version: "1.0.0",
  workflows: [ForkLoopWorkflow, ForkHandledWorkflow],
  budgets: TEST_BUDGETS,
})
export class ForkLoopApplication {}

/** The same on SQLite. */
@Application({
  name: "fork-loop-application",
  modelProvider: TestModelProvider,
  retention: { executionRecords: hours(24) },
  version: "1.0.0",
  storage: sqliteTestStorage(),
  workflows: [ForkLoopWorkflow, ForkHandledWorkflow],
  budgets: TEST_BUDGETS,
})
export class ForkLoopSqliteApplication {}

export const SHORTLIST = { candidates: "ann, bob" };
export const draftReply = (text: string): AnswerTurn<OfferDraftDto, false> =>
  replyWith(OfferDraftDto, { text });
export const changesReply = (notes: string): AnswerTurn<ChangesRequestedDto, false> =>
  replyWith(ChangesRequestedDto, { notes });
export const approvedReply = (): AnswerTurn<DraftApprovedDto, false> =>
  replyWith(DraftApprovedDto, { note: "ok" });
export type { ShortlistDto };
