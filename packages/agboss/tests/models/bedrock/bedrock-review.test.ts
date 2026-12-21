/**
 * #1618 security review, Bedrock: the keys come over the connection's raw transport — never the model's fetch,
 * so they never open its breaker; a Converse request follows no redirect, goes only to https (or to this
 * machine), never to a dot segment, and a header value the platform refuses is named by no value; a thinking
 * budget has no floor of the driver's own.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth } from "../../../src/cloud/auth-descriptors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { secret } from "../../../src/environments/index.js";
import { HumanMessage } from "../../../src/langchain-adapter/index.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { BedrockHandler } from "../../../src/models/bedrock/bedrock-handler.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import { PromptCaching, Reasoning } from "../../../src/models/index.js";
import { resilientFetch } from "../../../src/models/resilient-fetch.js";
import { ModelProviderFailureError } from "../../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds } from "../../../src/units/index.js";
import { instanceCalls } from "../gateway.js";
import { BASE_URL, MODEL, REGION, converse, fakeConnection } from "./bedrock.fixture.js";

const IMDS = "http://169.254.169.254";
const KEYS_AUTH = AwsAuth.credentials({
  accessKeyId: secret("AWS_ACCESS_KEY_ID"),
  secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
});

const request = (connection: ProviderConnection) => ({
  settings: { model: MODEL, temperature: 0, maxTokens: 10 },
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  connection,
});

/** The instance metadata service: an IMDSv2 token, one role, its keys — or a failure while `down`. */
function instanceMetadata(state: { down: boolean; asked: string[] }): typeof fetch {
  return (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    state.asked.push(url);
    if (state.down) return Promise.resolve(new Response("unavailable", { status: 503 }));
    if (url.endsWith("/latest/api/token")) return Promise.resolve(new Response("token"));
    if (url.endsWith("/security-credentials/")) return Promise.resolve(new Response("role"));
    return Promise.resolve(
      Response.json({ AccessKeyId: "AK", SecretAccessKey: "S", Token: "T", Expiration: "" }),
    );
  };
}

describe("#1618 review: Bedrock's keys on a transport of their own", () => {
  it("the instance's keys are fetched over the raw transport: the model's fetch sees only Converse", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);
    const metadata = { down: false, asked: [] as string[] };

    await new BedrockHandler({ auth: AwsAuth.iam() })
      .chat(
        request({
          ...connection,
          environment: {},
          send: instanceMetadata(metadata),
        }),
      )
      .invoke([new HumanMessage("hi")]);

    expect(sent.map((one) => new URL(one.url).pathname)).toEqual([
      `/model/${encodeURIComponent(MODEL)}/converse`,
    ]);
    expect(metadata.asked.every((url) => url.startsWith(IMDS))).toBe(true);
    expect(metadata.asked).toHaveLength(3);
  });

  it("failing credentials never open the model's breaker: once they come back, the call is made", async () => {
    const clock = new VirtualClock();
    const breaker = instanceCalls(clock, new InMemoryDatabase(), "instance-1").breakerOf(
      "bedrock-test",
      CircuitBreakerPolicy.fixed({
        failureThreshold: 1,
        failureWindow: seconds(600),
        openDuration: seconds(600),
      }),
    );
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);
    const metadata = { down: true, asked: [] as string[] };
    const fetchOf = resilientFetch(
      {
        provider: "bedrock-test",
        timeout: seconds(20),
        maxStreamDuration: seconds(60),
        breaker,
        clock,
      },
      connection.fetch,
    );
    const chat = new BedrockHandler({ auth: AwsAuth.iam() }).chat(
      request({
        ...connection,
        environment: {},
        clock,
        fetch: fetchOf,
        send: instanceMetadata(metadata),
      }),
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // the metadata service's 503 is its outage: a failure that fails over, never one the model's breaker counts
      await expect(chat.invoke([new HumanMessage("hi")])).rejects.toBeInstanceOf(
        ModelProviderFailureError,
      );
      await clock.advance(seconds(61));
    }
    metadata.down = false;

    await chat.invoke([new HumanMessage("hi")]);
    expect(sent).toHaveLength(1);
  });
});

