/**
 * #1708 — a dry run answers an MCP facade tool from the tool's `outputSchema` and a typed A2A call from the
 * contract's output DTO instead of refusing: deterministic, valid against the schema, never a `tools/call`
 * or a `message/send`, never refused where a mock or a schema answers it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import {
  DryRunInterceptedSignal,
  DryRunScope,
  inDryRun,
  resolvedDryRun,
} from "../../src/app/dry-run-scope.js";
import { dryRunPeer, peerOf } from "../../src/app/dry-run-answers.js";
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
const BOUND = 128 * 1024;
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
    expect(synthesizedFromJsonSchema(OUTPUT_SCHEMA, NOW, BOUND)).toEqual({
      value: { ok: false, at: "2026-12-20T10:00:00.000Z", n: 5, tags: ["aaa", "aaa"] },
    });
  });

  it("prefers default, examples, const and enum in that order", () => {
    const of = (schema: object) => synthesizedFromJsonSchema(schema, NOW, BOUND);

    expect(of({ type: "string", default: "d", examples: ["e"], const: "c", enum: ["x"] })).toEqual({
      value: "d",
    });
    expect(of({ type: "string", examples: ["e"], const: "c" })).toEqual({ value: "e" });
    expect(of({ type: "string", const: "c", enum: ["x"] })).toEqual({ value: "c" });
    expect(of({ enum: ["x", "y"] })).toEqual({ value: "x" });
  });

  it("gives the fixed formats and refuses the others naming the keyword", () => {
    const of = (format: string) =>
      synthesizedFromJsonSchema({ type: "string", format }, NOW, BOUND);

    expect(of("date")).toEqual({ value: "2026-12-20" });
    expect(of("uuid")).toEqual({ value: "00000000-0000-4000-8000-000000000000" });
    expect(of("email")).toEqual({ value: "user@example.invalid" });
    expect(of("uri")).toEqual({ value: "https://example.invalid/" });
    expect(of("hostname")).toEqual({ keyword: "format" });
    expect(synthesizedFromJsonSchema({ type: "string", pattern: "^a" }, NOW, BOUND)).toEqual({
      keyword: "pattern",
    });
    expect(synthesizedFromJsonSchema({ $ref: "#/x" }, NOW, BOUND)).toEqual({ keyword: "$ref" });
    expect(
      synthesizedFromJsonSchema({ type: "string", maxLength: 1, minLength: 2 }, NOW, BOUND),
    ).toEqual({
      keyword: "maxLength",
    });
    expect(synthesizedFromJsonSchema({}, NOW, BOUND)).toEqual({ keyword: "type" });
    expect(synthesizedFromJsonSchema(undefined, NOW, BOUND)).toEqual({ keyword: "schema" });
  });

  it("meets numeric bounds, steps and variants", () => {
    const of = (schema: object) => synthesizedFromJsonSchema(schema, NOW, BOUND);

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

/** Spies on the two ways the generator could allocate a count of items: `repeat` and `Array.from({ length })`. */
function spyOnAllocations(bound = BOUND) {
  const counts: number[] = [];
  // an allocation above the bound fails at once: a mutant that makes it must not exhaust the worker's memory
  const refuse = (count: number): void => {
    if (!(count <= bound)) throw new RangeError(`allocation of ${String(count)}`);
  };
  const repeat = Reflect.get(String.prototype, "repeat") as (
    this: string,
    count?: number,
  ) => string;
  const from = Array.from.bind(Array) as (...args: unknown[]) => unknown[];
  vi.spyOn(String.prototype, "repeat").mockImplementation(function (this: string, count?: number) {
    counts.push(Number(count));
    refuse(Number(count));
    return repeat.call(this, count);
  });
  vi.spyOn(Array, "from").mockImplementation(((...args: unknown[]) => {
    const length = (args[0] as { length?: unknown } | null)?.length;
    if (typeof length === "number") {
      counts.push(length);
      refuse(length);
    }
    return from(...args);
  }) as never);
  return {
    expectNoneAbove: (bound: number) => {
      // refused before any allocation: no count above the bound was ever asked for
      expect(counts.filter((count) => !(count <= bound))).toEqual([]);
    },
  };
}

