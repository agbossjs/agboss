/**
 * #1620 AC1, AC2 — a `@Tool` under a dry run: the same four tiers as an action, and a write service
 * an at-least-once step reaches is never called (the effect guard answers it).
 */
import { describe, expect, it, vi } from "vitest";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { Integer, Text } from "../../src/dto/index.js";
import { AllowAmbientEffects, Tool, ToolRefusal } from "../../src/index.js";
import { guarded, inComponent } from "../../src/app/effect-guard.js";
import { DryRunInterceptedSignal } from "../../src/app/dry-run-scope.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { asFixture } from "../helpers/as-fixture.js";
import { Injectable } from "../../src/index.js";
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

class Outbox {
  readonly label = "outbox";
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

  it("AC1: a self-fenced writer, a guard-enforced writer and a plain writer are never called in a dry run; a guard violation is still reported", async () => {
    const wrote = vi.fn(() => "written");
    const call = (effect: "writes-db" | "writes-external", selfFenced?: boolean) =>
      guarded(asFixture<{ go: () => string }>({ go: wrote }), Outbox, {
        effect,
        label: undefined,
        ...(selfFenced === true ? { selfFenced } : {}),
      });
    const run = scope();

    for (const [component, effect, selfFenced] of [
      ["at-least-once", "writes-external", false],
      ["at-least-once", "writes-db", true],
      ["idempotent", "writes-db", true],
    ] as const)
      await expect(
        inDryRun(run, () =>
          inStep(() => inComponent("step", component, () => call(effect, selfFenced).go())),
        ),
      ).rejects.toThrow(DryRunInterceptedSignal);
    expect(wrote).not.toHaveBeenCalled();
    // an idempotent step's own body calling a plain writer: the guard's refusal, not an interception
    await expect(
      inDryRun(run, () =>
        inStep(() => inComponent("step", "idempotent", () => call("writes-db").go())),
      ),
    ).rejects.toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(wrote).not.toHaveBeenCalled();
  });
});

@AllowAmbientEffects({ reason: "posts to a webhook" })
@Tool({
  name: "ambient-tool",
  description: "Writes where nothing sees it",
  effect: "at-least-once",
  reason: "a repeat is harmless",
  input: AskDto,
  output: AnswerDto,
})
class AmbientTool {
  execute(): AnswerDto {
    calls.executed += 1;
    return { answer: "live", count: 1 };
  }
}

@Tool({
  name: "refusing-tool",
  description: "Refuses in a dry run",
  effect: "at-least-once",
  reason: "a repeat is harmless",
  input: AskDto,
  output: AnswerDto,
})
class RefusingTool {
  readonly label = "refusing";

  execute(): AnswerDto {
    return { answer: "live", count: 1 };
  }

  simulate(): ToolRefusal {
    return ToolRefusal.of({ reason: `no, said ${this.label}` });
  }
}

@Injectable({ effect: "writes-external" })
class Mailbox {
  send(): string {
    return "sent";
  }
}

@Tool({
  name: "writing-tool",
  description: "Writes through a service",
  effect: "at-least-once",
  reason: "a repeat is harmless",
  input: AskDto,
  output: AnswerDto,
})
class WritingTool {
  execute(): AnswerDto {
    calls.executed += 1;
    guarded(new Mailbox(), Mailbox, { effect: "writes-external", label: undefined }).send();
    return { answer: "live", count: 1 };
  }
}

describe("#1620 AC1, AC2 a tool in a dry run, the rest of its tiers", () => {
  const invoke = (run: DryRunScope, tool: object) =>
    inDryRun(run, () => inStep(() => toolOf(tool as WriterTool).invoke({ id: "7" })));

  it("AC1: an ambient write tool is never entered: its output is synthesized and listed", async () => {
    calls.executed = 0;
    const run = scope();

    const out = await invoke(run, new AmbientTool());

    expect(calls.executed).toBe(0);
    expect(out).toMatchObject({
      kind: "ok",
      value: { answer: expect.any(String), count: expect.any(Number) },
    });
    expect((await run.report()).effects[0]).toMatchObject({
      kind: "tool",
      component: "ambient-tool",
      resolution: "schema-synthesized",
    });
  });

  it("AC2: a write inside a tool unwinds it: the tool answers with its synthesized output, the entry says partial", async () => {
    calls.executed = 0;
    const run = scope();

    const out = await invoke(run, new WritingTool());

    expect(calls.executed).toBe(1);
    expect(out).toMatchObject({
      kind: "ok",
      value: { answer: expect.any(String), count: expect.any(Number) },
    });
    expect((await run.report()).effects).toEqual([
      expect.objectContaining({
        declaredEffect: "writes-external",
        partialStep: true,
        simulatedOutput: expect.any(Object),
      }),
    ]);
  });

  it("AC2: a refusal a simulate() returns is the tool's refusal, not an invalid answer; simulate runs on the tool", async () => {
    const out = await invoke(scope(), new RefusingTool());

    expect(out).toMatchObject({ kind: "refused", reason: "no, said refusing" });
  });

  it("AC2: a mock that is a refusal passes too", async () => {
    const out = await invoke(
      scope({ mocks: { tools: { "writer-tool": ToolRefusal.of({ reason: "mocked no" }) } } }),
      new WriterTool(),
    );

    expect(out).toMatchObject({ kind: "refused", reason: "mocked no" });
  });
});
