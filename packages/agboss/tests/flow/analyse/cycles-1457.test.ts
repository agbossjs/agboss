import { describe, expect, it } from "vitest";
import { ExternalTask, PauseRespondent } from "../../../src/channels/pause-targets.js";
import { Text } from "../../../src/dto/index.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { inline, Ttl } from "../../../src/index.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours, seconds, days } from "../../../src/units/index.js";
import { OfferDraftDto } from "../fixtures/dtos.js";
import { DraftKitWorkflowFinish, SecondKitWorkflowStart } from "../fixtures/kit.fixture.js";
import { onAction, onRouter, onStart, toAgent, toFinish } from "../fixtures/paths.js";

/**
 * #1457 (shard `flow-shape`): `[graph.cycle-without-max-visits]` — which nodes bound a cycle: an agent, a router or a
 * question role with `maxVisits`; nothing else does.
 */

@Agent({
  name: "loop-edit-agent",
  description: "Edits the draft",
  prompt: inline("Edit it."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: OfferDraftDto },
  output: OfferDraftDto,
})
class LoopEditAgent {}

@Agent({
  name: "bounded-edit-agent",
  description: "Edits the draft, twice at most",
  prompt: inline("Edit it."),
  model: "moonshotai/kimi-k2.6",
  input: { draft: OfferDraftDto },
  output: OfferDraftDto,
  executionLimits: { maxVisits: 2 },
})
class BoundedEditAgent {}

const routerOf = (name: string, target: abstract new () => unknown, maxVisits?: number) => {
  @Router({
    name,
    description: "Edits again or ends",
    decidedBy: DecidedBy.Model,
    model: "typesafe/jev-1.13",
    modelProvider: TestDecisionsModelProvider,
    input: { draft: OfferDraftDto },
    routes: [
      { target: target, prompt: "The draft needs work" },
      { target: DraftKitWorkflowFinish, prompt: "Stop and send the answer: the draft is good" },
    ],
    ...(maxVisits === undefined ? {} : { maxVisits }),
  })
  class LoopRouter {}
  return LoopRouter;
};

const cyclesOf = (name: string, flow: unknown) => {
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: flow as never,
  })
  class CycleWorkflow {}
  return checkWorkflow(CycleWorkflow)
    .errors.filter(({ code }) => code === "graph.cycle-without-max-visits")
    .map(({ message, nodes }) => ({ message: message.replace(`${name}: `, ""), nodes }));
};

const routed = (router: abstract new () => unknown, agent: abstract new () => unknown) => [
  onStart(SecondKitWorkflowStart).toRouter(router),
  onRouter(router)
    .onRoute(toFinish(DraftKitWorkflowFinish))
    .onRoute(toAgent(agent).toRouter(router)),
];

describe("#1457 what bounds a cycle", () => {
  it("a router without maxVisits through an agent without one: the cycle, naming both", () => {
    const router = routerOf("cycle-open-router", LoopEditAgent);

    expect(cyclesOf("cycle-open-workflow", routed(router, LoopEditAgent))).toEqual([
      {
        message:
          "the cycle through cycle-open-router, loop-edit-agent has no maxVisits — set maxVisits on one of its agents or routers",
        nodes: ["cycle-open-router", "loop-edit-agent"],
      },
    ]);
  });

  it("a router with maxVisits bounds it; so does an agent with maxVisits", () => {
    const bounded = routerOf("cycle-router-router", LoopEditAgent, 3);
    expect(cyclesOf("cycle-router-workflow", routed(bounded, LoopEditAgent))).toEqual([]);

    const open = routerOf("cycle-agent-router", BoundedEditAgent);
    expect(cyclesOf("cycle-agent-workflow", routed(open, BoundedEditAgent))).toEqual([]);
  });

  it("a question role bounds a cycle by maxVisits, and none by itself", () => {
    class AnswerDto {
      @Text({ prompt: "the answer" })
      verdict!: string;
    }
    const ask = (name: string, maxVisits?: number) => {
      @ExternalTask({
        name,
        description: "Asks",
        input: OfferDraftDto,
        output: AnswerDto,
        respondent: PauseRespondent.Owner,
        timeout: hours(1),
        ...(maxVisits === undefined ? {} : { maxVisits }),
      })
      class AskTask {}
      @Action({
        timeout: seconds(30),
        name: `${name}-redraft-action`,
        description: "Drafts again",
        effect: "read-only",
        input: { answer: AnswerDto },
        output: OfferDraftDto,
      })
      class RedraftAction {
        execute(): Promise<OfferDraftDto> {
          return Promise.resolve({ text: "again" });
        }
      }
      @WorkflowStart({ name: `${name}-workflow-start`, description: "x", input: OfferDraftDto })
      class AskStart {}
      return [
        onStart(AskStart).toExternalTask(AskTask).toAction(RedraftAction),
        onAction(RedraftAction).toExternalTask(AskTask),
      ] as never;
    };

    expect(cyclesOf("ask-open-workflow", ask("ask-open-external-task"))).toHaveLength(1);
    expect(cyclesOf("ask-bounded-workflow", ask("ask-bounded-external-task", 3))).toEqual([]);
  });
});