describe("#1708 a schema of a remote server cannot make a dry run allocate without bound", () => {
  const of = (schema: object, bound = BOUND) => synthesizedFromJsonSchema(schema, NOW, bound);

  it("refuses a huge minLength, naming the keyword, before it allocates", () => {
    const allocations = spyOnAllocations();

    expect(of({ type: "string", minLength: 1e9 })).toEqual({
      keyword: "minLength",
      isTooLarge: true,
    });
    expect(of({ type: "string", minLength: Number.MAX_SAFE_INTEGER })).toEqual({
      keyword: "minLength",
      isTooLarge: true,
    });
    allocations.expectNoneAbove(BOUND);
  });

  it("refuses minItems that multiply through nesting", () => {
    const nested = {
      type: "array",
      minItems: 1e4,
      items: {
        type: "array",
        minItems: 1e4,
        items: { type: "array", minItems: 1e4, items: { type: "string" } },
      },
    };
    const allocations = spyOnAllocations();

    const made = of(nested);

    // asserted by its parts: a value this nested must never reach a failure's diff
    expect("value" in made).toBe(false);
    expect("keyword" in made && made.keyword).toBe("minItems");
    expect("isTooLarge" in made && made.isTooLarge).toBe(true);
    allocations.expectNoneAbove(BOUND);
  });

  it("refuses a huge minItems of a scalar, and a huge object of required properties", () => {
    expect(of({ type: "array", minItems: 1e12, items: { type: "boolean" } })).toEqual({
      keyword: "minItems",
      isTooLarge: true,
    });
    const required = Array.from({ length: 50 }, (_, index) => `field-${String(index)}`);
    const properties = Object.fromEntries(required.map((name) => [name, { type: "string" }]));

    expect(of({ type: "object", required, properties }, 100)).toMatchObject({ isTooLarge: true });
    expect(of({ type: "object", required, properties })).toHaveProperty("value");
  });

  it("counts what the schema names itself", () => {
    expect(of({ default: "x".repeat(200) }, 100)).toEqual({ keyword: "default", isTooLarge: true });
  });

  it("keeps a value that fits exactly the bound", () => {
    expect(of({ type: "string", minLength: 3 }, 5)).toEqual({ value: "aaa" });
    expect(of({ type: "string", minLength: 4 }, 5)).toEqual({
      keyword: "minLength",
      isTooLarge: true,
    });
  });

  it("refuses a count that is not a non-negative safe integer, naming the keyword", () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity, 2 ** 60, "3", null]) {
      expect(of({ type: "string", minLength: bad })).toEqual({ keyword: "minLength" });
      expect(of({ type: "array", minItems: bad, items: { type: "string" } })).toEqual({
        keyword: "minItems",
      });
      expect(of({ type: "object", minProperties: bad })).toEqual({ keyword: "minProperties" });
    }
    expect(of({ type: "string", maxLength: -1 })).toEqual({ keyword: "maxLength" });
    expect(of({ type: "string", maxLength: 1.5 })).toEqual({ keyword: "maxLength" });
  });

  it("a facade tool is refused with the bound named, and the server is never called", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [
      {
        name: "charge",
        outputSchema: {
          type: "object",
          required: ["tags"],
          properties: {
            tags: { type: "array", minItems: 1e9, items: { type: "string", minLength: 1e9 } },
          },
        },
      },
    ]);

    const failure = await inDryRun(scope(), () => inStep(() => facade.invoke({ id: "1" }))).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(SimulationError.Refused);
    expect(failure).toMatchObject({ seam: "mcp.call" });
    expect((failure as Error).message).toContain(
      "needs a value larger than the tool's maxResultSize",
    );
    expect(called).not.toHaveBeenCalled();
  });

  it("the bound is the tool's: a facade given a small maxResultSize refuses what the default would allow", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);

    const failure = await inDryRun(scope(), () =>
      inStep(() =>
        facade.invoke(
          { id: "1" },
          {
            signal: new AbortController().signal,
            reportCost: () => undefined,
            maxResultSize: 10 as never,
          },
        ),
      ),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SimulationError.Refused);
    expect(failure).toMatchObject({ seam: "mcp.call" });
  });
});