describe("#1618 review: where a Converse request may go", () => {
  it("it follows no redirect", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);

    await new BedrockHandler({ auth: KEYS_AUTH })
      .chat(request({ ...connection, secrets: { accessKeyId: "AK", secretAccessKey: "S" } }))
      .invoke([new HumanMessage("hi")]);

    expect(sent[0]?.redirect).toBe("error");
  });

  it.each([
    ["http://bedrock.example.com", false],
    ["ftp://bedrock.example.com", false],
    ["not a url", false],
    ["https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com", true],
    ["http://localhost:4566", true],
    ["http://127.0.0.1:4566", true],
    ["http://[::1]:4566", true],
  ])("a baseUrl of %s: %s", async (baseUrl, allowed) => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);

    // the endpoint is checked where the model is made, before any request
    const failure = await Promise.resolve()
      .then(() =>
        new BedrockHandler({ auth: KEYS_AUTH })
          .chat(
            request({
              ...connection,
              baseUrl,
              secrets: { accessKeyId: "AK", secretAccessKey: "S" },
            }),
          )
          .invoke([new HumanMessage("hi")]),
      )
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );

    if (allowed) expect(failure).toBeUndefined();
    else {
      expect(failure?.message).toBe(
        "bedrock-test: baseUrl must be an https URL (http only to localhost, 127.0.0.1 or [::1])",
      );
      expect(sent).toHaveLength(0);
    }
  });

  it.each([".", ".."])(
    "the model id %s is refused: its dot segment would be resolved away",
    async (model) => {
      const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);
      const chat = new BedrockHandler({ auth: KEYS_AUTH }).chat({
        ...request({ ...connection, secrets: { accessKeyId: "AK", secretAccessKey: "S" } }),
        settings: { model, temperature: 0, maxTokens: 10 },
      });

      await expect(chat.invoke([new HumanMessage("hi")])).rejects.toThrow(
        `Bedrock: "${model}" is no model id`,
      );
      expect(sent).toHaveLength(0);
    },
  );

  it("a header value the platform refuses is named by no value, with no cause", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);
    const chat = new BedrockHandler({ auth: KEYS_AUTH }).chat(
      request({
        ...connection,
        headers: { "x-trace": "s3cr3t\nInjected: 1" },
        secrets: { accessKeyId: "AK", secretAccessKey: "S" },
      }),
    );

    const failure = (await chat
      .invoke([new HumanMessage("hi")])
      .catch((error: unknown) => error)) as Error;

    expect(failure.message).toBe(
      "Bedrock: a request header holds a character a header cannot carry",
    );
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(failure) + failure.message + (failure.stack ?? "")).not.toContain(
      "s3cr3t",
    );
    expect(sent).toHaveLength(0);
  });

  it("a session token a header cannot carry is refused when the keys are read, naming the setting only", async () => {
    const { connection, sent } = fakeConnection([converse([{ text: "hi" }])]);

    const failure = (await Promise.resolve()
      .then(() =>
        new BedrockHandler({ auth: KEYS_AUTH })
          .chat(
            request({
              ...connection,
              secrets: { accessKeyId: "AK", secretAccessKey: "S", sessionToken: "s3cr3t\nx" },
            }),
          )
          .invoke([new HumanMessage("hi")]),
      )
      .catch((error: unknown) => error)) as Error;

    expect(failure.message).toBe(
      "AwsAuth.credentials sessionToken holds a character a header cannot carry (only printable ASCII)",
    );
    expect(sent).toHaveLength(0);
    expect(REGION).toBe("us-east-1");
    expect(BASE_URL.startsWith("https:")).toBe(true);
  });
});
