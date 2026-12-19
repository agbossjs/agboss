import { Window4Memory } from "../../helpers/window-memory.js";
import {
  Agent,
  inline,
  Judge,
  JudgeVerdict,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
  type JudgeHandler,
  type JudgeInput,
} from "../../../src/index.js";
import {
  PlainTextDto,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../src/dto/index.js";
import {
  Rag,
  RagQueryDto,
  RagScope,
  RagSearchResultsDto,
  RagSource,
  type RagRetrieval,
} from "../../../src/rag/index.js";
import { Application } from "../../../src/application/application.js";
import { LocalModelProvider } from "../../models/providers.fixture.js";
import { onStart } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { DEFAULTS, MODEL_PROVIDERS } from "./judged.workflow.js";
import { days } from "../../../src/units/index.js";

/** The refund policy, its passages told apart by `id`. */
@Rag({ name: "policies", description: "The refund policy", scope: RagScope.Tenant, topK: 2 })
export class Policies extends RagSource {
  protected override retrieve(query: string): RagRetrieval {
    return {
      results: [
        { id: "refunds-1", source: "refunds.md", text: `Refunds in 14 days (${query}).` },
        { id: "refunds-2", source: "refunds.md", text: "Digital goods are not refunded." },
      ],
    };
  }
}

/** The knowledge base searched by the model itself. */
@Tool({
  name: "search-policies",
  description: "Searches the refund policy",
  effect: "read-only",
  input: RagQueryDto,
  output: RagSearchResultsDto,
  deps: [Policies],
})
export class SearchPolicies {
  constructor(private readonly policies: Policies) {}

  execute({ query }: RagQueryDto): Promise<RagSearchResultsDto> {
    return this.policies.search(query);
  }
}

/** What the judge was given, in the order it judged: a code judge, so the test reads its input. */
export const JUDGED: JudgeInput<PlainTextDto>[] = [];

@Judge({ name: "policy-grounded", output: PlainTextDto })
export class PolicyGrounded implements JudgeHandler<PlainTextDto> {
  judge(input: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
    JUDGED.push(input);
    return Promise.resolve(JudgeVerdict.passed());
  }
}

/** What an eval's judge was given: it judges the finish's output. */
export const EVAL_JUDGED: JudgeInput<WorkflowFinishTextDto>[] = [];

@Judge({ name: "finish-grounded", output: WorkflowFinishTextDto })
export class FinishGrounded implements JudgeHandler<WorkflowFinishTextDto> {
  judge(input: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    EVAL_JUDGED.push(input);
    return Promise.resolve(JudgeVerdict.passed());
  }
}

@Agent({
  name: "refund-agent",
  prompt: inline("Answer from the policy."),
  description: "Answers refund questions",
  model: "local/llama",
  modelProvider: LocalModelProvider,
  rag: [Policies],
  tools: [SearchPolicies],
  judges: [PolicyGrounded],
})
export class RefundAgent {}

@WorkflowStart({
  name: "refund-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class RefundStart {}

@WorkflowFinish({
  name: "refund-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class RefundFinish {}

@Workflow({
  name: "refund-desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(RefundStart)
      .toAgent(RefundAgent)
      .toFinish(RefundFinish),
  ],
  defaults: DEFAULTS,
  memory: Window4Memory,
  providers: [Policies, SearchPolicies],
})
export class RefundDesk {}

@Application({
  name: "refund-desk-application",
  version: "1.0.0",
  workflows: [RefundDesk],
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class RefundDeskApplication {}
