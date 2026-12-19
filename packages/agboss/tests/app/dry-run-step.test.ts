/**
 * #1620 AC1, AC2 — one step under a dry run, tier by tier: the mock, the read-only step, the step's own
 * `simulate`, the ambient step, the step that runs and is unwound by a write; each entry says what answered and
 * with what; a bad answer is `InvalidMock` naming its target; under fail nothing is made up.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DryRunInterceptedSignal,
  DryRunScope,
  inDryRun,
  resolvedDryRun,
} from "../../src/app/dry-run-scope.js";
import { dryRunStep, type DryStep } from "../../src/app/dry-run-step.js";
import { Injectable } from "../../src/components/decorators.js";
import { recordComponent } from "../../src/components/metadata.js";
import { guarded } from "../../src/app/effect-guard.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { inStep } from "../helpers/in-step.js";

const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));

class Step {
  readonly label = "step";
}

/** A step whose every tier is a spy; `more` changes what a test is about. */
function stepOf(
  more: Partial<DryStep> = {},
): DryStep & { readonly execute: ReturnType<typeof vi.fn> } {
  const execute = vi.fn(() => "live");
  return {
    kind: "action",
    name: "book",
    component: Step,
    effect: "at-least-once",
    ambient: false,
    input: { id: 1 },
    simulate: undefined,
    check: (value) => {
      if (typeof value !== "string") throw new Error("not a string");
    },
    synthesize: () => "synth",
    ...more,
    execute: more.execute === undefined ? execute : (vi.fn(more.execute) as never),
  };
}

/** Throws what it is given: a non-Error, as a check may. */
const throwing = (value: unknown): never => {
  throw value;
};

const run = async (scoped: DryRunScope, step: DryStep): Promise<unknown> =>
  inDryRun(scoped, () => inStep(() => dryRunStep(step)));

describe("#1620 a step outside a dry run", () => {
  it("AC1: runs live and nothing else", async () => {
    const step = stepOf({ simulate: () => "no" });

    expect(await dryRunStep(step)).toBe("live");
    expect(step.execute).toHaveBeenCalledTimes(1);
  });
});

describe("#1620 the tiers of a step", () => {
  it("AC2: a mock answers first, by the step's name, and execute never runs", async () => {
    const scoped = scope({
      mocks: { actions: { book: (given: unknown) => `m:${JSON.stringify(given)}` } },
    });
    const step = stepOf({ simulate: () => "no" });

    expect(await run(scoped, step)).toBe('m:{"id":1}');
    expect(step.execute).not.toHaveBeenCalled();
    expect((await scoped.report()).effects).toEqual([
      expect.objectContaining({
        kind: "action",
        component: "book",
        seamName: "book",
        declaredEffect: "at-least-once",
        resolution: "mock",
        input: { id: 1 },
        simulatedOutput: 'm:{"id":1}',
      }),
    ]);
  });

  it("AC2: a mock for another name is no mock", async () => {
    const step = stepOf();

    expect(
      await run(scope({ mocks: { actions: { other: "x" }, tools: { book: "x" } } }), step),
    ).toBe("live");
  });

  it("AC2: a read-only step runs live and is not listed; one that allows ambient effects warns", async () => {
    const plain = scope();
    const ambient = scope();

    expect(await run(plain, stepOf({ effect: "read-only", simulate: () => "no" }))).toBe("live");
    expect(await run(ambient, stepOf({ effect: "read-only", ambient: true }))).toBe("live");

    expect((await plain.report()).effects).toEqual([]);
    expect((await plain.report()).warnings).toEqual([]);
    expect((await ambient.report()).warnings).toEqual([
      "book is read-only and allows ambient effects: nothing checks what it reaches",
    ]);
  });

  it("AC2: the step's own simulate answers, read-only, and is listed as the component's", async () => {
    const scoped = scope();
    const step = stepOf({ simulate: (given) => `s:${JSON.stringify(given)}` });

    expect(await run(scoped, step)).toBe('s:{"id":1}');
    expect(step.execute).not.toHaveBeenCalled();
    expect((await scoped.report()).effects[0]).toMatchObject({
      resolution: "component-simulate",
      simulatedOutput: 's:{"id":1}',
      declaredEffect: "at-least-once",
    });
  });

  it("AC2: a write inside the step's simulate is the guard's refusal, not an answer", async () => {
    class Writer {
      go(): string {
        return "w";
      }
    }
    const writer = guarded(new Writer(), Writer, { effect: "writes-db", label: undefined });

    await expect(run(scope(), stepOf({ simulate: () => writer.go() }))).rejects.toBeInstanceOf(
      IdempotencyError.UnprotectedWrite,
    );
  });

  it("AC2: an ambient write step is never entered: a value of its output, listed as synthesized", async () => {
    const scoped = scope();
    const step = stepOf({ ambient: true });

    expect(await run(scoped, step)).toBe("synth");
    expect(step.execute).not.toHaveBeenCalled();
    expect((await scoped.report()).effects[0]).toMatchObject({
      resolution: "schema-synthesized",
      simulatedOutput: "synth",
      declaredEffect: "at-least-once",
    });
    await expect(
      run(scope({ onUnstubbedWrite: "fail" }), stepOf({ ambient: true })),
    ).rejects.toMatchObject({
      seamKind: "action",
      seamName: "book",
      declaredEffect: "at-least-once",
    });
  });

  it("AC2: a step that says no effect is listed without one", async () => {
    const scoped = scope();

    await run(scoped, stepOf({ effect: undefined, ambient: true }));

    expect((await scoped.report()).effects[0]).not.toHaveProperty("declaredEffect");
  });

  it("AC2: a step that is unwound by a write answers with its synthesized output and marks the entry", async () => {
    const scoped = scope();
    const step = stepOf({
      execute: () => {
        throw inDryRun(scoped, () => {
          const entry = scoped.record({
            kind: "fenced",
            component: "book",
            resolution: "schema-synthesized",
            input: 1,
          });
          return new DryRunInterceptedSignal(entry);
        });
      },
    });

    expect(await run(scoped, step)).toBe("synth");
    expect((await scoped.report()).effects).toEqual([
      expect.objectContaining({ kind: "fenced", partialStep: true, simulatedOutput: "synth" }),
    ]);
  });

  it("AC2: an unwound step with no output (a void action) lists no output", async () => {
    const scoped = scope();
    const step = stepOf({
      synthesize: () => undefined,
      check: () => undefined,
      execute: () => {
        throw new DryRunInterceptedSignal(
          scoped.record({
            kind: "fenced",
            component: "book",
            resolution: "schema-synthesized",
            input: 1,
          }),
        );
      },
    });

    await inStep(() => inDryRun(scoped, () => dryRunStep(step)));

    expect((await scoped.report()).effects[0]).not.toHaveProperty("simulatedOutput");
  });

  it("AC2: any other error of the step is the step's own", async () => {
    await expect(
      run(scope(), stepOf({ execute: () => Promise.reject(new Error("boom")) })),
    ).rejects.toThrow("boom");
  });

  it("AC2: a void answer is listed with no output", async () => {
    const scoped = scope({ mocks: { actions: { book: undefined } } });

    await run(scoped, stepOf({ check: () => undefined }));

    expect((await scoped.report()).effects[0]).not.toHaveProperty("simulatedOutput");
  });
});

