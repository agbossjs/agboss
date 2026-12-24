/**
 * #1619: what a refusal of a provider condemns — the credential the refused request carried, never a secret nobody refused —,
 * which refusals are one (a 401, and Google's 400 of a key or of the grant it signs), and that a server that echoes a secret in
 * its refusal puts it in no error.
 */
import { setImmediate as turn } from "node:timers/promises";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth } from "../../src/cloud/auth-descriptors.js";
import { processEnvWith } from "../../src/environments/overrides.js";
import { secret, type Secret } from "../../src/environments/secret.js";
import {
  SecretRotationManager,
  type SecretBinding,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import { HumanMessage } from "../../src/langchain-adapter/index.js";
import { AzureOpenAIDriver } from "../../src/models/azure/azure-drivers.js";
import { BedrockDriver } from "../../src/models/bedrock/bedrock-drivers.js";
import { connectionOf } from "../../src/models/connections.js";
import { GeminiEmbeddingsDriver } from "../../src/models/embeddings/embeddings-drivers.js";
import { GeminiDriver, VertexGeminiDriver } from "../../src/models/gemini/gemini-drivers.js";
import type { ProviderConnection } from "../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../src/models/index.js";
import { driverHandlerOf, type ModelDriver } from "../../src/models/model-driver.js";
import { AnthropicDriver, OpenAiCompatibleDriver } from "../../src/models/model-drivers.js";
import {
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../src/models/model-provider.decorator.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  MODEL as BEDROCK_MODEL,
  eventStream,
  exceptionFrame,
  frame,
  textFrames,
} from "./bedrock/bedrock.fixture.js";
import { serviceAccountJson, StudioProvider, TOKEN_URL } from "./gemini/gemini.fixture.js";

const key = secret("REFUSED_KEY");
const team = secret("REFUSED_TEAM");

const settled = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await turn();
};

/** A store of one secret: what it holds, how often it was asked, whether it is down. */
function storeOf(value: string) {
  const state = { value, asked: 0, isDown: false };
  const provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve: () => {
      state.asked += 1;
      return state.isDown
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ value: state.value });
    },
  };
  return { state, provider };
}
type Store = ReturnType<typeof storeOf>;

/** A driver's connection over secrets that rotate, each in a store of its own. */
async function liveOver(
  driver: ModelDriver,
  bound: readonly (readonly [unknown, Store])[],
  send: typeof fetch,
) {
  const clock = new VirtualClock();
  const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
  const bindings = new Map(
    bound.map(([ref, store], index): [SecretBinding, unknown] => [
      {
        key: `key${String(index)}`,
        provider: store.provider,
        secretId: "s",
        refreshInterval: minutes(15),
      },
      ref,
    ]),
  );
  const held = await manager.start([...bindings.keys()]);
  const live = new Map<unknown, Secret>(
    [...held].map(([binding, value]) => [bindings.get(binding), value]),
  );
  const connection = connectionOf(
    {
      ...modelProviderOf(StudioProvider),
      driver,
      retryPolicy: undefined,
    } as KeptModelProviderOptions,
    { env: processEnvWith({}, [], live), requireKeys: true, send, clock },
  );
  return { clock, manager, connection };
}

