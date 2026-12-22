/**
 * #1618 security review, Azure OpenAI: an Entra bearer comes over the connection's raw transport — never the
 * model's fetch, so it never opens its breaker; a completion follows no redirect and goes only to an https
 * endpoint (or to this machine); an api key or a header value the platform refuses is named by no value.
 */
import { describe, expect, it } from "vitest";
import { AzureAuth } from "../../../src/cloud/auth-descriptors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { secret } from "../../../src/environments/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { AzureHandler, type AzureProtocol } from "../../../src/models/azure/azure-handler.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { ModelProviderFailureError } from "../../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { MODEL, completion, fakeConnection } from "./azure.fixture.js";

const SECRET = "s3cr3t\nInjected: 1";
const AZURE_IMDS = "http://169.254.169.254/metadata/identity/oauth2/token";

const protocolOf = (auth: AzureAuth): AzureProtocol => ({
  auth,
  mode: "deployments",
  apiVersion: "2025-04-01-preview",
});
const API_KEY = protocolOf(AzureAuth.apiKey(secret("AZURE_OPENAI_API_KEY")));
const ENTRA = protocolOf(AzureAuth.entraId());

const request = (connection: ProviderConnection) => ({
  settings: { model: MODEL, temperature: 0, maxTokens: 10 },
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  connection,
});

/** A managed identity's endpoint: a token — or a failure while `down`. */
function managedIdentity(state: { down: boolean; asked: string[] }): typeof fetch {
  return (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    state.asked.push(url);
    return Promise.resolve(
      state.down
        ? new Response("unavailable", { status: 503 })
        : Response.json({ access_token: "bearer", expires_in: 3600 }),
    );
  };
}

/** A failure, sync or async, of building the model and calling it. */
const failureOf = async (run: () => Promise<unknown>): Promise<Error | undefined> =>
  await Promise.resolve()
    .then(run)
    .then(
      () => undefined,
      (error: unknown) => error as Error,
    );

describe("#1618 review: Azure's bearer on a transport of its own", () => {
  it("the managed identity's token is fetched over the raw transport: the model's fetch sees only completions", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);
    const identity = { down: false, asked: [] as string[] };

    await new AzureHandler(ENTRA)
      .chat(request({ ...connection, environment: {}, send: managedIdentity(identity) }))
      .invoke([new HumanMessage("hi")]);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("/chat/completions");
    expect(sent[0]?.headers.authorization).toBe("Bearer bearer");
    expect(identity.asked.map((url) => url.split("?")[0])).toEqual([AZURE_IMDS]);
  });

  it("a failing token endpoint never opens the model's breaker: once it is back, the call is made", async () => {
    const clock = new VirtualClock();
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "azure-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);
    const identity = { down: true, asked: [] as string[] };
    const chat = new AzureHandler(ENTRA).chat(
      request({
        ...connection,
        environment: {},
        clock,
        fetch: resilientFetch(
          {
            provider: "azure-test",
            timeout: seconds(20),
            maxStreamDuration: seconds(60),
            breaker,
            clock,
          },
          connection.fetch,
        ),
        send: managedIdentity(identity),
      }),
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // the identity endpoint's 503 is its outage: a failure that fails over, never one the model's breaker counts
      await expect(chat.invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
        ModelProviderFailureError,
      );
      await clock.advance(seconds(61));
    }
    identity.down = false;

    await chat.invoke([new HumanMessage("hi")]);
    expect(sent).toHaveLength(1);
  });
});

describe("#1618 review: where a completion may go", () => {
  it("it follows no redirect", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    await new AzureHandler(API_KEY).chat(request(connection)).invoke([new HumanMessage("hi")]);

    expect(sent[0]?.redirect).toBe("error");
  });

  it.each([
    ["http://res.openai.azure.com", false],
    ["ftp://res.openai.azure.com", false],
    ["https://apim.example.com/openai-gateway", true],
    ["http://localhost:8080", true],
    ["http://127.0.0.1:8080", true],
  ])("an endpoint of %s: %s", async (baseUrl, allowed) => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, baseUrl }))
        .invoke([new HumanMessage("hi")]),
    );

    if (allowed) expect(failure).toBeUndefined();
    else {
      expect(failure?.message).toBe(
        "azure-test: endpoint must be an https URL (http only to localhost, 127.0.0.1 or [::1])",
      );
      expect(sent).toHaveLength(0);
    }
  });

  it("an api key a header cannot carry is refused naming AzureAuth.apiKey, the value nowhere", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, apiKey: SECRET }))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure?.message).toBe(
      "AzureAuth.apiKey holds a character a header cannot carry (only printable ASCII)",
    );
    expect(JSON.stringify(failure) + String(failure?.stack)).not.toContain("s3cr3t");
    expect(sent).toHaveLength(0);
  });

  it("a header value the platform refuses is named by no value, with no cause", async () => {
    const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

    const failure = await failureOf(() =>
      new AzureHandler(API_KEY)
        .chat(request({ ...connection, headers: { "x-trace": SECRET } }))
        .invoke([new HumanMessage("hi")]),
    );

    expect(failure?.message).toBe(
      "Azure OpenAI: a request header holds a character a header cannot carry",
    );
    expect(failure?.cause).toBeUndefined();
    expect(JSON.stringify(failure) + String(failure?.stack)).not.toContain("s3cr3t");
    expect(sent).toHaveLength(0);
  });

  it.each([".", ".."])(
    "a deployment %s is refused: it would be resolved away",
    async (deployment) => {
      const { connection, sent } = fakeConnection([completion({ content: "hi" })]);

      const failure = await failureOf(() =>
        new AzureHandler(API_KEY)
          .chat({
            ...request(connection),
            settings: { model: deployment, temperature: 0, maxTokens: 10 },
          })
          .invoke([new HumanMessage("hi")]),
      );

      expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
      expect(sent).toHaveLength(0);
    },
  );
});
