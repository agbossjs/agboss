import { describe, expect, it } from "vitest";
import { analyseWorkflow, checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { onRouter, onStart, toAgent, toFinish, toRouter } from "../../../src/flow/builder.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import {
  AskResumeWorkflowFinish,
  ChatWorkflow,
  ChatWorkflowFinish,
  IntakeWorkflowStart,
  MainRouter,
  NoReplyWorkflowFinish,
  ProfilerAgent,
  ScoutAgent,
} from "../fixtures/chat.fixture.js";
import { ProfileDto, ResumeMissingDto } from "../fixtures/dtos.js";
import { Ttl } from "../../../src/index.js";
import { days } from "../../../src/units/index.js";

/** #1278a: `.onRoute(subPath)` is the same choice as `.chooseOne(route(…)…)`, so the same graph. */

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "chat-on-route-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(IntakeWorkflowStart).toRouter(MainRouter),
    onRouter(MainRouter)
      .onRoute(
        toAgent(ProfilerAgent).toOneOf([toRouter(MainRouter), toFinish(AskResumeWorkflowFinish)]),
      )
      .onRoute(toAgent(ScoutAgent).toFinish(ChatWorkflowFinish))
      .onRoute(toFinish(NoReplyWorkflowFinish)),
  ],
})
class ChatOnRouteWorkflow {}

describe("1278a: a flow written with .onRoute(…)", () => {
  it("passes every rule, as the .chooseOne(route(…)…) flow does", () => {
    expect(checkWorkflow(ChatOnRouteWorkflow)).toMatchObject({ errors: [], warnings: [] });
  });

  it("has the graph of the .chooseOne(route(…)…) flow", () => {
    const written = analyseWorkflow(ChatOnRouteWorkflow).graph;
    const old = analyseWorkflow(ChatWorkflow).graph;
    expect(written.edges).toEqual(old.edges);
    expect([...written.nodes.keys()]).toEqual([...old.nodes.keys()]);
  });
});
