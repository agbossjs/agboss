/**
 * #1618 AC1 and AC4, end to end: an agent on `BedrockDriver` (`AwsAuth.iam()`) runs a tool loop and answers with
 * a DTO, streams its tokens as `ConverseStream` brings them, and is charged to the token — cache reads and
 * writes included; `agboss check` asks it for no static AWS key, and asks `AwsAuth.credentials` for each.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/app/types.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import { applicationOf } from "../../../src/application/assemble.js";
import {
  invalidVariablesOf,
  referencedVariablesOf,
  unsetVariablesOf,
} from "../../../src/application/referenced-variables.js";
import { nameOf } from "../../../src/components/name-of.js";
import { StreamEventKind, type ExecutionStreamEvent } from "../../../src/run/types.js";
import { ChatStart } from "../../channels/approval.workflow.js";
import { execute } from "../../helpers/flow.js";
import { appWithKeys } from "../gateway.js";
import {
  END,
  START,
  converse,
  eventStream,
  textFrames,
  toolFrames,
  usageOf,
} from "./bedrock.fixture.js";
import {
  BedrockApplication,
  BedrockFinish,
  BedrockKeysApplication,
  BedrockStart,
} from "./bedrock-app.workflow.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** The role the workload runs as: the process holds its temporary keys, as an EKS or EC2 role gives them. */
const ENV = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "ROLEKEY",
  AWS_SECRET_ACCESS_KEY: "ROLESECRET",
  AWS_SESSION_TOKEN: "ROLETOKEN",
};

/** A fake runtime answering `replies` in order (the last repeats), recording each request. */
function runtime(replies: readonly (() => Response)[]) {
  const seen: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const fetch = (
    url: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    seen.push({
      url: url instanceof Request ? url.url : url.toString(),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
    });
    const reply = replies[Math.min(seen.length - 1, replies.length - 1)];
    return Promise.resolve((reply ?? (() => new Response("", { status: 500 })))());
  };
  return { fetch, seen };
}

const read = [
  { toolUse: { toolUseId: "tu_1", name: "bedrock-clause-text-tool", input: { number: "4.2" } } },
];
const finishCall = [
  {
    toolUse: {
      toolUseId: "tu_2",
      name: "answer-bedrock-review-dto",
      input: { clause: "clause 4.2" },
    },
  },
];

describe("#1618 AC1: an agent on BedrockDriver runs tools and answers with a DTO", () => {
  it("the tool loop ends in the DTO; each call is signed by the role's keys and charged by what it used, cache included", async () => {
    const stub = runtime([
      () =>
        converse(read, {
          stopReason: "tool_use",
          usage: usageOf({ inputTokens: 100, outputTokens: 20 }),
        }),
      () =>
        converse(finishCall, {
          stopReason: "tool_use",
          usage: usageOf({
            inputTokens: 100,
            outputTokens: 10,
            cacheReadInputTokens: 1000,
            cacheWriteInputTokens: 200,
          }),
        }),
    ]);
    app = await appWithKeys(BedrockApplication, { processEnv: ENV, providerFetch: stub.fetch });

    const result = await execute(app, BedrockStart, { text: "the lease" });

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(result.finish).toMatchObject({ name: nameOf(BedrockFinish) });
    expect(result.output).toMatchObject({ clause: "clause 4.2" });
    expect(stub.seen).toHaveLength(2);
    expect(stub.seen.every((request) => request.url.endsWith("/converse"))).toBe(true);
    expect(stub.seen[0]?.headers.authorization).toContain("Credential=ROLEKEY/");
    expect(stub.seen[0]?.headers["x-amz-security-token"]).toBe("ROLETOKEN");
    // call 1: 100 in, 20 out; call 2: 100 + 1000 read + 200 written in, 10 out — at 3 / 15 / 0.3 / 3.75 per million
    const cost = (100 * 3 + 20 * 15) / 1e6 + (100 * 3 + 1000 * 0.3 + 200 * 3.75 + 10 * 15) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
  });

  it("a streamed answer reaches the caller token by token, and is charged the same", async () => {
    const stub = runtime([
      () =>
        eventStream([
          START(),
          ...toolFrames(0, "tu_1", "bedrock-clause-text-tool", '{"number":', '"4.2"}'),
          ...END("tool_use", usageOf({ inputTokens: 100, outputTokens: 20 })),
        ]),
      () =>
        eventStream([
          START(),
          ...textFrames("The clause is", " 4.2."),
          ...END(
            "end_turn",
            usageOf({ inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 1000 }),
          ),
        ]),
    ]);
    app = await appWithKeys(BedrockApplication, { processEnv: ENV, providerFetch: stub.fetch });
    const streamed: ExecutionStreamEvent[] = [];

    const result = await execute(
      app,
      ChatStart,
      { text: "the lease" },
      { onStream: (event) => streamed.push(event) },
    );

    expect(stub.seen.every((request) => request.url.endsWith("/converse-stream"))).toBe(true);
    const deltas = streamed.flatMap((event) =>
      event.kind === StreamEventKind.TextDelta ? [event.delta] : [],
    );
    expect(deltas.join("")).toBe("The clause is 4.2.");
    expect(result.output).toEqual({ text: "The clause is 4.2." });
    const cost = (100 * 3 + 20 * 15) / 1e6 + (100 * 3 + 1000 * 0.3 + 10 * 15) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
  });
});

describe("#1618 AC4: what agboss check asks of the environment", () => {
  it("AwsAuth.iam() needs no AWS_ACCESS_KEY_ID: only the region the application reads", async () => {
    const assembled = await applicationOf(BedrockApplication, { withoutIdempotencyKeys: true });

    expect(unsetVariablesOf(assembled, { AWS_REGION: "us-east-1" })).toEqual([]);
    expect(invalidVariablesOf(assembled, { AWS_REGION: "us-east-1" })).toEqual([]);
    expect(referencedVariablesOf(assembled).map((found) => found.variable)).toEqual(["AWS_REGION"]);
  });

  it("AwsAuth.credentials needs its secrets, and an optional session token is optional", async () => {
    const assembled = await applicationOf(BedrockKeysApplication, { withoutIdempotencyKeys: true });

    expect(unsetVariablesOf(assembled, {}).map((found) => found.variable)).toEqual([
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]);
    expect(
      referencedVariablesOf(assembled).find((found) => found.variable === "AWS_SESSION_TOKEN"),
    ).toMatchObject({
      required: false,
      optional: true,
    });
    expect(
      unsetVariablesOf(assembled, { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" }),
    ).toEqual([]);
  });

  it("names a missing static key by its variable and never a value, when the application starts", async () => {
    const stub = runtime([() => converse([{ text: "x" }])]);

    const failure = await appWithKeys(BedrockKeysApplication, {
      processEnv: { AWS_SECRET_ACCESS_KEY: "do-not-print-me" },
      providerFetch: stub.fetch,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect((failure as Error).message).toContain("AWS_ACCESS_KEY_ID");
    expect((failure as Error).message).not.toContain("do-not-print-me");
  });
});
