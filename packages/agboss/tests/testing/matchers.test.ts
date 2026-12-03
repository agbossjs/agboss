import { StepError } from "../../src/core/error-families/step-errors.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { usd } from "../../src/units/index.js";
import { describe, expect, it } from "vitest";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import { ExecutionStatus, type ExecutionOutput } from "../../src/app/types.js";
import { CostReport } from "../../src/finops/usage.js";
import { PauseKind } from "../../src/pause/index.js";
import { nameOf } from "../../src/index.js";
import { replyWith, callTool, routeTo, TestFailure, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  ChatStart,
  MainRouter,
  OrderStatus,
  ReadNote,
  Reply,
  Support,
  Writer,
  DeskApplication,
} from "./fixtures/desk.workflow.js";
import { PauseRespondent } from "../../src/pause/respondent.js";

const PATH = ["chat-workflow-start", "main-router", "writer-agent", "reply-workflow-finish"];

const run = (parts: Record<string, unknown>): ExecutionOutput => ({
  threadId: "thread-1",
  tenantId: "default",
  executionId: "run-1",
  status: ExecutionStatus.Finished,
  path: PATH,
  spend: CostReport.fromUsage([]),
  launches: [],
  children: [],
  handledErrors: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  finish: bareRecordOf("reply-workflow-finish", ComponentKind.WorkflowFinish),
  output: { text: "Hi." },
  pending: [],
  ...parts,
});

const paused = run({
  status: ExecutionStatus.Paused,
  path: ["chat-workflow-start", "main-router", "support-agent"],
  finish: undefined,
  output: undefined,
  pending: [
    {
      kind: PauseKind.Approval,
      pauseId: "pause-1",
      respondent: PauseRespondent.Owner,
      step: "support-agent",
      channel: "owner-tool-approval",
      childExecutionId: undefined,
      itemIndex: undefined,
      input: {},
      toolCall: { callId: "call-1", tool: "save-note-tool", summary: "save a note" },
    },
  ],
});

