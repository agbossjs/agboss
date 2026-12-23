import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  DecidedBy,
  Router,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../src/index.js";
import { seconds, days } from "../../../src/units/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";

/** #1462: a code router whose `route()` never answers: the cascade's timeout cuts it, nothing is unknown. */
@WorkflowStart({
  name: "hung-router-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
export class HungRouterStart {}

@WorkflowFinish({
  name: "hung-router-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class HungRouterFinish {}

@Action({
  name: "after-router-action",
  description: "Never reached",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class AfterRouterAction {
  execute(): WorkflowFinishTextDto {
    return { text: "done" };
  }
}

@Router({
  name: "hung-router",
  description: "Never decides",
  decidedBy: DecidedBy.Code,
  input: { message: WorkflowStartTextDto },
  routes: [AfterRouterAction],
})
export class HungRouter {
  route(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
}

@WorkflowStart({
  name: "own-router-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
export class OwnRouterStart {}

@Action({
  name: "after-own-router-action",
  description: "Never reached",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class AfterOwnRouterAction {
  execute(): WorkflowFinishTextDto {
    return { text: "done" };
  }
}

/** Its own `timeout` of 2 s is shorter than the cascade's 5 s. */
@Router({
  name: "own-timeout-router",
  description: "Never decides",
  decidedBy: DecidedBy.Code,
  timeout: seconds(2),
  input: { message: WorkflowStartTextDto },
  routes: [AfterOwnRouterAction],
})
export class OwnTimeoutRouter {
  route(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(5) } },
  name: "code-timeout-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(HungRouterStart)
      .toRouter(HungRouter)
      .onRoute(toAction(AfterRouterAction).toFinish(HungRouterFinish)),
    onStart(OwnRouterStart)
      .toRouter(OwnTimeoutRouter)
      .onRoute(toAction(AfterOwnRouterAction).toFinish(HungRouterFinish)),
  ],
})
export class CodeTimeoutWorkflow {}

@Application({
  name: "code-timeout-application",
  version: "1.0.0",
  workflows: [CodeTimeoutWorkflow],
  budgets: TEST_BUDGETS,
})
export class CodeTimeoutApplication {}
