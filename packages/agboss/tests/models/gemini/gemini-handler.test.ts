/**
 * #1518: the handler that speaks Gemini over a connection — how each flavour authenticates, which token
 * endpoint a Vertex key goes to, when a refused credential is renewed — and the URL and headers of a request.
 */
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching } from "../../../src/models/prompt-caching.js";
import { Reasoning } from "../../../src/models/reasoning.js";
import { GeminiApiError } from "../../../src/models/gemini/gemini-api.js";
import { GcpAuth } from "../../../src/cloud/auth-descriptors.js";
import { secret } from "../../../src/environments/secret.js";
import { AI_STUDIO, GeminiHandler } from "../../../src/models/gemini/gemini-handler.js";
import { vertexFlavourOf } from "../../../src/models/gemini/vertex-flavour.js";
import { methodUrlOf } from "../../../src/models/gemini/gemini-transport.js";
import {
  answer,
  json,
  present,
  scripted,
  serviceAccountJson,
  settingsOf,
  token,
  type Scripted,
} from "./gemini.fixture.js";
import { VirtualClock } from "../../../src/testing/clock.js";

/** Vertex AI with a service-account key, as `credentials` of the driver is. */
const VERTEX = vertexFlavourOf(GcpAuth.serviceAccount(secret("KEY")));

const BASE = "https://api.test/v1";
const API = "https://api.test/v1/models/gemini-2.5-flash:generateContent";

const connectionOf = (
  send: typeof fetch,
  extra: Partial<ProviderConnection> = {},
): ProviderConnection => ({
  provider: "p",
  baseUrl: BASE,
  apiKey: "KEY",
  fetch: send,
  send,
  ...extra,
});

const chat = (handler: GeminiHandler, connection: ProviderConnection) =>
  handler.chat({
    settings: settingsOf("p"),
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    connection,
  });

const failureOf = async (work: () => unknown): Promise<Error> => {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the work did not fail");
};

const ok = json(answer([{ text: "hi" }]));
const ask = (model: ReturnType<typeof chat>) => model.invoke([new HumanMessage("x")]);
const isToken = (url: string) => url.includes("token");

/** A script for a Vertex run: a token endpoint and an API, told apart by URL. */
const vertexScript = (tokens: string[], api: Scripted[]) => {
  let at = 0;
  let calls = 0;
  return scripted((url) => {
    if (isToken(url)) return token(tokens[Math.min(at++, tokens.length - 1)]);
    return present(api[Math.min(calls++, api.length - 1)], "a scripted answer");
  });
};

const KEY_WITH_URI = (uri: string) => serviceAccountJson({ token_uri: uri });
const NO_URI = JSON.stringify({
  ...JSON.parse(serviceAccountJson()),
  token_uri: undefined,
});

describe("#1518: AI Studio's request", () => {
  it("is a POST of JSON with the key in x-goog-api-key, to the model's method", async () => {
    const stub = scripted([ok]);

    await ask(chat(new GeminiHandler(AI_STUDIO), connectionOf(stub.fetch)));

    expect(stub.seen[0]).toMatchObject({
      method: "POST",
      url: API,
      headers: { "content-type": "application/json", "x-goog-api-key": "KEY" },
      hasSignal: false,
    });
  });

  it("carries the driver's own headers, which never replace the credential", async () => {
    const stub = scripted([ok]);
    const connection = connectionOf(stub.fetch, {
      headers: { "x-team": "payments", "x-goog-api-key": "FAKE" },
    });

    await ask(chat(new GeminiHandler(AI_STUDIO), connection));

    expect(stub.seen[0]?.headers["x-team"]).toBe("payments");
    expect(stub.seen[0]?.headers["x-goog-api-key"]).toBe("KEY");
  });

  it("carries the caller's abort signal", async () => {
    const stub = scripted([ok]);
    const model = chat(new GeminiHandler(AI_STUDIO), connectionOf(stub.fetch));

    await model.invoke([new HumanMessage("x")], { signal: new AbortController().signal });

    expect(stub.seen[0]?.hasSignal).toBe(true);
  });

  it("with no key is refused, naming the provider and no secret", async () => {
    const stub = scripted([ok]);
    const model = chat(
      new GeminiHandler(AI_STUDIO),
      connectionOf(stub.fetch, { apiKey: undefined }),
    );

    expect((await failureOf(() => ask(model))).message).toBe(
      "p: GeminiDriver has no API key (its secret is not set)",
    );
    expect(stub.seen).toHaveLength(0);
  });

  it("a refused key is no key to renew: one request, the API's refusal", async () => {
    const stub = scripted([
      json({ error: { code: 401, status: "UNAUTHENTICATED", message: "no" } }, 401),
    ]);

    const error = await failureOf(() =>
      ask(chat(new GeminiHandler(AI_STUDIO), connectionOf(stub.fetch))),
    );

    expect(error).toBeInstanceOf(GeminiApiError);
    expect((error as GeminiApiError).status).toBe(401);
    expect(stub.seen).toHaveLength(1);
  });

  it("tells credentialRefused only when the API says the key is invalid, passing the sent key", async () => {
    const refused: string[] = [];
    const invalidStub = scripted([
      json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API_KEY_INVALID" } }, 400),
    ]);
    await failureOf(() =>
      ask(
        chat(
          new GeminiHandler(AI_STUDIO),
          connectionOf(invalidStub.fetch, {
            credentialRefused: (credential) => {
              refused.push(credential);
            },
          }),
        ),
      ),
    );
    expect(refused).toEqual(["KEY"]);

    const otherRefused: string[] = [];
    const badReqStub = scripted([
      json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "bad prompt" } }, 400),
    ]);
    await failureOf(() =>
      ask(
        chat(
          new GeminiHandler(AI_STUDIO),
          connectionOf(badReqStub.fetch, {
            credentialRefused: (credential) => {
              otherRefused.push(credential);
            },
          }),
        ),
      ),
    );
    expect(otherRefused).toEqual([]);
  });
});