describe("#1620 a bad answer", () => {
  it("AC2: a mock, a simulate() and a synthesized value the step's output refuses are InvalidMock naming the target", async () => {
    const expected = (target: string) => ({
      target,
      issue: "not a string",
      message: `dry run: the answer for ${target} is not a valid output of book: not a string`,
    });

    const mocked = (kind: "tools" | "actions") => scope({ mocks: { [kind]: { book: 1 } } });

    await expect(run(mocked("actions"), stepOf())).rejects.toMatchObject(expected("actions.book"));
    await expect(run(scope(), stepOf({ simulate: () => 1 }))).rejects.toMatchObject(
      expected("actions.book"),
    );
    await expect(
      run(scope(), stepOf({ ambient: true, synthesize: () => 1 })),
    ).rejects.toMatchObject(expected("actions.book"));
    await expect(run(mocked("tools"), stepOf({ kind: "tool" }))).rejects.toMatchObject(
      expected("tools.book"),
    );
    await expect(run(mocked("actions"), stepOf())).rejects.toBeInstanceOf(
      SimulationError.InvalidMock,
    );
  });

  it("AC2: a check that throws something that is no Error is `invalid`", async () => {
    const step = stepOf({
      check: () => {
        throwing("plain");
      },
    });

    const mocked = () => scope({ mocks: { actions: { book: 1 } } });

    await expect(run(mocked(), step)).rejects.toMatchObject({ issue: "invalid" });
    await expect(run(mocked(), step)).rejects.toThrow("is not a valid output of book: invalid");
  });

  it("AC2: an unwound step whose synthesized output is refused is InvalidMock too", async () => {
    const scoped = scope();
    const step = stepOf({
      synthesize: () => 1,
      execute: () => {
        throw new DryRunInterceptedSignal(
          scoped.record({
            kind: "fenced",
            component: "book",
            resolution: "schema-synthesized",
            input: 1,
          }),
        );
      },
    });

    const refused = inDryRun(scoped, () => inStep(() => dryRunStep(step)));

    await expect(refused).rejects.toBeInstanceOf(SimulationError.InvalidMock);
    await expect(refused).rejects.toMatchObject({ target: "actions.book" });
  });
});

describe("#1620 AC1 a step reaching a service that says nothing of its effect", () => {
  @Injectable()
  class Silent {
    poke(): string {
      return "poked";
    }
  }

  it("AC1: it is refused before anything of it runs: not executed, not simulated, not even a read-only step; a mock still answers", async () => {
    const reaching = class {
      readonly label = "reaching";
    };
    recordComponent(reaching, { kind: "injectable", meta: { deps: [Silent], effect: "reads" } });
    const simulate = vi.fn(() => "sim");

    for (const more of [{}, { simulate }, { effect: "read-only" as const }]) {
      const step = stepOf({ component: reaching, ...more });
      await expect(run(scope(), step)).rejects.toMatchObject({ seam: "service.undeclared" });
      expect(step.execute).not.toHaveBeenCalled();
    }
    expect(simulate).not.toHaveBeenCalled();
    expect(
      await run(scope({ mocks: { actions: { book: "mocked" } } }), stepOf({ component: reaching })),
    ).toBe("mocked");
  });
});
