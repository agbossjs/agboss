/**
 * #1609: every address `agboss describe` prints — a model or embeddings driver's, an A2A agent's — is shown by its scheme, host, port and
 * path, enough to tell two endpoints apart, and without the login, the query and the fragment a URL may hold a credential in.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { a2aAgentLines } from "../../src/describe/a2a-agents.js";
import { shownAddressOf } from "../../src/models/model-driver.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { env, secret } from "../../src/index.js";
import {
  AzureOpenAIDriver,
  AzureOpenAIEmbeddingsDriver,
} from "../../src/models/azure/azure-drivers.js";
import {
  GeminiEmbeddingsDriver,
  OpenAiCompatibleEmbeddingsDriver,
} from "../../src/models/embeddings/embeddings-drivers.js";
import { GeminiDriver } from "../../src/models/gemini/gemini-drivers.js";
import {
  AnthropicDriver,
  DecisionsDriver,
  OpenAiCompatibleDriver,
  OpenRouterDriver,
} from "../../src/models/model-drivers.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const GIVEN = "https://user:PLANTED@gateway.example:8443/team/v1?key=PLANTED#PLANTED";
const SHOWN = "https://gateway.example:8443/team/v1";
const apiKey = secret("K");
const auth = AzureAuth.apiKey(apiKey);

describe("#1609: an address as describe shows it", () => {
  it.each([
    [OpenAiCompatibleDriver({ baseUrl: GIVEN }), `openai-compatible ${SHOWN}`],
    [OpenRouterDriver({ baseUrl: GIVEN, apiKey }), `openrouter ${SHOWN}`],
    [DecisionsDriver({ baseUrl: GIVEN }), `decisions ${SHOWN}`],
    [AnthropicDriver({ baseUrl: GIVEN, apiKey }), `anthropic ${SHOWN}`],
    [GeminiDriver({ baseUrl: GIVEN, apiKey }), `gemini ${SHOWN}`],
    [AzureOpenAIDriver({ endpoint: GIVEN, auth }), `azure-openai ${SHOWN} (`],
    [AzureOpenAIEmbeddingsDriver({ endpoint: GIVEN, auth }), `azure-openai-embeddings ${SHOWN} (`],
    [OpenAiCompatibleEmbeddingsDriver({ baseUrl: GIVEN }), `openai-compatible-embeddings ${SHOWN}`],
    [GeminiEmbeddingsDriver({ baseUrl: GIVEN, apiKey }), `gemini-embeddings ${SHOWN}`],
  ])("a driver is described without them: %#", (driver, described) => {
    expect(driver.describes).toContain(described);
    expect(driver.describes).not.toContain("PLANTED");
  });

  it("an A2A agent is described without them", async () => {
    @A2AAgent({
      name: "peer-a2a-agent",
      url: GIVEN,
      input: WorkflowStartTextDto,
      output: WorkflowStartTextDto,
      costPerCall: usd(0),
    })
    class PeerAgent extends A2AClient<WorkflowStartTextDto, WorkflowStartTextDto> {}
    @Application({
      name: "shown-addresses-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      budgets: TEST_BUDGETS,
      providers: [PeerAgent],
    })
    class ShownApplication {}

    const lines = a2aAgentLines(
      await applicationOf(ShownApplication, { withoutIdempotencyKeys: true }),
    );
    expect(lines).toEqual([
      "a2a agents",
      `  peer-a2a-agent → ${SHOWN} · mesh: not guaranteed (foreign peer)`,
    ]);
  });

  it("keeps a plain address as it is, names an env(…), and shows no text that is no web address", () => {
    expect(shownAddressOf("https://api.example.com")).toBe("https://api.example.com");
    expect(shownAddressOf("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1/");
    expect(shownAddressOf(env("GATEWAY_URL"))).toBe("$GATEWAY_URL");
    // an unescaped "/" in a login ends the host early, and the rest of the login reads as the path
    expect(shownAddressOf("https://user/PLANTED@gateway.example/v1")).toBe("(invalid address)");
    expect(shownAddressOf("https://gateway.example/v1/@PLANTED")).toBe("(invalid address)");
    expect(shownAddressOf("https://gateway.example/v1/%40me")).toBe(
      "https://gateway.example/v1/%40me",
    );
    expect(shownAddressOf("PLANTED")).toBe("(invalid address)");
    // `user:` reads as a scheme
    expect(shownAddressOf("user:PLANTED@gateway.example")).toBe("(invalid address)");
    expect(shownAddressOf("xhttps://gateway.example/v1")).toBe("(invalid address)");
    expect(shownAddressOf("httpsx://gateway.example/v1")).toBe("(invalid address)");
  });
});
