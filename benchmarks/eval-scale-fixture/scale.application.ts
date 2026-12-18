// The `$0` benchmark of the eval replay cache at scale (#863 AC2, #1480 decision 52): a workflow of ten agents — three in a
// line, two in a diamond, five in a line again — whose model is a deterministic transport provider in this file: no network,
// no key, no price. 20 suites of 250 cases each (see `eval-scale.mjs`, which writes them) are run, one prompt of the last agent
// is edited, and `agboss eval run --affected --replay-unchanged` must replay more than 80 % of the steps and of the judge's
// calls. The model answers by what it was asked (its user message), never by the prompt: the edit is one that keeps the
// behaviour, which is exactly what a replay may take for unchanged.
import {
  Agent,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  inline,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  onStart,
  toAgent,
  type BudgetHandler,
  type JudgeHandler,
  type JudgeInput,
  days,
} from "@agboss/core";
import { Text } from "@agboss/core/dto";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "@agboss/core/models";
import { seconds, usd, type Usd } from "@agboss/core/units";
import { createHash } from "node:crypto";

export class AskDto {
  @Text({ prompt: "the question" })
  text!: string;
}

export class Step01Dto {
  @Text({ prompt: "the answer of step 1" })
  text!: string;
}
export class Step02Dto {
  @Text({ prompt: "the answer of step 2" })
  text!: string;
}
export class Step03Dto {
  @Text({ prompt: "the answer of step 3" })
  text!: string;
}
export class Step04Dto {
  @Text({ prompt: "the answer of step 4" })
  text!: string;
}
export class Step05Dto {
  @Text({ prompt: "the answer of step 5" })
  text!: string;
}
export class Step06Dto {
  @Text({ prompt: "the answer of step 6" })
  text!: string;
}
export class Step07Dto {
  @Text({ prompt: "the answer of step 7" })
  text!: string;
}
export class Step08Dto {
  @Text({ prompt: "the answer of step 8" })
  text!: string;
}
export class Step09Dto {
  @Text({ prompt: "the answer of step 9" })
  text!: string;
}
export class Step10Dto {
  @Text({ prompt: "the answer of step 10" })
  text!: string;
}
const hashOf = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

/** The model: it answers by the user's message and by nothing else, as a function. No network, no key. */
@ModelProvider({
  name: "scale-model-provider",
  description: "A deterministic model: the answer is a function of the question",
  timeout: seconds(5),
  maxStreamDuration: seconds(30),
  cost: ModelCost.fromResponse(),
})
export class ScaleModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const asked = request.messages.filter(
      (message) => message.role === ModelProviderMessageRole.User,
    );
    const text = asked.map((message) => message.text).join("\n");
    const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const cost = usd(0.0011);
    const answerTool = request.tools.find((tool) => tool.name.startsWith("answer-"));
    // a judge asks no tool: it is told yes
    if (answerTool === undefined) return Promise.resolve({ text: "yes", usage, cost });
    return Promise.resolve({
      text: "",
      toolCalls: [
        { id: "call-1", name: answerTool.name, arguments: { text: `answer ${hashOf(text)}` } },
      ],
      usage,
      cost,
    });
  }
}

