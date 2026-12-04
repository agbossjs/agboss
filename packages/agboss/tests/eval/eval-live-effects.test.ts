/**
 * #884, #1459: a live run that repeats (runs, variants) would repeat its effects for real — and a tool
 * that says it is read-only but reaches an A2A agent or an MCP server that writes, or says nothing of what
 * it does, is one of them.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Agent, Tool, inline } from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { EvalSuite, ToolEvalMode } from "../../src/eval/index.js";
import { evalSuiteOf } from "../../src/eval/suite/eval-suite.decorator.js";
import { nodeSuiteViolations } from "../../src/eval/suite/node-suite-rules.js";
import type { Class } from "../../src/components/injection.js";
import type { AgentToolClass } from "../../src/components/decorators.js";

class QuestionDto {
  @Text({ prompt: "the question" })
  text!: string;
}

class AnswerDto {
  @Text()
  text!: string;
}

@A2AAgent({
  name: "ledger-a2a-agent",
  url: "http://ledger.invalid",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
})
class UnstatedLedger extends A2AClient<WorkflowStartTextDto, WorkflowFinishTextDto> {}

@A2AAgent({
  name: "quote-a2a-agent",
  url: "http://quotes.invalid",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  effect: "reads",
})
class ReadingQuotes extends A2AClient<WorkflowStartTextDto, WorkflowFinishTextDto> {}

@Tool({
  name: "plain-tool",
  description: "A tool",
  effect: "read-only",
  input: QuestionDto,
  output: AnswerDto,
})
class PlainTool {
  execute(): Promise<AnswerDto> {
    return Promise.resolve({ text: "ok" });
  }
}

@Tool({
  name: "quotes-tool",
  description: "A tool",
  effect: "read-only",
  input: QuestionDto,
  output: AnswerDto,
  deps: [ReadingQuotes],
})
class QuotesTool {
  execute(): Promise<AnswerDto> {
    return Promise.resolve({ text: "ok" });
  }
}

@Tool({
  name: "ledger-tool",
  description: "A tool",
  effect: "read-only",
  input: QuestionDto,
  output: AnswerDto,
  deps: [UnstatedLedger],
})
class LedgerTool {
  execute(): Promise<AnswerDto> {
    return Promise.resolve({ text: "ok" });
  }
}

@Tool({
  name: "keyed-tool",
  description: "A tool",
  effect: "idempotent",
  input: QuestionDto,
  output: AnswerDto,
})
class KeyedTool {
  execute(): Promise<AnswerDto> {
    return Promise.resolve({ text: "ok" });
  }
}

const agentOf = (tools: readonly AgentToolClass[], name: string) => {
  @Agent({
    name,
    description: "An agent",
    prompt: inline("Answer."),
    model: "m",
    input: { message: QuestionDto },
    tools,
  })
  class OverAgent {}
  return OverAgent;
};

/** The codes of a live suite of `agent` that repeats its runs. */
function codes(agent: Class, name: string): string[] {
  @EvalSuite({ name, target: agent, toolEvalMode: ToolEvalMode.Live, runs: 3, cases: [] })
  class LiveSuite {}
  const meta = evalSuiteOf(LiveSuite);
  if (meta === undefined) throw new Error("not a suite");
  return nodeSuiteViolations(meta).map((one) => one.code);
}

describe("#884: [eval.live-repeats-effect] reads the effects a tool reaches", () => {
  it("a read-only tool that reaches nothing, or an A2A agent that only reads, may be repeated live", () => {
    expect(codes(agentOf([PlainTool], "plain-agent"), "plain-eval-suite")).toEqual([]);
    expect(codes(agentOf([QuotesTool], "quotes-agent"), "quotes-eval-suite")).toEqual([]);
  });

  it("a tool that says read-only and reaches an A2A agent that says nothing of itself is flagged: an unstated agent counts as a write", () => {
    expect(codes(agentOf([LedgerTool], "ledger-agent"), "ledger-eval-suite")).toEqual([
      "eval.live-repeats-effect",
    ]);
  });

  it("a tool that is not read-only is flagged, as before", () => {
    expect(codes(agentOf([KeyedTool], "keyed-agent"), "keyed-eval-suite")).toEqual([
      "eval.live-repeats-effect",
    ]);
  });
});
