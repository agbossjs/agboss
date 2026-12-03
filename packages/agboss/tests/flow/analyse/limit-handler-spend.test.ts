import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../../src/a2a/index.js";
import { DecisionModel } from "../../../src/components/decision-model.js";
import { Injectable, McpServer } from "../../../src/components/decorators.js";
import { McpServerClient } from "../../../src/components/mcp-client.js";
import { SpendRecorder } from "../../../src/components/spend-recorder.js";
import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { Text } from "../../../src/dto/index.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { WorkflowStartTextDto } from "../fixtures/dtos.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { spendingBehind } from "../../../src/flow/analyse/rules/limit-handler-spend.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { inline, Ttl } from "../../../src/index.js";
import { usd } from "../../../src/units/index.js";
import {
  CompanyPickerAgent,
  CompanyReviewWorkflow,
  JobOfferAgent,
  JobOfferWorkflowFinish,
  JobOfferWorkflowStart,
  NoOfferFailedWorkflowFinish,
  NoOfferRejectedWorkflowFinish,
  ReviewErrorWorkflowFinish,
} from "../fixtures/children.fixture.js";
import { CompanyGradeDto } from "../fixtures/child-dtos.js";
import { onStart, toAction, toAgent, toFinish } from "../fixtures/paths.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";

/**
 * #1455, S7 (decision 43): an `@Action` on a side path that can catch a limit runs whatever the
 * budgets say, so it spends nothing — not through its own `deps`, nor through theirs. A sabotage per
 * kind of spending dependency, each reached directly and through a service; an action that reaches
 * none passes.
 */

@Agent({
  name: "summary-agent",
  description: "Summarises",
  prompt: inline("Summarise."),
  model: "moonshotai/kimi-k2.6",
  input: { message: WorkflowStartTextDto },
  output: CompanyGradeDto,
})
class SummaryAgent {}

@Injectable()
class PureService {
  tag(): string {
    return "pure";
  }
}

@Injectable({ deps: [PureService] })
class OuterPureService {
  constructor(readonly inner: PureService) {}
}

@Injectable({ deps: [SpendRecorder] })
class RecordingService {
  constructor(readonly recorder: SpendRecorder) {}
}

@Injectable({ deps: [RecordingService] })
class WrappingService {
  constructor(readonly inner: RecordingService) {}
}

@Injectable({ deps: [DecisionModel] })
class DecidingService {
  constructor(readonly decisions: DecisionModel) {}
}

@A2AAgent({ name: "peer-a2a-agent", url: "https://peer.example", costPerCall: usd(0) })
class PeerAgent extends A2AClient {}

class PingDto {
  @Text()
  text!: string;
}

const tools = { ping: { output: PingDto } };

@McpServer({
  name: "priced",
  tools,
  transport: McpTransport.Stdio,
  command: "node",
  effect: "reads",
  costPerCall: usd(0.01),
})
class PricedServer extends McpServerClient<typeof tools> {}

@McpServer({
  name: "free",
  tools,
  transport: McpTransport.Stdio,
  command: "node",
  effect: "reads",
})
class FreeServer extends McpServerClient<typeof tools> {}

/** An action on the side path whose only dependency is `dep`. */
function actionDependingOn(name: string, dep: abstract new (...args: never[]) => unknown) {
  @Action({
    name,
    description: "Reacts to the limit",
    effect: "read-only",
    input: { message: WorkflowStartTextDto },
    deps: [dep],
  })
  class ReactingAction {
    constructor(readonly dependency: unknown) {}
    execute(): Promise<void> {
      return Promise.resolve();
    }
  }
  return ReactingAction;
}

let count = 0;
function checkedWith(side: PathBuilder) {
  count += 1;
  const flow: WorkflowOptions["flow"] = [
    onStart(JobOfferWorkflowStart)
      .toAgent(CompanyPickerAgent)
      .toWorkflow(CompanyReviewWorkflow)
      .onError(LimitError.Budget, side)
      .toOneOf([
        toAgent(JobOfferAgent).toFinish(JobOfferWorkflowFinish),
        toFinish(NoOfferRejectedWorkflowFinish),
        toFinish(NoOfferFailedWorkflowFinish),
      ]),
  ];
  @Workflow({
    name: `spend-case-${String(count)}-workflow`,
    version: "1.0.0",
    historyTtl: Ttl.Forever,
    flow,
  })
  class SpendCaseWorkflow {}
  return checkWorkflow(SpendCaseWorkflow).errors.map(({ code, message }) => ({
    code,
    message: message.replace(/^spend-case-\d+-workflow: /, ""),
  }));
}

const closing = (action: ReturnType<typeof actionDependingOn>) =>
  toAction(action).toFinish(ReviewErrorWorkflowFinish);

describe("#1455 S7: an action on a limit's side path spends nothing through its deps", () => {
  it.each([
    ["an @Agent", SummaryAgent, "SummaryAgent"],
    ["the decision model", DecisionModel, "DecisionModel"],
    ["the spend recorder", SpendRecorder, "SpendRecorder"],
    ["an @A2AAgent", PeerAgent, "PeerAgent"],
    ["a priced @McpServer", PricedServer, "PricedServer"],
    ["a service that records spend", RecordingService, "SpendRecorder"],
    ["a service of a service that records spend", WrappingService, "SpendRecorder"],
    ["a service that asks a decision model", DecidingService, "DecisionModel"],
  ])("%s is refused: [graph.limit-handler-uses-model]", (_label, dep, reached) => {
    const found = checkedWith(closing(actionDependingOn("bill-action", dep)));

    expect(found.map(({ code }) => code)).toEqual(["graph.limit-handler-uses-model"]);
    expect(found[0]?.message).toContain(
      `bill-action spends through its deps (${reached}) — an action after a limit spends nothing`,
    );
  });

  it.each([
    ["no dependency at all", PureService],
    ["a service of a service that spends nothing", OuterPureService],
    ["an @McpServer with no price", FreeServer],
  ])("%s passes", (_label, dep) => {
    expect(checkedWith(closing(actionDependingOn("log-action", dep as never)))).toEqual([]);
  });
});

describe("#1455 S7: what the walk reaches", () => {
  it("names the first spending dependency, to any depth, and none for a pure chain", () => {
    expect(spendingBehind(WrappingService)).toBe(SpendRecorder);
    expect(spendingBehind(OuterPureService)).toBeUndefined();
    expect(spendingBehind(PureService)).toBeUndefined();
  });

  it("a dependency cycle ends the walk", () => {
    @Injectable()
    class First {}
    @Injectable()
    class Second {}
    Reflect.set(First, "deps", [Second]);
    expect(spendingBehind(First)).toBeUndefined();
  });
});