describe("AC12: matchers by class — a passing and a failing case, readable failures", () => {
  it("toFollowPath compares the visited nodes in order", () => {
    expect(run({})).toFollowPath([ChatStart, MainRouter, Writer, Reply]);
    expect(run({})).not.toFollowPath([ChatStart, MainRouter, Support, Reply]);
    expect(() => {
      expect(run({})).toFollowPath([ChatStart, MainRouter, Support]);
    }).toThrow(
      "expected the path chat-workflow-start → main-router → support-agent, it was chat-workflow-start → main-router → writer-agent → reply-workflow-finish",
    );
  });

  it("toFinishWith names the finish class and its data", () => {
    expect(run({})).toFinishWith(Reply);
    expect(run({})).toFinishWith(Reply, { text: "Hi." });
    expect(() => {
      expect(run({})).toFinishWith(Reply, { text: "Bye." });
    }).toThrow(
      'expected the run to finish at reply-workflow-finish with {"text":"Bye."}, it finished at "reply-workflow-finish" with {"text":"Hi."}',
    );
    expect(() => {
      expect(paused).toFinishWith(Reply);
    }).toThrow('expected the run to finish at reply-workflow-finish, it paused at "support-agent"');
  });

  it("toHavePausedAt names the agent the run waits in", () => {
    expect(paused).toHavePausedAt(Support);
    expect(() => {
      expect(paused).toHavePausedAt(Writer);
    }).toThrow('expected the run to pause at writer-agent, it paused at "support-agent"');
    expect(() => {
      expect(run({ finish: undefined })).toHavePausedAt(Writer);
    }).toThrow("it ended finished without a finish");
  });

  it("toStopWith and toCancelWith name the operator's command and, when given, its reason (#1341)", () => {
    const stopped = run({
      status: ExecutionStatus.Stopped,
      finish: undefined,
      output: undefined,
      reason: "enough",
    });
    const cancelled = run({
      status: ExecutionStatus.Cancelled,
      finish: undefined,
      output: undefined,
    });

    expect(stopped).toStopWith();
    expect(stopped).toStopWith("enough");
    expect(cancelled).toCancelWith();
    expect(stopped).not.toCancelWith();
    expect(cancelled).not.toStopWith();
    expect(stopped).not.toStopWith("another reason");
    expect(() => {
      expect(stopped).toStopWith("another reason");
    }).toThrow(
      'expected the run to be stopped for "another reason", it ended stopped for "enough"',
    );
    expect(() => {
      expect(cancelled).toCancelWith("withdrawn");
    }).toThrow('expected the run to be cancelled for "withdrawn", it ended cancelled for null');
    expect(() => {
      expect(run({})).toStopWith();
    }).toThrow('expected the run to be stopped, it finished at "reply-workflow-finish"');
    expect(() => {
      expect(paused).toCancelWith();
    }).toThrow('expected the run to be cancelled, it paused at "support-agent"');
    expect(() => {
      expect(run({})).not.toStopWith();
      expect(stopped).not.toStopWith();
    }).toThrow("expected not the run to be stopped");
    expect(() => {
      expect({}).toStopWith();
    }).toThrow("toStopWith: expected a run result");
    expect(() => {
      expect({}).toCancelWith();
    }).toThrow("toCancelWith: expected a run result");
  });

  it("toFailWith matches a class and its fields along the cause chain (#262 AC10)", () => {
    const router = new StepError.RouterDecision({
      nodeId: "main-router",
      visitNumber: 1,
      reason: '"ghost-agent" is not one of its routes',
    });
    const limit = new LimitError.Agent({
      key: "maxSteps",
      limit: 1,
      actual: 2,
      path: ["writer-agent"],
      spentUsd: usd(2),
    });
    const agent = new StepError.Agent({
      agent: "writer-agent",
      usage: [],
      cause: new TestFailure({ code: "test.script-exhausted", message: "x" }),
    });
    const rules = new ConfigError.GraphRules({
      violations: [{ code: "graph.unreachable-node", message: "x", nodes: ["writer-agent"] }],
    });

    expect(router).toFailWith(StepError.RouterDecision, { nodeId: "main-router" });
    expect(router).toFailWith(StepError.RouterDecision, { code: "step.router.invalid-decision" });
    expect(limit).toFailWith(LimitError, { key: "maxSteps" });
    expect(agent).toFailWith(StepError.Agent, { agent: "writer-agent", cause: TestFailure });
    expect(agent).toFailWith(TestFailure, { code: "test.script-exhausted" });
    expect(rules).toFailWith(ConfigError.GraphRules, {
      violations: [{ code: "graph.unreachable-node", nodes: [nameOf(Writer)] }],
    });
    expect(router).not.toFailWith(StepError.Agent);
    expect(() => {
      expect(router).toFailWith(StepError.Router, { nodeId: "writer-agent" });
    }).toThrow(
      'expected a failure StepError.Router with {"nodeId":"writer-agent"} (or one it was caused by), got StepError.RouterDecision: Router "main-router" decided wrongly: "ghost-agent" is not one of its routes',
    );
    expect(() => {
      expect(agent).toFailWith(StepError.Agent, { cause: StepError.Router });
    }).toThrow("got StepError.Agent");
    expect(() => {
      expect("no error").toFailWith(Error);
    }).toThrow("expected a failure Error (or one it was caused by), got no error");
  });

  it("the run matchers want a run result", () => {
    expect(() => {
      expect({}).toFollowPath([]);
    }).toThrow("toFollowPath: expected a run result (app.execute / app.resume)");
    expect(() => {
      expect({}).toFinishWith(Reply);
    }).toThrow("toFinishWith: expected a run result");
    expect(() => {
      expect({}).toHavePausedAt(Support);
    }).toThrow("toHavePausedAt: expected a run result");
    expect(() => {
      expect(run({})).toHaveScriptedToolCalls([]);
    }).toThrow("toHaveScriptedToolCalls: expected mockModel(…) of an agent or a router");
    expect(() => {
      expect(run({})).toHaveBeenAskedWith({});
    }).toThrow("toHaveBeenAskedWith: expected mockModel(…)");
  });
});

const test = testWith(DeskApplication);

describe("AC12: matchers on mockModel(…)", () => {
  test("toHaveScriptedToolCalls and toHaveBeenAskedWith name the class", async ({
    app,
    mockModel,
  }) => {
    mockModel(MainRouter).thenReturn(routeTo(Support));
    mockModel(Support).thenReturn(callTool(OrderStatus, { orderId: "5" }), replyWith("Shipped."));

    await execute(app, ChatStart, { text: "where is 5?" });

    expect(mockModel(Support)).toHaveScriptedToolCalls([OrderStatus]);
    expect(mockModel(Writer)).toHaveScriptedToolCalls([]);
    expect(() => {
      expect(mockModel(Support)).toHaveScriptedToolCalls([ReadNote]);
    }).toThrow("expected Support to call read-note-tool, it called order-status-tool");
    expect(mockModel(Support)).toHaveBeenAskedWith({ kind: "chat", input: "where is 5?" });
    expect(mockModel(Support)).not.toHaveBeenAskedWith({ input: "where is 6?" });
    expect(() => {
      expect(mockModel(Writer)).toHaveBeenAskedWith({ input: "x" });
    }).toThrow('expected Writer to be asked with {"input":"x"}, its requests: []');
  });
});
