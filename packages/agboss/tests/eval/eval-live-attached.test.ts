/**
 * #884 — what a live run would repeat besides the nodes themselves: the components their options name, a child workflow's too,
 * and a channel nobody is seen to ask through. And what stands in a sandbox for what: a class for its ports and for a
 * channel's target, a value for its token.
 */
import { describe, expect, it } from "vitest";
import { InjectionToken, provide, type Class } from "../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { EvalSuite, ToolEvalMode, evalCase, mustClarify, variant } from "../../src/eval/index.js";
import { runScopeOf } from "../../src/eval/run/run-scope.js";
import { sandboxedContainer } from "../../src/eval/run/sandbox-providers.js";
import { evalSuiteOf } from "../../src/eval/suite/eval-suite.decorator.js";
import { liveRunViolations } from "../../src/eval/suite/suite-rules.js";
import {
  Agent,
  Application,
  Channel,
  ChannelOutcome,
  GuardrailVerdict,
  Injectable,
  InputGuardrail,
  Observer,
  ToolCallDecision,
  ToolInterceptor,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { Rag, RagReranker, RagScope, RagSource, type RagRetrieval } from "../../src/rag/index.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import {
  ApprovalChannel,
  ApprovalTask,
  BillingPort,
  BoundaryModelProvider,
  FakeBilling,
  LiveBilling,
  LookupTool,
} from "./fixtures/boundary-desk.fixture.js";

@InputGuardrail({
  name: "billed-guardrail",
  description: "Charges for each check",
  refusal: "no",
  timeout: seconds(1),
  deps: [BillingPort],
})
class BilledGuardrail {
  check(): GuardrailVerdict {
    return GuardrailVerdict.passed();
  }
}

@ToolInterceptor({
  name: "billed-tool-interceptor",
  description: "Charges for each call",
  deps: [BillingPort],
})
class BilledToolInterceptor {
  beforeAnyTool(): ToolCallDecision {
    return ToolCallDecision.allow();
  }
}

@RagReranker({
  name: "billed-reranker",
  description: "Charges for each order",
  candidates: 5,
  deps: [BillingPort],
})
class BilledReranker {
  rerank(): readonly never[] {
    return [];
  }
}

@Rag({
  name: "attached-rag",
  description: "Only reads; its reranker does not",
  scope: RagScope.Shared,
  topK: 1,
  reranker: BilledReranker,
})
class AttachedRag extends RagSource {
  protected override retrieve(): Promise<RagRetrieval> {
    return Promise.resolve({ results: [] });
  }
}

@Observer({ name: "billed-observer", deps: [BillingPort] })
class BilledObserver {
  onExecutionEnd(): void {
    // nothing is told
  }
}

const start = { description: "x", input: WorkflowStartTextDto } as const;
const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100 }, actions: { timeout: seconds(5) } },
} as const;

@WorkflowFinish({
  name: "attached-workflow-finish",
  description: "x",
  output: WorkflowFinishTextDto,
})
class AttachedFinish {}

/** A workflow of one agent with these options, its start, and one that launches it as a child. */
function worldOf(options: object, app: object = {}) {
  @Agent({
    name: "attached-agent",
    description: "Answers",
    prompt: inline("Answer."),
    model: "boundary/desk",
    input: { message: WorkflowStartTextDto },
    ...options,
  })
  class AttachedAgent {}

  @WorkflowStart({ name: "attached-workflow-start", ...start })
  class AttachedStart {}

  @Workflow({
    ...settings,
    name: "attached-workflow",
    flow: [onStart(AttachedStart).toAgent(AttachedAgent).toFinish(AttachedFinish)],
  })
  class AttachedWorkflow {}

  @WorkflowStart({ name: "parent-workflow-start", ...start })
  class ParentStart {}

  @WorkflowFinish({
    name: "parent-workflow-finish",
    description: "x",
    output: WorkflowFinishTextDto,
  })
  class ParentFinish {}

  @Workflow({
    ...settings,
    name: "parent-workflow",
    flow: [onStart(ParentStart).toWorkflow(AttachedWorkflow).toFinish(ParentFinish)],
  })
  class ParentWorkflow {}

  @Application({
    name: "attached-application",
    version: "1.0.0",
    workflows: [ParentWorkflow, AttachedWorkflow],
    modelProvider: BoundaryModelProvider,
    providers: [BoundaryModelProvider],
    services: [LiveBilling],
    budgets: TEST_BUDGETS,
    ...app,
  })
  class AttachedApplication {}
  return { AttachedApplication, AttachedStart, ParentStart };
}

