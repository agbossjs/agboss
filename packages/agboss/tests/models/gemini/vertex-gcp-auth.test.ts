/**
 * #1618 (review I-5): `VertexGeminiDriver` and `VertexGeminiEmbeddingsDriver` take `auth: GcpAuth` — a service-account
 * key or the workload's identity from the metadata server — with the scopes, timeouts and token endpoint of the
 * descriptor; the 0.1.3 `credentials` / `tokenUrl` stay as the shorthand of a service account; the token requests
 * go over the connection's raw transport, never the model's retries, rate limit or breaker.
 */
import { describe, expect, it } from "vitest";
import { GcpAuth } from "../../../src/cloud/auth-descriptors.js";
import { LiveEmbeddings } from "../../../src/components/embeddings.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { env } from "../../../src/environments/env-readers.js";
import { secret } from "../../../src/environments/secret.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { createProviderGateway } from "../../../src/llm/gateway.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import { ModelCost } from "../../../src/models/cost.js";
import { VertexGeminiEmbeddingsDriver } from "../../../src/models/embeddings/embeddings-drivers.js";
import { GeminiHandler } from "../../../src/models/gemini/gemini-handler.js";
import { vertexFlavourOf } from "../../../src/models/gemini/vertex-flavour.js";
import { CLOUD_PLATFORM_SCOPE } from "../../../src/models/gemini/vertex-jwt-auth.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { ModelProvider, PromptCaching, Reasoning } from "../../../src/models/index.js";
import { modelProviderOf } from "../../../src/models/model-provider.decorator.js";
import type { ModelProviderType } from "../../../src/models/model-provider.decorator.js";
import { VertexGeminiDriver } from "../../../src/models/model-drivers.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { ModelProviderFailureError } from "../../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds, usd } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { inStepFrame, serviceOver } from "../embeddings/embeddings.fixture.js";
import {
  ENV,
  TOKEN_URL,
  answer,
  json,
  scripted,
  serviceAccountJson,
  settingsOf,
  token,
  PRICES,
} from "./gemini.fixture.js";

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts";
const SCOPE_A = "https://www.googleapis.com/auth/generative-language";
const SCOPE_B = "https://www.googleapis.com/auth/pubsub";
const where = { project: "test-project", location: "us-central1" };

const common = {
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  cost: ModelCost.fromPrices(PRICES),
};

@ModelProvider({
  ...common,
  name: "workload-provider",
  description: "Vertex AI, the workload's identity, one scope",
  driver: VertexGeminiDriver({ ...where, auth: GcpAuth.workloadIdentity({ scopes: [SCOPE_A] }) }),
})
class WorkloadProvider {}

@ModelProvider({
  ...common,
  name: "default-provider",
  description: "Vertex AI, no auth given",
  driver: VertexGeminiDriver(where),
})
class DefaultProvider {}

@ModelProvider({
  ...common,
  name: "account-provider",
  description: "Vertex AI, a service account, two scopes",
  driver: VertexGeminiDriver({
    ...where,
    auth: GcpAuth.serviceAccount(secret("VERTEX_CREDENTIALS"), {
      tokenUrl: TOKEN_URL,
      scopes: [SCOPE_A, SCOPE_B],
    }),
  }),
})
class AccountProvider {}

@ModelProvider({
  ...common,
  name: "named-provider",
  description: "Vertex AI, a named service account of the workload",
  driver: VertexGeminiDriver({
    ...where,
    auth: GcpAuth.workloadIdentity({ serviceAccountEmail: env("GCP_SA") }),
  }),
})
class NamedProvider {}

/** A scripted Vertex: the metadata server, Google's token endpoint and the model API, told apart by URL. */
const vertexStub = () =>
  scripted((url) => {
    if (url.startsWith(METADATA)) return token("metadata-bearer");
    if (url === TOKEN_URL) return token("account-bearer");
    return json(answer([{ text: "hi" }]));
  });

const chatOn = async (provider: ModelProviderType, env: NodeJS.ProcessEnv = ENV) => {
  const stub = vertexStub();
  const gateway = createProviderGateway(ModelProviderDirectory.of([provider]), {
    env,
    calls: instanceCalls(),
    send: stub.fetch,
  });
  const message = await gateway
    .chatModel({
      user: { kind: "agent", agent: "scout" },
      settings: settingsOf(modelProviderOf(provider).name),
    })
    .invoke([new HumanMessage("hi")]);
  const [exchange, call] = stub.seen;
  return { exchange, call, seen: stub.seen, message };
};