const chat = (
  driver: ModelDriver,
  connection: ProviderConnection,
  model = "gpt-4.1",
): Promise<unknown> =>
  Promise.resolve(
    driverHandlerOf(driver)
      .chat?.({
        settings: { model, temperature: 0, maxTokens: 5 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection,
      })
      .invoke([new HumanMessage("hi")]),
  );

/** One call that fails, and what the stores do of it. */
async function refusedOnce(call: Promise<unknown>): Promise<unknown> {
  const failure = await call.then(
    () => undefined,
    (error: unknown) => error,
  );
  await settled();
  expect(failure).toBeInstanceOf(Error);
  return failure;
}

describe("#1619: a refusal withholds only the credential the call used", () => {
  const driver = OpenAiCompatibleDriver({
    baseUrl: "https://llm.test/v1",
    apiKey: key,
    headers: { "x-team": team },
  });

  it("a header secret nobody refused is served on while its store is down; the refused key is renewed", async () => {
    const [keyStore, teamStore] = [storeOf("k1"), storeOf("team-valid")];
    let sent = 0;
    const { manager, connection } = await liveOver(
      driver,
      [
        [key, keyStore],
        [team, teamStore],
      ],
      () => {
        sent += 1;
        return Promise.resolve(new Response("{}", { status: 401 }));
      },
    );
    keyStore.state.value = "k2";
    teamStore.state.isDown = true;

    await refusedOnce(chat(driver, connection));

    expect(connection.apiKey).toBe("k2");
    expect(teamStore.state.asked).toBe(2);
    expect(connection.headers?.["x-team"]).toBe("team-valid");
    await refusedOnce(chat(driver, connection));
    expect(sent).toBe(2);
    await manager.close();
  });

  it("the refused key itself is withheld while its store is down, and served again once an answer accepts it", async () => {
    const keyStore = storeOf("k1");
    const plain = OpenAiCompatibleDriver({ baseUrl: "https://llm.test/v1", apiKey: key });
    let release = (): void => undefined;
    const late = new Promise<Response>((resolve) => {
      release = () => {
        resolve(new Response("{}", { status: 200 }));
      };
    });
    let status = 0;
    const { manager, connection } = await liveOver(plain, [[key, keyStore]], () =>
      status === 0 ? late : Promise.resolve(new Response("{}", { status })),
    );
    const headers = { authorization: "Bearer k1" };
    const accepted = connection.fetch("https://llm.test/v1/chat", { method: "POST", headers });
    await settled();
    status = 401;
    keyStore.state.isDown = true;

    await connection.fetch("https://llm.test/v1/chat", { method: "POST", headers });
    await settled();
    expect(() => connection.apiKey).toThrow();

    release();
    await accepted;
    expect(connection.apiKey).toBe("k1");
    await manager.close();
  });

  it("a value rotated while the request was made is not blamed for the old one it carried", async () => {
    const keyStore = storeOf("k2");
    const plain = OpenAiCompatibleDriver({ baseUrl: "https://llm.test/v1", apiKey: key });
    const { manager, connection } = await liveOver(plain, [[key, keyStore]], () =>
      Promise.resolve(new Response("{}", { status: 401 })),
    );
    keyStore.state.isDown = true;

    await connection.fetch("https://llm.test/v1/chat", {
      method: "POST",
      headers: { authorization: "Bearer k1" },
    });
    await settled();

    expect(connection.apiKey).toBe("k2");
    await manager.close();
  });

  it("a header secret is the credential of a driver that has no other", async () => {
    const teamStore = storeOf("t1");
    const only = OpenAiCompatibleDriver({
      baseUrl: "https://llm.test/v1",
      headers: { "x-team": team },
    });
    const { manager, connection } = await liveOver(only, [[team, teamStore]], () =>
      Promise.resolve(new Response("{}", { status: 401 })),
    );
    teamStore.state.isDown = true;

    await refusedOnce(chat(only, connection));

    expect(() => connection.headers).toThrow();
    await manager.close();
  });

  it("a refused Entra bearer asks for the client secret again and serves it on; a refused exchange withholds it", async () => {
    const secretStore = storeOf("client-secret/+");
    const azure = AzureOpenAIDriver({
      endpoint: "https://res.openai.azure.com",
      auth: AzureAuth.entraId({ tenantId: "t", clientId: "c", clientSecret: key }),
    });
    let isExchangeRefused = false;
    const { manager, connection, clock } = await liveOver(azure, [[key, secretStore]], (input) =>
      Promise.resolve(
        !(input as string).includes("/oauth2/")
          ? new Response("{}", { status: 401 })
          : isExchangeRefused
            ? Response.json({ error: "invalid_client" }, { status: 401 })
            : Response.json({ access_token: "bearer", expires_in: 3600 }),
      ),
    );
    secretStore.state.isDown = true;

    await refusedOnce(chat(azure, connection));
    expect(secretStore.state.asked).toBeGreaterThan(1);
    expect(connection.secrets?.clientSecret).toBe("client-secret/+");

    isExchangeRefused = true;
    await clock.advance(seconds(1));
    await refusedOnce(chat(azure, connection));
    expect(() => connection.secrets).toThrow();
    await manager.close();
  });

  it("Bedrock's refused key id is withheld with the pair, a secret key it does not carry only asked for again", async () => {
    const [idStore, secretStore] = [storeOf("AKIDREFUSED"), storeOf("secret-key")];
    const bedrock = BedrockDriver({
      region: "us-east-1",
      auth: AwsAuth.credentials({ accessKeyId: key, secretAccessKey: team }),
    });
    const { manager, connection } = await liveOver(
      bedrock,
      [
        [key, idStore],
        [team, secretStore],
      ],
      () =>
        Promise.resolve(
          new Response("{}", {
            status: 403,
            headers: { "x-amzn-errortype": "UnrecognizedClientException" },
          }),
        ),
    );
    idStore.state.value = "AKIDNEW";
    secretStore.state.isDown = true;

    await refusedOnce(chat(bedrock, connection, BEDROCK_MODEL));

    expect(connection.secrets).toEqual({ accessKeyId: "AKIDNEW", secretAccessKey: "secret-key" });
    expect(secretStore.state.asked).toBe(2);
    await manager.close();
  });

  it("an exception frame of Bedrock's stream shows none of what its request carried, a value rotated meanwhile neither", async () => {
    const values = ["AKIDCARRIED", "secret-key/ü", "session-CANARY", "team-CANARY"] as const;
    const stores = values.map(storeOf);
    const refs = [key, team, secret("REFUSED_SESSION"), secret("REFUSED_HEADER")] as const;
    const bedrock = BedrockDriver({
      region: "us-east-1",
      auth: AwsAuth.credentials({
        accessKeyId: refs[0],
        secretAccessKey: refs[1],
        sessionToken: refs[2],
      }),
      headers: { "x-team": refs[3] },
    });
    const { manager, connection, clock } = await liveOver(
      bedrock,
      refs.map((ref, at) => [ref, stores[at] ?? storeOf("")]),
      async (_input, init) => {
        const authorization = String(new Headers(init?.headers).get("authorization"));
        for (const store of stores) store.state.value = "another-value";
        await clock.advance(minutes(15));
        await settled();
        return eventStream([
          frame("messageStart", { role: "assistant" }),
          ...textFrames("the model says team-CANARY"),
          exceptionFrame("modelStreamErrorException", `${values.join(" ")} ${authorization}`),
        ]);
      },
    );
    const model = driverHandlerOf(bedrock).chat?.({
      settings: { model: BEDROCK_MODEL, temperature: 0, maxTokens: 5 },
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
      connection,
    });
    const texts: string[] = [];

    const failure = await refusedOnce(
      (async () => {
        for await (const chunk of (await model?.stream([new HumanMessage("hi")])) ?? [])
          texts.push(chunk.text);
      })(),
    );

    expect(connection.headers?.["x-team"]).toBe("another-value");
    expect(texts.join("")).toBe("the model says team-CANARY");
    const shown = inspect(failure, { depth: 9, showHidden: true });
    expect(shown).toContain("[key] [key] [key] [key] AWS4-HMAC-SHA256 [key]");
    expect(shown).not.toMatch(/AKIDCARRIED|secret-key|CANARY|Signature=|\bteam-/);
    await manager.close();
  });

  it("a refusal that may be another's is asked about less and less often, as a refused value is", async () => {
    const [keyStore, teamStore] = [storeOf("k1"), storeOf("t1")];
    const { manager, connection, clock } = await liveOver(
      driver,
      [
        [key, keyStore],
        [team, teamStore],
      ],
      () => Promise.resolve(new Response("{}", { status: 401 })),
    );
    for (let second = 0; second < 30; second += 1) {
      await refusedOnce(chat(driver, connection));
      await clock.advance(seconds(1));
    }
    expect(teamStore.state.asked).toBeLessThan(8);
    expect(teamStore.state.asked).toBe(keyStore.state.asked);
    await manager.close();
  });
});

describe("#1619: Google's 400 of a credential refreshes it", () => {
  const badKey = () =>
    Promise.resolve(
      Response.json(
        {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "API key not valid. Please pass a valid API key.",
          },
        },
        { status: 400 },
      ),
    );

  it("AI Studio's API key not valid, in chat and in embeddings", async () => {
    for (const driver of [GeminiDriver({ apiKey: key }), GeminiEmbeddingsDriver({ apiKey: key })]) {
      const store = storeOf("old");
      const { manager, connection } = await liveOver(driver, [[key, store]], badKey);
      store.state.value = "new";
      const handler = driverHandlerOf(driver);

      await refusedOnce(
        handler.embed === undefined
          ? chat(driver, connection, "gemini-2.5-flash")
          : handler.embed({ model: "gemini-embedding-001", texts: ["a"], connection }),
      );

      expect(store.state.asked).toBe(2);
      expect(connection.apiKey).toBe("new");
      await manager.close();
    }
  });

  it("another 400 of AI Studio is the request's: the store is not asked", async () => {
    const store = storeOf("old");
    const driver = GeminiDriver({ apiKey: key });
    const { manager, connection } = await liveOver(driver, [[key, store]], () =>
      Promise.resolve(Response.json({ error: { message: "bad schema" } }, { status: 400 })),
    );
    await refusedOnce(chat(driver, connection, "gemini-2.5-flash"));
    expect(store.state.asked).toBe(1);
    await manager.close();
  });

  const vertex = VertexGeminiDriver({
    credentials: key,
    project: "p",
    location: "us-central1",
    tokenUrl: TOKEN_URL,
  });

  it.each([
    ["invalid_grant", 2],
    ["invalid_client", 2],
    ["invalid_scope", 1],
  ])("the token endpoint's 400 %s asks the store %i time(s) in all", async (error, asked) => {
    const store = storeOf(serviceAccountJson());
    const { manager, connection } = await liveOver(vertex, [[key, store]], () =>
      Promise.resolve(
        Response.json({ error, error_description: "Invalid JWT Signature." }, { status: 400 }),
      ),
    );
    await refusedOnce(chat(vertex, connection, "gemini-2.5-flash"));
    expect(store.state.asked).toBe(asked);
    await manager.close();
  });

  it("a renewal refused behind a token that still holds is told too", async () => {
    const store = storeOf(serviceAccountJson());
    let exchanges = 0;
    const { manager, connection, clock } = await liveOver(vertex, [[key, store]], (input) => {
      if (input !== TOKEN_URL) return Promise.resolve(new Response("{}", { status: 400 }));
      exchanges += 1;
      return Promise.resolve(
        exchanges === 1
          ? Response.json({ access_token: "bearer", expires_in: 360 })
          : Response.json({ error: "invalid_grant" }, { status: 400 }),
      );
    });
    await refusedOnce(chat(vertex, connection, "gemini-2.5-flash"));
    expect(store.state.asked).toBe(1);

    await clock.advance(minutes(2));
    await refusedOnce(chat(vertex, connection, "gemini-2.5-flash"));

    expect(store.state.asked).toBe(2);
    await manager.close();
  });
});