@Agent({
  name: "step-01-agent",
  description: "Step 1 of the scale workflow",
  prompt: inline("Answer the question."),
  model: "scale/model",
  input: { message: AskDto },
  output: Step01Dto,
})
export class Step01Agent {}
@Agent({
  name: "step-02-agent",
  description: "Step 2 of the scale workflow",
  prompt: inline("Continue the answer."),
  model: "scale/model",
  input: { previous: Step01Dto },
  output: Step02Dto,
})
export class Step02Agent {}
@Agent({
  name: "step-03-agent",
  description: "Step 3 of the scale workflow",
  prompt: inline("Continue the answer."),
  model: "scale/model",
  input: { previous: Step02Dto },
  output: Step03Dto,
})
export class Step03Agent {}
@Agent({
  name: "step-04-agent",
  description: "Step 4 of the scale workflow",
  prompt: inline("Check the answer, one way."),
  model: "scale/model",
  input: { previous: Step03Dto },
  output: Step04Dto,
})
export class Step04Agent {}
@Agent({
  name: "step-05-agent",
  description: "Step 5 of the scale workflow",
  prompt: inline("Check the answer, the other way."),
  model: "scale/model",
  input: { previous: Step03Dto },
  output: Step05Dto,
})
export class Step05Agent {}
@Agent({
  name: "step-06-agent",
  description: "Step 6 of the scale workflow",
  prompt: inline("Reconcile the two checks."),
  model: "scale/model",
  input: { left: Step04Dto, right: Step05Dto },
  output: Step06Dto,
})
export class Step06Agent {}
@Agent({
  name: "step-07-agent",
  description: "Step 7 of the scale workflow",
  prompt: inline("Continue the answer."),
  model: "scale/model",
  input: { previous: Step06Dto },
  output: Step07Dto,
})
export class Step07Agent {}
@Agent({
  name: "step-08-agent",
  description: "Step 8 of the scale workflow",
  prompt: inline("Continue the answer."),
  model: "scale/model",
  input: { previous: Step07Dto },
  output: Step08Dto,
})
export class Step08Agent {}
@Agent({
  name: "step-09-agent",
  description: "Step 9 of the scale workflow",
  prompt: inline("Continue the answer."),
  model: "scale/model",
  input: { previous: Step08Dto },
  output: Step09Dto,
})
export class Step09Agent {}
@Agent({
  name: "step-10-agent",
  description: "Step 10 of the scale workflow",
  prompt: inline("Finish the answer."),
  model: "scale/model",
  input: { previous: Step09Dto },
  output: Step10Dto,
})
export class Step10Agent {}
@WorkflowStart({ name: "scale-workflow-start", description: "A question", input: AskDto })
export class ScaleWorkflowStart {}

@WorkflowFinish({ name: "scale-workflow-finish", description: "The answer", output: Step10Dto })
export class ScaleWorkflowFinish {}

@Workflow({
  name: "scale-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ScaleWorkflowStart)
      .toAgent(Step01Agent)
      .toAgent(Step02Agent)
      .toAgent(Step03Agent)
      .inParallel([toAgent(Step04Agent), toAgent(Step05Agent)])
      .join()
      .toAgent(Step06Agent)
      .toAgent(Step07Agent)
      .toAgent(Step08Agent)
      .toAgent(Step09Agent)
      .toAgent(Step10Agent)
      .toFinish(ScaleWorkflowFinish),
  ],
})
export class ScaleWorkflow {}

/** What the workflow may spend: a model that costs nothing real, so the caps are far above any run of the benchmark. */
@Budget({
  name: "scale-application-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
export class ScaleApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1_000_000);
  }
}

@Budget({ name: "scale-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class ScaleTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1_000_000);
  }
}

@Budget({ name: "scale-execution-budget", scope: BudgetScope.Execution })
export class ScaleExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}

/** The judge: a model judge, so that its calls are what the replay saves too. */
@Judge({
  name: "scale-answer-judge",
  description: "The answer is a well-formed one",
  model: "scale/model",
  output: Step10Dto,
  deps: [JudgeChatModel],
})
export class ScaleAnswerJudge implements JudgeHandler<Step10Dto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<Step10Dto>): Promise<JudgeVerdict> {
    const answer = await this.judgeModel.invoke(`Is this a well-formed answer? ${output.text}`);
    return answer.trim() === "yes" ? JudgeVerdict.passed() : JudgeVerdict.failed("not well-formed");
  }
}

@Application({
  name: "scale-application",
  modelProvider: ScaleModelProvider,
  version: "1.0.0",
  workflows: [ScaleWorkflow],
  budgets: [ScaleApplicationBudget, ScaleTenantBudget, ScaleExecutionBudget],
  defaults: { models: { maxTokens: 4096 } },
  providers: [ScaleModelProvider],
})
export class ScaleApplication {}
