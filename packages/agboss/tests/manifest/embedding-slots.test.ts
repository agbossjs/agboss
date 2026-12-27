/** #1519: the build manifest's slot of a knowledge base's embedding model. */
import { describe, expect, it } from "vitest";
import { embeddingSlotsOf } from "../../src/manifest/embedding-slots.js";
import {
  GeminiEmbeddingsProvider,
  OpenAiEmbeddingsProvider,
} from "../models/embeddings/embeddings.fixture.js";

const workflowOf = (
  embeddings: unknown,
  providers: readonly unknown[] = [OpenAiEmbeddingsProvider],
) => ({ config: { name: "docs-workflow" }, modelProviders: providers, embeddings }) as never;

describe("#1519: <workflow>/embeddings:<rag>", () => {
  it("names the provider that serves the model and the dimensions as its parameter", () => {
    expect(
      embeddingSlotsOf(workflowOf([{ name: "docs-rag", model: "m", dimensions: 8 }])),
    ).toStrictEqual([
      [
        "docs-workflow/embeddings:docs-rag",
        { model: "m", modelProvider: "openai-embeddings-provider", parameters: { dimensions: 8 } },
      ],
    ]);
  });

  it("no dimensions, no parameter; an unserved model keeps the name it gave", () => {
    expect(
      embeddingSlotsOf(
        workflowOf(
          [
            { name: "a-rag", model: "m", modelProvider: "nowhere" },
            { name: "b-rag", model: "m" },
          ],
          [OpenAiEmbeddingsProvider, GeminiEmbeddingsProvider],
        ),
      ),
    ).toStrictEqual([
      ["docs-workflow/embeddings:a-rag", { model: "m", modelProvider: "nowhere", parameters: {} }],
      ["docs-workflow/embeddings:b-rag", { model: "m", modelProvider: undefined, parameters: {} }],
    ]);
  });

  it("a workflow with no embeddings has no slot", () => {
    const noProviders = (embeddings: unknown) =>
      ({ config: { name: "docs-workflow" }, modelProviders: undefined, embeddings }) as never;
    expect(embeddingSlotsOf(noProviders(undefined))).toStrictEqual([]);
    expect(embeddingSlotsOf(noProviders([]))).toStrictEqual([]);
  });
});
