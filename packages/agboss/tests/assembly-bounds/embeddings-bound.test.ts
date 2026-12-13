/** #1519: the worst case of an embeddings call — its timeout times its attempts, no output token. */
import { describe, expect, it } from "vitest";
import { callBoundOf } from "../../src/models/call-bound.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { directoryOf } from "../../src/models/workflow-models.js";
import { seconds } from "../../src/units/index.js";
import { OpenAiEmbeddingsProvider } from "../models/embeddings/embeddings.fixture.js";

describe("#1519: an embeddings call's bound", () => {
  it("has no output tokens and no maxTokens to need", () => {
    const use = {
      key: "ragEmbeddings.docs-rag",
      model: "m",
      purpose: ModelKind.Embeddings,
    } as const;
    expect(callBoundOf(use, directoryOf([OpenAiEmbeddingsProvider]))).toStrictEqual({
      time: seconds(30),
      tokens: 0,
      label: "1 × 30 s",
    });
  });
});
