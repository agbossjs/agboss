/** #1519: an embeddings provider has no fallback: another model's vectors do not match the index. */
import { describe, expect, it } from "vitest";
import { ModelProvider } from "../../src/models/index.js";
import { OpenAiCompatibleEmbeddingsDriver } from "../../src/models/embeddings/embeddings-drivers.js";
import { providerFallbackViolations } from "../../src/models/provider-mode-rules.js";
import { seconds } from "../../src/units/index.js";
import { OllamaEmbeddingsProvider } from "./embeddings/embeddings.fixture.js";

@ModelProvider({
  name: "falling-embeddings-provider",
  description: "Falls back",
  driver: OpenAiCompatibleEmbeddingsDriver({ baseUrl: "https://x.test/v1" }),
  timeout: seconds(30),
  fallback: OllamaEmbeddingsProvider,
})
class FallingProvider {}

describe("#1519: [model.incompatible-fallback-provider] for an embeddings provider's fallback", () => {
  it("names the provider, its class and its fallback, in the application's scope", () => {
    expect(providerFallbackViolations("app", [FallingProvider])).toStrictEqual([
      {
        code: "model.incompatible-fallback-provider",
        message:
          "falling-embeddings-provider (FallingProvider) is an embeddings provider and falls back to ollama-embeddings-provider (OllamaEmbeddingsProvider) — another model's vectors do not match the index: leave out fallback",
        nodes: ["app"],
      },
    ]);
    expect(providerFallbackViolations("app", [OllamaEmbeddingsProvider])).toStrictEqual([]);
  });
});
