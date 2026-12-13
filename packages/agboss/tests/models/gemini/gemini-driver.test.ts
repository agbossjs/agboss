/**
 * #1518 AC1: `GeminiDriver` (AI Studio, an API key) and `VertexGeminiDriver` (a service account) run the
 * same tool loops, streamed and not, and the same structured answers, on no SDK.
 */
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "../../../src/langchain-adapter/index.js";
import { describe, expect, it } from "vitest";
import {
  answer,
  gatewayOn,
  json,
  scripted,
  settingsOf,
  sse,
  token,
  TOKEN_URL,
  present,
} from "./gemini.fixture.js";

const TOOL = {
  type: "function",
  function: {
    name: "lookup-clause",
    description: "The text of a clause",
    parameters: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { number: { type: "string" } },
      required: ["number"],
    },
  },
} as const;

const chatOf = (send: typeof fetch, provider = "studio-provider") =>
  gatewayOn(send).chatModel({
    user: { kind: "agent", agent: "scout" },
    settings: settingsOf(provider),
  });

describe("#1518 AC1: runs tools and DTO output on AI Studio and Vertex endpoints", () => {
  it("AI Studio: the key goes in x-goog-api-key, never in the URL, and the answer is accounted", async () => {
    const stub = scripted([json(answer([{ text: "hello" }]))]);

    const message = await chatOf(stub.fetch).invoke([
      new SystemMessage("be brief"),
      new HumanMessage("hi"),
    ]);

    expect(stub.seen).toHaveLength(1);
    expect(stub.seen[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(stub.seen[0]?.headers["x-goog-api-key"]).toBe("studio-key-123");
    expect(stub.seen[0]?.headers.authorization).toBeUndefined();
    expect(stub.seen[0]?.raw).not.toContain("studio-key-123");
    expect(stub.seen[0]?.body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      systemInstruction: { parts: [{ text: "be brief" }] },
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 500,
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    expect(message.text).toBe("hello");
    expect(message.usage_metadata).toMatchObject({ input_tokens: 10, output_tokens: 5 });
    expect(message.response_metadata).toEqual({
      finish_reason: "stop",
      modelVersion: "gemini-2.5-flash-002",
    });
  });

  it("a tool loop: the tools are declared sorted, a functionCall is a tool call, its result goes back as a functionResponse", async () => {
    const stub = scripted([
      json(answer([{ functionCall: { name: "lookup-clause", args: { number: "4.2" } } }])),
      json(answer([{ text: "clause 4.2 says so" }])),
    ]);
    const model = present(
      chatOf(stub.fetch).bindTools?.([
        { ...TOOL, function: { ...TOOL.function, name: "z-tool" } },
        TOOL,
      ]),
    );

    const first = await model.invoke([new HumanMessage("review")]);
    const call = present(first.tool_calls?.[0]);
    const second = await model.invoke([
      new HumanMessage("review"),
      new AIMessage({ content: "", tool_calls: [call] }),
      new ToolMessage({ tool_call_id: call.id ?? "", content: "clause 4.2: pay on time" }),
    ]);

    expect(call).toMatchObject({ name: "lookup-clause", args: { number: "4.2" }, id: "resp-1-0" });
    expect(first.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
    const declared = present(
      (stub.seen[0]?.body?.tools as { functionDeclarations: { name: string }[] }[])[0],
    );
    expect(declared.functionDeclarations.map((tool) => tool.name)).toEqual([
      "lookup-clause",
      "z-tool",
    ]);
    expect(declared.functionDeclarations[0]).toEqual({
      name: "lookup-clause",
      description: "The text of a clause",
      parametersJsonSchema: {
        type: "object",
        properties: { number: { type: "string" } },
        required: ["number"],
      },
    });
    expect(stub.seen[1]?.body?.contents).toEqual([
      { role: "user", parts: [{ text: "review" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "lookup-clause", args: { number: "4.2" } } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "lookup-clause",
              response: { output: "clause 4.2: pay on time" },
            },
          },
        ],
      },
    ]);
    expect(second.text).toBe("clause 4.2 says so");
  });

  it("tool_choice names the tool the answer must call", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const model = chatOf(stub.fetch).bindTools?.([TOOL], { tool_choice: "lookup-clause" });

    await model?.invoke([new HumanMessage("go")]);

    expect(stub.seen[0]?.body?.toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup-clause"] },
    });
  });

  it("a streamed call: the text comes as it is said, the usage and the finish once, at the end", async () => {
    const stub = scripted([
      sse([
        {
          candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }],
          modelVersion: "gemini-2.5-flash-002",
          usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
        },
        {
          candidates: [
            { content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" },
          ],
          modelVersion: "gemini-2.5-flash-002",
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            thoughtsTokenCount: 7,
            totalTokenCount: 22,
          },
        },
      ]),
    ]);

    const chunks: string[] = [];
    let whole;
    for await (const chunk of await chatOf(stub.fetch).stream([new HumanMessage("hi")])) {
      chunks.push(chunk.text);
      whole = whole === undefined ? chunk : whole.concat(chunk);
    }

    expect(stub.seen[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    expect(chunks.join("")).toBe("Hello");
    expect(whole?.text).toBe("Hello");
    // the thinking is billed as output: 5 candidates + 7 thoughts
    expect(whole?.usage_metadata).toMatchObject({ input_tokens: 10, output_tokens: 12 });
    expect(whole?.response_metadata).toEqual({
      finish_reason: "stop",
      modelVersion: "gemini-2.5-flash-002",
    });
  });

  it("a streamed tool call keeps its arguments whole and ends the answer as tool_calls", async () => {
    const stub = scripted([
      sse([
        {
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "lookup-clause", args: { number: "9" } } }],
              },
              finishReason: "STOP",
            },
          ],
          responseId: "r-9",
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
        },
      ]),
    ]);

    let whole;
    for await (const chunk of (await chatOf(stub.fetch)
      .bindTools?.([TOOL])
      .stream([new HumanMessage("go")])) ?? [])
      whole = whole === undefined ? chunk : whole.concat(chunk);

    expect(whole?.tool_calls).toEqual([
      { name: "lookup-clause", args: { number: "9" }, id: "r-9-0", type: "tool_call" },
    ]);
    expect(whole?.response_metadata).toMatchObject({ finish_reason: "tool_calls" });
  });

  it("a structured answer: a JSON-schema response_format is responseJsonSchema", async () => {
    const stub = scripted([json(answer([{ text: '{"clause":"4.2"}' }]))]);
    const schema = { type: "object", properties: { clause: { type: "string" } } };

    await chatOf(stub.fetch).invoke([new HumanMessage("review")], {
      response_format: { type: "json_schema", json_schema: { name: "review", schema } },
    } as never);

    expect(stub.seen[0]?.body?.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      responseJsonSchema: schema,
    });
  });

  it("tools and a response_format together are refused, not one of them dropped", async () => {
    const stub = scripted([json(answer([{ text: "x" }]))]);
    const model = chatOf(stub.fetch).bindTools?.([TOOL]);

    await expect(
      model?.invoke([new HumanMessage("go")], {
        response_format: { type: "json_object" },
      } as never),
    ).rejects.toThrow("tools or a response_format, not both");
    expect(stub.seen).toHaveLength(0);
  });

  it("Vertex in a region: the regional endpoint, a Bearer token from one exchange of a signed assertion", async () => {
    const stub = scripted((url) =>
      url === TOKEN_URL ? token("access-1") : json(answer([{ text: "from vertex" }])),
    );

    const message = await chatOf(stub.fetch, "vertex-provider").invoke([new HumanMessage("hi")]);

    const [exchange, call] = stub.seen;
    expect(exchange?.url).toBe(TOKEN_URL);
    expect(exchange?.raw).toMatch(
      /^grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=ey/,
    );
    expect(call?.url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
    expect(call?.headers.authorization).toBe("Bearer access-1");
    expect(call?.headers["x-goog-api-key"]).toBeUndefined();
    expect(message.text).toBe("from vertex");
  });

  it("Vertex global: the endpoint has no region in its host", async () => {
    const stub = scripted((url) => (url === TOKEN_URL ? token() : json(answer([{ text: "g" }]))));

    await chatOf(stub.fetch, "vertex-global-provider").invoke([new HumanMessage("hi")]);

    expect(stub.seen[1]?.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-2.5-flash:generateContent",
    );
  });
});
