/**
 * #1620 AC1, AC2 — a `@Tool` under a dry run: the same four tiers as an action, and a write service
 * an at-least-once step reaches is never called (the effect guard answers it).
 */
import { describe, expect, it } from "vitest";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { Integer, Text } from "../../src/dto/index.js";
import { Tool } from "../../src/index.js";
import { inStep } from "../helpers/in-step.js";
import { toolOf } from "../../src/components/runtime.js";

class AskDto {
  @Text({ prompt: "an id" })
  id!: string;
}

class AnswerDto {
  @Text({ prompt: "an answer" })
  answer!: string;

  @Integer({ prompt: "a count" })
  count!: number;
}

const calls = { executed: 0, simulated: 0 };

@Tool({
  name: "writer-tool",
  description: "Writes",
  effect: "at-least-once",
  reason: "a repeat is harmless",
  input: AskDto,
  output: AnswerDto,
})
class WriterTool {
  execute(input: AskDto): AnswerDto {
    calls.executed += 1;
    return { answer: input.id, count: 1 };
  }

  simulate(input: AskDto): AnswerDto {
    calls.simulated += 1;
    return { answer: `sim-${input.id}`, count: 2 };
  }
}

@Tool({
  name: "plain-tool",
  description: "Writes with no simulate",
  effect: "at-least-once",
  reason: "a repeat is harmless",
  input: AskDto,
  output: AnswerDto,
})
class PlainTool {
  execute(input: AskDto): AnswerDto {
    calls.executed += 1;
    return { answer: input.id, count: 1 };
  }
}

const scope = (options = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));

describe("#1620 AC2 a tool in a dry run", () => {
  it("AC2: its own simulate() answers; execute never runs", async () => {
    calls.executed = calls.simulated = 0;
    const run = scope();

    const out = await inDryRun(run, () =>
      inStep(() => toolOf(new WriterTool()).invoke({ id: "7" })),
    );

    expect(out).toMatchObject({ kind: "ok", value: { answer: "sim-7", count: 2 } });
    expect(calls).toMatchObject({ executed: 0, simulated: 1 });
    expect((await run.report()).effects[0]).toMatchObject({
      kind: "tool",
      resolution: "component-simulate",
    });
  });

  it("AC2: a mock beats simulate(); a function mock gets the input", async () => {
    const run = scope({
      mocks: {
        tools: { "writer-tool": (given: AskDto) => ({ answer: `m-${given.id}`, count: 3 }) },
      },
    });

    const out = await inDryRun(run, () =>
      inStep(() => toolOf(new WriterTool()).invoke({ id: "7" })),
    );

    expect(out).toMatchObject({ kind: "ok", value: { answer: "m-7" } });
  });

  it("AC2: a mock the output refuses is SimulationError.InvalidMock, not a message to the model", async () => {
    const run = scope({ mocks: { tools: { "writer-tool": { answer: 1 } } } });

    await expect(
      inDryRun(run, () => inStep(() => toolOf(new WriterTool()).invoke({ id: "7" }))),
    ).rejects.toBeInstanceOf(SimulationError.InvalidMock);
  });

  it("AC2: an unmocked tool with no simulate runs its execute under the guard (nothing to answer yet)", async () => {
    calls.executed = 0;
    const out = await inDryRun(scope(), () =>
      inStep(() => toolOf(new PlainTool()).invoke({ id: "7" })),
    );

    expect(out).toMatchObject({ kind: "ok" });
    expect(calls.executed).toBe(1);
  });
});
