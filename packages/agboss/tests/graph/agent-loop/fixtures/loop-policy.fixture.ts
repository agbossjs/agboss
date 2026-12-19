/**
 * The #1525 test application: agents with a declared `loopPolicy` (their own, their workflow's
 * default, with an ignored tool, with a side path on `LimitError.ToolSpin`) and one without, over a
 * search tool, a fetch tool, a tool that always fails or refuses, and a tool behind an owner approval.
 * Every run of a tool is counted in `toolRuns`, by tool name.
 */
import {
  Agent,
  LimitError,
  PauseRespondent,
  Tool,
  ToolApproval,
  ToolRefusal,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../../src/index.js";
import {
  Integer,
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../../src/dto/index.js";
import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart, toFinish } from "../../../helpers/flow.js";

/** How often each tool ran, by its name. */
export const toolRuns = new Map<string, number>();

const ran = (tool: string): void => {
  toolRuns.set(tool, (toolRuns.get(tool) ?? 0) + 1);
};

export class SearchQuery {
  @Text({ prompt: "what to search for" })
  query!: string;

  @Text({ prompt: "the language", optional: true })
  lang?: string;
}

export class SearchHits {
  @Text({ prompt: "what was found" })
  hits!: string;
}

export class FetchQuery {
  @Text({ prompt: "a document id" })
  id!: string;
}

export class FlakyQuery {
  @Integer({ prompt: "an attempt number" })
  attempt!: number;
}

@Tool({
  name: "search-tool",
  description: "Searches the documents",
  effect: "read-only",
  input: SearchQuery,
  output: SearchHits,
})
export class SearchTool {
  execute({ query }: SearchQuery): SearchHits {
    ran("search-tool");
    return { hits: `hits for ${query}` };
  }
}

@Tool({
  name: "fetch-tool",
  description: "Fetches one document",
  effect: "read-only",
  input: FetchQuery,
  output: SearchHits,
})
export class FetchTool {
  execute({ id }: FetchQuery): SearchHits {
    ran("fetch-tool");
    return { hits: `document ${id}` };
  }
}

/** Fails on an odd attempt, refuses with a guide on an even one below 100, answers from 100. */
@Tool({
  name: "flaky-tool",
  description: "A service that is down",
  effect: "read-only",
  input: FlakyQuery,
  output: SearchHits,
})
export class FlakyTool {
  execute({ attempt }: FlakyQuery): SearchHits | ToolRefusal {
    ran("flaky-tool");
    if (attempt >= 100) return { hits: "up again" };
    if (attempt % 2 === 0) return ToolRefusal.of({ reason: "busy", guide: "Try later." });
    throw new Error("the service is down");
  }
}

@ToolApproval({
  name: "publish-tool-approval",
  description: "A person approves each publication",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
export class PublishToolApproval {}

@Tool({
  name: "publish-tool",
  description: "Publishes a document",
  effect: "read-only",
  approval: PublishToolApproval,
  input: FetchQuery,
  output: SearchHits,
})
export class PublishTool {
  execute({ id }: FetchQuery): SearchHits {
    ran("publish-tool");
    return { hits: `published ${id}` };
  }
}

const POLICY = {
  identicalCalls: { remindAt: 2, failAt: 3 },
  consecutiveErrors: { remindAt: 3, failAt: 4 },
};

const TOOLS = [SearchTool, FetchTool, FlakyTool, PublishTool];

@WorkflowStart({ name: "spin-workflow-start", description: "A task", input: WorkflowStartTextDto })
export class SpinStart {}

@WorkflowFinish({
  name: "spin-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class SpinAnswer {}

@WorkflowFinish({
  name: "spun-workflow-finish",
  description: "The task, handed back: the agent spun",
  output: WorkflowStartTextDto,
})
export class SpunFinish {}

@Agent({
  name: "spin-agent",
  description: "Searches with a declared loop policy",
  prompt: inline("Search."),
  model: "test/spin",
  tools: TOOLS,
  executionLimits: { maxToolCalls: 20, loopPolicy: POLICY },
})
export class SpinAgent {}

@Agent({
  name: "plain-agent",
  description: "Searches with no loop policy",
  prompt: inline("Search."),
  model: "test/plain",
  tools: TOOLS,
  executionLimits: { maxToolCalls: 20 },
})
export class PlainAgent {}

@Agent({
  name: "lenient-agent",
  description: "Searches as often as it likes",
  prompt: inline("Search."),
  model: "test/lenient",
  tools: TOOLS,
  executionLimits: { loopPolicy: { ...POLICY, ignoreTools: [SearchTool] } },
})
export class LenientAgent {}

@Agent({
  name: "windowed-agent",
  description: "Counts only its latest call",
  prompt: inline("Search."),
  model: "test/windowed",
  tools: TOOLS,
  executionLimits: { loopPolicy: { identicalCalls: { failAt: 2 }, windowSize: 1 } },
})
export class WindowedAgent {}

@Agent({
  name: "defaulted-agent",
  description: "Takes its workflow's loop policy",
  prompt: inline("Search."),
  model: "test/defaulted",
  tools: TOOLS,
})
export class DefaultedAgent {}

@Agent({
  name: "guarded-agent",
  description: "Searches with a loop policy its workflow takes the spin of",
  prompt: inline("Search."),
  model: "test/guarded",
  tools: TOOLS,
  executionLimits: { loopPolicy: POLICY },
})
export class GuardedAgent {}

@WorkflowStart({ name: "plain-workflow-start", description: "A task", input: WorkflowStartTextDto })
export class PlainStart {}

@WorkflowStart({
  name: "lenient-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class LenientStart {}

@WorkflowStart({
  name: "windowed-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class WindowedStart {}

@WorkflowStart({
  name: "defaulted-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class DefaultedStart {}

@WorkflowStart({
  name: "guarded-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class GuardedStart {}

const DEFAULTS = { models: { maxTokens: 1000 } };

@Workflow({
  name: "spin-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(SpinStart).toAgent(SpinAgent).toFinish(SpinAnswer)],
  defaults: DEFAULTS,
})
export class SpinWorkflow {}

@Workflow({
  name: "plain-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PlainStart).toAgent(PlainAgent).toFinish(SpinAnswer)],
  defaults: DEFAULTS,
})
export class PlainWorkflow {}

@Workflow({
  name: "lenient-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(LenientStart).toAgent(LenientAgent).toFinish(SpinAnswer)],
  defaults: DEFAULTS,
})
export class LenientWorkflow {}

@Workflow({
  name: "windowed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(WindowedStart).toAgent(WindowedAgent).toFinish(SpinAnswer)],
  defaults: DEFAULTS,
})
export class WindowedWorkflow {}

@Workflow({
  name: "defaulted-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(DefaultedStart).toAgent(DefaultedAgent).toFinish(SpinAnswer)],
  defaults: { ...DEFAULTS, tools: { loopPolicy: { identicalCalls: { failAt: 2 } } } },
})
export class DefaultedWorkflow {}

@Workflow({
  name: "guarded-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(GuardedStart)
      .toAgent(GuardedAgent)
      .onError(LimitError.ToolSpin, toFinish(SpunFinish))
      .toFinish(SpinAnswer),
  ],
  defaults: DEFAULTS,
})
export class GuardedWorkflow {}

@Application({
  name: "spin-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [
    SpinWorkflow,
    PlainWorkflow,
    LenientWorkflow,
    WindowedWorkflow,
    DefaultedWorkflow,
    GuardedWorkflow,
  ],
  budgets: TEST_BUDGETS,
})
export class SpinApplication {}