describe("#1618 I-5: VertexGeminiDriver takes auth: GcpAuth", () => {
  it("workloadIdentity: the bearer comes from the metadata server, for the scopes asked", async () => {
    const { exchange, call, seen, message } = await chatOn(WorkloadProvider, {});

    expect(seen).toHaveLength(2);
    const url = new URL(exchange?.url ?? "");
    expect(url.origin + url.pathname).toBe(`${METADATA}/default/token`);
    expect(url.searchParams.get("scopes")).toBe(SCOPE_A);
    expect(exchange?.headers["metadata-flavor"]).toBe("Google");
    expect(call?.url).toContain("us-central1-aiplatform.googleapis.com/v1/projects/test-project");
    expect(call?.headers.authorization).toBe("Bearer metadata-bearer");
    expect(message.text).toBe("hi");
  });

  it("with neither auth nor credentials it is the workload's identity, for cloud-platform", async () => {
    const { exchange, call } = await chatOn(DefaultProvider, {});

    expect(new URL(exchange?.url ?? "").searchParams.get("scopes")).toBe(CLOUD_PLATFORM_SCOPE);
    expect(call?.headers.authorization).toBe("Bearer metadata-bearer");
  });

  it("workloadIdentity names the service account from its setting", async () => {
    const { exchange } = await chatOn(NamedProvider, {
      GCP_SA: "agent@p.iam.gserviceaccount.com",
    });

    expect(new URL(exchange?.url ?? "").pathname).toBe(
      "/computeMetadata/v1/instance/service-accounts/agent@p.iam.gserviceaccount.com/token",
    );
  });

  it("serviceAccount: the assertion is exchanged at the token URL for the scopes asked, and the bearer is used", async () => {
    const { exchange, call } = await chatOn(AccountProvider);

    expect(exchange?.url).toBe(TOKEN_URL);
    const assertion = new URLSearchParams(exchange?.raw).get("assertion") ?? "";
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString());
    expect(claims.scope).toBe(`${SCOPE_A} ${SCOPE_B}`);
    expect(call?.headers.authorization).toBe("Bearer account-bearer");
  });
});

describe("#1618 I-5: VertexGeminiEmbeddingsDriver takes auth: GcpAuth", () => {
  const predict = (url: string) => {
    if (url.startsWith(METADATA)) return token("metadata-bearer");
    if (url === TOKEN_URL) return token("account-bearer");
    return json({
      predictions: [{ embeddings: { values: [1], statistics: { token_count: 1 } } }],
    });
  };
  const embeddingsCost = ModelCost.fromPrices({
    "text-embedding-005": { inputPerMillion: usd(1), outputPerMillion: usd(0) },
  });

  @ModelProvider({
    name: "vertex-workload-embeddings",
    description: "Embeddings on Vertex AI, the workload's identity",
    driver: VertexGeminiEmbeddingsDriver({
      ...where,
      auth: GcpAuth.workloadIdentity({ scopes: [SCOPE_B] }),
    }),
    timeout: seconds(30),
    cost: embeddingsCost,
  })
  class WorkloadEmbeddings {}

  @ModelProvider({
    name: "vertex-account-embeddings",
    description: "Embeddings on Vertex AI, a service account",
    driver: VertexGeminiEmbeddingsDriver({
      ...where,
      auth: GcpAuth.serviceAccount(secret("VERTEX_CREDENTIALS"), {
        tokenUrl: TOKEN_URL,
        scopes: [SCOPE_B],
      }),
    }),
    timeout: seconds(30),
    cost: embeddingsCost,
  })
  class AccountEmbeddings {}

  it("workloadIdentity: the metadata server's bearer, for the scopes asked", async () => {
    const stub = scripted(predict);
    const embeddings = new LiveEmbeddings("docs", serviceOver([WorkloadEmbeddings], stub.fetch));

    await inStepFrame(() => embeddings.embedDocuments("text-embedding-005", ["a"]));

    expect(new URL(stub.seen[0]?.url ?? "").searchParams.get("scopes")).toBe(SCOPE_B);
    expect(stub.seen[1]?.url).toContain(":predict");
    expect(stub.seen[1]?.headers.authorization).toBe("Bearer metadata-bearer");
  });

  it("serviceAccount: the assertion for the scopes asked, and its bearer", async () => {
    const stub = scripted(predict);
    const embeddings = new LiveEmbeddings("docs", serviceOver([AccountEmbeddings], stub.fetch));

    await inStepFrame(() => embeddings.embedDocuments("text-embedding-005", ["a"]));

    const assertion = new URLSearchParams(stub.seen[0]?.raw).get("assertion") ?? "";
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString());
    expect(claims.scope).toBe(SCOPE_B);
    expect(stub.seen[1]?.headers.authorization).toBe("Bearer account-bearer");
  });
});

