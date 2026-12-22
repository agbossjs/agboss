/**
 * #1618 third review, Bedrock on the provider's own fetch (`resilientFetch`) with a real credential chain: a
 * credential outage fails over to the fallback; each attempt is signed after its wait — the rate limit's queue, a
 * 429's pause — and with the keys of that moment; and an answer is read no further than the driver's bound.
 */
import { describe, expect, it } from "vitest";
import { AwsCredentialSource } from "../../../src/cloud/aws-credentials.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import {
  AIMessage,
  BaseChatModel,
  HumanMessage,
  type ChatResult,
} from "../../../src/langchain-adapter/index.js";
import { BedrockChatModel } from "../../../src/models/bedrock/bedrock-chat-model.js";
import { MOST_ANSWER_BYTES } from "../../../src/models/bedrock/bedrock-errors.js";
import { BedrockTransport } from "../../../src/models/bedrock/bedrock-transport.js";
import { FallbackChatModel } from "../../../src/models/fallback-chat-model.js";
import type { ProviderConnection } from "../../../src/models/handler.js";
import {
  ModelFailure,
  PromptCaching,
  RateLimitPolicy,
  Reasoning,
  RetryPolicy,
} from "../../../src/models/index.js";
import { resilientFetch, type ResilienceOptions } from "../../../src/models/resilient-fetch.js";
import { ModelProviderFailureError } from "../../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { minutes, seconds } from "../../../src/units/index.js";
import { credentialsJson, isoIn } from "../../cloud/cloud.fixture.js";
import { instanceCalls } from "../gateway.js";
import { advanceUntil } from "../slow-provider.js";
import { BASE_URL, MODEL, REGION, converse, fakeConnection, type Sent } from "./bedrock.fixture.js";

const CONTAINER = "http://127.0.0.1:2703/v1/credentials";

/** The container credential service: `answer(n)` for its `n`th request (from 0). */
function containerOf(answer: (asked: number) => Response) {
  let asked = 0;
  const fetchCredentials = (): Promise<Response> => {
    const reply = answer(asked);
    asked += 1;
    return Promise.resolve(reply);
  };
  return { fetch: fetchCredentials, asked: () => asked };
}

/** Bedrock's chat model over the provider's own fetch (`options`), its keys from the container service. */
function bedrockOn(
  connection: ProviderConnection,
  container: ReturnType<typeof containerOf>,
  clock: VirtualClock,
  options: Partial<ResilienceOptions> = {},
): BedrockChatModel {
  const fetchOf = resilientFetch(
    {
      provider: "bedrock-test",
      timeout: seconds(20),
      maxStreamDuration: minutes(1),
      clock,
      ...options,
    },
    connection.fetch,
  );
  const transport = new BedrockTransport({
    baseUrl: BASE_URL,
    region: REGION,
    fetch: fetchOf,
    source: new AwsCredentialSource({
      auth: { kind: "iam" },
      region: REGION,
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: CONTAINER },
      fetch: container.fetch,
      clock,
    }),
    clock,
  });
  return new BedrockChatModel({
    settings: { model: MODEL, temperature: 0, maxTokens: 100 },
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
    connection: { ...connection, clock, fetch: fetchOf },
    transport,
  });
}

/** When a request was signed: its `x-amz-date` as epoch milliseconds. */
const signedAt = (request: Sent | undefined): number =>
  Date.parse(
    (request?.headers["x-amz-date"] ?? "").replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
      "$1-$2-$3T$4:$5:$6Z",
    ),
  );

/** The access key id a request was signed with, read from its `Credential=` scope. */
const keyOf = (request: Sent | undefined): string | undefined =>
  /Credential=([^/]+)\//.exec(request?.headers.authorization ?? "")?.[1];

/** A chat model that answers `text`, counting its calls. */
class Backup extends BaseChatModel {
  calls = 0;
  constructor(private readonly text: string) {
    super({});
  }

  _llmType(): string {
    return "backup";
  }

  _generate(): Promise<ChatResult> {
    this.calls += 1;
    return Promise.resolve({
      generations: [{ text: this.text, message: new AIMessage(this.text) }],
    });
  }
}

describe("#1618 review 3 (item 5): a credential outage fails over", () => {
  it("the container service's 503 sends the call to the fallback, which answers; Bedrock is never asked", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([converse([{ text: "from bedrock" }])]);
    const container = containerOf(() => new Response("unavailable", { status: 503 }));
    const backup = new Backup("from the fallback");
    const chat = new FallbackChatModel({
      primary: bedrockOn(connection, container, clock),
      hops: [{ chatModel: () => backup, model: "backup/m", cost: undefined, provider: "backup" }],
    });

    const answer = await advanceUntil(clock, chat.invoke([new HumanMessage("hi")]));

    expect(answer.text).toBe("from the fallback");
    expect(backup.calls).toBe(1);
    expect(sent).toHaveLength(0);
    expect(container.asked()).toBeGreaterThan(0);
  });

  it("the outage is the provider's failure that fails over, not a misconfiguration", async () => {
    const clock = new VirtualClock();
    const { connection } = fakeConnection([converse([{ text: "from bedrock" }])]);
    const container = containerOf(() => new Response("unavailable", { status: 503 }));

    const failed = bedrockOn(connection, container, clock).invoke([new HumanMessage("hi")]);

    await expect(advanceUntil(clock, failed)).rejects.toBeInstanceOf(ModelProviderFailureError);
  });
});