describe("#1708 a dry run records no synthesized answer for a replay", () => {
  it("MCP and A2A answers reach no transport, no VCR cassette, no call record: only the report lists them", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const recordA2ACall = vi.fn();
    const recordActionCall = vi.fn();
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);
    const run = scope();

    await inDryRun(run, () =>
      inFrame(
        async () => {
          await facade.invoke({ id: "1" });
          await new TypedPeer().execute({ question: "q" });
          await new ReadingPeer().execute({ question: "q" });
        },
        {
          execution: { tenant: { application: {} } },
          services: { recordA2ACall, recordActionCall },
        },
      ),
    );

    expect(fetched).not.toHaveBeenCalled();
    expect(called).not.toHaveBeenCalled();
    // the call records are what a shadow replay (#1477) answers from, a cassette's entries what a VCR replay does
    expect(recordA2ACall).not.toHaveBeenCalled();
    expect(recordActionCall).not.toHaveBeenCalled();
    expect((await run.report()).effects.map((entry) => entry.resolution)).toEqual([
      "schema-synthesized",
      "schema-synthesized",
      "schema-synthesized",
    ]);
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
    expect(failure).toMatchObject({ seam: "mcp.call" });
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
      expect(failure).toMatchObject({ seam: "mcp.call" });
      expect((failure as Error).message).toContain(text);
      expect(called).not.toHaveBeenCalled();
    }
  });

  it("onUnstubbedWrite fail keeps the refusal: synthesis is off", async () => {
    const { server, facade, called } = facadeOf();
    server.bind(called, [{ name: "charge", outputSchema: OUTPUT_SCHEMA }]);

    const failure = await inDryRun(scope({ onUnstubbedWrite: "fail" }), () =>
      inStep(() => facade.invoke({ id: "1" })),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SimulationError.Refused);
    expect(failure).toMatchObject({ seam: "mcp.call" });
    expect((failure as Error).message).toContain('answer it with mocks.mcp["srv__charge"]');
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

  it("a peer declared reads is synthesized too: execute is answered from contract.output, labelled read, and nothing is sent", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const run = scope();

    const answered = await inDryRun(run, () =>
      inStep(() => new ReadingPeer().execute({ question: "q" })),
    );

    expect(answered.count).toBeGreaterThanOrEqual(3);
    expect(fetched).not.toHaveBeenCalled();
    expect((await run.report()).effects).toMatchObject([
      { kind: "a2a", seamName: "reading-peer", resolution: "schema-synthesized", effect: "read" },
    ]);
  });
});

