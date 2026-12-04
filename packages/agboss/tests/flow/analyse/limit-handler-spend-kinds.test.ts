import { describe, expect, it } from "vitest";
import { Injectable } from "../../../src/components/decorators.js";
import { InjectionToken } from "../../../src/components/injection.js";
import { recordComponent } from "../../../src/components/metadata.js";
import { SpendRecorder } from "../../../src/components/spend-recorder.js";
import { PlainTextDto } from "../../../src/dto/index.js";
import {
  rerankerDepsOf,
  spendingBehind,
  tokenLabel,
} from "../../../src/flow/analyse/rules/limit-handler-spend.js";
import { Arbiter } from "../../../src/flow/decorators/arbiter.js";
import { inline, Judge, JudgeVerdict, type JudgeHandler } from "../../../src/index.js";
import {
  Rag,
  RagReranker,
  RagScope,
  RagSource,
  type RagRetrieval,
} from "../../../src/rag/index.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { JobOfferAgent } from "../fixtures/children.fixture.js";
import { CreditLimitRouter, DeskRouter } from "../fixtures/credit.fixture.js";
import { SignOffArbiter } from "../fixtures/committee.fixture.js";

/**
 * #1455, S7: every kind the walk reads, each way round — a model one spends and a code one does not (a
 * router, an arbiter, a judge, a knowledge base's reranker), a value token is no class, and the first
 * dependency that is pure never hides the second that spends.
 */

/** A service that injects `dep`. */
function serviceOver(...deps: readonly unknown[]) {
  @Injectable({ deps: deps as never })
  class Holder {}
  return Holder;
}

@Arbiter({
  name: "model-arbiter",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Count an answer only if it meets its criterion."),
  criteria: [{ target: JobOfferAgent, prompt: "A score" }],
})
class ModelArbiter {}

@Judge({ name: "code-judge", output: PlainTextDto })
class CodeJudge implements JudgeHandler<PlainTextDto> {
  judge(): Promise<JudgeVerdict> {
    return Promise.resolve(JudgeVerdict.passed());
  }
}

@Judge({ name: "declarative-judge", prompt: inline("Is it kind?"), output: PlainTextDto })
class DeclarativeJudge {}

class Plain extends RagSource {
  protected override retrieve(): RagRetrieval {
    return { results: [] };
  }
}

@RagReranker({ name: "model-reranker", description: "Reranks by a model", candidates: 9 })
class ModelReranker {}

@RagReranker({
  name: "code-reranker",
  description: "Reranks by code",
  candidates: 9,
  deps: [SpendRecorder],
})
class CodeReranker {
  constructor(readonly recorder: SpendRecorder) {}
  rerank() {
    return { results: [] };
  }
}

@Rag({
  name: "model-docs",
  description: "d",
  topK: 3,
  scope: RagScope.Shared,
  reranker: ModelReranker,
})
class ModelDocs extends Plain {}

@Rag({ name: "plain-docs", description: "d", topK: 3, scope: RagScope.Shared })
class PlainDocs extends Plain {}

/** A knowledge base reranked by code whose own `deps` spend: only the reranker's walk reaches it. */
class RerankedByCode extends Plain {}
recordComponent(RerankedByCode, {
  kind: "rag",
  meta: {
    name: "code-docs",
    description: "d",
    scope: RagScope.Shared,
    topK: 3,
    reranker: CodeReranker,
    deps: [],
  },
});
recordComponent(CodeReranker, {
  kind: "reranker",
  meta: { name: "code-reranker", description: "d", candidates: 9, deps: [SpendRecorder] },
});

describe("#1455 S7: what each kind says of spending", () => {
  it("a model router spends, a code router does not", () => {
    expect(spendingBehind(serviceOver(DeskRouter))).toBe(DeskRouter);
    expect(spendingBehind(serviceOver(CreditLimitRouter))).toBeUndefined();
  });

  it("an arbiter spends by its model: a declarative one always, a code one without a model never", () => {
    expect(spendingBehind(serviceOver(ModelArbiter))).toBe(ModelArbiter);
    expect(spendingBehind(serviceOver(SignOffArbiter))).toBeUndefined();
  });

  it("a judge spends unless it decides by code", () => {
    expect(spendingBehind(serviceOver(DeclarativeJudge))).toBe(DeclarativeJudge);
    expect(spendingBehind(serviceOver(CodeJudge))).toBeUndefined();
  });

  it("a knowledge base spends when its reranker is a model, or its code reranker's deps do", () => {
    expect(spendingBehind(serviceOver(ModelDocs))).toBe(ModelDocs);
    expect(spendingBehind(serviceOver(PlainDocs))).toBeUndefined();
    // a code reranker's own `deps` are walked: they spend (#1455 S7)
    expect(spendingBehind(RerankedByCode)).toBe(SpendRecorder);
    expect(spendingBehind(serviceOver(RerankedByCode))).toBe(SpendRecorder);
  });

  it("the reranker is walked as a dependency of its knowledge base, and of nothing else", () => {
    expect(rerankerDepsOf(ModelDocs)).toEqual([ModelReranker]);
    expect(rerankerDepsOf(PlainDocs)).toEqual([]);
    expect(rerankerDepsOf(CodeJudge)).toEqual([]);
    expect(rerankerDepsOf(new InjectionToken<string>("t"))).toEqual([]);
  });

  it("a value token is no class and spends nothing; its label says so", () => {
    const token = new InjectionToken<string>("a-token");

    expect(spendingBehind(serviceOver(token))).toBeUndefined();
    expect(tokenLabel(token)).toBe("a value token");
    expect(tokenLabel(SpendRecorder)).toBe("SpendRecorder");
  });

  it("the first dependency that is pure does not hide a later one that spends", () => {
    expect(spendingBehind(serviceOver(serviceOver(), serviceOver(SpendRecorder)))).toBe(
      SpendRecorder,
    );
  });

  it("a cycle of dependencies ends the walk", () => {
    @Injectable()
    class First {}
    @Injectable()
    class Second {}
    recordComponent(First, { kind: "injectable", meta: { deps: [Second] } } as never);
    recordComponent(Second, { kind: "injectable", meta: { deps: [First] } } as never);

    expect(spendingBehind(First)).toBeUndefined();
  });
});