describe("#1618 I-5: what the options mean", () => {
  const key = secret("K");
  const make = {
    VertexGeminiDriver: (extra: object) => VertexGeminiDriver({ ...where, ...extra }),
    VertexGeminiEmbeddingsDriver: (extra: object) =>
      VertexGeminiEmbeddingsDriver({ ...where, ...extra }),
  };

  it.each(Object.keys(make) as (keyof typeof make)[])(
    "%s: auth with credentials, or with tokenUrl, is refused, never one picked",
    (factory) => {
      const auth = GcpAuth.workloadIdentity();
      const message = `${factory}: give auth, or credentials (with tokenUrl), not both`;

      expect(() => make[factory]({ auth, credentials: key })).toThrow(message);
      expect(() => make[factory]({ auth, tokenUrl: "https://t.test/token" })).toThrow(message);
      expect(() => make[factory]({ auth, credentials: key })).toThrow(ConfigError.ModelProvider);
    },
  );

  it.each(Object.keys(make) as (keyof typeof make)[])(
    "%s: a tokenUrl with no credentials has no key to exchange: refused",
    (factory) => {
      expect(() => make[factory]({ tokenUrl: "https://t.test/token" })).toThrow(
        `${factory}: tokenUrl needs credentials (or put it in GcpAuth.serviceAccount)`,
      );
    },
  );

  it.each(Object.keys(make) as (keyof typeof make)[])(
    "%s: credentials and tokenUrl are the shorthand of a service account; none is the workload's identity",
    (factory) => {
      const shorthand = make[factory]({ credentials: key, tokenUrl: "https://t.test/token" });
      const given = make[factory]({
        auth: GcpAuth.serviceAccount(key, { tokenUrl: "https://t.test/token" }),
      });
      const neither = make[factory]({});

      expect(shorthand.settings).toEqual(given.settings);
      expect(shorthand.auth).toBe("gcp-service-account");
      expect(shorthand.settings.apiKey).toBe(key);
      expect(shorthand.settings.parameters).toEqual({ ...where, tokenUrl: "https://t.test/token" });
      expect(neither.auth).toBe("gcp-workload-identity");
      expect(neither.settings.apiKey).toBeUndefined();
      expect(neither.settings.parameters).toEqual(where);
    },
  );

  it("the descriptor's own settings are read from the process: the service account's name", () => {
    const driver = VertexGeminiDriver({
      ...where,
      auth: GcpAuth.workloadIdentity({ serviceAccountEmail: env("GCP_SA") }),
    });

    expect(driver.settings.parameters).toEqual({
      ...where,
      serviceAccountEmail: env("GCP_SA"),
    });
  });
});

