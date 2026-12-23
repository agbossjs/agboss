import { StepError } from "../../../../src/core/error-families/step-errors.js";
import {
  DecidedBy,
  listOf,
  oneOf,
  Router,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
  Action,
  Ttl,
} from "../../../../src/index.js";
import { seconds, days } from "../../../../src/units/index.js";
import { onStart, toWorkflow, toAgent } from "../../../helpers/flow.js";
import {
  GroupDoneDto,
  TaskDoneDto,
  TaskDoneWorkflowFinish,
  TaskDto,
  TaskWorkflow,
} from "./tree-task.workflow.js";
import {
  FirstVoterAgent,
  MixedVotedWorkflowFinish,
  SecondVoterAgent,
  VotedDto,
  VotedWorkflowFinish,
  VotedAction,
} from "./tree-vote.workflow.js";

/**
 * #264 PR 2 (AC9) — the vote of `tree-vote.workflow.ts` with no `.onError(…)`: a quorum not
 * reached fails the tree, so the test reads `StepError.QuorumNotReached`'s reason — the effective
 * deadline, the ticket's plus the time in the tree's queue.
 */

@WorkflowStart({ name: "strict-vote-workflow-start", description: "A task", input: TaskDto })
export class StrictVoteWorkflowStart {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "strict-vote-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(StrictVoteWorkflowStart)
      .inParallel([toAgent(FirstVoterAgent), toAgent(SecondVoterAgent)])
      .joinQuorum({ min: 2, deadline: seconds(30) })
      .toAction(VotedAction)
      .toFinish(VotedWorkflowFinish),
  ],
})
export class StrictVoteWorkflow {}

/** A task with seconds works; one without is voted on, strictly. */
@Router({
  name: "strict-task-kind-router",
  description: "Works on a task, or has it voted on",
  decidedBy: DecidedBy.Code,
  input: { task: TaskDto },
  routes: [TaskWorkflow, StrictVoteWorkflow],
})
export class StrictTaskKindRouter {
  route(input: { readonly task: Tracked<TaskDto> }): unknown {
    return input.task.seconds > 0 ? TaskWorkflow : StrictVoteWorkflow;
  }
}

@WorkflowStart({ name: "strict-mixed-workflow-start", description: "A task", input: TaskDto })
export class StrictMixedWorkflowStart {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "strict-mixed-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(StrictMixedWorkflowStart)
      .toRouter(StrictTaskKindRouter)
      .onRoute(toWorkflow(TaskWorkflow)
        .toFinish(TaskDoneWorkflowFinish))
      .onRoute(toWorkflow(StrictVoteWorkflow)
        .toFinish(MixedVotedWorkflowFinish)),
  ],
})
export class StrictMixedWorkflow {}

@WorkflowStart({
  name: "strict-voting-workflow-start",
  description: "Tasks to work on or vote on",
  input: listOf(TaskDto),
})
export class StrictVotingWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "strict-voting-done-action",
  description: "Every item done",
  effect: "read-only",
  input: { results: listOf(TaskDoneDto, VotedDto) },
  output: GroupDoneDto,
})
export class StrictVotingDoneAction {
  async execute(input: {
    readonly results: readonly Tracked<TaskDoneDto | VotedDto>[];
  }): Promise<GroupDoneDto> {
    return { name: `${String(input.results.length)} done` };
  }
}

@WorkflowFinish({
  name: "strict-voting-done-workflow-finish",
  description: "Every item done",
  output: GroupDoneDto,
})
export class StrictVotingDoneWorkflowFinish {}

/** One execution of the tree at work at a time; a vote not reached fails the tree. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "strict-voting-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(StrictVotingWorkflowStart)
      .forEachItem(toWorkflow(StrictMixedWorkflow), { takeFirst: 5, maxConcurrency: 5 })
      .join()
      .toAction(StrictVotingDoneAction)
      .toFinish(StrictVotingDoneWorkflowFinish),
  ],
  executionLimits: { maxConcurrency: 1 },
})
export class StrictVotingWorkflow {}
