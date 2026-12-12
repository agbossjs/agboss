/**
 * #1518 AC1 and AC3, end to end: an agent on `GeminiDriver` runs a tool loop and answers with a DTO; the
 * thinking and cached tokens reach the ledger; a thoughtSignature comes back through every copy the loop
 * makes of the message.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/app/types.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import { StreamEventKind, type ExecutionStreamEvent } from "../../../src/run/types.js";
import { nameOf } from "../../../src/components/name-of.js";
import { ChatStart } from "../../channels/approval.workflow.js";
import { execute } from "../../helpers/flow.js";
import { appWithKeys } from "../gateway.js";
import { ENV, answer, json, scripted, sse } from "./gemini.fixture.js";
import { GeminiApplication, GeminiFinish, GeminiStart } from "./gemini-app.workflow.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const usage = (prompt: number, cached: number, candidates: number, thoughts: number) => ({
  promptTokenCount: prompt,
  cachedContentTokenCount: cached,
  candidatesTokenCount: candidates,
  thoughtsTokenCount: thoughts,
  totalTokenCount: prompt + candidates + thoughts,
});

const read = {
  functionCall: { name: "clause-text-tool", args: { number: "4.2" } },
  thoughtSignature: "SIG-LOOP",
};
const finish = { functionCall: { name: "answer-review-dto", args: { clause: "clause 4.2" } } };

async function run(replies: Parameters<typeof scripted>[0]) {
  const stub = scripted(replies);
  app = await appWithKeys(GeminiApplication, { processEnv: ENV, providerFetch: stub.fetch });
  const result = await execute(app, GeminiStart, { text: "the lease" });
  return { stub, result };
}

describe("#1518 AC1: an agent on GeminiDriver runs tools and answers with a DTO", () => {
  it("the tool loop ends in the DTO; each answer is charged by what it used, thinking and cache included", async () => {
    const { stub, result } = await run([
      json(answer([read], { responseId: "r1" }, usage(100, 0, 20, 30))),
      json(answer([finish], { responseId: "r2" }, usage(200, 100, 10, 5))),
    ]);

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(result.finish).toMatchObject({ name: nameOf(GeminiFinish) });
    expect(result.output).toMatchObject({ clause: "clause 4.2" });
    // call 1: 100 in, 50 out; call 2: 100 uncached + 100 cached in, 15 out
    const cost = (100 * 1 + 50 * 4) / 1e6 + (100 * 1 + 100 * 0.25 + 15 * 4) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
    expect(stub.seen).toHaveLength(2);
  });

  it("the thoughtSignature of the first call is sent back in the second request: it survives the loop's copies", async () => {
    const { stub } = await run([
      json(answer([read], { responseId: "r1" }, usage(10, 0, 2, 1))),
      json(answer([finish], { responseId: "r2" }, usage(20, 0, 2, 1))),
    ]);

    const second = stub.seen[1]?.body?.contents as {
      role: string;
      parts: Record<string, unknown>[];
    }[];
    expect(second.find((turn) => turn.role === "model")?.parts).toEqual([
      {
        functionCall: { name: "clause-text-tool", args: { number: "4.2" } },
        thoughtSignature: "SIG-LOOP",
      },
    ]);
    expect(second.at(-1)?.parts[0]).toEqual({
      functionResponse: {
        name: "clause-text-tool",
        response: { output: expect.stringContaining("clause 4.2") },
      },
    });
  });

  it("a text answer after a tool call, streamed: the tokens reach the caller, the charge is the same", async () => {
    const events = (parts: unknown[], tail: unknown[], total: Record<string, number>) =>
      sse([
        {
          candidates: [{ content: { parts } }],
          responseId: "s1",
          modelVersion: "gemini-2.5-flash-002",
          usageMetadata: { promptTokenCount: 1 },
        },
        {
          candidates: [{ content: { parts: tail }, finishReason: "STOP" }],
          responseId: "s1",
          modelVersion: "gemini-2.5-flash-002",
          usageMetadata: total,
        },
      ]);
    const stub = scripted([
      events([read], [], usage(100, 0, 20, 30)),
      events([{ text: "The clause is" }], [{ text: " 4.2." }], usage(200, 100, 10, 5)),
    ]);
    app = await appWithKeys(GeminiApplication, { processEnv: ENV, providerFetch: stub.fetch });
    const streamed: ExecutionStreamEvent[] = [];

    const result = await execute(
      app,
      ChatStart,
      { text: "the lease" },
      { onStream: (event) => streamed.push(event) },
    );

    expect(
      stub.seen.every((request) => request.url.endsWith(":streamGenerateContent?alt=sse")),
    ).toBe(true);
    const deltas = streamed.flatMap((event) =>
      event.kind === StreamEventKind.TextDelta ? [event.delta] : [],
    );
    expect(deltas.join("")).toBe("The clause is 4.2.");
    expect(result.output).toEqual({ text: "The clause is 4.2." });
    const cost = (100 * 1 + 50 * 4) / 1e6 + (100 * 1 + 100 * 0.25 + 15 * 4) / 1e6;
    expect(result.spend.totalUsd).toBeCloseTo(cost, 12);
  });
});
