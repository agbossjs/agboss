import { days, seconds, Ttl, usd } from "../../../src/units/index.js";
import {
  Action,
  Agent,
  inline,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Class,
} from "../../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { Application } from "../../../src/application/application.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  EmptyIndexPolicy,
  Rag,
  RagQueryDto,
  RagScope,
  RagSearchResultsDto,
  RagSource,
  type RagIndexReport,
  type RagRetrieval,
} from "../../../src/rag/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { MODEL_PROVIDERS } from "../../judges/fixtures/judged.workflow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toAction } from "../../helpers/flow.js";

/** A knowledge base whose index nobody built, one whose documents match nothing, one that may be empty. */

/** What the sources were asked, and what their index holds: reset by each test. */
export const desk = { documents: 0, reads: 0, checks: 0 };

class DeskDocs extends RagSource {
  protected override retrieve(query: string): RagRetrieval {
    desk.reads += 1;
    const isMatch = desk.documents > 0 && query.includes("refund");
    return {
      results: isMatch ? [{ source: "refunds.md", text: "Refunds take five days." }] : [],
      costUsd: usd(0.0005),
    };
  }
  protected override isEmpty(): boolean {
    desk.checks += 1;
    return desk.documents === 0;
  }
  protected override index(): RagIndexReport {
    return { documents: 0, chunks: 0, skipped: 0 };
  }
}

@Rag({ name: "strict-docs-rag", description: "Docs", scope: RagScope.Tenant, topK: 2 })
export class StrictDocsRag extends DeskDocs {}

@Rag({
  name: "lenient-docs-rag",
  description: "Docs a new tenant may not have yet",
  scope: RagScope.Tenant,
  topK: 2,
  onEmptyIndex: EmptyIndexPolicy.Continue,
})
export class LenientDocsRag extends DeskDocs {}

const common = {
  version: "1.0.0",
  modelProvider: TestModelProvider,
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    models: { maxTokens: 1000, temperature: 0 },
    router: { model: "typesafe/jev-1.13" },
  },
};

@Action({
  name: "apologise-action",
  description: "Says the docs are missing",
  effect: "read-only",
  output: WorkflowFinishTextDto,
  timeout: seconds(5),
})
export class ApologiseAction {
  execute(): WorkflowFinishTextDto {
    return { text: "The help center is not loaded yet." };
  }
}

/** One workflow over `rag`: read as the context, by a tool, or with an `.onError` of the agent. */
function workflowOver(name: string, rag: Class<DeskDocs>, reading: "context" | "tool" | "caught") {
  @Tool({
    name: `${name}-search-tool`,
    description: "Searches the docs",
    effect: "read-only",
    input: RagQueryDto,
    output: RagSearchResultsDto,
    deps: [rag],
  })
  class SearchTool {
    constructor(private readonly docs: DeskDocs) {}

    execute({ query }: RagQueryDto): Promise<RagSearchResultsDto> {
      return this.docs.search(query);
    }
  }
  @Agent({
    name: `${name}-agent`,
    description: "Answers",
    prompt: inline("Answer from the docs."),
    model: "local/llama",
    ...(reading === "tool" ? { tools: [SearchTool] } : { rag: [rag] }),
  })
  class DeskAgent {}
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "A question",
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: "The answer",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  const answered = onStart(Start).toAgent(DeskAgent);
  const caught = answered.onError(
    StepError.RagIndexEmpty,
    toAction(ApologiseAction).toFinish(Finish),
  );
  @Workflow({
    ...common,
    name: `${name}-workflow`,
    flow: [(reading === "caught" ? caught : answered).toFinish(Finish)],
    providers: [rag, SearchTool],
  })
  class DeskWorkflow {}
  return { workflow: DeskWorkflow, start: Start };
}

export const CONTEXT = workflowOver("context", StrictDocsRag, "context");
export const BY_TOOL = workflowOver("by-tool", StrictDocsRag, "tool");
export const CAUGHT = workflowOver("caught", StrictDocsRag, "caught");
export const LENIENT = workflowOver("lenient", LenientDocsRag, "context");

@WorkflowStart({
  name: "parent-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
class ParentStart {}
@WorkflowFinish({
  name: "parent-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class ParentFinish {}
@Workflow({
  ...common,
  name: "parent-workflow",
  flow: [onStart(ParentStart).toWorkflow(CONTEXT.workflow).toFinish(ParentFinish)],
})
class ParentWorkflow {}
/** A workflow whose only step runs `CONTEXT` as a child. */
export const PARENT = { workflow: ParentWorkflow, start: ParentStart };

@Application({
  name: "empty-index-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [CONTEXT, BY_TOOL, CAUGHT, LENIENT, PARENT].map((one) => one.workflow),
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class EmptyIndexApplication {}