describe("#1708 the generator's limits, one keyword at a time", () => {
  const of = (schema: unknown, bound = BOUND) => synthesizedFromJsonSchema(schema, NOW, bound);

  it("reads only a number as a bound or a step", () => {
    expect(of({ type: "number", minimum: "5" })).toEqual({ value: 0 });
    expect(of({ type: "integer", minimum: 3, multipleOf: "2" })).toEqual({ value: 3 });
    expect(of({ type: "integer", minimum: 3, maximum: "1" })).toEqual({ value: 3 });
  });

  it("an integer rounds its lower bound up, a number keeps it", () => {
    expect(of({ type: "integer", minimum: 2.5 })).toEqual({ value: 3 });
    expect(of({ type: "number", minimum: 2.5 })).toEqual({ value: 2.5 });
  });

  it("takes the stricter of minimum and exclusiveMinimum", () => {
    expect(of({ type: "integer", minimum: 10, exclusiveMinimum: 5 })).toEqual({ value: 10 });
    expect(of({ type: "integer", minimum: 3, exclusiveMinimum: 3 })).toEqual({ value: 4 });
    expect(of({ type: "number", minimum: 2, exclusiveMinimum: 2.5 })).toEqual({ value: 3 });
    expect(of({ type: "number", exclusiveMinimum: -5 })).toEqual({ value: 0 });
  });

  it("meets maximum and exclusiveMaximum exactly at their edge, else names maximum", () => {
    expect(of({ type: "integer", minimum: 5, maximum: 5 })).toEqual({ value: 5 });
    expect(of({ type: "integer", minimum: 5, maximum: 4 })).toEqual({ keyword: "maximum" });
    expect(of({ type: "integer", minimum: 5, exclusiveMaximum: 6 })).toEqual({ value: 5 });
    expect(of({ type: "integer", minimum: 5, exclusiveMaximum: 5 })).toEqual({
      keyword: "maximum",
    });
    expect(of({ type: "integer", minimum: 5, exclusiveMaximum: 4 })).toEqual({
      keyword: "maximum",
    });
    expect(of({ type: "integer", maximum: -1 })).toEqual({ keyword: "maximum" });
  });

  it("refuses a multipleOf that is not positive, or that no integer meets", () => {
    expect(of({ type: "integer", multipleOf: 0, maximum: 10 })).toEqual({ keyword: "multipleOf" });
    expect(of({ type: "integer", multipleOf: -2, maximum: 10 })).toEqual({ keyword: "multipleOf" });
    expect(of({ type: "integer", multipleOf: 0 })).toEqual({ keyword: "multipleOf" });
    expect(of({ type: "integer", minimum: 1, multipleOf: 2.5 })).toEqual({ keyword: "multipleOf" });
    expect(of({ type: "number", minimum: 1, multipleOf: 2.5 })).toEqual({ value: 2.5 });
  });

  it("counts a scalar at its width: it fits the bound or names its keyword", () => {
    expect(of({ type: "number" }, 24)).toEqual({ value: 0 });
    expect(of({ type: "number" }, 23)).toEqual({ keyword: "minimum", isTooLarge: true });
    expect(of({ type: "boolean" }, 24)).toEqual({ value: false });
    expect(of({ type: "boolean" }, 23)).toEqual({ keyword: "type", isTooLarge: true });
    expect(of({ type: "null" }, 24)).toEqual({ value: null });
    expect(of({ type: "null" }, 23)).toEqual({ keyword: "type", isTooLarge: true });
  });

  it("names the type it does not know, or has none of", () => {
    expect(of({ type: "foo" })).toEqual({ keyword: "type" });
    expect(of({ type: [] })).toEqual({ keyword: "type" });
    expect(of({ type: 7 })).toEqual({ keyword: "type" });
    expect(of({ type: ["integer", "null"], minimum: 4 })).toEqual({ value: 4 });
  });

  it("a text is as long as minLength and no longer than maxLength", () => {
    expect(of({ type: "string", minLength: 0 })).toEqual({ value: "" });
    expect(of({ type: "string", minLength: 2, maxLength: 5 })).toEqual({ value: "aa" });
    expect(of({ type: "string", minLength: 2, maxLength: 2 })).toEqual({ value: "aa" });
    expect(of({ type: "string", minLength: 3, maxLength: 2 })).toEqual({ keyword: "maxLength" });
    expect(of({ type: "string", maxLength: "x" })).toEqual({ keyword: "maxLength" });
    // the minimum is named before the maximum
    expect(of({ type: "string", minLength: -1, maxLength: -1 })).toEqual({ keyword: "minLength" });
  });

  it("counts a format at its length and two quotes", () => {
    expect(of({ type: "string", format: "date-time" }, 26)).toEqual({
      value: "2026-12-20T10:00:00.000Z",
    });
    expect(of({ type: "string", format: "date-time" }, 25)).toEqual({
      keyword: "format",
      isTooLarge: true,
    });
  });

  it("an array has the brackets, the first item and each other item with its comma", () => {
    const strings = { type: "array", minItems: 2, items: { type: "string", minLength: 3 } };
    const three = { ...strings, minItems: 3 };

    expect(of(strings, 13)).toEqual({ value: ["aaa", "aaa"] });
    expect(of(strings, 12)).toEqual({ keyword: "minItems", isTooLarge: true });
    expect(of(three, 19)).toEqual({ value: ["aaa", "aaa", "aaa"] });
    expect(of(three, 18)).toEqual({ keyword: "minItems", isTooLarge: true });
    expect(JSON.stringify(["aaa", "aaa", "aaa"])).toHaveLength(19);
  });

  it("an array with no minItems is empty, with a bound for its brackets", () => {
    expect(of({ type: "array" })).toEqual({ value: [] });
    expect(of({ type: "array", minItems: 0, items: { type: "string" } }, 2)).toEqual({ value: [] });
    expect(of({ type: "array" }, 1)).toEqual({ keyword: "minItems", isTooLarge: true });
  });

  it("names items when the array needs one and the schema gives none that is an object", () => {
    for (const items of [undefined, null, "string", 7]) {
      expect(of({ type: "array", minItems: 1, items })).toEqual({ keyword: "items" });
    }
    expect(of({ type: "array", minItems: 1, items: { type: "string", pattern: "x" } })).toEqual({
      keyword: "pattern",
    });
  });

  it("names prefixItems and uniqueItems only where they cannot be met", () => {
    expect(of({ type: "array", prefixItems: [], items: { type: "string" } })).toEqual({
      keyword: "prefixItems",
    });
    expect(
      of({ type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } }),
    ).toEqual({ value: [""] });
    expect(
      of({ type: "array", minItems: 2, uniqueItems: true, items: { type: "string" } }),
    ).toEqual({ keyword: "uniqueItems" });
    expect(
      of({ type: "array", minItems: 2, uniqueItems: false, items: { type: "string" } }),
    ).toEqual({ value: ["", ""] });
  });

  it("an object has the braces and each required name, its colon and comma, with its value", () => {
    const object = {
      type: "object",
      required: ["ab"],
      properties: { ab: { type: "string", minLength: 3 } },
    };

    expect(of(object, 13)).toEqual({ value: { ab: "aaa" } });
    // the braces and the name with its quotes, colon and comma are 8; the value is 5 more
    expect(of(object, 12)).toEqual({ keyword: "minLength", isTooLarge: true });
    expect(of(object, 8)).toEqual({ keyword: "minLength", isTooLarge: true });
    expect(of(object, 7)).toEqual({ keyword: "required", isTooLarge: true });
    expect(of({ type: "object" }, 2)).toEqual({ value: {} });
    expect(of({ type: "object" }, 1)).toEqual({ keyword: "required", isTooLarge: true });
  });

  it("an object names required for a property that is no schema, minProperties for a minimum", () => {
    const withProperty = (property: unknown) =>
      of({ type: "object", required: ["a"], properties: { a: property } });

    expect(withProperty(null)).toEqual({ keyword: "required" });
    expect(withProperty("string")).toEqual({ keyword: "required" });
    expect(withProperty({ type: "string", pattern: "x" })).toEqual({ keyword: "pattern" });
    expect(of({ type: "object", minProperties: 0 })).toEqual({ value: {} });
    expect(of({ type: "object", minProperties: 1 })).toEqual({ keyword: "minProperties" });
    expect(of({ type: "object", required: "a" })).toEqual({ value: {} });
  });

  it("an empty examples or enum names nothing, and neither does a value that is no list", () => {
    expect(of({ type: "string", examples: [] })).toEqual({ value: "" });
    expect(of({ type: "string", enum: [] })).toEqual({ value: "" });
    expect(of({ type: "string", examples: "abc" })).toEqual({ value: "" });
    expect(of({ type: "string", enum: "abc" })).toEqual({ value: "" });
  });

  it("a variant is the first of oneOf, else of anyOf, and must be a schema", () => {
    expect(of({ type: "string", oneOf: [] })).toEqual({ value: "" });
    expect(of({ oneOf: [], anyOf: [{ type: "null" }] })).toEqual({ value: null });
    expect(of({ oneOf: [{ type: "null" }], anyOf: [{ type: "string" }] })).toEqual({ value: null });
    expect(of({ oneOf: ["x"] })).toEqual({ keyword: "oneOf" });
    expect(of({ oneOf: [null] })).toEqual({ keyword: "oneOf" });
    expect(of({ anyOf: ["x"] })).toEqual({ keyword: "anyOf" });
    expect(of({ anyOf: [null] })).toEqual({ keyword: "anyOf" });
  });

  it("names not, allOf and a schema that is none", () => {
    expect(of({ type: "string", not: {} })).toEqual({ keyword: "not" });
    expect(of({ type: "string", allOf: [] })).toEqual({ keyword: "allOf" });
    expect(of(null)).toEqual({ keyword: "schema" });
    expect(of("string")).toEqual({ keyword: "schema" });
  });

  it("goes twelve levels deep and no further, whichever way it nests", () => {
    const leaf = { type: "boolean" };
    const nest = (levels: number, wrap: (inner: object) => object): object => {
      let schema: object = leaf;
      for (let level = 0; level < levels; level += 1) schema = wrap(schema);
      return schema;
    };
    const wraps: Record<string, (inner: object) => object> = {
      array: (inner) => ({ type: "array", minItems: 1, items: inner }),
      object: (inner) => ({ type: "object", required: ["a"], properties: { a: inner } }),
      oneOf: (inner) => ({ oneOf: [inner] }),
      anyOf: (inner) => ({ anyOf: [inner] }),
    };

    for (const wrap of Object.values(wraps)) {
      expect(of(nest(12, wrap))).toHaveProperty("value");
      expect(of(nest(13, wrap))).toEqual({ keyword: "depth" });
    }
  });
});