describe("#1618 I-5: the token requests are not the model's", () => {
  const connectionOf = (
    clock: VirtualClock,
    metadata: { down: boolean; asked: string[] },
    api: { sent: string[] },
  ): ProviderConnection => {
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "vertex-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const modelApi: typeof fetch = (input) => {
      api.sent.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return Promise.resolve(json(answer([{ text: "hi" }])));
    };
    const identity: typeof fetch = (input) => {
      metadata.asked.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return Promise.resolve(
        metadata.down ? new Response("down", { status: 503 }) : token("metadata-bearer"),
      );
    };
    return {
      provider: "vertex-test",
      baseUrl:
        "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/l/publishers/google",
      apiKey: undefined,
      clock,
      send: identity,
      fetch: resilientFetch(
        {
          provider: "vertex-test",
          timeout: seconds(20),
          maxStreamDuration: seconds(60),
          breaker,
          clock,
        },
        modelApi,
      ),
    };
  };

  it("a token endpoint that answers 503 spends no model attempt and never opens the model's breaker", async () => {
    const clock = new VirtualClock();
    const metadata = { down: true, asked: [] as string[] };
    const api = { sent: [] as string[] };
    const handler = new GeminiHandler(vertexFlavourOf(GcpAuth.workloadIdentity()));
    const chat = handler.chat({
      settings: settingsOf("p"),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection: connectionOf(clock, metadata, api),
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // the metadata server's 503 is its outage: it fails the call as one that fails over, not as the model's
      await expect(chat.invoke([new HumanMessage("x")])).rejects.toBeInstanceOf(
        ModelProviderFailureError,
      );
      await clock.advance(seconds(61));
    }
    metadata.down = false;

    expect((await chat.invoke([new HumanMessage("x")])).text).toBe("hi");
    expect(api.sent).toHaveLength(1);
    expect(metadata.asked.every((url) => url.startsWith(METADATA))).toBe(true);
  });

  it("a service account's exchange runs on the raw transport too: the model's fetch sees the API only", async () => {
    const clock = new VirtualClock();
    const metadata = { down: false, asked: [] as string[] };
    const api = { sent: [] as string[] };
    const handler = new GeminiHandler(
      vertexFlavourOf(GcpAuth.serviceAccount(secret("K"), { tokenUrl: TOKEN_URL })),
    );
    const connection = {
      ...connectionOf(clock, metadata, api),
      apiKey: serviceAccountJson(),
      parameters: { tokenUrl: TOKEN_URL },
    };

    await handler
      .chat({
        settings: settingsOf("p"),
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection,
      })
      .invoke([new HumanMessage("x")]);

    expect(metadata.asked).toEqual([TOKEN_URL]);
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]).toContain(":generateContent");
  });

  it("rotates the token source when a service-account key changes, and reports invalid_grant via credentialRefused", async () => {
    const clock = new VirtualClock();
    const key1 = serviceAccountJson({ client_email: "one@p.iam.gserviceaccount.com" });
    const key2 = serviceAccountJson({ client_email: "two@p.iam.gserviceaccount.com" });
    const assertions: string[] = [];
    const refused: string[] = [];
    let currentKey = key1;
    let tokenCalls = 0;
    const identity: typeof fetch = (_input, init) => {
      tokenCalls += 1;
      const assertion =
        new URLSearchParams(typeof init?.body === "string" ? init.body : "").get("assertion") ?? "";
      const claims = JSON.parse(
        Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString(),
      ) as { iss?: string };
      if (claims.iss !== undefined) assertions.push(claims.iss);
      if (tokenCalls >= 2)
        return Promise.resolve(json({ error: "invalid_grant", error_description: "revoked" }, 400));
      return Promise.resolve(token(`bearer-${String(tokenCalls)}`));
    };
    const api: typeof fetch = () => Promise.resolve(json(answer([{ text: "ok" }])));
    const handler = new GeminiHandler(
      vertexFlavourOf(GcpAuth.serviceAccount(secret("K"), { tokenUrl: TOKEN_URL })),
    );
    const connection: ProviderConnection = {
      provider: "vertex-test",
      baseUrl:
        "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/l/publishers/google",
      get apiKey() {
        return currentKey;
      },
      parameters: { tokenUrl: TOKEN_URL },
      clock,
      send: identity,
      fetch: api,
      credentialRefused: (credential) => {
        refused.push(credential);
      },
    };
    const chat = handler.chat({
      settings: settingsOf("p"),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    });

    await chat.invoke([new HumanMessage("first")]);
    currentKey = key2;
    await expect(chat.invoke([new HumanMessage("second")])).rejects.toThrow(/invalid_grant/);

    expect(assertions).toEqual(["one@p.iam.gserviceaccount.com", "two@p.iam.gserviceaccount.com"]);
    expect(refused).toEqual([key2]);

    // without credentialRefused, invalid_grant still rejects without throwing a TypeError
    const noCallbackConnection: ProviderConnection = {
      ...connection,
      credentialRefused: undefined,
    };
    await expect(
      handler
        .chat({
          settings: settingsOf("p"),
          reasoning: Reasoning.off(),
          promptCaching: PromptCaching.off(),
          connection: noCallbackConnection,
        })
        .invoke([new HumanMessage("third")]),
    ).rejects.toThrow(/invalid_grant/);
  });

  it("workload-identity ignores connection.apiKey in both check and token caching", async () => {
    const clock = new VirtualClock();
    const metadata = { down: false, asked: [] as string[] };
    const api = { sent: [] as string[] };
    let currentKey = "not-even-json-1";
    const handler = new GeminiHandler(vertexFlavourOf(GcpAuth.workloadIdentity()));
    const connection: ProviderConnection = {
      ...connectionOf(clock, metadata, api),
      get apiKey() {
        return currentKey;
      },
    };

    expect(await handler.capabilities("gemini-2.5-flash", connection)).toBeDefined();

    const chat = handler.chat({
      settings: settingsOf("p"),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    });
    await chat.invoke([new HumanMessage("first")]);
    currentKey = "not-even-json-2";
    await chat.invoke([new HumanMessage("second")]);

    expect(metadata.asked).toHaveLength(1);
    expect(api.sent).toHaveLength(2);
  });
});