describe("#1518: the URL of a method", () => {
  it("is the model's under the endpoint, with or without a closing slash, the stream asking for SSE", () => {
    expect(methodUrlOf("https://x.test/v1", "gemini-2.5-flash", "generateContent")).toBe(
      "https://x.test/v1/models/gemini-2.5-flash:generateContent",
    );
    expect(
      methodUrlOf("https://x.test/v1/", "models/gemini-2.5-flash", "streamGenerateContent"),
    ).toBe("https://x.test/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(methodUrlOf("https://x.test/v1//", "m", "generateContent")).toBe(
      "https://x.test/v1//models/m:generateContent",
    );
  });

  it("refuses a model name that is a path or a query, showing at most 80 characters of it", () => {
    const bad = `x/${"y".repeat(200)}`;

    const message = (() => {
      try {
        methodUrlOf(BASE, bad, "generateContent");
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    })();

    expect(message).toBe(`the Gemini model name "x/${"y".repeat(78)}" is not a model id`);
  });
});

describe("#1518: Vertex's token endpoint", () => {
  const exchangeUrlOf = async (apiKey: string, parameters?: Record<string, string>) => {
    const stub = vertexScript(["t"], [ok]);
    const connection = connectionOf(stub.fetch, {
      apiKey,
      ...(parameters === undefined ? {} : { parameters }),
    });

    await ask(chat(new GeminiHandler(VERTEX), connection));

    return stub.seen.map((request) => request.url);
  };

  it("is the driver's tokenUrl, else the key's own token_uri, else Google's", async () => {
    expect(
      (
        await exchangeUrlOf(KEY_WITH_URI("https://key.test/token"), {
          tokenUrl: "https://own.test/token",
        })
      )[0],
    ).toBe("https://own.test/token");
    expect((await exchangeUrlOf(KEY_WITH_URI("https://key.test/token"), {}))[0]).toBe(
      "https://key.test/token",
    );
    expect((await exchangeUrlOf(KEY_WITH_URI("https://key.test/token")))[0]).toBe(
      "https://key.test/token",
    );
    expect((await exchangeUrlOf(NO_URI))[0]).toBe("https://oauth2.googleapis.com/token");
  });

  it.each([
    ["an http URL", "http://own.test/token"],
    ["a URL that is none", "not a url"],
    ["a file URL", "file:///token"],
  ])("%s is refused: a signed assertion goes over https only", async (_name, url) => {
    const stub = vertexScript(["t"], [ok]);
    const connection = connectionOf(stub.fetch, {
      apiKey: serviceAccountJson(),
      parameters: { tokenUrl: url },
    });

    const error = await failureOf(() => chat(new GeminiHandler(VERTEX), connection));

    expect(error.message).toBe("GCP credentials: the token endpoint must be an https URL");
    expect(stub.seen).toHaveLength(0);
  });

  it("with no service-account key is refused, naming the provider", async () => {
    const stub = vertexScript(["t"], [ok]);

    const error = await failureOf(() =>
      chat(new GeminiHandler(VERTEX), connectionOf(stub.fetch, { apiKey: undefined })),
    );

    expect(error.message).toBe(
      "p: VertexGeminiDriver has no service-account key (its secret is not set)",
    );
  });
});

describe("#1518: a refused bearer token", () => {
  it("is renewed once, and the call is sent again with the new one", async () => {
    const stub = vertexScript(
      ["t1", "t2"],
      [json({ error: { code: 401, status: "UNAUTHENTICATED", message: "expired" } }, 401), ok],
    );
    const connection = connectionOf(stub.fetch, {
      apiKey: serviceAccountJson(),
      clock: new VirtualClock(),
    });

    const message = await ask(chat(new GeminiHandler(VERTEX), connection));

    expect(message.text).toBe("hi");
    const calls = stub.seen.filter((request) => !isToken(request.url));
    expect(calls.map((call) => call.headers.authorization)).toEqual(["Bearer t1", "Bearer t2"]);
    expect(stub.seen.filter((request) => isToken(request.url))).toHaveLength(2);
  });

  it("is renewed once only: a second refusal is the answer", async () => {
    const stub = vertexScript(
      ["t1", "t2", "t3"],
      [json({ error: { code: 401, status: "UNAUTHENTICATED", message: "no" } }, 401)],
    );
    const connection = connectionOf(stub.fetch, { apiKey: serviceAccountJson() });

    const error = await failureOf(() => ask(chat(new GeminiHandler(VERTEX), connection)));

    expect((error as GeminiApiError).status).toBe(401);
    expect(stub.seen.filter((request) => !isToken(request.url))).toHaveLength(2);
    expect(stub.seen.filter((request) => isToken(request.url))).toHaveLength(2);
  });

  it("a refusal that is no 401 is not a reason to renew", async () => {
    const stub = vertexScript(
      ["t1", "t2"],
      [json({ error: { code: 403, status: "PERMISSION_DENIED", message: "no" } }, 403)],
    );
    const connection = connectionOf(stub.fetch, { apiKey: serviceAccountJson() });

    const error = await failureOf(() => ask(chat(new GeminiHandler(VERTEX), connection)));

    expect((error as GeminiApiError).status).toBe(403);
    expect(stub.seen.filter((request) => !isToken(request.url))).toHaveLength(1);
  });

  it("a 401 with no body is renewed like the others", async () => {
    const stub = vertexScript(["t1", "t2"], [new Response(null, { status: 401 }), ok]);
    const connection = connectionOf(stub.fetch, { apiKey: serviceAccountJson() });

    expect((await ask(chat(new GeminiHandler(VERTEX), connection))).text).toBe("hi");
  });
});

describe("#1518: one token source per connection", () => {
  it("two models on one connection share one exchange; another connection has its own", async () => {
    const stub = vertexScript(["t1", "t2"], [ok]);
    const handler = new GeminiHandler(VERTEX);
    const connection = connectionOf(stub.fetch, {
      apiKey: serviceAccountJson(),
      clock: new VirtualClock(),
    });

    await ask(chat(handler, connection));
    await ask(chat(handler, connection));
    expect(stub.seen.filter((request) => isToken(request.url))).toHaveLength(1);

    await ask(chat(handler, { ...connection }));
    expect(stub.seen.filter((request) => isToken(request.url))).toHaveLength(2);
  });
});

describe("#1518: the capabilities a handler gives", () => {
  const connection = (apiKey: string | undefined) => connectionOf(scripted([ok]).fetch, { apiKey });

  it("a Gemini chat model has them, any other none — with no request", async () => {
    const stub = scripted([ok]);
    const handler = new GeminiHandler(AI_STUDIO);

    expect(
      await handler.capabilities("gemini-2.5-flash", connectionOf(stub.fetch as never)),
    ).toMatchObject({
      model: "gemini-2.5-flash",
    });
    expect(
      await handler.capabilities("gemini-embedding-001", connectionOf(stub.fetch as never)),
    ).toBeUndefined();
    expect(stub.seen).toHaveLength(0);
  });

  it("on AI Studio the key is never read as a service account", async () => {
    expect(
      await new GeminiHandler(AI_STUDIO).capabilities("gemini-2.5-flash", connection("not json")),
    ).toBeDefined();
  });

  it("on Vertex a key that is no service account fails the check, and a good one or none passes", async () => {
    const handler = new GeminiHandler(VERTEX);

    await expect(async () =>
      handler.capabilities("gemini-2.5-flash", connection("not json")),
    ).rejects.toThrow("the secret is not JSON");
    expect(
      await handler.capabilities("gemini-2.5-flash", connection(serviceAccountJson())),
    ).toBeDefined();
    expect(await handler.capabilities("gemini-2.5-flash", connection(undefined))).toBeDefined();
  });
});