describe("#1708 an A2A peer in a dry run, seen from its record and its refusals", () => {
  class Plain {
    readonly id = 1;
  }

  it("peerOf takes a client or its class, a declared effect or writes-external, else the class's name", () => {
    expect(peerOf(new TypedPeer())).toEqual({ name: "typed-peer", effect: "writes-external" });
    expect(peerOf(TypedPeer)).toEqual({ name: "typed-peer", effect: "writes-external" });
    expect(peerOf(new ReadingPeer())).toEqual({ name: "reading-peer", effect: "reads" });
    expect(peerOf(ReadingPeer)).toEqual({ name: "reading-peer", effect: "reads" });
    expect(peerOf(new Plain())).toEqual({ name: "Plain", effect: "writes-external" });
    expect(peerOf(Plain)).toEqual({ name: "Plain", effect: "writes-external" });
  });

  it("dryRunPeer answers nothing outside a dry run", async () => {
    await expect(
      dryRunPeer(new TypedPeer(), AnswerDto, { question: "q" }),
    ).resolves.toBeUndefined();
  });

  it("lists a mocked answer and a synthesized one with the answer and what answered", async () => {
    const mocked = scope({ mocks: { a2a: { "typed-peer": { answer: "m", count: 9 } } } });
    const synthesized = scope();

    await inDryRun(mocked, () => inStep(() => new TypedPeer().execute({ question: "q" })));
    const made = await inDryRun(synthesized, () =>
      inStep(() => new TypedPeer().execute({ question: "q" })),
    );

    expect((await mocked.report()).effects).toMatchObject([
      {
        kind: "a2a",
        seamName: "typed-peer",
        resolution: "mock",
        simulatedOutput: { answer: "m", count: 9 },
      },
    ]);
    expect((await synthesized.report()).effects).toMatchObject([
      {
        kind: "a2a",
        seamName: "typed-peer",
        resolution: "schema-synthesized",
        effect: "unknown",
        simulatedOutput: made,
      },
    ]);
  });

  it("refuses naming a2a.call a contract.output whose synthesized value does not fit", async () => {
    class StrictDto {
      @Integer({ prompt: "at least three", min: 3, example: 1 })
      count!: number;
    }
    @A2AAgent({
      name: "strict-peer",
      url: "https://peer.example",
      costPerCall: usd(0.01),
      input: AskDto,
      output: StrictDto,
    })
    class StrictPeer extends A2AClient<AskDto, StrictDto> {}

    const failure = await inDryRun(scope(), () =>
      inStep(() => new StrictPeer().execute({ question: "q" })),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SimulationError.Refused);
    expect(failure).toMatchObject({ seam: "a2a.call" });
    expect((failure as Error).message).toContain("does not fit it");
    expect((failure as Error).message).toContain('mocks.a2a["strict-peer"]');
  });

  it("answers only execute: any other call of a peer is unanswered, unwinding the step", async () => {
    const call = (property: string) =>
      inDryRun(scope(), () =>
        inStep(() =>
          dryRunWrite(
            { service: "TypedPeer", port: undefined, effect: "writes-external" },
            TypedPeer,
            property,
            [{ question: "q" }],
          ),
        ),
      );

    await expect(call("send")).rejects.toBeInstanceOf(DryRunInterceptedSignal);
    await expect(call("execute")).resolves.toMatchObject({ count: expect.any(Number) as unknown });
  });
});
