/**
 * #1708 — a dry run answers an MCP facade tool from the tool's `outputSchema` and a typed A2A call from the
 * contract's output DTO instead of refusing: deterministic, valid against the schema, never a `tools/call`
 * or a `message/send`, never refused where a mock or a schema answers it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { synthesizedFromJsonSchema } from "../../src/app/dry-run-json-schema.js";
import { dryRunWrite } from "../../src/app/dry-run-service.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { Integer, Text } from "../../src/dto/index.js";
import { mcpServer } from "../../src/tools/index.js";
import { usd } from "../../src/units/index.js";
import { inStep as inFrame } from "../helpers/in-step.js";

const inStep = <T>(work: () => Promise<T> | T): Promise<T> =>
  inFrame(work, { execution: { tenant: { application: {} } } });

const NOW = new Date("2026-12-20T10:00:00.000Z");
const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => NOW);

class AnswerDto {
  @Text({ prompt: "the answer" })
  answer!: string;

  @Integer({ prompt: "how many", min: 3 })
  count!: number;
}

class AskDto {
  @Text({ prompt: "the question" })
  question!: string;
}

@A2AAgent({
  name: "typed-peer",
  url: "https://peer.example",
  costPerCall: usd(0.01),
  input: AskDto,
  output: AnswerDto,
})
class TypedPeer extends A2AClient<AskDto, AnswerDto> {}

@A2AAgent({
  name: "reading-peer",
  url: "https://peer.example",
  costPerCall: usd(0.01),
  effect: "reads",
  input: AskDto,
  output: AnswerDto,
})
class ReadingPeer extends A2AClient<AskDto, AnswerDto> {}

const OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "at", "n", "tags"],
  properties: {
    ok: { type: "boolean" },
    at: { type: "string", format: "date-time" },
    n: { type: "integer", minimum: 5 },
    tags: { type: "array", minItems: 2, items: { type: "string", minLength: 3 } },
  },
};

const facadeOf = () => {
  const server = mcpServer("srv");
  const facade = server.tool({
    tool: "charge",
    description: "Charges",
    input: z.object({ id: z.string() }),
    output: z.object({
      ok: z.boolean(),
      at: z.string(),
      n: z.number(),
      tags: z.array(z.string()),
    }),
  });
  const called = vi.fn(() => Promise.resolve({ content: [], structuredContent: { ok: true } }));
  return { server, facade, called };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1708 the JSON-Schema generator", () => {
  it("makes the smallest value that meets the limits, dates from the clock", () => {
    expect(synthesizedFromJsonSchema(OUTPUT_SCHEMA, NOW)).toEqual({
      value: { ok: false, at: "2026-12-20T10:00:00.000Z", n: 5, tags: ["aaa", "aaa"] },
    });
  });

  it("prefers default, examples, const and enum in that order", () => {
    const of = (schema: object) => synthesizedFromJsonSchema(schema, NOW);

    expect(of({ type: "string", default: "d", examples: ["e"], const: "c", enum: ["x"] })).toEqual({
      value: "d",
    });
    expect(of({ type: "string", examples: ["e"], const: "c" })).toEqual({ value: "e" });
    expect(of({ type: "string", const: "c", enum: ["x"] })).toEqual({ value: "c" });
    expect(of({ enum: ["x", "y"] })).toEqual({ value: "x" });
  });

  it("gives the fixed formats and refuses the others naming the keyword", () => {
    const of = (format: string) => synthesizedFromJsonSchema({ type: "string", format }, NOW);

    expect(of("date")).toEqual({ value: "2026-12-20" });
    expect(of("uuid")).toEqual({ value: "00000000-0000-4000-8000-000000000000" });
    expect(of("email")).toEqual({ value: "user@example.invalid" });
    expect(of("uri")).toEqual({ value: "https://example.invalid/" });
    expect(of("hostname")).toEqual({ keyword: "format" });
    expect(synthesizedFromJsonSchema({ type: "string", pattern: "^a" }, NOW)).toEqual({
      keyword: "pattern",
    });
    expect(synthesizedFromJsonSchema({ $ref: "#/x" }, NOW)).toEqual({ keyword: "$ref" });
    expect(synthesizedFromJsonSchema({ type: "string", maxLength: 1, minLength: 2 }, NOW)).toEqual({
      keyword: "maxLength",
    });
    expect(synthesizedFromJsonSchema({}, NOW)).toEqual({ keyword: "type" });
    expect(synthesizedFromJsonSchema(undefined, NOW)).toEqual({ keyword: "schema" });
  });

  it("meets numeric bounds, steps and variants", () => {
    const of = (schema: object) => synthesizedFromJsonSchema(schema, NOW);

    expect(of({ type: "number", exclusiveMinimum: 2.5 })).toEqual({ value: 3 });
    expect(of({ type: "integer", minimum: 7, multipleOf: 5 })).toEqual({ value: 10 });
    expect(of({ type: "integer", minimum: 7, maximum: 8, multipleOf: 5 })).toEqual({
      keyword: "maximum",
    });
    expect(of({ anyOf: [{ type: "null" }, { type: "string" }] })).toEqual({ value: null });
    expect(of({ type: ["string", "null"] })).toEqual({ value: "" });
    expect(of({ type: "array", items: { type: "boolean" } })).toEqual({ value: [] });
    expect(
      of({ type: "array", minItems: 2, uniqueItems: true, items: { type: "string" } }),
    ).toEqual({ keyword: "uniqueItems" });
    expect(of({ type: "object", required: ["a"], properties: {} })).toEqual({
      keyword: "required",
    });
  });
});

describe("#1708 an MCP facade tool in a dry run", () => {
  it("is answered from the tool's outputSchema, listed as synthesized, and the server is never called", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [
      { name: "charge", outputSchema: OUTPUT_SCHEMA, annotations: { readOnlyHint: false } },
    ]);
    const run = scope();

    const answered = await inDryRun(run, () => inStep(() => facade.invoke({ id: "1" })));

    // valid against the facade's own output: the one a live result is checked by
    expect(answered).toMatchObject({
      kind: "ok",
      value: { ok: false, at: "2026-12-20T10:00:00.000Z", n: 5, tags: ["aaa", "aaa"] },
    });
    expect(called).not.toHaveBeenCalled();
    expect((await run.report()).effects).toMatchObject([
      {
        kind: "mcp",
        seamName: "srv__charge",
        resolution: "schema-synthesized",
        effect: "write",
      },
    ]);
  });

  it("is the same answer on every run, and labels the hint: read, write, unknown", async () => {
    const answers: unknown[] = [];
    const labels: unknown[] = [];
    for (const annotations of [{ readOnlyHint: true }, {}, undefined]) {
      const { server, facade, called } = facadeOf();
      server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA, annotations }]);
      const run = scope();
      answers.push(await inDryRun(run, () => inStep(() => facade.invoke({ id: "1" }))));
      labels.push((await run.report()).effects[0]?.effect);
    }

    expect(labels).toEqual(["read", "unknown", "unknown"]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("a mock still answers first", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);
    const run = scope({ mocks: { mcp: { srv__charge: { ok: true, at: "m", n: 1, tags: [] } } } });

    const answered = await inDryRun(run, () => inStep(() => facade.invoke({ id: "1" })));

    expect(answered).toMatchObject({ kind: "ok", value: { at: "m" } });
    expect((await run.report()).effects[0]).toMatchObject({ resolution: "mock" });
    expect(called).not.toHaveBeenCalled();
  });

  it("with no outputSchema is refused, plainly, and nothing is called", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge" }]);

    const failure = await inDryRun(scope(), () => inStep(() => facade.invoke({ id: "1" }))).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(SimulationError.Refused);
    expect((failure as Error).message).toContain(
      "this tool declares no outputSchema, so a dry run cannot synthesize its answer; add a mock",
    );
    expect((failure as Error).message).toContain('mocks.mcp["srv__charge"]');
    expect(called).not.toHaveBeenCalled();
  });

  it("is refused for a tool the server did not list, an unmeetable schema and a schema the facade rejects", async () => {
    const cases: [readonly object[], string][] = [
      [[], "declares no outputSchema"],
      [[{ name: "charge", outputSchema: { type: "string", pattern: "^a" } }], '("pattern")'],
      [
        [{ name: "charge", outputSchema: { type: "object", properties: {} } }],
        "does not fit the facade's output",
      ],
    ];
    for (const [tools, text] of cases) {
      const { server, facade, called } = facadeOf();
      server.bind(called, tools as never);

      const failure = await inDryRun(scope(), () => inStep(() => facade.invoke({ id: "1" }))).catch(
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(SimulationError.Refused);
      expect((failure as Error).message).toContain(text);
      expect(called).not.toHaveBeenCalled();
    }
  });

  it("onUnstubbedWrite fail keeps the refusal: synthesis is off", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);

    await expect(
      inDryRun(scope({ onUnstubbedWrite: "fail" }), () => inStep(() => facade.invoke({ id: "1" }))),
    ).rejects.toBeInstanceOf(SimulationError.Refused);
    expect(called).not.toHaveBeenCalled();
  });

  it("outside a dry run the server is called and nothing is synthesized", async () => {
    const { server, facade } = facadeOf();
    const called = vi.fn(() =>
      Promise.resolve({
        content: [],
        structuredContent: { ok: true, at: "real", n: 1, tags: [] },
      }),
    );
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);

    const result = await facade.invoke({ id: "1" });

    expect(result).toMatchObject({ kind: "ok", value: { at: "real" } });
    expect(called).toHaveBeenCalledTimes(1);
  });
});

describe("#1708 a typed A2A call in a dry run", () => {
  it("execute is answered from contract.output, deterministic and valid, and nothing is sent", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const run = scope();
    const peer = new TypedPeer();

    const first = await inDryRun(run, () => inStep(() => peer.execute({ question: "q" })));
    const second = await inDryRun(scope(), () =>
      inStep(() => new TypedPeer().execute({ question: "q" })),
    );

    expect(first).toEqual(second);
    expect(first.count).toBeGreaterThanOrEqual(3);
    expect(typeof first.answer).toBe("string");
    expect(fetched).not.toHaveBeenCalled();
    expect((await run.report()).effects).toMatchObject([
      { kind: "a2a", seamName: "typed-peer", resolution: "schema-synthesized", effect: "unknown" },
    ]);
  });

  it("through the effect guard, an unmocked write is answered, a mock still wins, and fail unwinds as before", async () => {
    const call = (run: DryRunScope) =>
      inDryRun(run, () =>
        inStep(() =>
          dryRunWrite(
            { service: "TypedPeer", port: undefined, effect: "writes-external" },
            TypedPeer,
            "execute",
            [{ question: "q" }],
          ),
        ),
      );

    const synthesized = await call(scope());
    const mocked = await call(scope({ mocks: { a2a: { "typed-peer": "mock" } } }));

    expect(synthesized).toMatchObject({ count: expect.any(Number) as unknown });
    expect(mocked).toBe("mock");
    await expect(call(scope({ onUnstubbedWrite: "fail" }))).rejects.toBeInstanceOf(
      SimulationError.UnstubbedWrite,
    );
  });

  it("a mock answers execute directly, and fail refuses where the call would reach the wire", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const peer = new TypedPeer();

    const mocked = await inDryRun(
      scope({ mocks: { a2a: { "typed-peer": { answer: "m", count: 9 } } } }),
      () => inStep(() => peer.execute({ question: "q" })),
    );
    const refused = inDryRun(scope({ onUnstubbedWrite: "fail" }), () =>
      inStep(() => peer.execute({ question: "q" })),
    );

    expect(mocked).toEqual({ answer: "m", count: 9 });
    await expect(refused).rejects.toBeInstanceOf(SimulationError.Refused);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("a peer that only reads is not synthesized: it goes on live", async () => {
    const run = scope();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    await expect(
      inDryRun(run, () => inStep(() => new ReadingPeer().execute({ question: "q" }))),
    ).rejects.toThrow("network failure");
    expect((await run.report()).effects).toEqual([]);
  });
});