describe("#1618 review 3 (item 5): each attempt is signed after its wait, with the keys of that moment", () => {
  const steady = (clock: VirtualClock) =>
    containerOf(() => Response.json(credentialsJson("STEADY", isoIn(clock, 6 * 3600))));

  it("a call that waited in the rate limit's queue is signed when it leaves it", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([() => converse([{ text: "hi" }])]);
    const gate = instanceCalls(clock, new InMemoryDatabase(), "instance-1").gateOf(
      "bedrock-test",
      RateLimitPolicy.of({ perMinute: { calls: 1 } }),
    );
    const chat = bedrockOn(connection, steady(clock), clock, gate === undefined ? {} : { gate });
    await advanceUntil(clock, chat.invoke([new HumanMessage("first")]));
    const queuedAt = clock.now().getTime();

    await advanceUntil(clock, chat.invoke([new HumanMessage("second")]), seconds(5), 30);

    expect(sent).toHaveLength(2);
    // signed on the clock once the window let it go, not when it was queued
    expect(signedAt(sent[1])).toBeGreaterThanOrEqual(queuedAt + 50_000);
  });

  it("a retry after a 429's pause is signed when it goes", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([
      new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
      converse([{ text: "hi" }]),
    ]);
    const chat = bedrockOn(connection, steady(clock), clock, {
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 2,
        delay: seconds(40),
        retryOn: [ModelFailure.RateLimited],
      }),
    });

    await advanceUntil(clock, chat.invoke([new HumanMessage("hi")]));

    expect(sent).toHaveLength(2);
    expect(signedAt(sent[1])).toBeGreaterThanOrEqual(signedAt(sent[0]) + 30_000);
    expect(sent[1]?.headers.authorization).not.toBe(sent[0]?.headers.authorization);
  });

  it("a retry is signed with the keys the service rotated to in the meantime", async () => {
    const clock = new VirtualClock();
    const { connection, sent } = fakeConnection([
      new Response("busy", { status: 503 }),
      converse([{ text: "hi" }]),
    ]);
    const container = containerOf((asked) =>
      Response.json(
        asked === 0
          ? credentialsJson("FIRSTKEY", isoIn(clock, 60))
          : credentialsJson("ROTATEDKEY", isoIn(clock, 6 * 3600)),
      ),
    );
    const chat = bedrockOn(connection, container, clock, {
      retryPolicy: RetryPolicy.fixed({
        maxAttempts: 2,
        delay: seconds(90),
        retryOn: [ModelFailure.ServerError],
      }),
    });

    await advanceUntil(clock, chat.invoke([new HumanMessage("hi")]), seconds(5), 60);

    expect(sent.map(keyOf)).toEqual(["FIRSTKEY", "ROTATEDKEY"]);
    expect(sent[1]?.headers["x-amz-security-token"]).toBe("TOKEN");
  });
});

describe("#1618 review 3 (item 1): the provider's fetch reads no further than Bedrock's bound", () => {
  it("a Converse answer past the bound fails the call, and its body is not read on past the bound", async () => {
    const clock = new VirtualClock();
    const pulled = { bytes: 0 };
    const total = MOST_ANSWER_BYTES + 16 * 1024 * 1024;
    const body = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = Math.min(1024 * 1024, total - pulled.bytes);
          if (next <= 0) {
            controller.close();
            return;
          }
          pulled.bytes += next;
          controller.enqueue(new Uint8Array(next).fill(32));
        },
      });
    const { connection } = fakeConnection([
      () => new Response(body(), { status: 200, headers: { "content-type": "application/json" } }),
    ]);
    const chat = bedrockOn(
      connection,
      containerOf(() => Response.json(credentialsJson("K", isoIn(clock, 6 * 3600)))),
      clock,
    );

    await expect(advanceUntil(clock, chat.invoke([new HumanMessage("hi")]))).rejects.toThrow(
      `Bedrock's Converse answered more than ${String(MOST_ANSWER_BYTES)} bytes`,
    );
    expect(pulled.bytes).toBeLessThanOrEqual(MOST_ANSWER_BYTES + 2 * 1024 * 1024);
  });
});

describe("#1618 review 4: signing holds the rate limit's room no longer than the credential service's bound", () => {
  it("a credential service that never answers frees the room at its metadataTimeout: the next call goes", async () => {
    const clock = new VirtualClock();
    const gate = instanceCalls(clock, new InMemoryDatabase(), "instance-1").gateOf(
      "bedrock-test",
      RateLimitPolicy.of({ maxConcurrentCalls: 1 }),
    );
    const room = gate === undefined ? {} : { gate };
    const stalled = fakeConnection([() => converse([{ text: "never" }])]);
    // a transport that heeds no signal and never answers
    const silent = { fetch: () => new Promise<Response>(() => undefined), asked: () => 0 };
    const healthy = fakeConnection([() => converse([{ text: "hi" }])]);
    const steady = containerOf(() =>
      Response.json(credentialsJson("STEADY", isoIn(clock, 6 * 3600))),
    );

    const first = bedrockOn(stalled.connection, silent, clock, room)
      .invoke([new HumanMessage("first")])
      .catch((error: unknown) => error);
    const second = bedrockOn(healthy.connection, steady, clock, room).invoke([
      new HumanMessage("second"),
    ]);

    const answer = await advanceUntil(clock, second, seconds(1), 10);

    expect(await first).toBeInstanceOf(ModelProviderFailureError);
    expect(answer.text).toBe("hi");
    expect(stalled.sent).toHaveLength(0);
  });
});