function metaOf(suiteStart: Class, cases: readonly object[] = []) {
  @EvalSuite({
    name: "attached-eval-suite",
    start: suiteStart,
    toolEvalMode: ToolEvalMode.Live,
    cases: cases as never,
  })
  class AttachedEvalSuite {}
  const meta = evalSuiteOf(AttachedEvalSuite);
  if (meta === undefined) throw new Error("not a suite");
  return meta;
}

/** What two live runs from the start would repeat. */
const repeatedOf = (application: Class, suiteStart: Class): string =>
  liveRunViolations(application, metaOf(suiteStart), { runs: 2, hasVariants: false })
    .map(({ message }) => message)
    .join("\n");

describe("#884: a live run counts what the options of its components name", () => {
  it.each([
    ["an agent's guardrail", { guardrails: [BilledGuardrail] }, "billed-guardrail"],
    ["an agent's interceptor", { toolInterceptors: [BilledToolInterceptor] }, "billed-tool-inter"],
    ["the reranker of a knowledge base", { rag: [AttachedRag] }, "billed-reranker"],
  ])("%s that reaches a write, from the start and through a parent", (_what, options, name) => {
    const { AttachedApplication, AttachedStart, ParentStart } = worldOf(options);

    expect(repeatedOf(AttachedApplication, AttachedStart)).toContain(name);
    expect(repeatedOf(AttachedApplication, ParentStart)).toContain(name);
  });

  it("the application's own guardrails, interceptors and observers count too", () => {
    const { AttachedApplication, AttachedStart } = worldOf(
      {},
      {
        guardrails: [BilledGuardrail],
        toolInterceptors: [BilledToolInterceptor],
        observers: [BilledObserver],
      },
    );
    const told = repeatedOf(AttachedApplication, AttachedStart);

    for (const name of ["billed-guardrail", "billed-tool-interceptor", "billed-observer"])
      expect(told).toContain(name);
  });

  it("a service that is only bound, and a reader, do not", () => {
    const { AttachedApplication, AttachedStart } = worldOf({ tools: [LookupTool] });

    expect(repeatedOf(AttachedApplication, AttachedStart)).toBe("");
  });

  it("a channel whose target no workflow is seen to ask counts", () => {
    const { AttachedApplication, AttachedStart } = worldOf({}, { channels: [ApprovalChannel] });

    expect(repeatedOf(AttachedApplication, AttachedStart)).toContain("boundary-approval-channel");
  });

  it("variants that the run asks for repeat, those it leaves out do not", () => {
    const { AttachedApplication, AttachedStart } = worldOf({ guardrails: [BilledGuardrail] });
    const meta = metaOf(AttachedStart, [
      evalCase({
        name: "one",
        input: { text: "7" },
        variants: [variant({ text: "8" }, mustClarify())],
      }),
    ]);

    expect(() => runScopeOf(AttachedApplication, meta, { metamorphic: true })).toThrow(
      "eval.live-repeats-effect",
    );
    expect(runScopeOf(AttachedApplication, meta, { metamorphic: false }).planned).toBe(1);
  });
});

describe("#884: what stands in a sandbox for what", () => {
  it("a class stands for itself, its port and the class it extends; a value for its token", () => {
    const Rate = new InjectionToken<number>("rate");
    const { replacements, overrides } = sandboxedContainer(undefined, [
      FakeBilling,
      provide(Rate, 7),
    ]);

    expect(replacements?.get(BillingPort)).toBe(FakeBilling);
    expect(replacements?.get(FakeBilling)).toBe(FakeBilling);
    expect(overrides?.get(Rate)).toBe(7);
  });

  it("a channel stands for the target it asks through", () => {
    @Channel({
      name: "fake-approval-channel",
      description: "Tells nobody",
      target: ApprovalTask,
      ttl: days(1),
    })
    class FakeApprovalChannel {
      send(): Promise<ChannelOutcome<ApprovalTask>> {
        return Promise.resolve(ChannelOutcome.awaitReply());
      }
    }

    const { replacements } = sandboxedContainer(undefined, [FakeApprovalChannel]);
    expect(replacements?.get(ApprovalTask)).toBe(FakeApprovalChannel);
  });

  it("two classes for one port are refused by name", () => {
    @Injectable({ injectAs: BillingPort, effect: "writes-external" })
    class OtherBilling extends BillingPort {
      override charge(text: string): Promise<string> {
        return Promise.resolve(text);
      }
    }

    expect(() => sandboxedContainer(undefined, [FakeBilling, OtherBilling])).toThrow(
      "eval.sandbox-ambiguous: FakeBilling and OtherBilling both stand for BillingPort",
    );
  });
});