describe("#1619: a server that echoes a secret in its refusal", () => {
  const CANARY = 'sk-CANARY/"key';
  const drivers: readonly (readonly [string, ModelDriver, string])[] = [
    [
      "OpenAI-compatible",
      OpenAiCompatibleDriver({ baseUrl: "https://llm.test/v1", apiKey: key }),
      "gpt-4.1",
    ],
    ["Anthropic", AnthropicDriver({ apiKey: key }), "claude-sonnet-4-5"],
    ["Gemini", GeminiDriver({ apiKey: key }), "gemini-2.5-flash"],
    [
      "Azure",
      AzureOpenAIDriver({
        endpoint: "https://res.openai.azure.com",
        auth: AzureAuth.apiKey(key),
      }),
      "gpt-4.1",
    ],
  ];
  const cases = drivers.flatMap(([name, driver, model]) =>
    [400, 401, 403, 500].map((status) => [name, status, driver, model] as const),
  );

  it.each(cases)("%s, a %i: the error carries none of it", async (_name, status, driver, model) => {
    const store = storeOf(CANARY);
    const { manager, connection } = await liveOver(driver, [[key, store]], () => {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ error: { message: `bad key ${CANARY} given`, type: "bad" } }),
      );
      // the echo is cut by the chunks it comes in
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
          controller.close();
        },
      });
      return Promise.resolve(
        new Response(body, { status, headers: { "content-type": "application/json" } }),
      );
    });
    const failure = await refusedOnce(chat(driver, connection, model));
    const shown = inspect(failure, { depth: 12, showHidden: true });
    expect(shown).not.toContain("CANARY");
    await manager.close();
  });

  /** What an error answer that `echo`es the credential shows, once the transport of a driver holding `value` gave it. */
  const shownOf = async (
    value: string,
    echo: (sent: Headers) => Response,
    headers = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` }),
  ): Promise<string> => {
    const env = { REFUSED_KEY: value };
    const connection = connectionOf(
      {
        ...modelProviderOf(StudioProvider),
        driver: OpenAiCompatibleDriver({ baseUrl: "https://llm.test/v1", apiKey: key }),
        retryPolicy: undefined,
      } as KeptModelProviderOptions,
      {
        env,
        requireKeys: true,
        send: (_input, init) => Promise.resolve(echo(new Headers(init?.headers))),
      },
    );
    const response = await connection.fetch("https://llm.test/v1/chat", {
      method: "POST",
      headers: headers(value),
    });
    return [response.statusText, inspect([...response.headers]), await response.text()].join("\n");
  };
  const credentialOf = (sent: Headers): string =>
    (sent.get("authorization") ?? "").replace(/^\S+ /u, "");

  it.each(["key-of-a-file\n", " key-of-a-file\r\n", "\tkey-of-a-file "])(
    "a header is sent without the white space around the key, and scrubbed as it was sent: %j",
    async (value) => {
      const shown = await shownOf(
        value,
        (sent) => {
          // what the platform puts on the wire
          expect(sent.get("x-api-key")).toBe("key-of-a-file");
          return new Response(`bad key ${String(sent.get("x-api-key"))}.`, { status: 401 });
        },
        (header) => ({ "x-api-key": header }),
      );
      expect(shown).not.toContain("key-of-a-file");
      expect(shown).toContain("bad key [key].");
    },
  );

  it("an echo in the status text and in a header is scrubbed, with a body or none; other headers are kept", async () => {
    for (const body of [null, "no body names it"]) {
      const shown = await shownOf(
        "sk-canary-1",
        (sent) =>
          new Response(body, {
            status: 401,
            statusText: `Bad ${credentialOf(sent)}`,
            headers: [
              ["www-authenticate", `Bearer error="invalid", token="${credentialOf(sent)}"`],
              ["set-cookie", "a=1"],
              ["set-cookie", "b=2"],
              ["retry-after", "7"],
            ],
          }),
      );
      expect(shown).not.toContain("canary");
      expect(shown).toContain("Bad [key]");
      for (const kept of ["retry-after", "'7'", "a=1", "b=2"]) expect(shown).toContain(kept);
    }
  });

  it.each([
    ["percent-encoded in a URL", encodeURIComponent],
    [
      "percent-encoded in lower case",
      (sent: string) => encodeURIComponent(sent).replace(/%../gu, (hex) => hex.toLowerCase()),
    ],
    ["as a form's field", (sent: string) => new URLSearchParams({ k: sent }).toString().slice(2)],
  ])("a key echoed %s is scrubbed", async (_what, encoded) => {
    const shown = await shownOf(
      "canary/+=(1) end",
      (sent) => new Response(`GET /v1?key=${encoded(credentialOf(sent))}&x=1`, { status: 400 }),
    );
    expect(shown).toContain("GET /v1?key=[key]&x=1");
  });

  it("the base64 a Basic header sent is scrubbed as it was sent", async () => {
    const shown = await shownOf(
      "canary-password",
      (sent) => new Response(`refused ${credentialOf(sent)}`, { status: 401 }),
      (value) => ({ authorization: `Basic ${Buffer.from(`user:${value}`).toString("base64")}` }),
    );
    expect(shown).toContain("refused [key]");
  });

  it("a derived bearer is scrubbed too, and the provider's words are kept", async () => {
    const store = storeOf(serviceAccountJson());
    const vertex = VertexGeminiDriver({
      credentials: key,
      project: "p",
      location: "us-central1",
      tokenUrl: TOKEN_URL,
    });
    const { manager, connection } = await liveOver(vertex, [[key, store]], (input) =>
      Promise.resolve(
        input === TOKEN_URL
          ? Response.json({ access_token: "ya29.CANARY-BEARER", expires_in: 3600 })
          : Response.json(
              { error: { message: "token ya29.CANARY-BEARER lacks a permission" } },
              { status: 403 },
            ),
      ),
    );
    const failure = await refusedOnce(chat(vertex, connection, "gemini-2.5-flash"));
    expect(inspect(failure, { depth: 12 })).not.toContain("CANARY");
    expect(inspect(failure, { depth: 12 })).toContain("lacks a permission");
    await manager.close();
  });
});
